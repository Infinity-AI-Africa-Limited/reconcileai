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
 * With Redis (REDIS_URL), the poll is one delayed job on the `shopline-poll`
 * queue, under one coalescing key, so it runs once per interval across every
 * instance:
 * - Each run books its successor, SHOPLINE_POLL_INTERVAL_MS after it ends,
 *   before it polls and again when it is done. A request made while a run is
 *   active is kept as the one follow-up, and BullMQ creates it when the run ends
 *   however it ends (completed, failed, or failed after stalling), so a run cut
 *   off by a restart still leaves its successor. Booking again at the end means
 *   a request made during the run cannot shorten the interval.
 * - Every instance requests a poll a minute or two after it boots, and every
 *   SHOPLINE_POLL_WATCHDOG_MS after that. While a poll is booked these requests
 *   are absorbed and move nothing; a deploy neither resets nor duplicates the
 *   chain. If the chain was lost (the first boot, or a booking Redis refused),
 *   the next request starts it again.
 *
 * Without Redis, each process runs the poll on its own timer, like the Shopify
 * order backstop. That deployment is one instance. A booking held in the
 * in-process queue would leave it never empty, and an unfinished in-process
 * queue refuses to close, which would mark every clean shutdown incomplete.
 *
 * Only the deployed production service schedules it (deployedService.ts). A
 * developer's dev server, whose `.env` names production's database, and a
 * Railway PR or staging environment, which copies production's variables, can
 * hold the SHOPLINE app keys too. Gated on the keys alone, they would poll
 * production's stores from unmerged code, and, sharing production's Redis,
 * take production's booked polls.
 *
 * Nothing here has to be exact, because two polls at once are safe. Each store
 * step takes the store's row lock to ingest and to reconcile, and the watermark
 * only moves forward (pollOverlap.db.test.ts). So an extra poll, from the
 * workflow, a stalled run re-run, or an instance with its own timer, costs API
 * calls and records nothing twice.
 *
 * Two limits, by design:
 * - While Redis is down no job runs, so neither this poll nor the realtime
 *   syncs do. The scheduler workflow still calls the poll directly.
 * - A poll that never finishes holds the chain until it does. It is not cut
 *   off: an abandoned poll keeps its database connections, and the polls after
 *   it would wait on the same locks and pile up.
 */
import { createQueue, type EnqueueOptions, type JobQueue } from "../../jobQueue";
import { ENV } from "../../_core/env";
import { loggableError } from "../../dbErrors";
import { deployedProductionService } from "../../deployedService";
import { stackFrames } from "../../errorText";
import { applicationLifecycle, MaintenanceAdmissionError, runBackgroundWork } from "../../maintenance/lifecycle";
import { singleFlight } from "../../singleFlight";
import { runShoplinePoll } from "./scheduledSync";

export const SHOPLINE_POLL_QUEUE = "shopline-poll";

/** From the end of one poll to the start of the next. */
export const SHOPLINE_POLL_INTERVAL_MS = 15 * 60_000;

/**
 * How often each instance requests a poll, so a lost booking is replaced
 * within this plus the request's own delay.
 */
export const SHOPLINE_POLL_WATCHDOG_MS = 5 * 60_000;

/** One key for the whole platform: a poll walks every store. */
export const SHOPLINE_POLL_KEY = "shopline-poll";

export interface ShoplinePollPayload {
  /**
   * Who asked: an instance that booted, a run booking its successor, or an
   * instance's watchdog. A follow-up carries the latest request's reason.
   */
  reason: "boot" | "next" | "watchdog";
  requestedAt: string;
}

/** The delay of a boot or watchdog request: a jittered minute or two. */
function jitteredDelayMs(): number {
  return 60_000 + Math.floor(Math.random() * 60_000);
}

/** How a request is enqueued: one window for the whole platform, coalesced under one key. */
export function shoplinePollJob(
  reason: ShoplinePollPayload["reason"],
  delayMs: number,
): [name: string, payload: ShoplinePollPayload, options: EnqueueOptions] {
  return ["poll", { reason, requestedAt: new Date().toISOString() }, { coalesceKey: SHOPLINE_POLL_KEY, delayMs }];
}

/** Enqueue a request. Never throws; answers whether the queue accepted it. */
async function requestPoll(
  queue: JobQueue<ShoplinePollPayload>,
  reason: ShoplinePollPayload["reason"],
  delayMs: number,
): Promise<boolean> {
  try {
    await queue.enqueue(...shoplinePollJob(reason, delayMs));
    return true;
  } catch (err) {
    // Shutting down. A run's own booking from its start still stands.
    if (err instanceof MaintenanceAdmissionError) return false;
    // Not known to be queued, which is not the same as not queued: a request
    // that lands late is absorbed like any other.
    console.warn("[shopline-poll] a poll request was not accepted; each instance asks again within minutes", {
      code: "shopline_poll_request_failed",
      reason,
      ...loggableError(err),
    });
    return false;
  }
}

/**
 * The poll queue, under `name`. Production uses the one module-level queue
 * below; the real-Redis test builds its own under a name no running app uses,
 * with a short interval and a stand-in poll.
 *
 * Durable only: without Redis the poll runs on a timer instead (see the header).
 */
export function createShoplinePollQueue(
  name: string = SHOPLINE_POLL_QUEUE,
  options: { intervalMs?: number; poll?: () => Promise<unknown> } = {},
): Promise<JobQueue<ShoplinePollPayload>> {
  const intervalMs = options.intervalMs ?? SHOPLINE_POLL_INTERVAL_MS;
  const poll = options.poll ?? (() => runShoplinePoll({ trigger: "server" }));
  // The handler books into the queue running it. A worker can start a job
  // saved before a restart while this promise is still pending, so it waits.
  const ready: Promise<JobQueue<ShoplinePollPayload>> = createQueue<ShoplinePollPayload>(
    name,
    async (job) => {
      const queue = await ready;
      await requestPoll(queue, "next", intervalMs);
      // A run is normally booked by the one before it. One started by a boot or
      // watchdog request means there was no booking: the first boot, or a chain
      // that had been lost.
      if (job.data.reason !== "next") {
        console.info(`[shopline-poll] started by a ${job.data.reason} request: no poll was booked`, {
          code: "shopline_poll_chain_started",
        });
      }
      try {
        await poll();
      } catch (err) {
        console.error("[shopline-poll] the poll failed; the next one is booked", {
          code: "shopline_poll_failed",
          ...loggableError(err),
          frames: stackFrames(err),
        });
      } finally {
        await requestPoll(queue, "next", intervalMs);
      }
    },
    {
      requireDurable: true,
      // One attempt. A failed poll is logged, and the next comes an interval
      // later with fresh data; a retry would only bring it forward.
      attempts: 1,
      backoffMs: intervalMs,
      concurrency: 1,
    },
  );
  return ready;
}

let queuePromise: Promise<JobQueue<ShoplinePollPayload>> | null = null;

function pollQueue(): Promise<JobQueue<ShoplinePollPayload>> {
  if (!queuePromise) {
    queuePromise = createShoplinePollQueue().catch((error) => {
      // Never cache a rejection: the next request should try again.
      queuePromise = null;
      throw error;
    });
  }
  return queuePromise;
}

type ScheduleMode = "queue" | "timer";

let mode: ScheduleMode | null = null;
let watchdog: ReturnType<typeof setInterval> | null = null;
let firstRun: ReturnType<typeof setTimeout> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
applicationLifecycle.registerStop(stopShoplinePollSchedule);

export interface ShoplinePollScheduleOptions {
  /** Where this process runs: the real environment by default. */
  env?: NodeJS.ProcessEnv;
  /** Without Redis: wait before the first poll (default: a jittered minute or two). */
  firstDelayMs?: number;
  /** Without Redis: between the starts of two polls. */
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
 * Not started anywhere but the deployed production service (see the header),
 * nor without the SHOPLINE app's credentials: no store can have installed, and
 * every sync would fail refreshing its token.
 *
 * Fire-and-forget: it awaits no Redis connection, and nothing may hold up
 * `server.listen` on Redis (CLAUDE.md §10).
 */
export function startShoplinePollSchedule(options: ShoplinePollScheduleOptions = {}): ScheduleMode | null {
  if (!applicationLifecycle.isAcceptingWork()) return null;
  if (mode) return mode;
  const env = options.env ?? process.env;
  const here = deployedProductionService(env);
  if (!here.deployed) {
    if (!env.VITEST) {
      console.log(`[shopline-poll] not started: ${here.reason}`, { code: "shopline_poll_disabled" });
    }
    return null;
  }
  if (!ENV.shoplineAppKey || !ENV.shoplineAppSecret) {
    console.log("[shopline-poll] not started: the SHOPLINE app credentials are not configured", {
      code: "shopline_poll_disabled",
    });
    return null;
  }

  if (env.REDIS_URL?.trim()) {
    mode = "queue";
    const delay = options.requestDelayMs ?? jitteredDelayMs;
    const ask = (reason: "boot" | "watchdog") =>
      runBackgroundWork(async () => {
        let queue: JobQueue<ShoplinePollPayload>;
        try {
          queue = await pollQueue();
        } catch (err) {
          console.error("[shopline-poll] the poll queue could not be built; this instance retries within minutes", {
            code: "shopline_poll_queue_unavailable",
            reason,
            ...loggableError(err),
          });
          return;
        }
        await requestPoll(queue, reason, delay());
      });
    ask("boot");
    watchdog = setInterval(() => ask("watchdog"), options.watchdogMs ?? SHOPLINE_POLL_WATCHDOG_MS);
    watchdog.unref?.();
    console.log("[shopline-poll] scheduled on the shared queue: once per interval across instances", {
      code: "shopline_poll_scheduled",
      intervalMs: SHOPLINE_POLL_INTERVAL_MS,
    });
    return mode;
  }

  mode = "timer";
  const intervalMs = options.intervalMs ?? SHOPLINE_POLL_INTERVAL_MS;
  const poll = options.poll ?? (() => runShoplinePoll({ trigger: "server" }));
  // A poll slower than the interval is never joined by another in this process.
  const tick = singleFlight(async () => {
    try {
      await poll();
    } catch (err) {
      console.error("[shopline-poll] the poll failed; the next tick tries again", {
        code: "shopline_poll_failed",
        ...loggableError(err),
        frames: stackFrames(err),
      });
    }
  });
  firstRun = setTimeout(() => {
    firstRun = null;
    runBackgroundWork(() => tick());
    if (!applicationLifecycle.isAcceptingWork()) return;
    timer = setInterval(() => runBackgroundWork(() => tick()), intervalMs);
    timer.unref?.();
  }, options.firstDelayMs ?? jitteredDelayMs());
  firstRun.unref?.();
  console.log("[shopline-poll] scheduled in this process: no REDIS_URL, so this is the only instance", {
    code: "shopline_poll_scheduled",
    intervalMs,
  });
  return mode;
}

/**
 * Stop this instance's requests and ticks. A poll already running stays tracked
 * until it settles; a booking in Redis stays for whichever instance is next.
 */
export function stopShoplinePollSchedule(): void {
  if (watchdog) clearInterval(watchdog);
  if (firstRun) clearTimeout(firstRun);
  if (timer) clearInterval(timer);
  watchdog = null;
  firstRun = null;
  timer = null;
}

/** Test seam: stop, close the queue, and forget that the schedule started. */
export async function __resetShoplinePollSchedule(): Promise<void> {
  stopShoplinePollSchedule();
  mode = null;
  const pending = queuePromise;
  queuePromise = null;
  if (pending) await (await pending.catch(() => null))?.close();
}
