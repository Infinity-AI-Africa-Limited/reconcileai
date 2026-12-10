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
import { shopifyPrivacyRequests } from "../../../drizzle/shopify_schema";
import { notifyOwner } from "../../_core/notification";
import { getDb } from "../../db";
export { assessShopifyPrivacyDeadline } from "./privacyDeadlineContract";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

const DAY_MS = 24 * 60 * 60_000;

/** Shopify's limit for completing a compliance request. */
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
  /** Requests in this group already past Shopify's deadline. */
  overdue: number;
  /** Current schema has no verified ORIGINAL uninstall timestamp. Receipt and
   * legacy store.uninstalledAt (written on delivery) cannot establish timeliness. */
  unknownUninstall?: number;
}

export async function findShopifyPrivacyRequestsNeedingAttention(
  db: Db,
  now: Date,
): Promise<ShopifyPrivacyAttentionGroup[]> {
  const receivedAt = shopifyPrivacyRequests.receivedAt;
  const stuckBefore = new Date(now.getTime() - SHOPIFY_PRIVACY_STUCK_AFTER_MS);
  const dueBefore = new Date(now.getTime() - SHOPIFY_PRIVACY_DEADLINE_DAYS * DAY_MS);
  const rows = await db
    .select({
      topic: shopifyPrivacyRequests.topic,
      status: shopifyPrivacyRequests.status,
      requests: count(),
      oldestReceivedAt: min(receivedAt),
      // Drizzle has no CASE builder. Both operands are bound — the column, and
      // the cutoff encoded by the column, so it compares in the column's UTC terms.
      overdue: sql<number>`SUM(CASE WHEN ${receivedAt} < ${sql.param(dueBefore, receivedAt)} THEN 1 ELSE 0 END)`.mapWith(
        Number,
      ),
      unknownUninstall: sql<number>`SUM(CASE WHEN ${shopifyPrivacyRequests.topic} = 'shop/redact' THEN 1 ELSE 0 END)`.mapWith(Number),
    })
    .from(shopifyPrivacyRequests)
    .where(
      or(
        inArray(shopifyPrivacyRequests.status, [...NEEDS_A_PERSON]),
        and(inArray(shopifyPrivacyRequests.status, [...EXPECTED_TO_MOVE]), lt(receivedAt, stuckBefore)),
        // Unknown original uninstall can be overdue TODAY, even when receipt is
        // new. Report immediately, never wait for receipt + 30 days to call PASS.
        and(inArray(shopifyPrivacyRequests.status, [...EXPECTED_TO_MOVE]), eq(shopifyPrivacyRequests.topic, "shop/redact")),
      ),
    )
    .groupBy(shopifyPrivacyRequests.topic, shopifyPrivacyRequests.status);
  // A group exists only for rows that matched, so its MIN is never NULL.
  return rows.flatMap((row) =>
    row.oldestReceivedAt ? [{ ...row, oldestReceivedAt: row.oldestReceivedAt, overdue: row.overdue || 0 }] : [],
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
    .sort((left, right) => left.oldestReceivedAt.getTime() - right.oldestReceivedAt.getTime())
    .map((group) => {
      const due = new Date(group.oldestReceivedAt.getTime() + SHOPIFY_PRIVACY_DEADLINE_DAYS * DAY_MS);
      const daysLeft = Math.floor((due.getTime() - now.getTime()) / DAY_MS);
      const deadline = daysLeft < 0 ? `OVERDUE since ${day(due)}` : `due by ${day(due)} (${daysLeft} days left)`;
      if (group.topic === "shop/redact") {
        return `- ${group.topic} · ${group.status}: ${group.requests} request(s); oldest received ${day(group.oldestReceivedAt)}; original uninstall deadline UNKNOWN — verify immediately, no timeliness PASS (${group.overdue} definitely overdue even by receipt)`;
      }
      return `- ${group.topic} · ${group.status}: ${group.requests} request(s); oldest received ${day(group.oldestReceivedAt)}, ${deadline}`;
    });
  return {
    title: overdue > 0
      ? `Shopify privacy requests OVERDUE: ${overdue} past Shopify's ${SHOPIFY_PRIVACY_DEADLINE_DAYS}-day deadline`
      : `Shopify privacy requests need action: ${requests}`,
    content: [
      `${requests} Shopify privacy request(s) need a person or have stopped moving.`,
      `Shop data must be erased within ${SHOPIFY_PRIVACY_DEADLINE_DAYS} days of uninstall; other requests within ${SHOPIFY_PRIVACY_DEADLINE_DAYS} days of receipt.`,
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
