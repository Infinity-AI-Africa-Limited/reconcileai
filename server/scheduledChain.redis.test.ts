/**
 * An anchored schedule (scheduledChain.ts) against a real BullMQ, as two
 * instances: the daily batch's and the webhook reconciler's kind, at a period
 * short enough to watch. Skipped unless REDIS_URL is set, like
 * server/shoplinePoll.redis.test.ts, which pins the interval kind. Locally:
 *
 *   REDIS_URL=redis://127.0.0.1:6379 npx vitest run server/scheduledChain.redis.test.ts
 *
 * Two queues are built under ONE name, each with its own Queue and Worker, as
 * two Railway instances would be. Both send the requests a booting instance and
 * its watchdog send. Runs must fall on the anchored times, one per time, never
 * two at once, whichever instance runs them; and a lost booking must be
 * replaced at the next anchored time, not at once.
 *
 * ISOLATED BY NAME: every test builds its queue under a name unique to this
 * run, so no app sharing the Redis has a worker on it. The period is shortened
 * and the work is a stand-in; the queue, the bookings and the coalescing are
 * production.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobQueue } from "./jobQueue";
import type { ScheduledChainCadence, ScheduledChainPayload } from "./scheduledChain";

// Longer than every wait below, for shoplinePoll.redis.test.ts's reason: on a
// slow machine the test should pass slowly, and a stall should fail naming
// what it waited for, not with vitest's bare 5-second timeout.
vi.setConfig({ testTimeout: 60_000 });

const REDIS_URL = process.env.REDIS_URL?.trim();
const PERIOD_MS = 600;
const RUN_MS = 100;
/** How late after its anchored time a run may start: BullMQ promotes delayed jobs on a timer. */
const LATENESS_MS = 200;
const CADENCE: ScheduledChainCadence = { kind: "anchored", periodMs: PERIOD_MS, offsetMs: 0 };

interface Run {
  instance: string;
  startedAt: number;
  endedAt?: number;
}

async function until(check: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const slotOf = (run: Run) => Math.floor(run.startedAt / PERIOD_MS);
const latenessOf = (run: Run) => run.startedAt % PERIOD_MS;

describe.skipIf(!REDIS_URL)("when two instances keep an anchored schedule on one Redis", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function twoInstances(options: { onRun?: (run: Run) => Promise<void> } = {}) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { defineScheduledChain, requestDelayMs } = await import("./scheduledChain");
    const name = `test-anchored-chain-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const chain = defineScheduledChain({
      queue: name,
      key: name,
      jobName: "anchored",
      label: name,
      code: "test_anchored",
      noun: "anchored run",
      cadence: CADENCE,
      run: async () => {
        throw new Error("each instance passes its own stand-in");
      },
    });
    const runs: Run[] = [];
    let running = 0;
    let mostAtOnce = 0;
    const standIn = (instance: string) => async () => {
      const run: Run = { instance, startedAt: Date.now() };
      runs.push(run);
      running += 1;
      mostAtOnce = Math.max(mostAtOnce, running);
      await options.onRun?.(run);
      await sleep(RUN_MS);
      running -= 1;
      run.endedAt = Date.now();
    };
    const a = await chain.createQueue(name, { run: standIn("a") });
    const b = await chain.createQueue(name, { run: standIn("b") });
    const { Queue } = await import("bullmq");
    const inspector = new Queue(name, { connection: { url: REDIS_URL } as never });
    cleanups.push(async () => {
      await Promise.all([a.close(), b.close()]);
      await inspector.obliterate({ force: true }).catch(() => {});
      await inspector.close();
      vi.restoreAllMocks();
    });
    /** What a booting instance or its watchdog sends: the next anchored time. */
    const request = (instance: JobQueue<ScheduledChainPayload>, reason: "boot" | "watchdog") =>
      instance.enqueue(...chain.job(reason, requestDelayMs(CADENCE, new Date())));
    return { a, b, runs, inspector, request, mostAtOnce: () => mostAtOnce };
  }

  it("should run once per anchored time, never two at once, whichever instance runs it", async () => {
    const { a, b, runs, request, mostAtOnce } = await twoInstances();

    await Promise.all([request(a, "boot"), request(b, "boot"), request(a, "watchdog"), request(b, "watchdog")]);
    await until(() => runs.length >= 4 && runs[3].endedAt !== undefined, "four runs");

    expect(mostAtOnce()).toBe(1);
    const slots = runs.map(slotOf);
    // One run per anchored time, and no time skipped.
    for (let i = 1; i < slots.length; i++) expect(slots[i] - slots[i - 1]).toBe(1);
    for (const run of runs) expect(latenessOf(run)).toBeLessThan(LATENESS_MS);
  });

  it("should not add a run for requests made while one is booked or running", async () => {
    const { a, b, runs, inspector, request, mostAtOnce } = await twoInstances({
      // Every run is asked for again, from both instances, while it runs...
      onRun: async () => {
        await Promise.all([request(a, "watchdog"), request(b, "boot")]);
      },
    });

    await request(a, "boot");
    await until(() => runs.length >= 1 && runs[0].endedAt !== undefined, "the first run");
    // ...and again while the next is booked. Neither adds a job.
    await sleep(RUN_MS);
    await Promise.all([request(a, "watchdog"), request(b, "watchdog")]);
    const counts = await inspector.getJobCounts("waiting", "delayed", "active");
    expect(counts.waiting + counts.delayed + counts.active).toBe(1);

    await until(() => runs.length >= 3 && runs[2].endedAt !== undefined, "three runs");
    expect(mostAtOnce()).toBe(1);
    const slots = runs.map(slotOf);
    for (let i = 1; i < slots.length; i++) expect(slots[i] - slots[i - 1]).toBe(1);
    for (const run of runs) expect(latenessOf(run)).toBeLessThan(LATENESS_MS);
  });

  it("should replace a lost booking at the next anchored time, not at once", async () => {
    const { a, b, runs, inspector, request } = await twoInstances();

    await request(a, "boot");
    await until(() => runs.length >= 1 && runs[0].endedAt !== undefined, "the first run");
    // The booking for the next run is lost, as when Redis is emptied. It lands
    // just after the run returns, when BullMQ finishes it.
    let booked: Awaited<ReturnType<typeof inspector.getJobs>> = [];
    const deadline = Date.now() + 2_000;
    while (booked.length === 0 && Date.now() < deadline) {
      booked = await inspector.getJobs(["delayed"]);
      if (booked.length === 0) await sleep(10);
    }
    expect(booked).toHaveLength(1);
    await booked[0].remove();

    await sleep(PERIOD_MS * 2);
    expect(runs).toHaveLength(1);

    // The next request from either instance starts the chain again, at an anchored time.
    const askedAt = Date.now();
    await request(b, "watchdog");
    await until(() => runs.length >= 2 && runs[1].endedAt !== undefined, "the chain, started again");
    expect(runs[1].startedAt).toBeGreaterThanOrEqual(Math.ceil(askedAt / PERIOD_MS) * PERIOD_MS);
    expect(latenessOf(runs[1])).toBeLessThan(LATENESS_MS);
  });
});
