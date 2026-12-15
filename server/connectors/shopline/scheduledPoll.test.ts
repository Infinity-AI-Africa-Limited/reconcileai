/**
 * The server's own schedule for the SHOPLINE 15-minute poll.
 *
 * The queue and the poll are stand-ins here, so these tests pin what this
 * module decides: when it polls on this instance, when it asks the shared queue
 * instead, and that a queued poll asks for the next one as it ends. That BullMQ
 * then runs one poll at a time across instances is proven against a real Redis
 * in server/shoplinePoll.redis.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueJob } from "../../jobQueue";

const state = vi.hoisted(() => ({
  env: { shoplineAppKey: "test-only-key", shoplineAppSecret: "test-only-secret" } as Record<string, string>,
  poll: vi.fn(),
  createQueue: vi.fn(),
}));

vi.mock("../../_core/env", () => ({ ENV: state.env }));
vi.mock("./scheduledSync", () => ({ runShoplinePoll: state.poll }));
vi.mock("../../jobQueue", () => ({ createQueue: state.createQueue }));

type Handler = (job: QueueJob<{ requestedAt: string }>) => Promise<void>;

const POLLED = {
  ok: true,
  storesProcessed: 2,
  successCount: 2,
  failCount: 0,
  caughtUpCount: 2,
  webhookReplay: null,
  catchUpRewind: null,
  totalOrders: 3,
  totalPayments: 1,
  totalPayouts: 0,
  totalExceptions: 0,
  totalUndatedSkipped: 0,
  durationMs: 5,
  reports: [],
};

/** A poll that holds until released, so a test can act while it runs. */
function heldPoll() {
  const releases: Array<() => void> = [];
  state.poll.mockImplementation(() => new Promise((resolve) => releases.push(() => resolve(POLLED))));
  return { release: () => releases.shift()?.() };
}

/** The queue the factory hands back, and the handler it was built with. */
function stubQueue() {
  const built: { handler?: Handler; options?: Record<string, unknown> } = {};
  const queue = { backend: "bullmq" as const, enqueue: vi.fn(async () => {}), stats: vi.fn(), close: vi.fn() };
  state.createQueue.mockImplementation(async (_name: string, handler: Handler, options: Record<string, unknown>) => {
    built.handler = handler;
    built.options = options;
    return queue;
  });
  return { queue, built };
}

const job: QueueJob<{ requestedAt: string }> = { name: "poll", data: { requestedAt: "2026-12-15T00:00:00.000Z" }, attempt: 1 };

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.stubEnv("REDIS_URL", "");
  state.env.shoplineAppKey = "test-only-key";
  state.env.shoplineAppSecret = "test-only-secret";
  state.poll.mockReset().mockResolvedValue(POLLED);
  state.createQueue.mockReset();
  for (const method of ["log", "info", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("when SHOPLINE app credentials are not configured", () => {
  it("should not start, so no timer is set and nothing polls", async () => {
    state.env.shoplineAppSecret = "";
    const { startShoplinePollLoop } = await import("./scheduledPoll");
    expect(startShoplinePollLoop({ firstDelayMs: 1_000, intervalMs: 1_000 })).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(state.poll).not.toHaveBeenCalled();
  });
});

describe("when maintenance has already begun", () => {
  it("should refuse to start, setting no timer", async () => {
    const { startShoplinePollLoop } = await import("./scheduledPoll");
    const { applicationLifecycle } = await import("../../maintenance/lifecycle");
    applicationLifecycle.beginDrain();
    expect(startShoplinePollLoop({ firstDelayMs: 1_000, intervalMs: 1_000 })).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("when there is no Redis", () => {
  it("should poll on this instance after the first delay, then once an interval", async () => {
    const { startShoplinePollLoop } = await import("./scheduledPoll");
    expect(startShoplinePollLoop({ firstDelayMs: 1_000, intervalMs: 60_000 })).toBe(true);
    await vi.advanceTimersByTimeAsync(999);
    expect(state.poll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(state.poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(state.poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.poll).toHaveBeenCalledTimes(2);
    expect(state.createQueue).not.toHaveBeenCalled();
  });

  it("should not start a second poll here while one is still running", async () => {
    const poll = heldPoll();
    const { startShoplinePollLoop } = await import("./scheduledPoll");
    startShoplinePollLoop({ firstDelayMs: 1_000, intervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(state.poll).toHaveBeenCalledTimes(1);
    poll.release();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.poll).toHaveBeenCalledTimes(2);
  });

  it("should start once however often it is asked to start", async () => {
    const { startShoplinePollLoop } = await import("./scheduledPoll");
    startShoplinePollLoop({ firstDelayMs: 1_000, intervalMs: 60_000 });
    startShoplinePollLoop({ firstDelayMs: 1_000, intervalMs: 60_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.poll).toHaveBeenCalledTimes(1);
  });

  it("should log what the poll did as counts", async () => {
    const { startShoplinePollLoop } = await import("./scheduledPoll");
    startShoplinePollLoop({ firstDelayMs: 1_000, intervalMs: 60_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(console.log).toHaveBeenCalledWith(
      "[shopline-poll] ran",
      expect.objectContaining({ code: "shopline_poll_completed", trigger: "instance", stores: 2, orders: 3, payments: 1 }),
    );
  });
});

describe("when Redis is configured", () => {
  beforeEach(() => {
    vi.stubEnv("REDIS_URL", "redis://127.0.0.1:6379");
  });

  it("should ask the shared queue for a poll an interval away, under the one platform key, and run nothing itself", async () => {
    const { queue, built } = stubQueue();
    const { startShoplinePollLoop, SHOPLINE_POLL_QUEUE, SHOPLINE_POLL_COALESCE_KEY } = await import("./scheduledPoll");
    startShoplinePollLoop({ firstDelayMs: 1_000, intervalMs: 60_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.createQueue).toHaveBeenCalledTimes(1);
    expect(state.createQueue.mock.calls[0][0]).toBe(SHOPLINE_POLL_QUEUE);
    // Durable or nothing: an in-process fallback would hold the next poll's
    // entry for ever and fail every shutdown.
    expect(built.options).toMatchObject({ requireDurable: true });
    expect(queue.enqueue).toHaveBeenCalledWith(
      "poll",
      expect.objectContaining({ requestedAt: expect.any(String) }),
      { coalesceKey: SHOPLINE_POLL_COALESCE_KEY, delayMs: 60_000 },
    );
    expect(state.poll).not.toHaveBeenCalled();

    // Every interval after: another request, on the same queue.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(queue.enqueue).toHaveBeenCalledTimes(2);
    expect(state.createQueue).toHaveBeenCalledTimes(1);
    expect(state.poll).not.toHaveBeenCalled();
  });

  describe("and the poll queue cannot be reached", () => {
    it("should poll on this instance instead, so the safety net does not stop with Redis", async () => {
      const { queue } = stubQueue();
      queue.enqueue.mockRejectedValue(new Error("test-only: enqueue did not complete within 3000ms"));
      const { startShoplinePollLoop } = await import("./scheduledPoll");
      startShoplinePollLoop({ firstDelayMs: 1_000, intervalMs: 60_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.poll).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining("polling on this instance instead"),
        expect.objectContaining({ code: "shopline_poll_queue_unavailable" }),
      );
    });

    it("should poll here, and build the queue again next time, when the queue cannot be built", async () => {
      const { queue } = stubQueue();
      state.createQueue.mockRejectedValueOnce(new Error("test-only: durable BullMQ processing is required but unavailable"));
      const { startShoplinePollLoop } = await import("./scheduledPoll");
      startShoplinePollLoop({ firstDelayMs: 1_000, intervalMs: 60_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(state.poll).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60_000);
      // The refusal was not cached: the second tick built the queue and asked it.
      expect(state.createQueue).toHaveBeenCalledTimes(2);
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
      expect(state.poll).toHaveBeenCalledTimes(1);
    });

    it("should not poll here when the refusal is the maintenance fence", async () => {
      const { queue } = stubQueue();
      const { startShoplinePollLoop } = await import("./scheduledPoll");
      const { MaintenanceAdmissionError } = await import("../../maintenance/lifecycle");
      queue.enqueue.mockRejectedValue(new MaintenanceAdmissionError());
      startShoplinePollLoop({ firstDelayMs: 1_000, intervalMs: 60_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(queue.enqueue).toHaveBeenCalledTimes(1);
      expect(state.poll).not.toHaveBeenCalled();
    });
  });
});

describe("when a queued poll runs", () => {
  beforeEach(() => {
    vi.stubEnv("REDIS_URL", "redis://127.0.0.1:6379");
  });

  it("should run the poll once, then ask for the next one an interval later, before the job ends", async () => {
    const poll = heldPoll();
    const { queue, built } = stubQueue();
    const { createShoplinePollQueue, SHOPLINE_POLL_COALESCE_KEY } = await import("./scheduledPoll");
    await createShoplinePollQueue({ intervalMs: 60_000 });
    let ended = false;
    const running = built.handler!(job).then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.poll).toHaveBeenCalledTimes(1);
    // Not while the poll runs: asked for as it ends, so BullMQ keeps the
    // request as this job's one follow-up and creates it when the job finishes.
    expect(queue.enqueue).not.toHaveBeenCalled();
    expect(ended).toBe(false);

    // Recorded, not asserted, inside: the handler swallows a failing request.
    let endedWhenAsked: boolean | undefined;
    queue.enqueue.mockImplementation(async () => {
      endedWhenAsked = ended;
    });
    poll.release();
    await running;
    expect(endedWhenAsked).toBe(false);
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(queue.enqueue).toHaveBeenCalledWith(
      "poll",
      expect.objectContaining({ requestedAt: expect.any(String) }),
      { coalesceKey: SHOPLINE_POLL_COALESCE_KEY, delayMs: 60_000 },
    );
    expect(state.poll).toHaveBeenCalledTimes(1);
  });

  it("should still ask for the next one when the poll fails, and end the job normally", async () => {
    state.poll.mockRejectedValue(new Error("test-only: database unavailable"));
    const { queue, built } = stubQueue();
    const { createShoplinePollQueue } = await import("./scheduledPoll");
    await createShoplinePollQueue({ intervalMs: 60_000 });
    await expect(built.handler!(job)).resolves.toBeUndefined();
    expect(queue.enqueue).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(
      "[shopline-poll] poll failed",
      expect.objectContaining({ code: "shopline_poll_failed", trigger: "queue" }),
    );
  });

  it("should end the job normally, without polling again here, when the next one cannot be asked for", async () => {
    const { queue, built } = stubQueue();
    queue.enqueue.mockRejectedValue(new Error("test-only: enqueue did not complete within 3000ms"));
    const { createShoplinePollQueue } = await import("./scheduledPoll");
    await createShoplinePollQueue({ intervalMs: 60_000 });
    await expect(built.handler!(job)).resolves.toBeUndefined();
    expect(state.poll).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("could not ask for the next poll"),
      expect.objectContaining({ code: "shopline_poll_rearm_failed" }),
    );
  });
});
