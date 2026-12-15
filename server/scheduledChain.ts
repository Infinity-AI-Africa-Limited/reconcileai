/**
 * Work the server runs on its own schedule, once across every instance: the
 * SHOPLINE poll (every 15 minutes), the daily batch and the webhook reconciler.
 * Each module that defines one says why it exists; this is the machinery they
 * share. It was the poll's own (#249) until the other two needed it.
 *
 * With Redis (REDIS_URL), a schedule is one delayed job on its own queue, under
 * one coalescing key, so it runs once per slot across every instance:
 * - Each run books its successor as it starts and again as it ends. A request
 *   made while a run is active is kept as the one follow-up, and BullMQ creates
 *   it when the run ends however it ends (completed, failed, or failed after
 *   stalling), so a run cut off by a restart still leaves its successor.
 *   Booking again at the end means a request made during the run cannot bring
 *   the next one forward.
 * - Every instance requests a run as it boots, and every `watchdogMs` after
 *   that. While a run is booked these requests are absorbed and move nothing,
 *   so a deploy neither resets nor duplicates the chain. If the chain was lost
 *   (the first boot, or a booking Redis refused), the next request starts it
 *   again.
 *
 * Two cadences:
 * - **interval**: the next run comes `intervalMs` after one ends; a boot or
 *   watchdog request asks for one a jittered minute or two out.
 * - **anchored**: runs fall on fixed UTC times, `offsetMs` past each multiple
 *   of `periodMs` (daily at 02:20, every 6 hours from 01:40). A run's successor
 *   is the first such time at least half a period after the run began, so a
 *   run that started a moment early never books the slot it is already in. A
 *   boot or watchdog request asks for the next such time: a deploy, or a chain
 *   started again, never runs one early.
 *
 * Without Redis, each process runs the work on its own timer, at the same
 * times. That deployment is one instance. A booking held in the in-process
 * queue would leave it never empty, and an unfinished in-process queue refuses
 * to close, which would mark every clean shutdown incomplete.
 *
 * Only the deployed production service schedules anything (deployedService.ts).
 * A developer's dev server, whose `.env` names production's database, and a
 * Railway PR or staging environment, which copies production's variables, hold
 * the same credentials. Gated on credentials alone, they would act on
 * production's data from unmerged code, and, sharing production's Redis, take
 * production's booked runs.
 *
 * Nothing here has to be exact. Each schedule's work must be safe to run twice
 * at once, because the scheduler workflow still calls it too, a stalled run can
 * be re-run, and an instance on its own timer does not know about the others.
 *
 * Limits, by design:
 * - While Redis is down no job runs. The scheduler workflow still calls each
 *   endpoint directly.
 * - A run that never finishes holds its chain until it does. It is not cut
 *   off: an abandoned run keeps its database connections, and the runs after
 *   it would wait on the same locks and pile up.
 * - A run cut off by a restart is not retried: its successor is the next slot.
 * - A chain lost just before an anchored slot, and restarted after it, misses
 *   that slot. The watchdog books the next one.
 */
import { createQueue, type EnqueueOptions, type JobQueue } from "./jobQueue";
import { loggableError } from "./dbErrors";
import { deployedProductionService } from "./deployedService";
import { stackFrames } from "./errorText";
import { applicationLifecycle, MaintenanceAdmissionError, runBackgroundWork } from "./maintenance/lifecycle";
import { singleFlight } from "./singleFlight";

export interface ScheduledChainPayload {
  /**
   * Who asked: an instance that booted, a run booking its successor, or an
   * instance's watchdog. A follow-up carries the latest request's reason.
   */
  reason: "boot" | "next" | "watchdog";
  requestedAt: string;
}

type RequestReason = ScheduledChainPayload["reason"];

/** When a schedule's runs happen (see the header). */
export type ScheduledChainCadence =
  | { kind: "interval"; intervalMs: number }
  | { kind: "anchored"; periodMs: number; offsetMs: number };

export type ScheduleMode = "queue" | "timer";

/** How often each instance requests a run by default. */
export const SCHEDULED_CHAIN_WATCHDOG_MS = 5 * 60_000;

/**
 * The first time strictly after `after` that is `offsetMs` past a multiple of
 * `periodMs`, counted from the Unix epoch. The epoch is a UTC midnight and a
 * JavaScript day is always 24 hours, so a daily period gives one UTC time of
 * day, and a period dividing a day gives fixed UTC times.
 */
export function nextAnchorAfter(after: Date, periodMs: number, offsetMs: number): Date {
  const slot = Math.floor((after.getTime() - offsetMs) / periodMs) + 1;
  return new Date(slot * periodMs + offsetMs);
}

/** A jittered minute or two: when an interval schedule's requests ask for a run. */
function jitteredDelayMs(): number {
  return 60_000 + Math.floor(Math.random() * 60_000);
}

/** The delay of a run's successor, from now. Pure. */
export function successorDelayMs(cadence: ScheduledChainCadence, startedAt: Date, now: Date): number {
  if (cadence.kind === "interval") return cadence.intervalMs;
  const halfway = new Date(startedAt.getTime() + cadence.periodMs / 2);
  return Math.max(0, nextAnchorAfter(halfway, cadence.periodMs, cadence.offsetMs).getTime() - now.getTime());
}

/** The delay of a boot or watchdog request, from now. */
export function requestDelayMs(cadence: ScheduledChainCadence, now: Date): number {
  if (cadence.kind === "interval") return jitteredDelayMs();
  return Math.max(0, nextAnchorAfter(now, cadence.periodMs, cadence.offsetMs).getTime() - now.getTime());
}

/** Without Redis: the tick after `tick`. Pure. */
function tickAfter(cadence: ScheduledChainCadence, tick: Date): Date {
  if (cadence.kind === "interval") return new Date(tick.getTime() + cadence.intervalMs);
  return nextAnchorAfter(tick, cadence.periodMs, cadence.offsetMs);
}

/** For the logs. */
function describeCadence(cadence: ScheduledChainCadence): string {
  if (cadence.kind === "interval") return `every ${cadence.intervalMs / 60_000} minutes`;
  const time = new Date(cadence.offsetMs).toISOString().slice(11, 16);
  return cadence.periodMs === 24 * 60 * 60_000
    ? `daily at ${time} UTC`
    : `every ${cadence.periodMs / (60 * 60_000)} hours from ${time} UTC`;
}

export interface ScheduledChainConfig {
  /** The queue's name. */
  queue: string;
  /** The one coalescing key: one run for the whole platform at a time. */
  key: string;
  /** The job's name in the queue. */
  jobName: string;
  /** The log prefix, without brackets: `shopline-poll`. */
  label: string;
  /** The log codes' prefix: `shopline_poll` gives `shopline_poll_failed`. */
  code: string;
  /** How the logs name one run: "poll", "daily batch". */
  noun: string;
  cadence: ScheduledChainCadence;
  /** The work. Its failures are logged, never retried: the next slot runs it again. */
  run: () => Promise<unknown>;
  /** Why it cannot run in this deployment, beyond the production gate, or null. */
  unavailable?: () => string | null;
}

export interface ScheduledChainStartOptions {
  /** Where this process runs: the real environment by default. */
  env?: NodeJS.ProcessEnv;
  /** Replaces the schedule's cadence. */
  cadence?: ScheduledChainCadence;
  /** Without Redis: wait this long before the first run, instead of the cadence's first slot. */
  firstDelayMs?: number;
  /** With Redis: how often this instance requests a run. */
  watchdogMs?: number;
  /** With Redis: the delay of this instance's requests, instead of the cadence's. */
  requestDelayMs?: () => number;
  /** Without Redis: the work itself. */
  run?: () => Promise<unknown>;
}

export interface ScheduledChain {
  /** How a request is enqueued: one slot for the whole platform, coalesced under one key. */
  job(reason: RequestReason, delayMs: number): [name: string, payload: ScheduledChainPayload, options: EnqueueOptions];
  /**
   * The schedule's queue, under `name`. Production uses the one module-level
   * queue; a real-Redis test builds its own under a name no running app uses.
   * Durable only: without Redis the work runs on a timer instead.
   */
  createQueue(
    name?: string,
    overrides?: { cadence?: ScheduledChainCadence; run?: () => Promise<unknown> },
  ): Promise<JobQueue<ScheduledChainPayload>>;
  /**
   * Start this instance's part of the schedule, once per process. Answers how
   * it is scheduled, or null when it is not, and logs why not.
   *
   * Fire-and-forget: it awaits no Redis connection, and nothing may hold up
   * `server.listen` on Redis (CLAUDE.md §10).
   */
  start(options?: ScheduledChainStartOptions): ScheduleMode | null;
  /**
   * Stop this instance's requests and ticks. A run already going stays tracked
   * until it settles; a booking in Redis stays for whichever instance is next.
   */
  stop(): void;
  /** Test seam: stop, close the queue, and forget that the schedule started. */
  reset(): Promise<void>;
}

export function defineScheduledChain(config: ScheduledChainConfig): ScheduledChain {
  const tag = `[${config.label}]`;

  const job: ScheduledChain["job"] = (reason, delayMs) => [
    config.jobName,
    { reason, requestedAt: new Date().toISOString() },
    { coalesceKey: config.key, delayMs },
  ];

  /** Enqueue a request. Never throws; answers whether the queue accepted it. */
  async function request(
    queue: JobQueue<ScheduledChainPayload>,
    reason: RequestReason,
    delayMs: number,
  ): Promise<boolean> {
    try {
      await queue.enqueue(...job(reason, delayMs));
      return true;
    } catch (err) {
      // Shutting down. A run's own booking from its start still stands.
      if (err instanceof MaintenanceAdmissionError) return false;
      // Not known to be queued, which is not the same as not queued: a request
      // that lands late is absorbed like any other.
      console.warn(`${tag} a ${config.noun} request was not accepted; each instance asks again within minutes`, {
        code: `${config.code}_request_failed`,
        reason,
        ...loggableError(err),
      });
      return false;
    }
  }

  const createChainQueue: ScheduledChain["createQueue"] = (name = config.queue, overrides = {}) => {
    const cadence = overrides.cadence ?? config.cadence;
    const run = overrides.run ?? config.run;
    // The handler books into the queue running it. A worker can start a job
    // saved before a restart while this promise is still pending, so it waits.
    const ready: Promise<JobQueue<ScheduledChainPayload>> = createQueue<ScheduledChainPayload>(
      name,
      async (queued) => {
        const queue = await ready;
        const startedAt = new Date();
        await request(queue, "next", successorDelayMs(cadence, startedAt, startedAt));
        // A run is normally booked by the one before it. One started by a boot
        // or watchdog request means there was no booking: the first boot, or a
        // chain that had been lost.
        if (queued.data.reason !== "next") {
          console.info(`${tag} started by a ${queued.data.reason} request: no ${config.noun} was booked`, {
            code: `${config.code}_chain_started`,
          });
        }
        try {
          await run();
        } catch (err) {
          console.error(`${tag} the ${config.noun} failed; the next one is booked`, {
            code: `${config.code}_failed`,
            ...loggableError(err),
            frames: stackFrames(err),
          });
        } finally {
          await request(queue, "next", successorDelayMs(cadence, startedAt, new Date()));
        }
      },
      {
        requireDurable: true,
        // One attempt. A failed run is logged, and the next slot runs it again
        // with fresh data; a retry would only bring it forward.
        attempts: 1,
        backoffMs: cadence.kind === "interval" ? cadence.intervalMs : cadence.periodMs,
        concurrency: 1,
      },
    );
    return ready;
  };

  let queuePromise: Promise<JobQueue<ScheduledChainPayload>> | null = null;
  let queueCadence: ScheduledChainCadence | undefined;

  function chainQueue(): Promise<JobQueue<ScheduledChainPayload>> {
    if (!queuePromise) {
      queuePromise = createChainQueue(config.queue, { cadence: queueCadence }).catch((error) => {
        // Never cache a rejection: the next request should try again.
        queuePromise = null;
        throw error;
      });
    }
    return queuePromise;
  }

  let mode: ScheduleMode | null = null;
  let watchdog: ReturnType<typeof setInterval> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function stop(): void {
    if (watchdog) clearInterval(watchdog);
    if (timer) clearTimeout(timer);
    watchdog = null;
    timer = null;
  }
  applicationLifecycle.registerStop(stop);

  function start(options: ScheduledChainStartOptions = {}): ScheduleMode | null {
    if (!applicationLifecycle.isAcceptingWork()) return null;
    if (mode) return mode;
    const env = options.env ?? process.env;
    const here = deployedProductionService(env);
    if (!here.deployed) {
      if (!env.VITEST) {
        console.log(`${tag} not started: ${here.reason}`, { code: `${config.code}_disabled` });
      }
      return null;
    }
    const missing = config.unavailable?.();
    if (missing) {
      console.log(`${tag} not started: ${missing}`, { code: `${config.code}_disabled` });
      return null;
    }
    const cadence = options.cadence ?? config.cadence;

    if (env.REDIS_URL?.trim()) {
      mode = "queue";
      queueCadence = options.cadence;
      const delay = options.requestDelayMs ?? (() => requestDelayMs(cadence, new Date()));
      const ask = (reason: "boot" | "watchdog") =>
        runBackgroundWork(async () => {
          let queue: JobQueue<ScheduledChainPayload>;
          try {
            queue = await chainQueue();
          } catch (err) {
            console.error(`${tag} the ${config.noun} queue could not be built; this instance retries within minutes`, {
              code: `${config.code}_queue_unavailable`,
              reason,
              ...loggableError(err),
            });
            return;
          }
          await request(queue, reason, delay());
        });
      ask("boot");
      watchdog = setInterval(() => ask("watchdog"), options.watchdogMs ?? SCHEDULED_CHAIN_WATCHDOG_MS);
      watchdog.unref?.();
      console.log(`${tag} scheduled on the shared queue: ${describeCadence(cadence)}, once across instances`, {
        code: `${config.code}_scheduled`,
      });
      return mode;
    }

    mode = "timer";
    const run = options.run ?? config.run;
    // A run slower than the gap between ticks is never joined by another in
    // this process: the tick that finds it going is skipped.
    const tick = singleFlight(async () => {
      try {
        await run();
      } catch (err) {
        console.error(`${tag} the ${config.noun} failed; the next tick tries again`, {
          code: `${config.code}_failed`,
          ...loggableError(err),
          frames: stackFrames(err),
        });
      }
    });
    const arm = (at: Date) => {
      if (!applicationLifecycle.isAcceptingWork()) return;
      timer = setTimeout(() => {
        timer = null;
        runBackgroundWork(() => tick());
        arm(tickAfter(cadence, at));
      }, Math.max(0, at.getTime() - Date.now()));
      timer.unref?.();
    };
    const now = new Date();
    const first =
      options.firstDelayMs !== undefined
        ? new Date(now.getTime() + options.firstDelayMs)
        : cadence.kind === "interval"
          ? new Date(now.getTime() + jitteredDelayMs())
          : nextAnchorAfter(now, cadence.periodMs, cadence.offsetMs);
    arm(first);
    console.log(`${tag} scheduled in this process: no REDIS_URL, so this is the only instance`, {
      code: `${config.code}_scheduled`,
      cadence: describeCadence(cadence),
    });
    return mode;
  }

  async function reset(): Promise<void> {
    stop();
    mode = null;
    queueCadence = undefined;
    const pending = queuePromise;
    queuePromise = null;
    if (pending) await (await pending.catch(() => null))?.close();
  }

  return { job, createQueue: createChainQueue, start, stop, reset };
}
