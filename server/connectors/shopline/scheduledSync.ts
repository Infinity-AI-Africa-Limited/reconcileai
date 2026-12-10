/**
 * SHOPLINE Scheduled Sync Handlers
 *
 * Three handlers mounted at /api/scheduled/*:
 *   1. shoplineSyncCycle — 15-min polling fallback: catches each store up from
 *      its watermark, walking a long gap forward a day at a time
 *   2. shoplineDailyBatch — daily re-read of the last 24h
 *   3. shoplineWebhookReconciler — webhook subscription health check, every
 *      6 hours
 *
 * All handlers follow the existing syncAuthorized(req) pattern.
 *
 * Each handler's work is a function the server also runs on its own schedule,
 * since December 2026: `runShoplinePoll` every 15 minutes (pollSchedule.ts),
 * `runShoplineDailyBatch` daily at 02:20 UTC (dailyBatchSchedule.ts), and
 * `runShoplineWebhookReconciler` every 6 hours from 01:40 UTC
 * (webhookReconcilerSchedule.ts). The handlers run the same work when the
 * scheduler workflow calls, which is now the secondary trigger, and the way an
 * operator dispatches a run (a catch-up, for the poll).
 *
 * Each is safe to run twice at once, because the server and the workflow can:
 * - the poll and the batch sync each store under its row lock;
 * - the batch's GDPR reminder goes out at most once per UTC day;
 * - the reconciler checks each store under the store's webhook lease, and a
 *   store another check holds is left to it, counted in `storesBusy`.
 *
 * What they answer, and where the detail goes. Their caller is the scheduler
 * workflow (.github/workflows/shopline-sync.yml), and `origin` is a public
 * repository: anyone signed in to GitHub can read its Actions logs for 90 days.
 * Until December 2026 that workflow printed each response whole. So every run
 * published our stores' handles and their order and payment counts. During the
 * October 2026 outage it also published stack frames.
 *
 * So a response holds counts of STORES, and nothing that names or measures one:
 * - no store handle, window, per-store error or stack;
 * - no totals of orders, payments or exceptions either. With one real merchant
 *   among our own test stores, a total IS that merchant's figure;
 * - a failure carries a database error's code, or "internal error"
 *   (`failureBody`).
 *
 * Each answer's fields are listed in scheduledResponses.ts, and the answer is
 * typed against that list, so a field added here without being listed there
 * does not compile.
 *
 * Per-store results go to the server log (Railway), which only the team reads:
 * `logStoreWalk`, `logStoreBatch` and `logStoreWebhooks` say which stores get a
 * line. The workflow also prints only the counts it names, so the two layers
 * each hold on their own.
 */
import type { Request, Response } from "express";
import { eq, and } from "drizzle-orm";
import { getDb } from "../../db";
import { slConnectorStores } from "../../../drizzle/connector_schema";
import { rewindCatchUp, runSyncCycle, SHOPLINE_BACKFILL_DAYS, type SyncReport } from "./syncOrchestrator";
import { listWebhooks, type ShoplineApiOptions, type ShoplineWebhookRegistration } from "./apiClient";
import { getValidToken } from "./tokenStore";
import { replayStalledWebhookEvents } from "./webhookHandler";
import { reportOpenShoplineGdprRequestsOncePerDay } from "./gdprDeadlines";
import type { CatchUpRewind, ScheduledResponse } from "./scheduledResponses";
import { ensureShoplineWebhooks, SHOPLINE_REQUIRED_WEBHOOK_TOPICS } from "./webhookSubscriptions";
import { SHOPLINE_API_VERSION, SHOPLINE_WEBHOOK_PATH } from "../../../shared/shoplineConstants";
import { ENV } from "../../_core/env";
import { loggableError } from "../../dbErrors";
import { stackFrames, errorSummary, isDatabaseError } from "../../errorText";

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * A handler's failure as its response carries it: a database error by its code
 * (`errorSummary`), anything else as "internal error". The handler logs the
 * error and where it was thrown just before sending this.
 *
 * Any other error's message is withheld, not judged safe. These handlers catch
 * each store's failure separately, so what reaches here should come from the
 * database. Nothing makes a future store-level message stay out of this path,
 * though, and the response is not the place to find out.
 */
function failureBody(err: unknown): { error: string; timestamp: string } {
  return {
    error: isDatabaseError(err) ? errorSummary(err) : "internal error",
    timestamp: new Date().toISOString(),
  };
}

/** How many reports skipped rows they could not date: a partial sync that still succeeded. */
function storesWithUndatedRows(reports: SyncReport[]): number {
  return reports.filter((r) => (r.undatedRowsSkipped ?? 0) > 0).length;
}

export interface StoreRow {
  id: number;
  organizationId: number;
  storeHandle: string;
  storeId: string;
  currency: string | null;
  apiVersion: string;
  /** The catch-up watermark: everything up to it has been fetched. NULL = never synced. */
  syncedThroughAt: Date | null;
}

async function getActiveStores(): Promise<StoreRow[]> {
  const db = await getDb();
  if (!db) return [];
  return db
    .select({
      id: slConnectorStores.id,
      organizationId: slConnectorStores.organizationId,
      storeHandle: slConnectorStores.storeHandle,
      storeId: slConnectorStores.storeId,
      currency: slConnectorStores.currency,
      apiVersion: slConnectorStores.apiVersion,
      syncedThroughAt: slConnectorStores.syncedThroughAt,
    })
    .from(slConnectorStores)
    .where(eq(slConnectorStores.status, "active"));
}

/** Re-fetch this much before the watermark, so a record that landed mid-cycle
 *  isn't missed at the seam. Every step of a walk overlaps the last by it too. */
const WATERMARK_OVERLAP_MS = 5 * 60 * 1000;

/**
 * The most ONE catch-up step reads. It bounds the paginated SHOPLINE calls a
 * single sync cycle makes (per-store leaky bucket: burst 40, drain 4 req/s).
 *
 * It does NOT bound how far back the catch-up reaches. Until 2026-10-27 it did:
 * the poll clamped its window to the last 24 hours, and the comment here said
 * "the daily batch covers anything older". The daily batch reads the last 24
 * hours too. So everything older than a day at the end of an outage was never
 * fetched.
 */
export const CATCH_UP_STEP_MS = 24 * 60 * 60 * 1000;

/**
 * A poll takes a store's further steps only while it has run for less than
 * this.
 *
 * Every store's FIRST step always runs. That is all a poll did before, so the
 * budget only decides how much extra catching up fits into one poll.
 *
 * It keeps the response well inside the 100-second limit of the proxy in front
 * of production (CLAUDE.md §12). A poll cut off there still finishes on the
 * server, but its caller is told it failed.
 *
 * A step reads a day and polls run hours apart at worst. So even one step per
 * poll closes a gap faster than the gap grows.
 */
export const CATCH_UP_TIME_BUDGET_MS = 60 * 1000;

/**
 * How far back a catch-up step reconciles, and how much of a step's end it
 * holds back for the step after it. It is the same 24 hours the realtime sync
 * and daily batch give a pair in normal operation.
 *
 * A step fetches only its own window, so an order fetched near a step's end may
 * meet its payment only in the next step. Without this the two never shared a
 * reconciliation (Greptile, #209). The order was raised as unmatched in one
 * step and its payment in the next, and the walk still reported itself caught
 * up.
 *
 * So:
 * - every step reconciles against the day before its own window;
 * - every step but the last raises no exception for an order in its final day,
 *   and the next step judges it with its payment in view.
 */
export const CATCH_UP_RECONCILE_LOOKBACK_MS = CATCH_UP_STEP_MS;

/**
 * How a catch-up step reconciles (see CATCH_UP_RECONCILE_LOOKBACK_MS).
 *
 * Every step, the last included, reaches back a day, because it is the one
 * that judges what the step before it held back. That holds across polls too:
 * a walk cut short leaves the next poll's first step to judge them.
 *
 * Every step but the one ending at now holds its own last day's orders back.
 */
export function stepReconcileOptions(
  window: { from: Date; to: Date },
  now: Date,
): { reconcileFrom: Date; holdOrdersFrom?: Date } {
  const reconcileFrom = new Date(window.from.getTime() - CATCH_UP_RECONCILE_LOOKBACK_MS);
  if (window.to.getTime() >= now.getTime()) return { reconcileFrom };
  return { reconcileFrom, holdOrdersFrom: new Date(window.to.getTime() - CATCH_UP_RECONCILE_LOOKBACK_MS) };
}

/**
 * The next window the poll reads for a store: from its watermark, less the
 * seam overlap, forward by at most one step, ending no later than now. The poll
 * calls it again with the advanced watermark until a step ends at now.
 *
 * A store that has never synced reads the last step's worth; history before
 * install is the install backfill's job (`runHistoricalBackfill`).
 *
 * This replaced a fixed "last 15 minutes", which could not do the poll's one
 * job: a webhook sync lost and a poll one minute late left the record outside
 * every later window.
 */
export function catchUpStep(syncedThroughAt: Date | null, now: Date): { from: Date; to: Date } {
  if (!syncedThroughAt) return { from: new Date(now.getTime() - CATCH_UP_STEP_MS), to: now };
  // A watermark ahead of this clock (another instance's skew) reads as current.
  const start = Math.min(syncedThroughAt.getTime(), now.getTime()) - WATERMARK_OVERLAP_MS;
  return { from: new Date(start), to: new Date(Math.min(start + CATCH_UP_STEP_MS, now.getTime())) };
}

export interface StoreCatchUp {
  /** The whole walk as one report: first step's start to last step's end, counts summed. */
  report: SyncReport;
  steps: number;
  /** The walk reached now. False when a step failed or the poll's budget ran out. */
  caughtUp: boolean;
}

/**
 * Walk one store forward from its watermark to `now`, a step at a time.
 *
 * Each step is a full sync cycle, and its outcome (including the advanced
 * watermark) is written to the store row by `runSyncCycle` before the next step
 * starts. So a walk cut short by a failure or by the budget resumes on the next
 * poll from the last step that succeeded.
 *
 * Consecutive steps overlap by the seam, exactly as consecutive polls always
 * have. A pair split across a step boundary is therefore treated no differently
 * from one split across two polls.
 *
 * Two walks of one store may run at once: the server's poll beside a
 * workflow-triggered one, or on two instances. Each step's ingest and
 * reconciliation take the store's row lock, and the watermark only moves
 * forward, so the second walk records nothing twice (pollOverlap.db.test.ts).
 */
export async function catchUpStore(store: StoreRow, now: Date, pollStartedAt: number): Promise<StoreCatchUp> {
  let watermark = store.syncedThroughAt;
  const steps: SyncReport[] = [];
  for (;;) {
    const window = catchUpStep(watermark, now);
    const stepStartedAt = Date.now();
    let step: SyncReport;
    try {
      step = await runSyncCycle({
        organizationId: store.organizationId,
        slStoreId: store.id,
        from: window.from,
        to: window.to,
        triggeredBy: 0, // system
        ...stepReconcileOptions(window, now),
      });
    } catch (err) {
      step = {
        success: false,
        organizationId: store.organizationId,
        storeHandle: store.storeHandle,
        window,
        ordersIngested: 0,
        paymentsIngested: 0,
        payoutsIngested: 0,
        totalPersisted: 0,
        matchedCount: 0,
        exceptionCount: 0,
        // This step's own time: the walk's total is the sum of its steps.
        durationMs: Date.now() - stepStartedAt,
        error: errorSummary(err),
      };
    }
    steps.push(step);
    if (!step.success) break;
    watermark = window.to;
    if (window.to.getTime() >= now.getTime()) break;
    if (Date.now() - pollStartedAt >= CATCH_UP_TIME_BUDGET_MS) break;
  }

  const last = steps[steps.length - 1];
  const sum = (pick: (r: SyncReport) => number) => steps.reduce((total, r) => total + pick(r), 0);
  const degradedLegs = [...new Set(steps.flatMap((r) => r.degradedLegs ?? []))];
  return {
    report: {
      success: last.success,
      organizationId: store.organizationId,
      storeHandle: store.storeHandle,
      window: { from: steps[0].window.from, to: last.window.to },
      ordersIngested: sum((r) => r.ordersIngested),
      paymentsIngested: sum((r) => r.paymentsIngested),
      payoutsIngested: sum((r) => r.payoutsIngested),
      totalPersisted: sum((r) => r.totalPersisted),
      matchedCount: sum((r) => r.matchedCount),
      exceptionCount: sum((r) => r.exceptionCount),
      durationMs: sum((r) => r.durationMs),
      undatedRowsSkipped: sum((r) => r.undatedRowsSkipped ?? 0),
      ...(degradedLegs.length > 0 ? { degradedLegs } : {}),
      ...(last.error ? { error: last.error } : {}),
    },
    steps: steps.length,
    caughtUp: last.success && last.window.to.getTime() >= now.getTime(),
  };
}

/**
 * One store's walk, in the server log (the response holds counts only).
 *
 * A walk gets a line when it failed, read more than one step, did not reach
 * now, or skipped rows it could not date. A routine walk gets one only when
 * `everyStore` is set: an operator's catch-up run, after which every store's
 * `steps` and `caughtUp` are wanted (CLAUDE.md §2B.7).
 */
function logStoreWalk(walk: StoreCatchUp, everyStore: boolean): void {
  const r = walk.report;
  const window = `${r.window.from.toISOString()}..${r.window.to.toISOString()}`;
  if (!r.success) {
    console.error(
      `[shoplineSyncCycle] store=${r.storeHandle} FAILED after ${walk.steps} step(s) ${window}: ${r.error ?? "unknown error"}`,
    );
    return;
  }
  const undatedSkipped = r.undatedRowsSkipped ?? 0;
  const routine = walk.steps === 1 && walk.caughtUp && undatedSkipped === 0;
  if (routine && !everyStore) return;
  const line =
    `[shoplineSyncCycle] store=${r.storeHandle} read ${walk.steps} step(s) ${window} caughtUp=${walk.caughtUp} ` +
    `orders=${r.ordersIngested} payments=${r.paymentsIngested} payouts=${r.payoutsIngested} ` +
    `matched=${r.matchedCount} exceptions=${r.exceptionCount} undatedSkipped=${undatedSkipped}` +
    (r.degradedLegs?.length ? ` degraded=${r.degradedLegs.join(",")}` : "") +
    ` durationMs=${r.durationMs}`;
  // Rows dropped for an unreadable date leave the period looking complete while
  // money is missing from it, so they are a warning, not routine.
  if (undatedSkipped > 0) console.warn(line);
  else console.info(line);
}

// ─── 1. Incremental Sync (15-min polling fallback) ───────────────────────────

/** `YYYY-MM-DDTHH:MM[:SS[.mmm]]Z` — UTC only, so no offset can be misread. */
const CATCH_UP_FROM_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?Z$/;

/**
 * Read an operator's `catchUpFrom` instruction: re-read every active store
 * from this instant (see `rewindCatchUp`).
 *
 * It is refused, never clamped, when it is malformed, in the future, or further
 * back than the install backfill reaches (`SHOPLINE_BACKFILL_DAYS`). Clamping
 * would re-read a different period than the one the operator asked for, and
 * report it as done.
 */
export function parseCatchUpFrom(
  raw: unknown,
  now: Date,
): { ok: true; value: Date | null } | { ok: false; error: string } {
  if (raw === undefined || raw === "") return { ok: true, value: null };
  const fields = typeof raw === "string" ? CATCH_UP_FROM_PATTERN.exec(raw) : null;
  if (!fields) {
    return { ok: false, error: "catchUpFrom must be a UTC timestamp such as 2026-10-26T02:00:00Z" };
  }
  // `new Date` does not refuse an impossible date; it rolls it over. 2026-09-31
  // becomes 1 October and 24:00 becomes the next day, so the operator would be
  // told it worked for a date they never asked for. Every field must survive the
  // round trip.
  const value = new Date(raw as string);
  const [, year, month, day, hour, minute, second] = fields.map(Number);
  const real =
    !Number.isNaN(value.getTime()) &&
    value.getUTCFullYear() === year &&
    value.getUTCMonth() + 1 === month &&
    value.getUTCDate() === day &&
    value.getUTCHours() === hour &&
    value.getUTCMinutes() === minute &&
    (fields[6] === undefined || value.getUTCSeconds() === second);
  if (!real) return { ok: false, error: "catchUpFrom is not a real date" };
  if (value.getTime() >= now.getTime()) return { ok: false, error: "catchUpFrom must be in the past" };
  const earliest = now.getTime() - SHOPLINE_BACKFILL_DAYS * 24 * 60 * 60 * 1000;
  if (value.getTime() < earliest) {
    return { ok: false, error: `catchUpFrom must be within the last ${SHOPLINE_BACKFILL_DAYS} days` };
  }
  return { ok: true, value };
}

/**
 * Who started a scheduled run: the server's own schedule (pollSchedule.ts,
 * dailyBatchSchedule.ts, webhookReconcilerSchedule.ts), or the scheduler
 * workflow calling /api/scheduled/*. Each run's summary line in the server log
 * names it.
 */
export type ShoplineScheduledTrigger = "server" | "workflow";

/** What one poll did, in counts of stores only (see the header). */
export interface ShoplinePollResult {
  /** There was no active store, so nothing was walked. */
  noActiveStores: boolean;
  storesProcessed: number;
  successCount: number;
  failCount: number;
  /** Stores whose walk reached now. One still behind resumes on the next poll. */
  caughtUpCount: number;
  /** Stores whose sync skipped rows it could not date: a success, but partial. */
  storesWithUndatedRows: number;
  catchUpRewind: CatchUpRewind | null;
  durationMs: number;
}

/**
 * One poll: replay stalled webhook deliveries, apply an operator's catch-up
 * instruction if there is one, then walk every active store from its watermark
 * to now.
 *
 * A store's failure is counted, never thrown. It throws only when the poll as a
 * whole cannot run (the database is unavailable, or a catch-up instruction
 * could not be applied).
 */
export async function runShoplinePoll(options: {
  trigger: ShoplineScheduledTrigger;
  /** An operator's instruction to re-read every active store from this instant (`rewindCatchUp`). */
  catchUpFrom?: Date | null;
}): Promise<ShoplinePollResult> {
  const startedAt = Date.now();
  // Drain any webhook the receiver admitted but never finished, BEFORE the
  // polling pass. The receiver stores a delivery then acknowledges, so a
  // process restart between the two leaves the row `pending` and a throw
  // leaves it `failed` — and SHOPLINE will not redeliver after a 2xx, so this
  // is the only thing that comes back for them.
  //
  // Deliberately inside the poll rather than on its own schedule: a recovery
  // path gated on someone remembering to configure a cron is a recovery path
  // that is not there.
  //
  // Its counts are logged, not returned: they count one store's deliveries
  // as readily as many (see the header).
  const replayDb = await getDb();
  if (replayDb) {
    try {
      const replay = await replayStalledWebhookEvents(replayDb);
      if (replay.examined > 0) {
        console.log(
          `[shoplineSyncCycle] webhook replay: examined=${replay.examined} processed=${replay.processed} failed=${replay.failed} dlq=${replay.movedToDlq}`,
        );
      }
    } catch (err) {
      // Recovery failing must not take the polling pass down with it.
      console.error("[shoplineSyncCycle] webhook replay failed:", loggableError(err));
    }
  }

  // An operator pointing the poll back at an earlier instant. This is the
  // recovery for a gap that older code wrote past (rewindCatchUp). Done here,
  // before the stores are read, so this very poll starts walking from there.
  let rewind: CatchUpRewind | null = null;
  if (options.catchUpFrom) {
    const db = await getDb();
    if (!db) throw new Error("Database unavailable — catchUpFrom was not applied");
    const storesRewound = await rewindCatchUp(db, options.catchUpFrom);
    rewind = { to: options.catchUpFrom.toISOString(), storesRewound };
    console.warn(
      `[shoplineSyncCycle] catch-up rewound to ${rewind.to} for ${storesRewound} store(s) on an operator's instruction`,
    );
  }

  const stores = await getActiveStores();
  const now = new Date();
  const walks: StoreCatchUp[] = [];
  for (const store of stores) {
    // Each store catches up from its own watermark.
    walks.push(await catchUpStore(store, now, startedAt));
  }
  const reports = walks.map((w) => w.report);

  const successCount = reports.filter((r) => r.success).length;
  const failCount = reports.filter((r) => !r.success).length;
  const caughtUpCount = walks.filter((w) => w.caughtUp).length;
  const undatedStores = storesWithUndatedRows(reports);

  // Per store, here and nowhere else (see the header). An operator's catch-up
  // run logs every store.
  for (const walk of walks) logStoreWalk(walk, rewind !== null);
  // One line per poll, whoever started it, so a poll that has stopped running
  // shows as a gap in these lines.
  console.log(
    `[shoplineSyncCycle] trigger=${options.trigger} ${successCount}/${stores.length} store(s) OK, ${caughtUpCount} caught up, ` +
      `${failCount} failed, ${undatedStores} skipped undated rows, ${Date.now() - startedAt}ms`,
  );

  return {
    noActiveStores: stores.length === 0,
    storesProcessed: stores.length,
    successCount,
    failCount,
    caughtUpCount,
    storesWithUndatedRows: undatedStores,
    catchUpRewind: rewind,
    durationMs: Date.now() - startedAt,
  };
}

export async function handleShoplineSyncCycle(req: Request, res: Response): Promise<void> {
  // Refused before anything runs, so a typo is an error the operator sees rather
  // than a poll that quietly did something else.
  const catchUpFrom = parseCatchUpFrom(req.query?.catchUpFrom, new Date());
  if (!catchUpFrom.ok) {
    res.status(400).json({ error: catchUpFrom.error });
    return;
  }
  try {
    const poll = await runShoplinePoll({ trigger: "workflow", catchUpFrom: catchUpFrom.value });
    if (poll.noActiveStores) {
      res.json({ ok: true, skipped: "no_active_stores", catchUpRewind: poll.catchUpRewind, durationMs: poll.durationMs });
      return;
    }
    const answer: ScheduledResponse<"shoplineSyncCycle"> = {
      ok: true,
      storesProcessed: poll.storesProcessed,
      successCount: poll.successCount,
      failCount: poll.failCount,
      // A store still behind after a successful walk resumes on the next poll.
      caughtUpCount: poll.caughtUpCount,
      // A sync that skipped rows it could not date succeeds, but is partial.
      // Which stores, and how many rows, is in the log.
      storesWithUndatedRows: poll.storesWithUndatedRows,
      catchUpRewind: poll.catchUpRewind,
      durationMs: poll.durationMs,
    };
    res.json(answer);
  } catch (err) {
    console.error("[shoplineSyncCycle] fatal error:", { ...loggableError(err), frames: stackFrames(err) });
    res.status(500).json(failureBody(err));
  }
}

// ─── 2. Daily Batch Sync (full 24h window) ──────────────────────────────────

/** What one daily batch did, in counts of stores only (see the header). */
export interface ShoplineDailyBatchResult {
  /** There was no active store, so nothing was re-read. */
  noActiveStores: boolean;
  storesProcessed: number;
  successCount: number;
  failCount: number;
  /** Stores whose sync skipped rows it could not date: a success, but partial. */
  storesWithUndatedRows: number;
  durationMs: number;
}

/**
 * Re-read the last 24 hours for every store. This picks up records SHOPLINE
 * changed after the poll first read them.
 *
 * It is NOT the catch-up for an outage. It reads the same day the poll does,
 * and nothing older. Behind a gap it also leaves the watermark where it is
 * (`recordSyncOutcome`), so it can no longer hide the gap from the poll that
 * walks it.
 *
 * Two batches at once are safe, which is why the server and the workflow can
 * both run it:
 * - each store's sync ingests and reconciles under the store's row lock, as the
 *   poll's steps do (pollOverlap.db.test.ts);
 * - the GDPR reminder it sends goes out at most once per UTC day, whoever sends
 *   it (gdprDeadlines.ts).
 *
 * A store's failure is counted, never thrown. It throws only when the stores
 * cannot be read.
 */
export async function runShoplineDailyBatch(options: { trigger: ShoplineScheduledTrigger }): Promise<ShoplineDailyBatchResult> {
  const startedAt = Date.now();
  // Open GDPR requests are re-reported every day until they are met. First, and
  // whatever the stores' state: a shop/redact arrives after its store is
  // uninstalled, so a batch with no active store is exactly when one is open.
  // Background work: logged and emailed, never put in a response, which holds
  // store counts only (see the header).
  reportOpenShoplineGdprRequestsOncePerDay();

  const stores = await getActiveStores();
  const reports: SyncReport[] = [];
  const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const now = new Date();

  for (const store of stores) {
    try {
      const report = await runSyncCycle({
        organizationId: store.organizationId,
        slStoreId: store.id,
        from: twentyFourHoursAgo,
        to: now,
        triggeredBy: 0,
      });
      // runSyncCycle records the outcome on the store row itself.
      reports.push(report);
    } catch (err) {
      reports.push({
        success: false,
        organizationId: store.organizationId,
        storeHandle: store.storeHandle,
        window: { from: twentyFourHoursAgo, to: now },
        ordersIngested: 0,
        paymentsIngested: 0,
        payoutsIngested: 0,
        totalPersisted: 0,
        matchedCount: 0,
        exceptionCount: 0,
        durationMs: Date.now() - startedAt,
        error: errorSummary(err),
      });
    }
  }

  const successCount = reports.filter((r) => r.success).length;
  const failCount = reports.filter((r) => !r.success).length;
  const totalReconciled = reports.reduce((sum, r) => sum + r.matchedCount, 0);
  const totalExceptions = reports.reduce((sum, r) => sum + r.exceptionCount, 0);

  // Per store, here and nowhere else (see the header). Until December 2026 a
  // store's failure was reported only in the response, so nothing in the
  // server log said which store failed or why.
  for (const report of reports) logStoreBatch(report);
  // One line per batch, whoever started it, so a batch that has stopped
  // running shows as a gap in these lines.
  console.log(
    `[shoplineDailyBatch] trigger=${options.trigger} ${successCount}/${stores.length} store(s) OK, ` +
      `${totalReconciled} matched, ${totalExceptions} exceptions, ${Date.now() - startedAt}ms`,
  );

  return {
    noActiveStores: stores.length === 0,
    storesProcessed: stores.length,
    successCount,
    failCount,
    storesWithUndatedRows: storesWithUndatedRows(reports),
    durationMs: Date.now() - startedAt,
  };
}

export async function handleShoplineDailyBatch(_req: Request, res: Response): Promise<void> {
  try {
    const batch = await runShoplineDailyBatch({ trigger: "workflow" });
    if (batch.noActiveStores) {
      res.json({ ok: true, skipped: "no_active_stores", durationMs: batch.durationMs });
      return;
    }
    const answer: ScheduledResponse<"shoplineDailyBatch"> = {
      ok: true,
      storesProcessed: batch.storesProcessed,
      successCount: batch.successCount,
      failCount: batch.failCount,
      storesWithUndatedRows: batch.storesWithUndatedRows,
      durationMs: batch.durationMs,
    };
    res.json(answer);
  } catch (err) {
    console.error("[shoplineDailyBatch] fatal error:", { ...loggableError(err), frames: stackFrames(err) });
    res.status(500).json(failureBody(err));
  }
}

/** One store's daily re-read, in the server log when it failed or skipped rows. */
function logStoreBatch(r: SyncReport): void {
  if (!r.success) {
    console.error(`[shoplineDailyBatch] store=${r.storeHandle} FAILED: ${r.error ?? "unknown error"}`);
  } else if ((r.undatedRowsSkipped ?? 0) > 0) {
    console.warn(`[shoplineDailyBatch] store=${r.storeHandle} skipped ${r.undatedRowsSkipped} undated row(s)`);
  }
}

// ─── 3. Webhook Subscription Reconciler ─────────────────────────────────────

interface WebhookReconcileResult {
  storeHandle: string;
  /**
   * Another check of this store held its lease (webhookSubscriptions.ts), so
   * this run left the store to it. Not an error: that check lists and
   * registers in this one's place.
   */
  busy: boolean;
  existingCount: number;
  /**
   * Each subscription `/webhooks.json` listed: its topic, and the API version
   * its events are sent in (null when SHOPLINE gave none), sorted by topic.
   *
   * The connector registers at SHOPLINE_API_VERSION, so a subscription at any
   * other version was created somewhere else: an older connector, or the
   * Partner Portal's legacy configuration. Two subscriptions to one topic
   * deliver each event twice. Subscriptions that exist only in that legacy
   * page may not be listed here at all.
   *
   * Logged per store (`logStoreWebhooks`), never returned: the response
   * counts stores and subscriptions only (see the header).
   */
  subscriptions: Array<{ topic: string; apiVersion: string | null }>;
  /**
   * Each listed subscription whose address is not this app's webhook receiver
   * (`APP_URL` + SHOPLINE_WEBHOOK_PATH): its topic, and where it points
   * (`addressUnlessReceiver`), or `(no-address)` / `(not-a-url)` when SHOPLINE
   * listed none or something unreadable. Its events may not reach this app.
   * Null when APP_URL is not set or is not a URL, so there was nothing to
   * compare with.
   *
   * A topic counts as present whatever its address, so such a subscription
   * also stops this check registering that topic here. It is reported, not
   * repaired: a second subscription to the topic is the parallel set the
   * development-store rehearsal must rule out first (CLAUDE.md §2B.14).
   *
   * Logged per store (`elsewhere=`), never returned: the response holds only
   * the count.
   */
  elsewhere: Array<{ topic: string; address: string }> | null;
  /** How many listed subscriptions use each API version; `none` when SHOPLINE gave none. */
  apiVersions: Record<string, number>;
  missingTopics: string[];
  registeredCount: number;
  errors: string[];
}

/** What one reconciler run did, in counts of stores and subscriptions only (see the header). */
export interface ShoplineWebhookReconcilerResult {
  /** There was no active store, so nothing was checked. */
  noActiveStores: boolean;
  storesChecked: number;
  /** Stores another check held at the time, so this run left them to it. */
  storesBusy: number;
  storesWithErrors: number;
  totalMissing: number;
  totalRegistered: number;
  totalErrors: number;
  subscriptionsListed: number;
  /** Listed at a version other than SHOPLINE_API_VERSION, so created somewhere else. */
  subscriptionsNotPinned: number;
  /**
   * Listed at an address other than this app's webhook receiver, or with none.
   * Null when APP_URL is not set or is not a URL, so there was nothing to
   * compare with.
   */
  subscriptionsElsewhere: number | null;
  durationMs: number;
}

/**
 * Check every active store's webhook subscriptions, and register each required
 * topic missing from them (webhookSubscriptions.ts).
 *
 * Two runs at once are safe, which is why the server and the workflow can both
 * run it: each store is checked under that store's lease, so a second run
 * leaves a store another is checking (`storesBusy`) instead of registering its
 * missing topics a second time (webhookSubscriptionLease.db.test.ts).
 *
 * `callbackBase` is the app's public origin, `APP_URL`, from server
 * configuration only; the subscriptions deliver to
 * `<callbackBase>/api/webhooks/shopline` (SHOPLINE_WEBHOOK_PATH). Without one
 * nothing is registered: every store is listed, and each missing topic is
 * reported as an error.
 *
 * Each store's listed subscriptions are compared with that address, and any
 * listed elsewhere are reported (`elsewhere`). Nothing else reveals one: a
 * topic counts as present whatever its address.
 *
 * A store's failure is counted, never thrown. It throws only when the database
 * is unavailable or the stores cannot be read.
 */
export async function runShoplineWebhookReconciler(options: {
  trigger: ShoplineScheduledTrigger;
  callbackBase: string;
}): Promise<ShoplineWebhookReconcilerResult> {
  const startedAt = Date.now();
  const db = await getDb();
  if (!db) throw new Error("Database unavailable");

  const stores = await getActiveStores();
  const webhookCallbackUrl = `${options.callbackBase}${SHOPLINE_WEBHOOK_PATH}`;
  // What a subscription must deliver to, to count as this app's own. Null
  // when APP_URL is not set or is not a URL: nothing to compare with.
  const receiver = options.callbackBase ? parsedUrl(webhookCallbackUrl) : null;
  const results: WebhookReconcileResult[] = [];

  for (const store of stores) {
    const result: WebhookReconcileResult = {
      storeHandle: store.storeHandle,
      busy: false,
      existingCount: 0,
      subscriptions: [],
      elsewhere: null,
      apiVersions: {},
      missingTopics: [],
      registeredCount: 0,
      errors: [],
    };

    try {
      // Get a valid token for this store
      const accessToken = await getValidToken(
        db,
        store.id,
        store.organizationId,
        store.storeHandle,
      );
      if (!accessToken) {
        result.errors.push("No valid token — cannot check webhooks");
        results.push(result);
        continue;
      }
      const api: ShoplineApiOptions = { storeHandle: store.storeHandle, accessToken };

      if (!options.callbackBase) {
        // No address to register at. List only, so the inventory is still logged.
        const existing = await listWebhooks(api);
        recordListed(result, existing, receiver);
        result.missingTopics = SHOPLINE_REQUIRED_WEBHOOK_TOPICS.filter((t) => !existing.some((w) => w.topic === t));
        if (result.missingTopics.length > 0) {
          result.errors.push("APP_URL is not configured, so no missing topic was registered");
        }
      } else {
        const check = await ensureShoplineWebhooks(db, {
          slStoreId: store.id,
          api,
          callbackUrl: webhookCallbackUrl,
        });
        if (check.status === "busy") {
          result.busy = true;
        } else {
          recordListed(result, check.existing, receiver);
          result.missingTopics = check.missing;
          result.registeredCount = check.registered.length;
          result.errors.push(...check.errors);
        }
      }
    } catch (err) {
      result.errors.push(errorSummary(err));
    }

    results.push(result);
  }

  const totalMissing = results.reduce((sum, r) => sum + r.missingTopics.length, 0);
  const totalRegistered = results.reduce((sum, r) => sum + r.registeredCount, 0);
  const totalErrors = results.reduce((sum, r) => sum + r.errors.length, 0);
  const storesBusy = results.filter((r) => r.busy).length;
  const subscriptionsListed = results.reduce((sum, r) => sum + r.subscriptions.length, 0);
  const subscriptionsNotPinned = results.reduce(
    (sum, r) => sum + r.subscriptions.filter((s) => s.apiVersion !== SHOPLINE_API_VERSION).length,
    0,
  );
  const subscriptionsElsewhere = receiver
    ? results.reduce((sum, r) => sum + (r.elsewhere?.length ?? 0), 0)
    : null;

  // Every store, every run: the inventory the development-store rehearsal
  // reads (CLAUDE.md §2B.14) lives here and nowhere else (see the header).
  for (const result of results) logStoreWebhooks(result);
  // One line per run, whoever started it, so a run that has stopped happening
  // shows as a gap in these lines.
  console.log(
    `[shoplineWebhookReconciler] trigger=${options.trigger} ${stores.length} store(s) checked, ${storesBusy} left to another check, ` +
      `${totalMissing} topic(s) missing, ${totalRegistered} registered, ${totalErrors} error(s), ${Date.now() - startedAt}ms`,
  );

  return {
    noActiveStores: stores.length === 0,
    storesChecked: stores.length,
    storesBusy,
    storesWithErrors: results.filter((r) => r.errors.length > 0).length,
    totalMissing,
    totalRegistered,
    totalErrors,
    subscriptionsListed,
    subscriptionsNotPinned,
    subscriptionsElsewhere,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Record what `/webhooks.json` listed for a store: each subscription's topic
 * and version, and which of them are listed at an address other than
 * `receiver` (null when there is no receiver to compare with).
 */
function recordListed(
  result: WebhookReconcileResult,
  existing: ShoplineWebhookRegistration[],
  receiver: URL | null,
): void {
  result.existingCount = existing.length;
  result.subscriptions = existing
    .map((w) => ({ topic: w.topic, apiVersion: w.api_version || null }))
    .sort((a, b) => a.topic.localeCompare(b.topic) || (a.apiVersion ?? "").localeCompare(b.apiVersion ?? ""));
  for (const { apiVersion } of result.subscriptions) {
    const version = apiVersion ?? "none";
    result.apiVersions[version] = (result.apiVersions[version] ?? 0) + 1;
  }
  result.elsewhere = receiver
    ? existing
        .flatMap((w) => {
          const address = addressUnlessReceiver(w.address, receiver);
          return address === null ? [] : [{ topic: w.topic, address }];
        })
        .sort((a, b) => a.topic.localeCompare(b.topic) || a.address.localeCompare(b.address))
    : null;
}

/** `value` as a URL, or null when it is not one. */
function parsedUrl(value: string | undefined): URL | null {
  try {
    return new URL(value ?? "");
  } catch {
    return null;
  }
}

/**
 * Where a subscription points, or null when that is `receiver`. Host case, a
 * default port and a trailing slash make no difference.
 *
 * What is kept is what can be logged. On this app's own origin, the origin and
 * path: the path is what is wrong, and it is ours. On any other origin, the
 * origin alone, since another service's path can itself be the credential (a
 * catch-hook URL). The query string and any user and password are never kept.
 */
function addressUnlessReceiver(address: string | undefined, receiver: URL): string | null {
  if (!address) return "(no-address)";
  const url = parsedUrl(address);
  if (!url) return "(not-a-url)";
  if (url.origin !== receiver.origin) return url.origin;
  const path = (pathname: string) => pathname.replace(/\/+$/, "");
  return path(url.pathname) === path(receiver.pathname) ? null : `${url.origin}${url.pathname}`;
}

export async function handleShoplineWebhookReconciler(
  req: Request,
  res: Response,
): Promise<void> {
  try {
    const run = await runShoplineWebhookReconciler({
      trigger: "workflow",
      // From server configuration only, never from the request: until
      // December 2026 a request's Origin header stood in when APP_URL was not
      // set, so the caller chose where the store's webhooks would deliver.
      callbackBase: ENV.appUrl,
    });
    if (run.noActiveStores) {
      res.json({ ok: true, skipped: "no_active_stores", durationMs: run.durationMs });
      return;
    }
    const answer: ScheduledResponse<"shoplineWebhookReconciler"> = {
      ok: true,
      storesChecked: run.storesChecked,
      storesBusy: run.storesBusy,
      storesWithErrors: run.storesWithErrors,
      totalMissing: run.totalMissing,
      totalRegistered: run.totalRegistered,
      totalErrors: run.totalErrors,
      subscriptionsListed: run.subscriptionsListed,
      // Listed at a version other than SHOPLINE_API_VERSION, so created
      // somewhere else. Which store and topic is in the log.
      subscriptionsNotPinned: run.subscriptionsNotPinned,
      // Listed at an address other than this app's webhook receiver, or with
      // none; null without APP_URL. Which store, topic and address is in the log.
      subscriptionsElsewhere: run.subscriptionsElsewhere,
      durationMs: run.durationMs,
    };
    res.json(answer);
  } catch (err) {
    console.error("[shoplineWebhookReconciler] fatal error:", { ...loggableError(err), frames: stackFrames(err) });
    res.status(500).json(failureBody(err));
  }
}

/**
 * One store's subscriptions, in the server log: every topic SHOPLINE listed
 * with its API version, any listed at an address other than this app's
 * webhook receiver, what was missing and re-registered, and any error.
 */
function logStoreWebhooks(r: WebhookReconcileResult): void {
  if (r.busy) {
    // The holder is checking the store now, or had a registration with no
    // definite answer and is letting the lease lapse (webhookSubscriptions.ts).
    console.info(
      `[shoplineWebhookReconciler] store=${r.storeHandle} left to another check of this store, which holds its webhook lease ` +
        "(running now, or left to lapse after an unanswered registration)",
    );
    return;
  }
  const versions = Object.entries(r.apiVersions).map(([version, n]) => `${version}:${n}`).join(",");
  const listed = r.subscriptions.map((s) => `${s.topic}@${s.apiVersion ?? "none"}`).join(",");
  // "unchecked": there was no receiver to compare with (APP_URL is not set or
  // is not a URL), or the store's subscriptions could not be listed.
  const elsewhere = r.elsewhere
    ? r.elsewhere.map((s) => `${s.topic}→${s.address}`).join(",") || "none"
    : "unchecked";
  const line =
    `[shoplineWebhookReconciler] store=${r.storeHandle} listed=${r.existingCount} versions=${versions || "none"} ` +
    `missing=${r.missingTopics.join(",") || "none"} registered=${r.registeredCount} subscriptions=${listed || "none"} ` +
    `elsewhere=${elsewhere}` +
    (r.errors.length > 0 ? ` errors=${r.errors.join(" | ")}` : "");
  // A subscription listed elsewhere is a warning even without an error: its
  // events may not be reaching this app.
  if (r.errors.length > 0 || (r.elsewhere?.length ?? 0) > 0) console.warn(line);
  else console.info(line);
}
