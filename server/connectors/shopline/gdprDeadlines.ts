/**
 * SHOPLINE GDPR requests that are still open, reported to the owner before
 * SHOPLINE's 30-day deadline passes.
 *
 * A request stays open (`received`) while it is acknowledged but not met. Today
 * that is every SHOPLINE `shop/redact` for a store we hold: the store is
 * uninstalled, but nothing erases its data yet
 * (docs/security/SHOPLINE_SHOP_ERASURE.md). Recording that truthfully is not
 * enough on its own, because no page lists these rows, and a log line needs log
 * access to be seen. Shopify's privacy requests had the same gap, closed by
 * `connectors/shopify/privacyDeadlines.ts`; this is SHOPLINE's equivalent.
 *
 * The owner is emailed when a request arrives, and reminded once a day while
 * any request is open: counts and dates only, never a shop domain, subject hash
 * or other request content.
 *
 * The daily reminder goes out at most once per UTC day, whoever triggers it
 * (`checkShoplineGdprDeadlinesOncePerDay`), except in the two cases that
 * function names, where a second can follow. Since December 2026 the server
 * runs the daily batch on its own schedule, and the scheduler workflow still
 * calls it too; until then each batch emailed, so two batches meant two
 * reminders.
 */
import { count, eq, min, sql } from "drizzle-orm";
import { slConnectorGdprRequests } from "../../../drizzle/connector_schema";
import { notifyOwner } from "../../_core/notification";
import { getDb } from "../../db";
import { loggableError } from "../../dbErrors";
import { runBackgroundWork } from "../../maintenance/lifecycle";
import {
  acquireWorkLease,
  deleteExpiredWorkLeases,
  releaseWorkLease,
  renewWorkLease,
} from "../../scheduledWorkLease";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

const DAY_MS = 24 * 60 * 60_000;

/** SHOPLINE's limit for meeting a GDPR request, counted from receipt. */
export const SHOPLINE_GDPR_DEADLINE_DAYS = 30;

export interface OpenShoplineGdprRequests {
  requests: number;
  oldestReceivedAt: Date;
  /** Open requests already past the deadline. */
  overdue: number;
}

/** Every tenant's open requests, as one count. Null when there are none. */
export async function findOpenShoplineGdprRequests(db: Db, now: Date): Promise<OpenShoplineGdprRequests | null> {
  const receivedAt = slConnectorGdprRequests.receivedAt;
  const dueBefore = new Date(now.getTime() - SHOPLINE_GDPR_DEADLINE_DAYS * DAY_MS);
  const [row] = await db
    .select({
      requests: count(),
      oldestReceivedAt: min(receivedAt),
      // Both operands bound: the cutoff is encoded by the column, so it
      // compares in the column's UTC terms (as privacyDeadlines.ts does).
      overdue: sql<number>`SUM(CASE WHEN ${receivedAt} < ${sql.param(dueBefore, receivedAt)} THEN 1 ELSE 0 END)`.mapWith(
        Number,
      ),
    })
    .from(slConnectorGdprRequests)
    .where(eq(slConnectorGdprRequests.status, "received"));
  if (!row || Number(row.requests) === 0 || !row.oldestReceivedAt) return null;
  return { requests: Number(row.requests), oldestReceivedAt: row.oldestReceivedAt, overdue: row.overdue || 0 };
}

function day(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The owner's message. Pure. */
export function describeOpenShoplineGdprRequests(
  open: OpenShoplineGdprRequests,
  now: Date,
): { title: string; content: string } {
  const due = new Date(open.oldestReceivedAt.getTime() + SHOPLINE_GDPR_DEADLINE_DAYS * DAY_MS);
  const daysLeft = Math.floor((due.getTime() - now.getTime()) / DAY_MS);
  const deadline = daysLeft < 0 ? `OVERDUE since ${day(due)}` : `due by ${day(due)} (${daysLeft} days left)`;
  return {
    title:
      open.overdue > 0
        ? `SHOPLINE GDPR requests OVERDUE: ${open.overdue} past SHOPLINE's ${SHOPLINE_GDPR_DEADLINE_DAYS}-day deadline`
        : `SHOPLINE GDPR requests need action: ${open.requests} open`,
    content: [
      `${open.requests} SHOPLINE GDPR request(s) are open: acknowledged, but not yet met.`,
      `SHOPLINE requires each to be met within ${SHOPLINE_GDPR_DEADLINE_DAYS} days of receipt.`,
      `The oldest was received ${day(open.oldestReceivedAt)}, and is ${deadline}.`,
      "",
      "A shop/redact (shop data erasure) stays open because nothing erases a SHOPLINE shop's data yet.",
      "Someone has to meet it before the deadline: see docs/security/SHOPLINE_SHOP_ERASURE.md.",
      "The requests are the rows of sl_connector_gdpr_requests whose status is 'received'.",
    ].join("\n"),
  };
}

export interface ShoplineGdprDeadlineDeps {
  db?: Db | null;
  now?: () => Date;
  notify?: typeof notifyOwner;
}

/**
 * Count the open requests, log them, and email the owner. Returns what it
 * found. Throws only if the count itself fails.
 */
export async function checkShoplineGdprDeadlines(
  deps: ShoplineGdprDeadlineDeps = {},
): Promise<{ requests: number; overdue: number; notified: boolean }> {
  const db = deps.db !== undefined ? deps.db : await getDb();
  if (!db) throw new Error("Database unavailable");
  const now = (deps.now ?? (() => new Date()))();
  const open = await findOpenShoplineGdprRequests(db, now);
  if (!open) return { requests: 0, overdue: 0, notified: false };
  console.error("[shopline-gdpr] GDPR requests are open before SHOPLINE's deadline", {
    code: open.overdue > 0 ? "shopline_gdpr_overdue" : "shopline_gdpr_open",
    requests: open.requests,
    overdue: open.overdue,
  });
  const notified = await (deps.notify ?? notifyOwner)(describeOpenShoplineGdprRequests(open, now)).catch(() => false);
  return { requests: open.requests, overdue: open.overdue, notified };
}

/**
 * Run the check as tracked background work: the caller (a webhook ack) neither
 * waits for the email nor fails with it, and a shutdown drain waits for it. A
 * failed count is logged under its own code.
 */
export function reportOpenShoplineGdprRequests(deps: ShoplineGdprDeadlineDeps = {}): void {
  runBackgroundWork(async () => {
    try {
      await checkShoplineGdprDeadlines(deps);
    } catch (error) {
      console.error("[shopline-gdpr] could not check open GDPR requests", {
        code: "shopline_gdpr_check_failed",
        ...loggableError(error),
      });
    }
  });
}

/**
 * How long the daily reminder's claim lasts while its email is being sent.
 * Far longer than a send can take, so a second claimant never sends beside a
 * slow one. If the process dies mid-send, the day's reminder can be claimed
 * again once this has passed.
 */
export const SHOPLINE_GDPR_REMINDER_SENDING_MS = 30 * 60_000;

/**
 * How long the claim is kept once the day's check is done. Longer than a day,
 * so it outlasts the UTC day it names, whenever in that day it was taken.
 */
export const SHOPLINE_GDPR_REMINDER_KEPT_MS = 2 * DAY_MS;

/** Every claim on a day's reminder starts with this, and the cleanup below deletes only those. */
export const SHOPLINE_GDPR_REMINDER_KEY_PREFIX = "shopline:gdpr-reminder:";

/** The claim on one UTC day's reminder. */
export function shoplineGdprReminderKey(now: Date): string {
  return `${SHOPLINE_GDPR_REMINDER_KEY_PREFIX}${day(now)}`;
}

/**
 * The daily reminder: the check above, at most once per UTC day across every
 * process and instance.
 *
 * The first caller of the day claims the day (`scheduled_work_leases`), checks,
 * and keeps the claim, so every later caller that day does nothing:
 * - kept when the email was sent;
 * - kept when nothing is open. A request that arrives later that day is
 *   emailed on receipt (gdpr.ts), so a second check would only repeat it.
 * - given back when there was something to say and the email was not sent, or
 *   the count failed, so a later trigger that day tries again.
 *
 * Not exactly once. A second reminder can follow the same day when:
 * - this run sends, then dies or loses the database before it keeps the claim.
 *   The claim lapses after SHOPLINE_GDPR_REMINDER_SENDING_MS, and a later
 *   trigger that day sends again. Losing the database is logged
 *   (`shopline_gdpr_reminder_keep_failed`); dying is not;
 * - the send outlasts SHOPLINE_GDPR_REMINDER_SENDING_MS and another process
 *   takes the day over (`shopline_gdpr_reminder_claim_lost`).
 * Both repeat a reminder rather than miss one: a claim that was not kept
 * lapses, so a run that failed stops no later run that day. Exactly once would
 * need the email service itself to refuse a repeat; nothing here asks it to.
 *
 * Throws only if the claim or the count fails.
 */
export async function checkShoplineGdprDeadlinesOncePerDay(
  deps: ShoplineGdprDeadlineDeps = {},
): Promise<{ claimed: boolean; requests: number; overdue: number; notified: boolean }> {
  const db = deps.db !== undefined ? deps.db : await getDb();
  if (!db) throw new Error("Database unavailable");
  const now = (deps.now ?? (() => new Date()))();
  const lease = await acquireWorkLease(db, shoplineGdprReminderKey(now), SHOPLINE_GDPR_REMINDER_SENDING_MS, now);
  if (!lease) {
    console.info("[shopline-gdpr] today's reminder is already done, or being sent by another process", {
      code: "shopline_gdpr_reminder_claimed_elsewhere",
    });
    return { claimed: false, requests: 0, overdue: 0, notified: false };
  }

  // Giving the day back may fail too. The claim then lapses after
  // SHOPLINE_GDPR_REMINDER_SENDING_MS instead, and a later trigger retries.
  const giveBack = () =>
    releaseWorkLease(db, lease).catch((error: unknown) => {
      console.warn("[shopline-gdpr] could not give back today's reminder; the claim lapses within 30 minutes", {
        code: "shopline_gdpr_reminder_release_failed",
        ...loggableError(error),
      });
    });

  let result: { requests: number; overdue: number; notified: boolean };
  try {
    result = await checkShoplineGdprDeadlines({ ...deps, db, now: () => now });
  } catch (error) {
    await giveBack();
    throw error;
  }

  if (result.requests > 0 && !result.notified) {
    // Something to say, and it was not said: give the day back.
    await giveBack();
    console.error("[shopline-gdpr] the daily reminder could not be sent; a later trigger today tries again", {
      code: "shopline_gdpr_reminder_not_sent",
      requests: result.requests,
    });
    return { claimed: true, ...result };
  }

  // Done for today. Keeping the claim undoes nothing this run did if it fails,
  // so a failure is logged, not thrown. Renewing answers false if the send
  // outlasted the claim and another process took the day over, which it then
  // also reports. It throws if the database is lost; the claim then lapses,
  // and a later trigger today checks again.
  let kept: boolean;
  try {
    kept = await renewWorkLease(db, lease, SHOPLINE_GDPR_REMINDER_KEPT_MS, now);
  } catch (error) {
    console.warn("[shopline-gdpr] today's check is done but could not be recorded; a later trigger today may repeat it", {
      code: "shopline_gdpr_reminder_keep_failed",
      notified: result.notified,
      ...loggableError(error),
    });
    return { claimed: true, ...result };
  }
  if (!kept) {
    console.warn("[shopline-gdpr] the daily reminder outlasted its claim; another process may have sent one too", {
      code: "shopline_gdpr_reminder_claim_lost",
    });
  }
  // Once a day is often enough to keep the table small. Only this reminder's
  // own claims: every kind of lease cleans up its own (scheduledWorkLease.ts),
  // so this reaches neither the webhook leases nor the rows of tests that share
  // the table on synthetic dates.
  await deleteExpiredWorkLeases(db, new Date(now.getTime() - DAY_MS), SHOPLINE_GDPR_REMINDER_KEY_PREFIX).catch(
    (error: unknown) => {
      console.warn("[shopline-gdpr] could not delete expired work leases", {
        code: "scheduled_work_lease_cleanup_failed",
        ...loggableError(error),
      });
    },
  );
  return { claimed: true, ...result };
}

/**
 * The daily batch's reminder, as tracked background work: the batch neither
 * waits for the email nor fails with it. At most once per UTC day across every
 * process, except in the two cases named above.
 */
export function reportOpenShoplineGdprRequestsOncePerDay(deps: ShoplineGdprDeadlineDeps = {}): void {
  runBackgroundWork(async () => {
    try {
      await checkShoplineGdprDeadlinesOncePerDay(deps);
    } catch (error) {
      console.error("[shopline-gdpr] could not check open GDPR requests", {
        code: "shopline_gdpr_check_failed",
        ...loggableError(error),
      });
    }
  });
}
