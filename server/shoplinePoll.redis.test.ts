/**
 * The SHOPLINE poll's schedule against a real BullMQ, as two instances.
 *
 * Runs only on a dedicated disposable Redis fixture, like
 * server/jobQueue.maintenance.redis.test.ts. CI provides none, so CI skips it.
 * Locally:
 *
 *   RECONCILEAI_TEST_REDIS_URL=redis://127.0.0.1:6379 REDIS_URL=redis://127.0.0.1:6379 \
 *     npx vitest run server/shoplinePoll.redis.test.ts
 *
 * Two queues are built by the production factory under ONE name, each with its
 * own Queue and Worker, as two Railway instances would be, and each with a
 * stand-in poll that records when it ran. Requests come from both. The interval
 * is shortened; the coalesce key, the delayed window and the re-arm are the
 * production ones.
 *
 * ISOLATED BY NAME: the queue name is unique to this run, so no app sharing the
 * Redis has a worker on it, and only that name is removed afterwards.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import type { JobQueue } from "./jobQueue";
import type { ShoplinePollPayload } from "./connectors/shopline/scheduledPoll";

const fixtureUrl = process.env.RECONCILEAI_TEST_REDIS_URL;
if (fixtureUrl && !/^redis:\/\/127\.0\.0\.1:\d+\/?$/.test(fixtureUrl)) {
  throw new Error("shopline_poll_test_requires_isolated_loopback_redis");
}
const QUEUE_NAME = `test-shopline-poll-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const INTERVAL_MS = 400;
/** Timer and clock granularity between this process and Redis. */
const SLACK_MS = 50;

type Run = { instance: string; startedAt: number; endedAt?: number };
const runs: Run[] = [];
const releases: Array<() => void> = [];
let running = 0;
let mostAtOnce = 0;

/** A poll that records its run and holds until the test releases it. */
function standInPoll(instance: string): () => Promise<void> {
  return async () => {
    const run: Run = { instance, startedAt: Date.now() };
    runs.push(run);
    running += 1;
    mostAtOnce = Math.max(mostAtOnce, running);
    await new Promise<void>(resolve => releases.push(resolve));
    running -= 1;
    run.endedAt = Date.now();
  };
}

async function until(check: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(r => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const pause = (ms: number) => new Promise(r => setTimeout(r, ms));

describe.skipIf(!fixtureUrl)("when two instances share one Redis", () => {
  const instances: Array<JobQueue<ShoplinePollPayload>> = [];

  afterAll(async () => {
    for (const release of releases.splice(0)) release();
    await Promise.all(instances.map(q => q.close()));
    const { Queue } = await import("bullmq");
    const inspector = new Queue(QUEUE_NAME, { connection: { url: fixtureUrl } as never });
    await inspector.obliterate({ force: true });
    await inspector.close();
  });

  it("should run one poll at a time, an interval after the last one ended, whichever instance asked", async () => {
    if (process.env.REDIS_URL !== fixtureUrl) throw new Error("isolated_redis_fixture_mismatch");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { createShoplinePollQueue, shoplinePollJob } = await import("./connectors/shopline/scheduledPoll");
    const a = await createShoplinePollQueue({ name: QUEUE_NAME, intervalMs: INTERVAL_MS, poll: standInPoll("a") });
    const b = await createShoplinePollQueue({ name: QUEUE_NAME, intervalMs: INTERVAL_MS, poll: standInPoll("b") });
    instances.push(a, b);
    expect([a.backend, b.backend]).toEqual(["bullmq", "bullmq"]);
    const ask = (instance: JobQueue<ShoplinePollPayload>) => instance.enqueue(...shoplinePollJob(INTERVAL_MS));

    // Both instances ask, twice each: one window, so one poll, an interval on.
    const firstAskedAt = Date.now();
    await Promise.all([ask(a), ask(b), ask(a), ask(b)]);
    await until(() => runs.length === 1, "the first poll");
    expect(runs[0].startedAt - firstAskedAt).toBeGreaterThanOrEqual(INTERVAL_MS - SLACK_MS);
    await pause(INTERVAL_MS * 3);
    expect(runs).toHaveLength(1);

    // Both ask again while it runs: no second poll beside it, however long.
    await Promise.all([ask(b), ask(a), ask(b)]);
    await pause(INTERVAL_MS * 3);
    expect(runs).toHaveLength(1);
    expect(running).toBe(1);

    // It ends: exactly one next poll, an interval after the end.
    releases.shift()?.();
    await until(() => runs.length === 2, "the next poll");
    expect(runs[1].startedAt - (runs[0].endedAt ?? Infinity)).toBeGreaterThanOrEqual(INTERVAL_MS - SLACK_MS);
    await pause(INTERVAL_MS * 3);
    expect(runs).toHaveLength(2);

    // Nobody asks any more: the poll that ends asks for the next itself.
    releases.shift()?.();
    await until(() => runs.length === 3, "the poll the last one asked for");
    expect(runs[2].startedAt - (runs[1].endedAt ?? Infinity)).toBeGreaterThanOrEqual(INTERVAL_MS - SLACK_MS);

    expect(mostAtOnce).toBe(1);
    expect(runs.every(run => run.instance === "a" || run.instance === "b")).toBe(true);
  }, 20_000);
});
