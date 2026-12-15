/**
 * The SHOPLINE poll schedule against a real BullMQ, as two instances. Skipped
 * unless REDIS_URL is set, like server/shoplineRealtimeSync.redis.test.ts.
 * Locally:
 *
 *   REDIS_URL=redis://127.0.0.1:6379 npx vitest run server/shoplinePoll.redis.test.ts
 *
 * Two queues are built by the production factory under ONE name, each with its
 * own Queue and Worker, as two Railway instances would be. Both send the
 * requests a booting instance and its watchdog send. The poll must still run
 * once per interval, never twice at once, whichever instance runs it; a request
 * made while a poll is booked or running must not bring the next one forward;
 * and a lost booking must be replaced by the next request.
 *
 * ISOLATED BY NAME: every test builds its queue under a name unique to this
 * run, so no app sharing the Redis has a worker on it. The interval is
 * shortened and the poll is a stand-in; the queue, the booking and the
 * coalescing are production.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JobQueue } from "./jobQueue";
import type { ShoplinePollPayload } from "./connectors/shopline/pollSchedule";

// Longer than every wait below, so a stalled test fails naming what it waited
// for, not with vitest's bare 5-second timeout. These run on real timers: on a
// slow or busy machine the polls arrive late, and the test should pass slowly.
// At vitest's default, CI's Redis step, run on a machine whose CPUs were four
// times oversubscribed, failed 7 runs in 10 on the first test below.
vi.setConfig({ testTimeout: 60_000 });

const REDIS_URL = process.env.REDIS_URL?.trim();
const INTERVAL_MS = 400;
const RUN_MS = 100;
const REQUEST_DELAY_MS = 50;

interface Run {
  instance: string;
  startedAt: number;
  endedAt?: number;
}

async function until(check: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe.skipIf(!REDIS_URL)("when two instances schedule the SHOPLINE poll on one Redis", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  /** Two instances on a fresh queue name, and the record of every poll they ran. */
  async function twoInstances(options: { onRun?: (run: Run) => Promise<void> } = {}) {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    const { createShoplinePollQueue } = await import("./connectors/shopline/pollSchedule");
    const name = `test-shopline-poll-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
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
    const a = await createShoplinePollQueue(name, { intervalMs: INTERVAL_MS, poll: standIn("a") });
    const b = await createShoplinePollQueue(name, { intervalMs: INTERVAL_MS, poll: standIn("b") });
    const { Queue } = await import("bullmq");
    const inspector = new Queue(name, { connection: { url: REDIS_URL } as never });
    cleanups.push(async () => {
      await Promise.all([a.close(), b.close()]);
      await inspector.obliterate({ force: true }).catch(() => {});
      await inspector.close();
      vi.restoreAllMocks();
    });
    const { shoplinePollJob } = await import("./connectors/shopline/pollSchedule");
    /** What a booting instance or its watchdog sends. */
    const request = (instance: JobQueue<ShoplinePollPayload>, reason: "boot" | "watchdog") =>
      instance.enqueue(...shoplinePollJob(reason, REQUEST_DELAY_MS));
    return { a, b, runs, inspector, request, mostAtOnce: () => mostAtOnce };
  }

  /** From each finished poll's end to the next poll's start. */
  const gaps = (runs: Run[]) =>
    runs.slice(1).map((run, i) => run.startedAt - (runs[i].endedAt ?? Number.POSITIVE_INFINITY));

  it("should run one poll per interval, never two at once, whichever instance runs it", async () => {
    const { a, b, runs, request, mostAtOnce } = await twoInstances();

    // Both instances boot at once, each asking more than once.
    await Promise.all([request(a, "boot"), request(b, "boot"), request(a, "watchdog"), request(b, "watchdog")]);
    await until(() => runs.length >= 4 && runs[3].endedAt !== undefined, "four polls");

    expect(mostAtOnce()).toBe(1);
    for (const gap of gaps(runs)) expect(gap).toBeGreaterThanOrEqual(INTERVAL_MS);
    // No poll beyond the chain: the fifth comes an interval after the fourth.
    await sleep(INTERVAL_MS / 2);
    expect(runs).toHaveLength(4);
  });

  it("should not bring the next poll forward for requests made while one is booked or running", async () => {
    const { a, b, runs, inspector, request, mostAtOnce } = await twoInstances({
      // Every run is asked for again, from both instances, while it runs...
      onRun: async () => {
        await Promise.all([request(a, "watchdog"), request(b, "boot")]);
      },
    });

    await request(a, "boot");
    await until(() => runs.length >= 1 && runs[0].endedAt !== undefined, "the first poll");
    // ...and again while the next is booked. Neither adds a job.
    await sleep(INTERVAL_MS / 4);
    await Promise.all([request(a, "watchdog"), request(b, "watchdog")]);
    const counts = await inspector.getJobCounts("waiting", "delayed", "active");
    expect(counts.waiting + counts.delayed + counts.active).toBe(1);

    await until(() => runs.length >= 3 && runs[2].endedAt !== undefined, "three polls");
    expect(mostAtOnce()).toBe(1);
    for (const gap of gaps(runs)) expect(gap).toBeGreaterThanOrEqual(INTERVAL_MS);
  });

  it("should start the polls again on the next request after a booking is lost", async () => {
    const { a, b, runs, inspector, request } = await twoInstances();

    await request(a, "boot");
    await until(() => runs.length >= 1 && runs[0].endedAt !== undefined, "the first poll");
    // The booking for the next poll is lost, as when Redis is emptied. It lands
    // just after the poll returns, when BullMQ finishes the run.
    let booked: Awaited<ReturnType<typeof inspector.getJobs>> = [];
    const deadline = Date.now() + 2_000;
    while (booked.length === 0 && Date.now() < deadline) {
      booked = await inspector.getJobs(["delayed"]);
      if (booked.length === 0) await sleep(10);
    }
    expect(booked).toHaveLength(1);
    await booked[0].remove();

    await sleep(INTERVAL_MS * 2);
    expect(runs).toHaveLength(1);

    // The next request from either instance starts the chain again.
    await request(b, "watchdog");
    await until(() => runs.length >= 3 && runs[2].endedAt !== undefined, "the chain, started again");
    expect(gaps(runs).slice(1)[0]).toBeGreaterThanOrEqual(INTERVAL_MS);
  });
});
