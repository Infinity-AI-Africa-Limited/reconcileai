/**
 * The SHOPLINE daily batch, scheduled by the server itself.
 *
 * The batch (`runShoplineDailyBatch`) re-reads the last 24 hours of every active
 * store, and reminds the owner of SHOPLINE GDPR requests still open before their
 * 30-day deadline. Until December 2026 it ran only when the scheduler workflow
 * called it, and GitHub runs schedules on a best-effort basis: it did not run at
 * all on 2026-12-02.
 *
 * It runs daily at 02:20 UTC, on the machinery the server's schedules share
 * (scheduledChain.ts): with Redis, one booked job on the `shopline-daily-batch`
 * queue, so it runs once a day across every instance; without Redis, a timer in
 * the one process. A deploy, or a lost booking restarted by an instance's
 * watchdog, books the next 02:20 and never runs one early. The workflow's own
 * call, at 03:00 UTC, stays as the secondary trigger.
 *
 * Only the deployed production service schedules it (deployedService.ts), and
 * only with the SHOPLINE app's credentials.
 *
 * Two batches at once, the server's and the workflow's, are safe:
 * - each store's sync ingests and reconciles under the store's row lock, and
 *   skips what it already holds (CLAUDE.md §2B.7);
 * - the GDPR reminder goes out at most once per UTC day, whoever asks, except
 *   in the two cases `checkShoplineGdprDeadlinesOncePerDay` names
 *   (gdprReminderOncePerDay.db.test.ts).
 */
import type { EnqueueOptions, JobQueue } from "../../jobQueue";
import {
  defineScheduledChain,
  type ScheduledChainCadence,
  type ScheduledChainPayload,
  type ScheduledChainStartOptions,
  type ScheduleMode,
} from "../../scheduledChain";
import { shoplineScheduleUnavailable } from "./scheduleGate";
import { runShoplineDailyBatch } from "./scheduledSync";

export const SHOPLINE_DAILY_BATCH_QUEUE = "shopline-daily-batch";

/** One key for the whole platform: a batch covers every store. */
export const SHOPLINE_DAILY_BATCH_KEY = "shopline-daily-batch";

/**
 * Daily at 02:20 UTC: before the workflow's 03:00, so the workflow's call is the
 * one that finds the day's reminder already sent; and off the hour, when
 * scheduled work everywhere starts at once.
 */
export const SHOPLINE_DAILY_BATCH_CADENCE: ScheduledChainCadence = {
  kind: "anchored",
  periodMs: 24 * 60 * 60_000,
  offsetMs: (2 * 60 + 20) * 60_000,
};

const chain = defineScheduledChain({
  queue: SHOPLINE_DAILY_BATCH_QUEUE,
  key: SHOPLINE_DAILY_BATCH_KEY,
  jobName: "dailyBatch",
  label: "shopline-daily-batch",
  code: "shopline_daily_batch",
  noun: "daily batch",
  cadence: SHOPLINE_DAILY_BATCH_CADENCE,
  run: () => runShoplineDailyBatch({ trigger: "server" }),
  unavailable: shoplineScheduleUnavailable,
});

/** How a request is enqueued: one slot for the whole platform, coalesced under one key. */
export function shoplineDailyBatchJob(
  reason: ScheduledChainPayload["reason"],
  delayMs: number,
): [name: string, payload: ScheduledChainPayload, options: EnqueueOptions] {
  return chain.job(reason, delayMs);
}

/** The batch's queue, under `name` (a real-Redis test uses its own name and a stand-in run). */
export function createShoplineDailyBatchQueue(
  name: string = SHOPLINE_DAILY_BATCH_QUEUE,
  overrides: { cadence?: ScheduledChainCadence; run?: () => Promise<unknown> } = {},
): Promise<JobQueue<ScheduledChainPayload>> {
  return chain.createQueue(name, overrides);
}

/**
 * Start this instance's part of the schedule, once per process. Answers how the
 * batch is scheduled, or null when it is not, and logs why not. Fire-and-forget.
 */
export function startShoplineDailyBatchSchedule(options: ScheduledChainStartOptions = {}): ScheduleMode | null {
  return chain.start(options);
}

/** Stop this instance's requests and ticks. A batch already running stays tracked until it settles. */
export function stopShoplineDailyBatchSchedule(): void {
  chain.stop();
}

/** Test seam: stop, close the queue, and forget that the schedule started. */
export function __resetShoplineDailyBatchSchedule(): Promise<void> {
  return chain.reset();
}
