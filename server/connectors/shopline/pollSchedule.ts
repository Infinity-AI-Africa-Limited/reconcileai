/**
 * The SHOPLINE safety-net poll, scheduled by the server itself.
 *
 * The poll (`runShoplinePoll`) catches every store up from its watermark and
 * replays webhook deliveries that were stored but never processed. It is the
 * backstop for webhooks, which SHOPLINE does not guarantee. Until December 2026
 * it ran only when the scheduler workflow called it, and GitHub runs schedules
 * on a best-effort basis: from 2026-11-20 to 2026-12-04 the poll ran one to four
 * times a day against 96 scheduled, and once a day on 2–4 December. A missed
 * webhook could wait most of a day.
 *
 * It runs every SHOPLINE_POLL_INTERVAL_MS, counted from the end of one poll to
 * the start of the next, on the machinery the server's schedules share
 * (scheduledChain.ts): with Redis, one booked job on the `shopline-poll` queue,
 * so it runs once per interval across every instance; without Redis, a timer in
 * the one process. Every instance requests a poll a minute or two after it
 * boots and every SHOPLINE_POLL_WATCHDOG_MS after that; while a poll is booked
 * these requests move nothing, and if the chain was lost they start it again.
 *
 * Only the deployed production service schedules it (deployedService.ts), and
 * only with the SHOPLINE app's credentials: without them no store can have
 * installed, and every sync would fail refreshing its token.
 *
 * Nothing here has to be exact, because two polls at once are safe. Each store
 * step takes the store's row lock to ingest and to reconcile, and the watermark
 * only moves forward (pollOverlap.db.test.ts). So an extra poll, from the
 * workflow, a stalled run re-run, or an instance with its own timer, costs API
 * calls and records nothing twice.
 */
import type { EnqueueOptions, JobQueue } from "../../jobQueue";
import {
  defineScheduledChain,
  SCHEDULED_CHAIN_WATCHDOG_MS,
  type ScheduledChainPayload,
  type ScheduleMode,
} from "../../scheduledChain";
import { shoplineScheduleUnavailable } from "./scheduleGate";
import { runShoplinePoll } from "./scheduledSync";

export const SHOPLINE_POLL_QUEUE = "shopline-poll";

/** From the end of one poll to the start of the next. */
export const SHOPLINE_POLL_INTERVAL_MS = 15 * 60_000;

/**
 * How often each instance requests a poll, so a lost booking is replaced
 * within this plus the request's own delay.
 */
export const SHOPLINE_POLL_WATCHDOG_MS = SCHEDULED_CHAIN_WATCHDOG_MS;

/** One key for the whole platform: a poll walks every store. */
export const SHOPLINE_POLL_KEY = "shopline-poll";

export type ShoplinePollPayload = ScheduledChainPayload;

const chain = defineScheduledChain({
  queue: SHOPLINE_POLL_QUEUE,
  key: SHOPLINE_POLL_KEY,
  jobName: "poll",
  label: "shopline-poll",
  code: "shopline_poll",
  noun: "poll",
  cadence: { kind: "interval", intervalMs: SHOPLINE_POLL_INTERVAL_MS },
  run: () => runShoplinePoll({ trigger: "server" }),
  unavailable: shoplineScheduleUnavailable,
});

/** How a request is enqueued: one window for the whole platform, coalesced under one key. */
export function shoplinePollJob(
  reason: ShoplinePollPayload["reason"],
  delayMs: number,
): [name: string, payload: ShoplinePollPayload, options: EnqueueOptions] {
  return chain.job(reason, delayMs);
}

/**
 * The poll queue, under `name`. Production uses the one module-level queue;
 * the real-Redis test builds its own under a name no running app uses, with a
 * short interval and a stand-in poll.
 *
 * Durable only: without Redis the poll runs on a timer instead.
 */
export function createShoplinePollQueue(
  name: string = SHOPLINE_POLL_QUEUE,
  options: { intervalMs?: number; poll?: () => Promise<unknown> } = {},
): Promise<JobQueue<ShoplinePollPayload>> {
  return chain.createQueue(name, {
    cadence: options.intervalMs !== undefined ? { kind: "interval", intervalMs: options.intervalMs } : undefined,
    run: options.poll,
  });
}

export interface ShoplinePollScheduleOptions {
  /** Where this process runs: the real environment by default. */
  env?: NodeJS.ProcessEnv;
  /** Without Redis: wait before the first poll (default: a jittered minute or two). */
  firstDelayMs?: number;
  /** Between two polls. */
  intervalMs?: number;
  /** With Redis: how often this instance requests a poll. */
  watchdogMs?: number;
  /** With Redis: the delay of this instance's requests (default: a jittered minute or two). */
  requestDelayMs?: () => number;
  /** Without Redis: the poll itself. */
  poll?: () => Promise<unknown>;
}

/**
 * Start this instance's part of the schedule, once per process. Answers how the
 * poll is scheduled, or null when it is not, and logs why not.
 *
 * Fire-and-forget: it awaits no Redis connection, and nothing may hold up
 * `server.listen` on Redis (CLAUDE.md §10).
 */
export function startShoplinePollSchedule(options: ShoplinePollScheduleOptions = {}): ScheduleMode | null {
  return chain.start({
    env: options.env,
    cadence: options.intervalMs !== undefined ? { kind: "interval", intervalMs: options.intervalMs } : undefined,
    firstDelayMs: options.firstDelayMs,
    watchdogMs: options.watchdogMs,
    requestDelayMs: options.requestDelayMs,
    run: options.poll,
  });
}

/**
 * Stop this instance's requests and ticks. A poll already running stays tracked
 * until it settles; a booking in Redis stays for whichever instance is next.
 */
export function stopShoplinePollSchedule(): void {
  chain.stop();
}

/** Test seam: stop, close the queue, and forget that the schedule started. */
export function __resetShoplinePollSchedule(): Promise<void> {
  return chain.reset();
}
