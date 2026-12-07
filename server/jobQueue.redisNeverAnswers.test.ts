/**
 * The queue deadlines against the REAL BullMQ and ioredis, with a Redis that
 * never answers.
 *
 * jobQueue.operationTimeout.test.ts and jobQueue.statsTimeout.test.ts prove the
 * deadlines against a scripted BullMQ: given a library that hangs the way we
 * assumed, the queue refuses on time. This file drops the assumption. The
 * library is real and only Redis is fake. It fails the two ways a real one
 * does:
 *
 *  - it accepts the connection and never answers, as Redis behind a proxy can
 *    when the proxy is up and Redis is not;
 *  - nothing listens on its port, as when Redis is down.
 *
 * Against either, BullMQ waits for a connection that never becomes ready.
 * Its retry strategy has no limit, and ioredis's connect timeout ends at the
 * TCP handshake. So without its deadline, every call below waits forever.
 *
 * Each must answer on time. And closing the queue must let go of Redis
 * entirely: an open connection, or ioredis's timer for its next attempt, keeps
 * the process alive, so a queue left retrying would stop the server exiting
 * after a shutdown.
 *
 * Closing must also leave no rejection unhandled. The server has no handler
 * for one, so Node would end the process, partway through its shutdown.
 * BullMQ 5 left one whenever a connection that never became ready failed after
 * the queue closed. patches/bullmq@5.79.3.patch backports BullMQ 6's fix, and
 * the last test here fails without it.
 *
 * Needs no Redis, so it runs in the main suite.
 * jobQueue.redisStopsAnswering.redis.test.ts covers a Redis that answered and
 * then stopped, and what a refused command does once Redis answers again.
 */
import net from "node:net";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  allQueueStats,
  closeAllQueues,
  createQueue,
  QueueOperationTimeoutError,
  type JobQueue,
} from "./jobQueue";

// Every wait below has its own watchdog, which names what it waited for.
// vitest's 5-second default would cut a slow run short with a bare timeout.
vi.setConfig({ testTimeout: 60_000 });

/** The queues' deadline. Short, so the suite does not wait 3 seconds a time. */
const DEADLINE_MS = 500;
/** How late an answer may be on a slow, loaded runner and still count as on time. */
const LATE_MS = 2_000;
/** How long before a wait is reported as unbounded. */
const WATCHDOG_MS = 10_000;
/**
 * How long to watch for a connection attempt. BullMQ's retry strategy waits one
 * second before each of its first six attempts, so a client still retrying is
 * seen well inside this.
 */
const RECONNECT_WATCH_MS = 2_500;

interface FakeRedis {
  url: string;
  /**
   * Whether a client is connected to it or trying to connect. Checked before
   * closing, so the checks after closing cannot pass because nothing ever
   * reached this Redis at all.
   */
  inUse(): Promise<boolean>;
  /** Connections a client holds open to it now. */
  openConnections(): number;
  /** Waits `ms`, counting every connection made to its address meanwhile. */
  connectionsDuring(ms: number): Promise<number>;
  close(): Promise<void>;
}

function listen(server: net.Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
  });
}

function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Accepts every connection, reads what it is sent, and never answers. */
async function silentRedis(): Promise<FakeRedis> {
  const sockets = new Set<net.Socket>();
  let accepted = 0;
  const server = net.createServer((socket) => {
    accepted += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    // The client may reset the connection when it closes; that is not a failure.
    socket.on("error", () => {});
    socket.resume();
  });
  const port = await listen(server);
  return {
    url: `redis://127.0.0.1:${port}`,
    // Stuck, not retrying: the connections stay open and none are added.
    inUse: async () => sockets.size > 0,
    openConnections: () => sockets.size,
    async connectionsDuring(ms) {
      const before = accepted;
      await new Promise((resolve) => setTimeout(resolve, ms));
      return accepted - before;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
    },
  };
}

/** A port with nothing listening on it: every connection is refused. */
async function refusedRedis(): Promise<FakeRedis> {
  const probe = net.createServer();
  const port = await listen(probe);
  await closeServer(probe);
  // Listen on the port only while counting: a client still retrying connects
  // here, and is dropped at once, as a refusal would leave it.
  async function connectionsDuring(ms: number): Promise<number> {
    let connections = 0;
    const watcher = net.createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await listen(watcher, port);
    await new Promise((resolve) => setTimeout(resolve, ms));
    await closeServer(watcher);
    return connections;
  }
  return {
    url: `redis://127.0.0.1:${port}`,
    // Refused connections leave nothing open; a client in use keeps retrying.
    inUse: async () => (await connectionsDuring(RECONNECT_WATCH_MS)) > 0,
    openConnections: () => 0,
    connectionsDuring,
    async close() {},
  };
}

/**
 * Resets every connection until `stopResetting()`, then accepts and never
 * answers. A queue created against it sees its first attempts fail while
 * BullMQ waits for them to become ready, then connects again and waits.
 */
async function resetThenSilentRedis(): Promise<
  Pick<FakeRedis, "url" | "openConnections" | "close"> & { resets(): number; stopResetting(): void }
> {
  const sockets = new Set<net.Socket>();
  let resetting = true;
  let resets = 0;
  const server = net.createServer((socket) => {
    socket.on("error", () => {});
    if (resetting) {
      resets += 1;
      socket.resetAndDestroy();
      return;
    }
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.resume();
  });
  const port = await listen(server);
  return {
    url: `redis://127.0.0.1:${port}`,
    openConnections: () => sockets.size,
    resets: () => resets,
    stopResetting() {
      resetting = false;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await closeServer(server);
    },
  };
}

/**
 * How `start()` settled and how long it took, timed from before the call, so
 * any work it does before returning its promise is counted. Fails, naming
 * `what`, if it is still waiting after WATCHDOG_MS. A deadline that does not
 * end the wait would otherwise show only as vitest's timeout, a minute later,
 * naming nothing.
 */
async function settleOf<T>(start: () => Promise<T>, what: string): Promise<{ settled: PromiseSettledResult<T>; ms: number }> {
  const started = performance.now();
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const stillWaiting = new Promise<never>((_, reject) => {
    watchdog = setTimeout(
      () => reject(new Error(`${what} was still waiting after ${WATCHDOG_MS}ms: no deadline ended the wait`)),
      WATCHDOG_MS,
    );
  });
  try {
    // Called from an async function, so a synchronous throw is a rejection too.
    const work = (async () => start())();
    const settled = await Promise.race([
      work.then(
        (value): PromiseFulfilledResult<T> => ({ status: "fulfilled", value }),
        (reason: unknown): PromiseRejectedResult => ({ status: "rejected", reason }),
      ),
      stillWaiting,
    ]);
    return { settled, ms: performance.now() - started };
  } finally {
    clearTimeout(watchdog);
  }
}

function rejection<T>(settled: PromiseSettledResult<T>): unknown {
  if (settled.status === "fulfilled") throw new Error("expected a refusal, but the operation succeeded");
  return settled.reason;
}

function value<T>(settled: PromiseSettledResult<T>): T {
  if (settled.status === "rejected") throw settled.reason;
  return settled.value;
}

async function until(check: () => boolean, what: string, timeoutMs = WATCHDOG_MS): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Keeps the library's connection errors out of the test output; nothing asserts on them. */
function quiet(): void {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
}

afterEach(async () => {
  await closeAllQueues();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe.each([
  ["accepts the connection and never answers", silentRedis],
  ["refuses the connection", refusedRedis],
] as const)("when Redis %s", (_shape, start) => {
  let redis: FakeRedis;
  let queue: JobQueue<unknown>;

  beforeEach(async () => {
    quiet();
    redis = await start();
    vi.stubEnv("REDIS_URL", redis.url);
    queue = await createQueue<unknown>("deadlines-real-library", async () => {}, {
      uniqueJobNames: true,
      operationTimeoutMs: DEADLINE_MS,
    });
    // Without this the test could pass on the in-process fallback, which
    // never touches Redis and so never waits.
    expect(queue.backend).toBe("bullmq");
  });

  afterEach(async () => {
    await closeAllQueues();
    await redis.close();
  });

  it("should refuse an enqueue at its deadline", async () => {
    const { settled, ms } = await settleOf(() => queue.enqueue("job-1", {}), "an enqueue");

    const refusal = rejection(settled);
    expect(refusal).toBeInstanceOf(QueueOperationTimeoutError);
    expect(refusal).toMatchObject({ operation: "enqueue", timeoutMs: DEADLINE_MS });
    expect(ms).toBeLessThan(DEADLINE_MS + LATE_MS);
  });

  it("should refuse a removal at its deadline", async () => {
    const { settled, ms } = await settleOf(() => queue.remove!("job-1"), "a removal");

    const refusal = rejection(settled);
    expect(refusal).toBeInstanceOf(QueueOperationTimeoutError);
    expect(refusal).toMatchObject({ operation: "remove", timeoutMs: DEADLINE_MS });
    expect(ms).toBeLessThan(DEADLINE_MS + LATE_MS);
  });

  it("should report the queue's count read as timed out, on time", async () => {
    const readMs = 300;
    const { settled, ms } = await settleOf(() => allQueueStats(readMs), "the health snapshot");

    expect(value(settled)["deadlines-real-library"]).toEqual({
      backend: "bullmq",
      durable: true,
      error: "count read timed out",
    });
    expect(ms).toBeLessThan(readMs + LATE_MS);
  });

  it("should close without waiting on Redis, leaving nothing connected or retrying", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      // The refused enqueue is still pending inside the library: closing must
      // settle it without an unhandled rejection.
      rejection((await settleOf(() => queue.enqueue("job-1", {}), "an enqueue")).settled);
      expect(await redis.inUse(), "the queue connected to this Redis, or kept trying to").toBe(true);

      const { settled, ms } = await settleOf(() => closeAllQueues(), "closing the queue");
      value(settled);
      expect(ms).toBeLessThan(LATE_MS);

      await until(() => redis.openConnections() === 0, "the queue's connections to close");
      expect(await redis.connectionsDuring(RECONNECT_WATCH_MS), "connections made after the queue closed").toBe(0);
      expect(unhandled, "rejections nothing handled").toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });
});

describe("when Shopify readiness is checked and Redis never answers", () => {
  it("should answer queue_timeout on time, from the production queues themselves", async () => {
    quiet();
    const redis = await silentRedis();
    try {
      vi.stubEnv("REDIS_URL", redis.url);
      // Imported here, not mocked: these build the real "shopify-order-sync"
      // and "shopify-privacy" queues, with their production options.
      const { confirmShopifyRuntimeQueues } = await import("./connectors/shopify/runtimeQueueReadiness");
      const readinessMs = 300;

      const { settled, ms } = await settleOf(() => confirmShopifyRuntimeQueues({ timeoutMs: readinessMs }), "Shopify readiness");

      expect(value(settled)).toEqual({ status: "unavailable", durable: false, reason: "queue_timeout" });
      expect(ms).toBeLessThan(readinessMs + LATE_MS);
      // The answer came from real BullMQ queues waiting on Redis, not from a fallback.
      const queues = value((await settleOf(() => allQueueStats(readinessMs), "the health snapshot")).settled);
      expect(queues["shopify-order-sync"]).toEqual({ backend: "bullmq", durable: true, error: "count read timed out" });
      expect(queues["shopify-privacy"]).toEqual({ backend: "bullmq", durable: true, error: "count read timed out" });
    } finally {
      await closeAllQueues();
      await redis.close();
    }
  });
});

describe("when Redis resets a queue's first connections, then accepts them and never answers", () => {
  it("should close without leaving a rejection unhandled", async () => {
    quiet();
    const redis = await resetThenSilentRedis();
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", record);
    try {
      vi.stubEnv("REDIS_URL", redis.url);
      const queue = await createQueue<unknown>("deadlines-reset-then-silent", async () => {}, {
        operationTimeoutMs: DEADLINE_MS,
      });
      expect(queue.backend).toBe("bullmq");
      await until(() => redis.resets() > 0, "the queue's first connections to be reset");
      redis.stopResetting();
      // A connection that was reset tries again about a second later, and is
      // accepted and left waiting for an answer.
      await until(() => redis.openConnections() > 0, "a connection to be accepted and left waiting");

      const { settled, ms } = await settleOf(() => closeAllQueues(), "closing the queue");
      value(settled);
      expect(ms).toBeLessThan(LATE_MS);
      await until(() => redis.openConnections() === 0, "the queue's connections to close");
      // Without the patch, each waiting connection's readiness wait fails as its
      // socket closes, just after this. Give every such failure time to arrive.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled, "rejections nothing handled").toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
      await closeAllQueues();
      await redis.close();
    }
  });
});
