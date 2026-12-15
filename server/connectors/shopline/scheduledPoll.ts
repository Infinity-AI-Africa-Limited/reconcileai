/**
 * The SHOPLINE 15-minute poll, run by the server itself.
 *
 * The poll (`runShoplinePoll`) is the safety net behind webhook-driven syncs:
 * SHOPLINE does not guarantee delivery, sends no payment or payout webhooks,
 * and a realtime request the queue refuses is only logged. Until this module
 * the only thing that ran it was a GitHub Actions cron, and GitHub delivered a
 * fraction of it: in the 7 days to 2026-12-14 the SHOPLINE workflow ran 29
 * times on schedule, its three schedules together, against about 700 asked
 * for. The median gap was 6.2 hours and the longest 12.9.
 *
 * Two modes, chosen once at start.
 *
 * With REDIS_URL (production), one chain of delayed jobs on a BullMQ queue that
 * every instance shares:
 * - Each poll, as it finishes, asks for the next one an interval later.
 * - Every request carries the same coalesce key, so the cluster holds at most
 *   one waiting poll and one running poll, and never runs two at once. A request
 *   made while a poll runs is kept as its one follow-up, which BullMQ creates
 *   only when the run ends (`EnqueueOptions.coalesceKey`).
 * - Every instance also asks once an interval, from its own timer. While the
 *   chain is alive those requests are absorbed into the waiting poll, so no
 *   instance can shorten the schedule. If the chain is lost (a re-arm that could
 *   not reach Redis, a flushed Redis), the next request restores it.
 * - An instance that cannot reach the queue polls by itself instead of asking.
 *   The poll is the safety net for the realtime syncs, which need Redis too, so
 *   it must not stop with them. Several instances may then poll at once. That is
 *   safe: every pass over a store takes the store's row lock
 *   (`lockShoplineStoreForIngest`, `reconcileStoreUnderLock`).
 *
 * Without REDIS_URL, a timer in this process, which is then the whole
 * deployment (CLAUDE.md §10). Not the in-process queue: its entry for the next
 * poll would always be waiting, and a queue closed with waiting work fails the
 * shutdown.
 */
import { ENV } from "../../_core/env";
import { loggableError } from "../../dbErrors";
import { stackFrames } from "../../errorText";
import { createQueue, type EnqueueOptions, type JobQueue } from "../../jobQueue";
import { applicationLifecycle, MaintenanceAdmissionError, runBackgroundWork } from "../../maintenance/lifecycle";
import { singleFlight } from "../../singleFlight";
import type { ShoplinePollResult } from "./scheduledSync";

export const SHOPLINE_POLL_INTERVAL_MS = 15 * 60_000;

export const SHOPLINE_POLL_QUEUE = "shopline-poll";

/**
 * The key every poll request carries. Not qualified by tenant, unlike the
 * connector's other queue keys: the poll walks every store, so there is one
 * poll for the platform, not one per tenant.
 */
export const SHOPLINE_POLL_COALESCE_KEY = "shopline-poll";

export interface ShoplinePollPayload {
  /** When the poll was asked for, for anyone inspecting the queue. */
  requestedAt: string;
}

/** How a poll is asked for: one window an interval long, shared by every instance. */
export function shoplinePollJob(
  intervalMs: number = SHOPLINE_POLL_INTERVAL_MS,
): [name: string, payload: ShoplinePollPayload, options: EnqueueOptions] {
  return [
    "poll",
    { requestedAt: new Date().toISOString() },
    { coalesceKey: SHOPLINE_POLL_COALESCE_KEY, delayMs: intervalMs },
  ];
}

/** Counts only: the lines `runShoplinePoll` logs per store carry the detail. */
function pollSummary(result: ShoplinePollResult): Record<string, unknown> {
  if (result.skipped) return { skipped: result.skipped, durationMs: result.durationMs };
  return {
    stores: result.storesProcessed,
    failedStores: result.failCount,
    caughtUp: result.caughtUpCount,
    orders: result.totalOrders,
    payments: result.totalPayments,
    payouts: result.totalPayouts,
    exceptions: result.totalExceptions,
    durationMs: result.durationMs,
  };
}

/** Run one poll and log what it did. Never throws: the next poll is the retry. */
async function runAndLogPoll(trigger: "queue" | "instance"): Promise<void> {
  const startedAt = Date.now();
  try {
    // Loaded here, as the HTTP route loads it, so starting the schedule at boot
    // does not load the whole connector.
    const { runShoplinePoll } = await import("./scheduledSync");
    const result = await runShoplinePoll();
    console.log("[shopline-poll] ran", { code: "shopline_poll_completed", trigger, ...pollSummary(result) });
  } catch (error) {
    console.error("[shopline-poll] poll failed", {
      code: "shopline_poll_failed",
      trigger,
      durationMs: Date.now() - startedAt,
      ...loggableError(error),
      frames: stackFrames(error),
    });
  }
}

/** A poll on this instance. A request made while one runs here is skipped. */
const pollHere = singleFlight(() => runAndLogPoll("instance"));

/**
 * Ask for the poll after this one. Never throws. A refusal does not mean the
 * request was lost (the deadline ends the wait, not the command), and if it
 * was, an instance's next request restores the chain.
 */
async function armNextPoll(queue: JobQueue<ShoplinePollPayload>, intervalMs: number): Promise<void> {
  try {
    await queue.enqueue(...shoplinePollJob(intervalMs));
  } catch (error) {
    console.warn("[shopline-poll] could not ask for the next poll; an instance's next request will", {
      code: "shopline_poll_rearm_failed",
      ...loggableError(error),
    });
  }
}

/**
 * The poll queue, under `name`. Production uses the one module-level queue
 * below; the real-Redis test builds its own under a name no running app uses,
 * and passes its own `poll`.
 *
 * Durable or nothing: it is built only where REDIS_URL is set, and the
 * in-process fallback would keep the next poll's entry waiting for ever.
 */
export async function createShoplinePollQueue(
  options: { name?: string; intervalMs?: number; poll?: () => Promise<void> } = {},
): Promise<JobQueue<ShoplinePollPayload>> {
  const intervalMs = options.intervalMs ?? SHOPLINE_POLL_INTERVAL_MS;
  const poll = options.poll ?? (() => runAndLogPoll("queue"));
  let resolveBuilt!: (queue: JobQueue<ShoplinePollPayload>) => void;
  const built = new Promise<JobQueue<ShoplinePollPayload>>((resolve) => {
    resolveBuilt = resolve;
  });
  const queue = await createQueue<ShoplinePollPayload>(
    options.name ?? SHOPLINE_POLL_QUEUE,
    async () => {
      try {
        await poll();
      } finally {
        // Asked for while this job still runs, so BullMQ keeps it as the one
        // follow-up and creates it when this job finishes: the next poll starts
        // an interval after this one ended, never while it runs.
        await armNextPoll(await built, intervalMs);
      }
    },
    {
      requireDurable: true,
      // The handler never throws. A job fails only when the instance that
      // fetched it is shutting down, and a retry lets another instance run it
      // rather than ending the chain.
      attempts: 3,
      backoffMs: 60_000,
    },
  );
  resolveBuilt(queue);
  return queue;
}

let queuePromise: Promise<JobQueue<ShoplinePollPayload>> | null = null;

function pollQueue(intervalMs: number): Promise<JobQueue<ShoplinePollPayload>> {
  queuePromise ??= createShoplinePollQueue({ intervalMs }).catch((error) => {
    // Never cache a refusal: the next request should try again.
    queuePromise = null;
    throw error;
  });
  return queuePromise;
}

/**
 * An instance's request for a poll, where Redis is configured. Absorbed while a
 * poll is waiting, kept as the follow-up while one runs, and otherwise opens a
 * window an interval long. When the queue cannot be reached, this instance
 * polls by itself instead.
 */
async function requestPoll(intervalMs: number): Promise<void> {
  try {
    const queue = await pollQueue(intervalMs);
    await queue.enqueue(...shoplinePollJob(intervalMs));
  } catch (error) {
    // Shutting down: nothing new starts, in the queue or here.
    if (error instanceof MaintenanceAdmissionError || !applicationLifecycle.isAcceptingWork()) return;
    // The request may still land, so a queued poll may run beside this one.
    // That is safe; see the module comment.
    console.warn("[shopline-poll] could not reach the poll queue; polling on this instance instead", {
      code: "shopline_poll_queue_unavailable",
      ...loggableError(error),
    });
    await pollHere();
  }
}

let firstRun: ReturnType<typeof setTimeout> | null = null;
let pollTimer: ReturnType<typeof setInterval> | null = null;
applicationLifecycle.registerStop(stopShoplinePollLoop);

/**
 * Start this instance's schedule, once per process. Returns whether it runs.
 *
 * Not started without SHOPLINE app credentials: no store can have been
 * installed, and every sync would fail refreshing its token. The first tick
 * waits a jittered minute or two, so a deploy is not met by a burst of work and
 * instances do not tick in step.
 */
export function startShoplinePollLoop(
  options: { intervalMs?: number; firstDelayMs?: number; tick?: () => Promise<unknown> } = {},
): boolean {
  if (!applicationLifecycle.isAcceptingWork()) return false;
  if (firstRun || pollTimer) return true;
  if (!ENV.shoplineAppKey || !ENV.shoplineAppSecret) {
    console.log("[shopline-poll] not started: SHOPLINE app credentials are not configured", {
      code: "shopline_poll_disabled",
    });
    return false;
  }
  const intervalMs = options.intervalMs ?? SHOPLINE_POLL_INTERVAL_MS;
  const queued = Boolean(process.env.REDIS_URL?.trim());
  const tick = options.tick ?? (queued ? () => requestPoll(intervalMs) : pollHere);
  console.log("[shopline-poll] started", {
    code: "shopline_poll_started",
    mode: queued ? "queued" : "instance",
    intervalMs,
  });
  firstRun = setTimeout(() => {
    firstRun = null;
    runBackgroundWork(() => tick());
    if (!applicationLifecycle.isAcceptingWork()) return;
    pollTimer = setInterval(() => runBackgroundWork(() => tick()), intervalMs);
    pollTimer.unref?.();
  }, options.firstDelayMs ?? 60_000 + Math.floor(Math.random() * 60_000));
  firstRun.unref?.();
  return true;
}

/** Stop future ticks only; a poll already admitted stays tracked until it settles. */
export function stopShoplinePollLoop(): void {
  if (firstRun) clearTimeout(firstRun);
  if (pollTimer) clearInterval(pollTimer);
  firstRun = null;
  pollTimer = null;
}
