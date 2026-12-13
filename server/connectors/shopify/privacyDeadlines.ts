/**
 * Shopify privacy requests that need a person — or have stopped moving — before
 * Shopify's 30-day compliance deadline passes.
 *
 * Several outcomes are deliberately left to an operator: an automatic
 * `shop/redact` refuses completion when it finds an unmanaged legacy file
 * reference, and a request whose selectors could not be protected, or whose job
 * failed terminally, parks in `manual_review` or `failed_terminal`. Nothing
 * showed those to anyone: no page lists them and nothing alerted, so a deletion
 * request could pass its deadline seen only by a database query.
 *
 * This reports them — counts and dates only, never a selector, subject or any
 * other request content — as a structured log line on every check, and to the
 * owner by email at most once a day.
 */
import { and, count, eq, inArray, lt, min, or, sql } from "drizzle-orm";
import { shopifyConnectorStores, shopifyPrivacyRequests } from "../../../drizzle/shopify_schema";
import { notifyOwner } from "../../_core/notification";
import { getDb } from "../../db";
export { assessShopifyPrivacyDeadline } from "./privacyDeadlineContract";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

const DAY_MS = 24 * 60 * 60_000;

/**
 * Days to complete a request. Shopify's rule counts them from receipt; for a
 * shop deletion we also count them from the uninstall (privacyDeadlineContract.ts).
 */
export const SHOPIFY_PRIVACY_DEADLINE_DAYS = 30;
/** A request expected to move on that has not done so within this long is reported as stuck. */
export const SHOPIFY_PRIVACY_STUCK_AFTER_MS = 3 * DAY_MS;
/** How often the requests are counted, and how often the owner is emailed. */
export const SHOPIFY_PRIVACY_DEADLINE_CHECK_MS = 60 * 60_000;
export const SHOPIFY_PRIVACY_DEADLINE_NOTIFY_MS = DAY_MS;

/**
 * Every request status, in one of three classes. A test holds this to the
 * column's enum, so a status added later cannot fall outside the check unseen.
 */
export const SHOPIFY_PRIVACY_STATUS_CLASSES = {
  /** Outcomes no job will move on from: a person has to act. */
  needsAPerson: ["manual_review", "blocked_dependency", "blocked_legal_retention", "failed_terminal", "failed"],
  /**
   * Expected to move on without an operator — a job advances them, or, for
   * `awaiting_delivery`, the merchant downloads the export. The request is not
   * complete until then, so one that sits here too long is reported as stuck.
   */
  expectedToMove: ["received", "processing", "failed_retryable", "awaiting_delivery"],
  /** Nothing left to do. */
  done: ["completed"],
} as const;

const NEEDS_A_PERSON = SHOPIFY_PRIVACY_STATUS_CLASSES.needsAPerson;
const EXPECTED_TO_MOVE = SHOPIFY_PRIVACY_STATUS_CLASSES.expectedToMove;

export interface ShopifyPrivacyAttentionGroup {
  topic: string;
  status: string;
  requests: number;
  oldestReceivedAt: Date;
  /**
   * The earliest time any request in this group has its 30 days counted from:
   * receipt, or for a shop deletion with a usable uninstall time, the uninstall.
   */
  earliestDeadlineFrom: Date;
  /** Requests in this group already past their deadline. */
  overdue: number;
  /**
   * Shop deletions with no usable uninstall time. Their deadline here is counted
   * from receipt (Shopify's rule), which may be later than our own.
   */
  unknownUninstall: number;
}

export async function findShopifyPrivacyRequestsNeedingAttention(
  db: Db,
  now: Date,
): Promise<ShopifyPrivacyAttentionGroup[]> {
  const requests = shopifyPrivacyRequests;
  const receivedAt = requests.receivedAt;
  const uninstalledAt = shopifyConnectorStores.uninstalledAt;
  const stuckBefore = new Date(now.getTime() - SHOPIFY_PRIVACY_STUCK_AFTER_MS);
  const dueBefore = new Date(now.getTime() - SHOPIFY_PRIVACY_DEADLINE_DAYS * DAY_MS);
  // A shop deletion's uninstall time is usable only when it is at or before the
  // request's receipt: Shopify sends shop/redact 48 hours after the uninstall,
  // so a later time belongs to another installation. Rows written before the
  // uninstall handler kept Shopify's own time hold our processing time, a little
  // later than Shopify's; that only moves our deadline later by the delivery
  // delay, never past receipt + 30 days. Drizzle has no CASE builder.
  const usableUninstall = sql`(${requests.topic} = 'shop/redact' AND ${uninstalledAt} IS NOT NULL AND ${uninstalledAt} <= ${receivedAt})`;
  // Spelled out rather than NOT(usable): NOT of a NULL comparison is NULL, and
  // CASE would then count a missing time as usable.
  const unknownUninstall = sql`(${requests.topic} = 'shop/redact' AND (${uninstalledAt} IS NULL OR ${uninstalledAt} > ${receivedAt}))`;
  const deadlineFrom = sql`CASE WHEN ${usableUninstall} THEN ${uninstalledAt} ELSE ${receivedAt} END`;
  const rows = await db
    .select({
      topic: requests.topic,
      status: requests.status,
      requests: count(),
      oldestReceivedAt: min(receivedAt),
      earliestDeadlineFrom: sql<Date | null>`MIN(${deadlineFrom})`.mapWith(receivedAt),
      // The cutoff is encoded by the column, so it compares in the column's UTC terms.
      overdue: sql<number>`SUM(CASE WHEN ${deadlineFrom} < ${sql.param(dueBefore, receivedAt)} THEN 1 ELSE 0 END)`.mapWith(Number),
      unknownUninstall: sql<number>`SUM(CASE WHEN ${unknownUninstall} THEN 1 ELSE 0 END)`.mapWith(Number),
    })
    .from(requests)
    // The store's own tenant as well as its id: a request is never paired with
    // another organisation's store.
    .leftJoin(
      shopifyConnectorStores,
      and(eq(shopifyConnectorStores.id, requests.storeId), eq(shopifyConnectorStores.organizationId, requests.organizationId)),
    )
    .where(
      or(
        inArray(requests.status, [...NEEDS_A_PERSON]),
        and(inArray(requests.status, [...EXPECTED_TO_MOVE]), lt(receivedAt, stuckBefore)),
        // A shop deletion with no usable uninstall time may already be late when
        // it arrives: list it at once rather than when it is stuck.
        and(inArray(requests.status, [...EXPECTED_TO_MOVE]), unknownUninstall),
      ),
    )
    .groupBy(requests.topic, requests.status);
  // A group exists only for rows that matched, so its MINs are never NULL.
  return rows.flatMap((row) =>
    row.oldestReceivedAt && row.earliestDeadlineFrom
      ? [{
          ...row,
          oldestReceivedAt: row.oldestReceivedAt,
          earliestDeadlineFrom: row.earliestDeadlineFrom,
          overdue: row.overdue || 0,
          unknownUninstall: row.unknownUninstall || 0,
        }]
      : [],
  );
}

function day(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The owner's message, or null when nothing needs attention. Pure. */
export function describeShopifyPrivacyAttention(
  groups: ShopifyPrivacyAttentionGroup[],
  now: Date,
): { title: string; content: string; requests: number; overdue: number } | null {
  if (groups.length === 0) return null;
  const requests = groups.reduce((sum, group) => sum + group.requests, 0);
  const overdue = groups.reduce((sum, group) => sum + group.overdue, 0);
  const lines = [...groups]
    .sort((left, right) => left.earliestDeadlineFrom.getTime() - right.earliestDeadlineFrom.getTime())
    .map((group) => {
      const due = new Date(group.earliestDeadlineFrom.getTime() + SHOPIFY_PRIVACY_DEADLINE_DAYS * DAY_MS);
      const daysLeft = Math.floor((due.getTime() - now.getTime()) / DAY_MS);
      const deadline = daysLeft < 0 ? `OVERDUE since ${day(due)}` : `due by ${day(due)} (${daysLeft} days left)`;
      const unknown = group.unknownUninstall > 0
        ? `; ${group.unknownUninstall} with no recorded uninstall time, so counted here from receipt and possibly due sooner: check when the app was uninstalled`
        : "";
      return `- ${group.topic} · ${group.status}: ${group.requests} request(s); oldest received ${day(group.oldestReceivedAt)}, ${deadline}${unknown}`;
    });
  return {
    title: overdue > 0
      ? `Shopify privacy requests OVERDUE: ${overdue} past the ${SHOPIFY_PRIVACY_DEADLINE_DAYS}-day deadline`
      : `Shopify privacy requests need action: ${requests}`,
    content: [
      `${requests} Shopify privacy request(s) need a person or have stopped moving.`,
      `Shopify requires each request to be completed within ${SHOPIFY_PRIVACY_DEADLINE_DAYS} days of receipt. For shop data deletion (shop/redact) we also count ${SHOPIFY_PRIVACY_DEADLINE_DAYS} days from the uninstall, our own stricter rule, and the earlier date applies.`,
      "A 48-hour webhook delay or retry does not extend either deadline. Lawful retention needs an approved accountable owner, restrictions and a finite end date; it is not fulfilled erasure.",
      "",
      ...lines,
      "",
      "Shop redaction completes through a guarded durable worker; jobs that cannot pass its safety checks need manual review.",
      "Details are in the shopify_privacy_requests table and its job tables.",
    ].join("\n"),
    requests,
    overdue,
  };
}

export interface ShopifyPrivacyDeadlineDeps {
  db?: Db | null;
  now?: () => Date;
  notify?: typeof notifyOwner;
}

/**
 * Count the requests needing attention, log them, and email the owner when
 * `email` is set. Returns what it found. Throws only if the count itself fails.
 */
export async function checkShopifyPrivacyDeadlines(
  options: { email: boolean },
  deps: ShopifyPrivacyDeadlineDeps = {},
): Promise<{ requests: number; overdue: number; notified: boolean }> {
  const db = deps.db !== undefined ? deps.db : await getDb();
  if (!db) throw new Error("Database unavailable");
  const now = (deps.now ?? (() => new Date()))();
  const message = describeShopifyPrivacyAttention(await findShopifyPrivacyRequestsNeedingAttention(db, now), now);
  if (!message) return { requests: 0, overdue: 0, notified: false };
  console.error("[shopify-privacy] privacy requests need action before Shopify's deadline", {
    code: message.overdue > 0 ? "shopify_privacy_overdue" : "shopify_privacy_needs_action",
    requests: message.requests,
    overdue: message.overdue,
  });
  let notified = false;
  if (options.email) {
    notified = await (deps.notify ?? notifyOwner)({ title: message.title, content: message.content }).catch(() => false);
  }
  return { requests: message.requests, overdue: message.overdue, notified };
}

let lastCheckAt = 0;
let lastNotifiedAt = 0;

/**
 * The throttled form the privacy sweep calls every 30 seconds: counts at most
 * hourly, emails at most daily (per process; with several instances, one email
 * per instance per day). An email that could not be sent is retried at the
 * next hourly check rather than a day later, and a count that failed is retried
 * at the next sweep rather than an hour later. The sweep is single-flight, so
 * no two checks overlap.
 */
export async function runShopifyPrivacyDeadlineCheck(deps: ShopifyPrivacyDeadlineDeps = {}): Promise<void> {
  const now = (deps.now ?? (() => new Date()))().getTime();
  if (now - lastCheckAt < SHOPIFY_PRIVACY_DEADLINE_CHECK_MS) return;
  const email = now - lastNotifiedAt >= SHOPIFY_PRIVACY_DEADLINE_NOTIFY_MS;
  const result = await checkShopifyPrivacyDeadlines({ email }, deps);
  lastCheckAt = now;
  if (result.notified) lastNotifiedAt = now;
}

/** Test-only: forget the throttle state. */
export function resetShopifyPrivacyDeadlineThrottle(): void {
  lastCheckAt = 0;
  lastNotifiedAt = 0;
}
