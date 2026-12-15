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
 * owner by email.
 *
 * The email goes out at most once per UTC day across every process and instance
 * (`checkShopifyPrivacyDeadlinesOncePerDay`), except in the two cases that
 * function names, where a second can follow. Until December 2026 each process
 * remembered only its own email: every instance sent one a day, and every
 * restart or deploy sent another.
 */
import { and, count, inArray, lt, min, or, sql } from "drizzle-orm";
import { shopifyPrivacyRequests } from "../../../drizzle/shopify_schema";
import { notifyOwner } from "../../_core/notification";
import { getDb } from "../../db";
import { loggableError } from "../../dbErrors";
import {
  acquireWorkLease,
  deleteExpiredWorkLeases,
  releaseWorkLease,
  renewWorkLease,
} from "../../scheduledWorkLease";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

const DAY_MS = 24 * 60 * 60_000;

/** Shopify's limit for completing a compliance request. */
export const SHOPIFY_PRIVACY_DEADLINE_DAYS = 30;
/** A request expected to move on that has not done so within this long is reported as stuck. */
export const SHOPIFY_PRIVACY_STUCK_AFTER_MS = 3 * DAY_MS;
/** How often each process counts the requests. The email is limited by the day's claim below, not by this. */
export const SHOPIFY_PRIVACY_DEADLINE_CHECK_MS = 60 * 60_000;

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
    })
    .from(shopifyPrivacyRequests)
    .where(
      or(
        inArray(shopifyPrivacyRequests.status, [...NEEDS_A_PERSON]),
        and(inArray(shopifyPrivacyRequests.status, [...EXPECTED_TO_MOVE]), lt(receivedAt, stuckBefore)),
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
      return `- ${group.topic} · ${group.status}: ${group.requests} request(s); oldest received ${day(group.oldestReceivedAt)}, ${deadline}`;
    });
  return {
    title: overdue > 0
      ? `Shopify privacy requests OVERDUE: ${overdue} past Shopify's ${SHOPIFY_PRIVACY_DEADLINE_DAYS}-day deadline`
      : `Shopify privacy requests need action: ${requests}`,
    content: [
      `${requests} Shopify privacy request(s) need a person or have stopped moving.`,
      `Shopify requires each to be completed within ${SHOPIFY_PRIVACY_DEADLINE_DAYS} days of receipt.`,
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
 * How long the day's claim lasts while its email is being sent. Far longer than
 * a send normally takes, so a second claimant does not send beside a slow one.
 * If the process dies mid-send, the day's email can be claimed again once this
 * has passed.
 */
export const SHOPIFY_PRIVACY_REMINDER_SENDING_MS = 30 * 60_000;

/**
 * How long the claim is kept once the day's email has gone. Longer than a day,
 * so it outlasts the UTC day it names, whenever in that day it was taken.
 */
export const SHOPIFY_PRIVACY_REMINDER_KEPT_MS = 2 * DAY_MS;

/** Every claim on a day's email starts with this, and the cleanup below deletes only those. */
export const SHOPIFY_PRIVACY_REMINDER_KEY_PREFIX = "shopify:privacy-reminder:";

/** The claim on one UTC day's email. */
export function shopifyPrivacyReminderKey(now: Date): string {
  return `${SHOPIFY_PRIVACY_REMINDER_KEY_PREFIX}${day(now)}`;
}

/**
 * Count the requests needing attention and log them, and email the owner at
 * most once per UTC day across every process and instance.
 *
 * Every check counts and logs: the log line is half of what this module
 * reports, so only the email is limited. The first check of the day that finds
 * something claims the day (`scheduled_work_leases`) and emails, so every later
 * check that day, in any process, sends nothing. The claim is:
 * - kept when the email was sent;
 * - given back when it was not, so the next hourly check, in whichever process
 *   comes first, tries again;
 * - never taken when nothing needs attention. Nothing emails a Shopify request
 *   when it arrives, so a request that needs a person later that day is emailed
 *   at the next hourly check. (SHOPLINE's reminder keeps its day even then,
 *   because its requests are emailed on receipt.)
 *
 * Not exactly once. A second email can follow the same day when:
 * - this run sends, then dies or loses the database before it keeps the claim.
 *   The claim lapses after SHOPIFY_PRIVACY_REMINDER_SENDING_MS, and a later
 *   check that day sends again. Losing the database is logged
 *   (`shopify_privacy_reminder_keep_failed`); dying is not;
 * - the send outlasts SHOPIFY_PRIVACY_REMINDER_SENDING_MS and another process
 *   takes the day over (`shopify_privacy_reminder_claim_lost`).
 * Both repeat an email rather than miss one: a claim that was not kept lapses,
 * so a run that failed stops no later run that day. Exactly once would need the
 * email service itself to refuse a repeat; nothing here asks it to.
 *
 * Throws only if the count or the claim fails.
 */
export async function checkShopifyPrivacyDeadlinesOncePerDay(
  deps: ShopifyPrivacyDeadlineDeps = {},
): Promise<{ claimed: boolean; requests: number; overdue: number; notified: boolean }> {
  const db = deps.db !== undefined ? deps.db : await getDb();
  if (!db) throw new Error("Database unavailable");
  const now = (deps.now ?? (() => new Date()))();
  const message = describeShopifyPrivacyAttention(await findShopifyPrivacyRequestsNeedingAttention(db, now), now);
  if (!message) return { claimed: false, requests: 0, overdue: 0, notified: false };
  const counts = { requests: message.requests, overdue: message.overdue };
  console.error("[shopify-privacy] privacy requests need action before Shopify's deadline", {
    code: message.overdue > 0 ? "shopify_privacy_overdue" : "shopify_privacy_needs_action",
    ...counts,
  });

  const lease = await acquireWorkLease(db, shopifyPrivacyReminderKey(now), SHOPIFY_PRIVACY_REMINDER_SENDING_MS, now);
  if (!lease) {
    console.info("[shopify-privacy] today's reminder is already sent, or being sent by another process", {
      code: "shopify_privacy_reminder_claimed_elsewhere",
    });
    return { claimed: false, ...counts, notified: false };
  }

  const notified = await (deps.notify ?? notifyOwner)({ title: message.title, content: message.content }).catch(
    () => false,
  );
  if (!notified) {
    // Something to say, and it was not said: give the day back. That may fail
    // too; the claim then lapses after SHOPIFY_PRIVACY_REMINDER_SENDING_MS
    // instead, and a later check retries.
    await releaseWorkLease(db, lease).catch((error: unknown) => {
      console.warn("[shopify-privacy] could not give back today's reminder; the claim lapses within 30 minutes", {
        code: "shopify_privacy_reminder_release_failed",
        ...loggableError(error),
      });
    });
    console.error("[shopify-privacy] the daily reminder could not be sent; the next hourly check tries again", {
      code: "shopify_privacy_reminder_not_sent",
      requests: message.requests,
    });
    return { claimed: true, ...counts, notified: false };
  }

  // Sent. Keeping the claim undoes nothing this run did if it fails, so a
  // failure is logged, not thrown. Renewing answers false if the send outlasted
  // the claim and another process took the day over, which it then also
  // reports. It throws if the database is lost; the claim then lapses, and a
  // later check today sends again.
  let kept: boolean;
  try {
    kept = await renewWorkLease(db, lease, SHOPIFY_PRIVACY_REMINDER_KEPT_MS, now);
  } catch (error) {
    console.warn("[shopify-privacy] today's reminder was sent but could not be recorded; a later check today may repeat it", {
      code: "shopify_privacy_reminder_keep_failed",
      ...loggableError(error),
    });
    return { claimed: true, ...counts, notified: true };
  }
  if (!kept) {
    console.warn("[shopify-privacy] the daily reminder outlasted its claim; another process may have sent one too", {
      code: "shopify_privacy_reminder_claim_lost",
    });
  }
  // Once a day is often enough to keep the table small. Only this reminder's
  // own claims: SHOPLINE's daily reminder deletes every kind's
  // (connectors/shopline/gdprDeadlines.ts), and keeping this one to its own
  // keeps it away from the rows of tests that share the table on synthetic
  // dates (scheduledWorkLease.db.test.ts explains the eras).
  await deleteExpiredWorkLeases(db, new Date(now.getTime() - DAY_MS), SHOPIFY_PRIVACY_REMINDER_KEY_PREFIX).catch(
    (error: unknown) => {
      console.warn("[shopify-privacy] could not delete expired work leases", {
        code: "scheduled_work_lease_cleanup_failed",
        ...loggableError(error),
      });
    },
  );
  return { claimed: true, ...counts, notified: true };
}

let lastCheckAt = 0;

/**
 * The throttled form the privacy sweep calls every 30 seconds: each process
 * counts at most hourly, and the day's claim limits the email, so the owner
 * gets at most one a day however many processes run this and however often
 * they restart. An email that could not be sent is retried at the next hourly
 * check rather than a day later, and a count or claim that failed is retried at
 * the next sweep rather than an hour later. The sweep is single-flight, so no
 * two checks in one process overlap; across processes the claim decides.
 */
export async function runShopifyPrivacyDeadlineCheck(deps: ShopifyPrivacyDeadlineDeps = {}): Promise<void> {
  const now = (deps.now ?? (() => new Date()))();
  if (now.getTime() - lastCheckAt < SHOPIFY_PRIVACY_DEADLINE_CHECK_MS) return;
  await checkShopifyPrivacyDeadlinesOncePerDay({ ...deps, now: () => now });
  lastCheckAt = now.getTime();
}

/** Test-only: forget the throttle state, as a restart does. The day's claim is in the database and survives. */
export function resetShopifyPrivacyDeadlineThrottle(): void {
  lastCheckAt = 0;
}
