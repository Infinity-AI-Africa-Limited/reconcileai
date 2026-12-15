/**
 * The queue deadlines against the real BullMQ, ioredis AND Redis, when Redis
 * stops answering partway through a session.
 *
 * jobQueue.redisNeverAnswers.test.ts covers a Redis that is never there. This
 * is the other outage: the connection is up and BullMQ is ready, then Redis
 * stops answering. It may be overloaded, stalled or cut off. Commands still
 * reach it, and it still acts on them, but no answer comes back.
 *
 * A proxy between the queue and the test Redis stands in for the outage. It
 * can hold Redis's answers back, and later let them through in order, as an
 * overloaded or cut-off Redis does. Or it can drop every connection and refuse
 * new ones until it comes back, as a restarting Redis does. Redis itself is
 * never paused: every *.redis.test.ts file shares one server, and
 * `CLIENT PAUSE` would stall the others.
 *
 * Beyond the deadlines, this proves what CLAUDE.md §10 says a deadline does
 * not do: it ends the caller's wait, not the command.
 *  - An enqueue refused on time is already in Redis, and runs once Redis answers.
 *  - A removal refused on time has already removed the job.
 *  - A redelivery refused on time still re-arms the failed job once Redis
 *    answers: the rest of its round trips run after the refusal.
 *  - An enqueue refused while Redis restarts has not reached Redis. ioredis
 *    holds it, sends it once it reconnects, and it runs.
 *  - Each is logged when it finally completes.
 * So a refusal means "not known to be done", never "not done".
 *
 * Skipped unless REDIS_URL is set. CI's Tests job runs it in its Redis step;
 * jobQueue.durability.redis.test.ts says how to run it locally.
 */
import net from "node:net";
import { performance } from "node:perf_hooks";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  allQueueStats,
  closeAllQueues,
  createQueue,
  QUEUE_OPERATION_TIMEOUT_MS,
  QueueOperationTimeoutError,
  type JobQueue,
} from "./jobQueue";

// Every wait below has its own watchdog, which names what it waited for.
// vitest's 5-second default would cut a slow run short with a bare timeout.
vi.setConfig({ testTimeout: 60_000 });

const REDIS_URL = process.env.REDIS_URL?.trim();

/** Unique per run: this test must never adopt another run's leftovers. */
const RUN = `test-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const QUEUE = `${RUN}-stops-answering`;
/** Configured as the Shopify webhook queue is: a redelivery re-arms a failed job. */
const REARMING_QUEUE = `${RUN}-stops-answering-rearm`;
/** How late an answer may be on a slow, loaded runner and still count as on time. */
const LATE_MS = 2_000;
/** How long before a wait is reported as unbounded. */
const WATCHDOG_MS = QUEUE_OPERATION_TIMEOUT_MS + 10_000;

interface RedisProxy {
  /** REDIS_URL with the proxy's address in place of Redis's. */
  url: string;
  /** Stop passing Redis's answers on. Commands still reach Redis, which still acts on them. */
  holdAnswers(): void;
  /** Pass on every held answer, in order, and every later one. */
  releaseAnswers(): void;
  /** Drop every connection and refuse new ones, as a Redis restarting does. */
  goDown(): Promise<void>;
  /** Accept connections again, at the same address. */
  comeBack(): Promise<void>;
  close(): Promise<void>;
}

function listen(server: net.Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port));
  });
}

async function redisProxy(redisUrl: string): Promise<RedisProxy> {
  const target = new URL(redisUrl);
  // A byte-for-byte proxy cannot carry TLS to a host it is not.
  if (target.protocol !== "redis:") throw new Error("this test's proxy forwards plain redis:// connections only");
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const port = Number(target.port || 6379);

  let holding = false;
  const held: Array<{ to: net.Socket; answer: Buffer }> = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((client) => {
    const redis = net.connect(port, host);
    for (const socket of [client, redis]) {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
    }
    // Either side closing closes the other, as one connection would.
    client.on("close", () => redis.destroy());
    redis.on("close", () => client.destroy());
    client.on("data", (command) => redis.write(command));
    redis.on("data", (answer) => {
      if (holding) held.push({ to: client, answer });
      else client.write(answer);
    });
  });
  const proxied = new URL(redisUrl);
  proxied.hostname = "127.0.0.1";
  proxied.port = String(await listen(server));
  let up = true;
  async function goDown(): Promise<void> {
    if (!up) return;
    up = false;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    for (const socket of sockets) socket.destroy();
    // Answers held for connections that no longer exist.
    held.length = 0;
    await closed;
  }
  return {
    url: proxied.toString(),
    holdAnswers() {
      holding = true;
    },
    releaseAnswers() {
      holding = false;
      for (const { to, answer } of held.splice(0)) if (!to.destroyed) to.write(answer);
    },
    goDown,
    async comeBack() {
      if (up) return;
      await listen(server, Number(proxied.port));
      up = true;
    },
    close: goDown,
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

async function until(check: () => boolean | Promise<boolean>, what: string, timeoutMs = WATCHDOG_MS): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe.skipIf(!REDIS_URL)("when Redis stops answering partway through a session", () => {
  let proxy: RedisProxy;
  let queue: JobQueue<unknown>;
  let rearming: JobQueue<{ delivery: number }>;
  /** The test's own view of Redis, straight to it rather than through the proxy. */
  let inspector: import("bullmq").Queue;
  let rearmingInspector: import("bullmq").Queue;
  /** Jobs the plain queue's worker has run, by name. */
  const ran: string[] = [];
  /** Deliveries the re-arming queue's worker has run. */
  const deliveriesRun: number[] = [];
  const warnings: string[] = [];

  const lateCompletionLogged = (operation: string, job: string) =>
    warnings.some((line) => line.includes(`${operation} of "${job}" completed after its deadline`));

  beforeAll(async () => {
    // Connection errors while the proxy is down are expected; nothing asserts on them.
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    });
    proxy = await redisProxy(REDIS_URL!);
    vi.stubEnv("REDIS_URL", proxy.url);
    // Both use the production deadline, not a test one.
    queue = await createQueue<unknown>(
      QUEUE,
      async (job) => {
        ran.push(job.name);
      },
      { uniqueJobNames: true, attempts: 1 },
    );
    rearming = await createQueue<{ delivery: number }>(
      REARMING_QUEUE,
      async (job) => {
        deliveriesRun.push(job.data.delivery);
        if (job.data.delivery === 1) throw new Error("the first delivery fails");
      },
      { uniqueJobNames: true, replaceFailedOnEnqueue: true, attempts: 1 },
    );
    expect(queue.backend).toBe("bullmq");
    expect(rearming.backend).toBe("bullmq");
    const { Queue } = await import("bullmq");
    inspector = new Queue(QUEUE, { connection: { url: REDIS_URL } as never });
    rearmingInspector = new Queue(REARMING_QUEUE, { connection: { url: REDIS_URL } as never });
  });

  // A test that fails mid-outage must not leave the next one, or the cleanup,
  // waiting on it.
  afterEach(async () => {
    proxy.releaseAnswers();
    await proxy.comeBack();
  });

  afterAll(async () => {
    proxy?.releaseAnswers();
    await proxy?.comeBack();
    await closeAllQueues();
    for (const view of [inspector, rearmingInspector]) {
      await view?.obliterate({ force: true }).catch(() => {});
      await view?.close();
    }
    await proxy?.close();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("should refuse an enqueue at its deadline, though Redis has queued the job, which runs once Redis answers", async () => {
    // The path through the proxy works: a job goes in, and runs.
    await queue.enqueue("before-the-stall", {});
    await until(() => ran.includes("before-the-stall"), "the job enqueued before the stall to run");

    proxy.holdAnswers();
    const { settled, ms } = await settleOf(() => queue.enqueue("during-the-stall", {}), "an enqueue");

    const refusal = rejection(settled);
    expect(refusal).toBeInstanceOf(QueueOperationTimeoutError);
    expect(refusal).toMatchObject({ operation: "enqueue", timeoutMs: QUEUE_OPERATION_TIMEOUT_MS });
    expect(ms).toBeLessThan(QUEUE_OPERATION_TIMEOUT_MS + LATE_MS);
    // Refused, yet queued: Redis acted on the command, and only its answer is
    // late. The job may even be active already, if the worker's request for its
    // next job reached Redis after it; the worker cannot run it until Redis's
    // answer arrives.
    expect(["waiting", "active"]).toContain(await inspector.getJobState("during-the-stall"));
    expect(ran).not.toContain("during-the-stall");

    proxy.releaseAnswers();
    await until(() => ran.includes("during-the-stall"), "the refused job to run once Redis answered");
    await until(() => lateCompletionLogged("enqueue", "during-the-stall"), "the late enqueue to be logged");
  });

  it("should refuse a removal at its deadline, though Redis has removed the job", async () => {
    await queue.enqueue("due-in-a-minute", {}, { delayMs: 60_000 });
    expect(await inspector.getJobState("due-in-a-minute")).toBe("delayed");

    proxy.holdAnswers();
    const { settled, ms } = await settleOf(() => queue.remove!("due-in-a-minute"), "a removal");

    const refusal = rejection(settled);
    expect(refusal).toBeInstanceOf(QueueOperationTimeoutError);
    expect(refusal).toMatchObject({ operation: "remove", timeoutMs: QUEUE_OPERATION_TIMEOUT_MS });
    expect(ms).toBeLessThan(QUEUE_OPERATION_TIMEOUT_MS + LATE_MS);
    // Refused, yet removed.
    expect(await inspector.getJob("due-in-a-minute")).toBeUndefined();

    proxy.releaseAnswers();
    await until(() => lateCompletionLogged("remove", "due-in-a-minute"), "the late removal to be logged");
  });

  it("should refuse a redelivery at its deadline, though the failed job is re-armed and runs again once Redis answers", async () => {
    await rearming.enqueue("delivery", { delivery: 1 });
    await until(async () => (await rearmingInspector.getJobState("delivery")) === "failed", "the first delivery to fail");

    proxy.holdAnswers();
    const { settled, ms } = await settleOf(() => rearming.enqueue("delivery", { delivery: 2 }), "a redelivery");

    const refusal = rejection(settled);
    expect(refusal).toBeInstanceOf(QueueOperationTimeoutError);
    expect(refusal).toMatchObject({ operation: "enqueue", timeoutMs: QUEUE_OPERATION_TIMEOUT_MS });
    expect(ms).toBeLessThan(QUEUE_OPERATION_TIMEOUT_MS + LATE_MS);
    // Nothing has changed yet: the re-arm is waiting on Redis's first answer.
    expect(await rearmingInspector.getJobState("delivery")).toBe("failed");

    proxy.releaseAnswers();
    // Its remaining round trips run after the refusal: the job is re-armed with
    // the redelivery's data, and runs.
    await until(() => deliveriesRun.includes(2), "the re-armed job to run once Redis answered");
    await until(() => lateCompletionLogged("enqueue", "delivery"), "the late redelivery to be logged");
    expect(deliveriesRun).toEqual([1, 2]);
  });

  it("should report the queue's count read as timed out, on time, and count it again once Redis answers", async () => {
    proxy.holdAnswers();
    const readMs = 300;
    const { settled, ms } = await settleOf(() => allQueueStats(readMs), "the health snapshot");

    expect(value(settled)[QUEUE]).toEqual({ backend: "bullmq", durable: true, error: "count read timed out" });
    expect(ms).toBeLessThan(readMs + LATE_MS);

    proxy.releaseAnswers();
    await until(
      async () => (await allQueueStats(1_000))[QUEUE]?.counts !== undefined,
      "the queue to be counted once Redis answered",
    );
  });

  it("should refuse an enqueue at its deadline while Redis restarts, and send it once Redis is back", async () => {
    await queue.enqueue("before-the-restart", {});
    await until(
      async () => (await inspector.getJobState("before-the-restart")) === "completed",
      "the job enqueued before the restart to complete",
    );

    await proxy.goDown();
    const { settled, ms } = await settleOf(() => queue.enqueue("during-the-restart", {}), "an enqueue");

    const refusal = rejection(settled);
    expect(refusal).toBeInstanceOf(QueueOperationTimeoutError);
    expect(refusal).toMatchObject({ operation: "enqueue", timeoutMs: QUEUE_OPERATION_TIMEOUT_MS });
    expect(ms).toBeLessThan(QUEUE_OPERATION_TIMEOUT_MS + LATE_MS);
    // Refused, and Redis has not received it. ioredis holds it and sends it
    // once it reconnects: from its offline queue if it saw the connection drop
    // first, or as an unanswered command it resends if it wrote it to the
    // dropped connection (`autoResendUnfulfilledCommands`, on by default).
    expect(await inspector.getJob("during-the-restart")).toBeUndefined();

    await proxy.comeBack();
    await until(() => ran.includes("during-the-restart"), "the refused job to run once Redis was back");
    await until(() => lateCompletionLogged("enqueue", "during-the-restart"), "the late enqueue to be logged");
  });
});
