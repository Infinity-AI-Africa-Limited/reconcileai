/**
 * The schedules the server keeps (scheduledChain.ts), for the cadence the
 * SHOPLINE poll does not use: runs anchored to fixed UTC times. The interval
 * cadence is pinned by the poll's own tests (pollSchedule.test.ts and
 * shoplinePoll.redis.test.ts), which run on this module unchanged.
 *
 * The queue and the work are stand-ins; nothing connects to Redis or a
 * database. What BullMQ makes of the bookings across instances is pinned
 * against a real Redis in scheduledChain.redis.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Payload = { reason: string; requestedAt: string };
type Handler = (job: { name: string; data: Payload; attempt: number }) => Promise<void>;

const state = vi.hoisted(() => ({
  createQueue: vi.fn(),
  enqueue: vi.fn(),
  close: vi.fn(),
  handlers: [] as Array<(job: { name: string; data: { reason: string; requestedAt: string }; attempt: number }) => Promise<void>>,
}));

vi.mock("./jobQueue", () => ({ createQueue: state.createQueue }));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const DAILY_0220 = { kind: "anchored" as const, periodMs: DAY, offsetMs: 2 * HOUR + 20 * MINUTE };
const SIX_HOURLY_0140 = { kind: "anchored" as const, periodMs: 6 * HOUR, offsetMs: HOUR + 40 * MINUTE };

const PRODUCTION = { NODE_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "production" };
const WITH_REDIS = { ...PRODUCTION, REDIS_URL: "redis://synthetic.invalid:6379" };

const at = (iso: string) => new Date(iso);
const load = () => import("./scheduledChain");

describe("when the next anchored time is worked out", () => {
  it.each([
    ["before today's time", "2026-12-04T01:00:00Z", "2026-12-04T02:20:00Z"],
    ["exactly at today's time", "2026-12-04T02:20:00Z", "2026-12-05T02:20:00Z"],
    ["after today's time", "2026-12-04T03:00:00Z", "2026-12-05T02:20:00Z"],
    ["late on the last day of a month", "2026-12-31T23:59:00Z", "2027-01-01T02:20:00Z"],
  ])("should give the next 02:20 UTC for a daily schedule, %s", async (_when, from, expected) => {
    const { nextAnchorAfter } = await load();
    expect(nextAnchorAfter(at(from), DAILY_0220.periodMs, DAILY_0220.offsetMs).toISOString()).toBe(
      at(expected).toISOString(),
    );
  });

  it.each([
    ["2026-12-04T00:00:00Z", "2026-12-04T01:40:00Z"],
    ["2026-12-04T01:40:00Z", "2026-12-04T07:40:00Z"],
    ["2026-12-04T08:00:00Z", "2026-12-04T13:40:00Z"],
    ["2026-12-04T19:41:00Z", "2026-12-05T01:40:00Z"],
  ])("should give the next of 01:40, 07:40, 13:40 and 19:40 UTC after %s", async (from, expected) => {
    const { nextAnchorAfter } = await load();
    expect(nextAnchorAfter(at(from), SIX_HOURLY_0140.periodMs, SIX_HOURLY_0140.offsetMs).toISOString()).toBe(
      at(expected).toISOString(),
    );
  });
});

describe("when an anchored run books its successor", () => {
  it("should book the next day's time, counted from now, as it starts and as it ends", async () => {
    const { successorDelayMs } = await load();
    const startedAt = at("2026-12-04T02:20:00.050Z");
    expect(successorDelayMs(DAILY_0220, startedAt, startedAt)).toBe(DAY - 50);
    // Ended four minutes later: BullMQ counts this delay from the end, so the
    // successor still falls on tomorrow's 02:20.
    expect(successorDelayMs(DAILY_0220, startedAt, at("2026-12-04T02:24:00.050Z"))).toBe(DAY - 4 * MINUTE - 50);
  });

  it("should not book the time it is already in when it started a moment early", async () => {
    const { successorDelayMs } = await load();
    // A worker whose clock runs a second fast starts the 02:20 run at 02:19:59.
    const startedAt = at("2026-12-04T02:19:59Z");
    expect(successorDelayMs(DAILY_0220, startedAt, startedAt)).toBe(DAY + 1000);
  });

  it("should book the next time at least half a period after a run that started late", async () => {
    const { successorDelayMs } = await load();
    // The 01:40 slot ran at 03:00, after an outage: the next is 07:40, not 03:00 + 6h.
    const startedAt = at("2026-12-04T03:00:00Z");
    expect(successorDelayMs(SIX_HOURLY_0140, startedAt, startedAt)).toBe(4 * HOUR + 40 * MINUTE);
  });

  it("should never ask for a negative delay", async () => {
    const { successorDelayMs } = await load();
    // A run that outlasted its successor's time: book it at once.
    expect(successorDelayMs(SIX_HOURLY_0140, at("2026-12-04T01:40:00Z"), at("2026-12-04T09:00:00Z"))).toBe(0);
  });
});

describe("when an instance asks for an anchored run", () => {
  it("should ask for the next anchored time, never for one now", async () => {
    const { requestDelayMs } = await load();
    expect(requestDelayMs(DAILY_0220, at("2026-12-04T14:00:00Z"))).toBe(12 * HOUR + 20 * MINUTE);
    expect(requestDelayMs(SIX_HOURLY_0140, at("2026-12-04T07:40:00Z"))).toBe(6 * HOUR);
  });
});

describe("when an anchored schedule is started", () => {
  const run = vi.fn();

  async function define() {
    const { defineScheduledChain } = await load();
    return defineScheduledChain({
      queue: "test-anchored",
      key: "test-anchored",
      jobName: "anchored",
      label: "test-anchored",
      code: "test_anchored",
      noun: "anchored run",
      cadence: DAILY_0220,
      run,
    });
  }

  let logs: { log: ReturnType<typeof vi.spyOn>; info: ReturnType<typeof vi.spyOn>; error: ReturnType<typeof vi.spyOn> };
  let chain: Awaited<ReturnType<typeof define>> | null = null;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    vi.setSystemTime(at("2026-12-04T14:00:00Z"));
    state.handlers.length = 0;
    state.enqueue.mockReset().mockResolvedValue(undefined);
    state.close.mockReset().mockResolvedValue(undefined);
    run.mockReset().mockResolvedValue(undefined);
    state.createQueue.mockReset().mockImplementation(async (_name: string, handler: Handler) => {
      state.handlers.push(handler);
      return { backend: "bullmq", enqueue: state.enqueue, stats: vi.fn(), close: state.close };
    });
    logs = {
      log: vi.spyOn(console, "log").mockImplementation(() => {}),
      info: vi.spyOn(console, "info").mockImplementation(() => {}),
      error: vi.spyOn(console, "error").mockImplementation(() => {}),
    };
  });

  afterEach(async () => {
    await chain?.reset();
    chain = null;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  const delays = () => state.enqueue.mock.calls.map((call) => [(call[1] as Payload).reason, (call[2] as { delayMs: number }).delayMs]);

  describe("with Redis", () => {
    it("should book the next anchored time at boot, and let the queue run it", async () => {
      chain = await define();
      expect(chain.start({ env: WITH_REDIS })).toBe("queue");
      await vi.advanceTimersByTimeAsync(0);

      expect(delays()).toEqual([["boot", 12 * HOUR + 20 * MINUTE]]);
      expect(state.enqueue.mock.calls[0][0]).toBe("anchored");
      expect(state.enqueue.mock.calls[0][2]).toMatchObject({ coalesceKey: "test-anchored" });
      expect(run).not.toHaveBeenCalled();
    });

    it("should book the next day's time from the start of each run and again from its end", async () => {
      chain = await define();
      chain.start({ env: WITH_REDIS });
      await vi.advanceTimersByTimeAsync(0);
      state.enqueue.mockClear();
      vi.setSystemTime(at("2026-12-05T02:20:00Z"));
      run.mockImplementation(async () => {
        vi.setSystemTime(at("2026-12-05T02:23:00Z"));
      });

      await state.handlers[0]({ name: "anchored", data: { reason: "next", requestedAt: "" }, attempt: 1 });

      expect(run).toHaveBeenCalledTimes(1);
      expect(delays()).toEqual([
        ["next", DAY],
        ["next", DAY - 3 * MINUTE],
      ]);
    });

    it("should still book its successor, and say so, when a request rather than a booking started it", async () => {
      chain = await define();
      chain.start({ env: WITH_REDIS });
      await vi.advanceTimersByTimeAsync(0);
      run.mockRejectedValue(new Error("synthetic: database unavailable"));

      await state.handlers[0]({ name: "anchored", data: { reason: "watchdog", requestedAt: "" }, attempt: 1 });

      const codes = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.map((call: unknown[]) => (call[1] as { code?: string })?.code);
      expect(codes(logs.info)).toContain("test_anchored_chain_started");
      expect(codes(logs.error)).toContain("test_anchored_failed");
      expect(delays().filter(([reason]) => reason === "next")).toHaveLength(2);
    });
  });

  describe("without Redis", () => {
    it("should run at the anchored time, not at boot, and then once a day", async () => {
      chain = await define();
      expect(chain.start({ env: PRODUCTION })).toBe("timer");

      await vi.advanceTimersByTimeAsync(12 * HOUR + 20 * MINUTE - 1);
      expect(run).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(run).toHaveBeenCalledTimes(1);
      expect(new Date().toISOString()).toBe("2026-12-05T02:20:00.000Z");

      await vi.advanceTimersByTimeAsync(DAY);
      expect(run).toHaveBeenCalledTimes(2);
      expect(state.createQueue).not.toHaveBeenCalled();
    });

    it("should stop running when the server shuts down", async () => {
      chain = await define();
      chain.start({ env: PRODUCTION });
      chain.stop();

      await vi.advanceTimersByTimeAsync(3 * DAY);
      expect(run).not.toHaveBeenCalled();
    });
  });

  describe("outside the deployed production service", () => {
    it("should not schedule it, and say why", async () => {
      chain = await define();
      expect(chain.start({ env: { ...WITH_REDIS, RAILWAY_ENVIRONMENT_NAME: "pr-250" } })).toBeNull();
      await vi.advanceTimersByTimeAsync(2 * DAY);

      expect(state.createQueue).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(logs.log).toHaveBeenCalledWith(
        expect.stringContaining("not the deployed production service"),
        expect.objectContaining({ code: "test_anchored_disabled" }),
      );
    });
  });
});
