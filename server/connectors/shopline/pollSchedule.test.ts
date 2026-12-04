/**
 * How the server schedules the SHOPLINE poll (pollSchedule.ts). The queue and
 * the poll are stand-ins, and nothing connects to Redis or a database.
 *
 * These pin where the schedule starts, and what this instance asks for and
 * when. What BullMQ makes of those requests across instances (once per
 * interval, absorbed while booked, a lost chain restarted) is pinned against a
 * real Redis in server/shoplinePoll.redis.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Payload = { reason: string; requestedAt: string };
type Handler = (job: { name: string; data: Payload; attempt: number }) => Promise<void>;

const state = vi.hoisted(() => ({
  env: { shoplineAppKey: "synthetic-key", shoplineAppSecret: "synthetic-secret" },
  createQueue: vi.fn(),
  enqueue: vi.fn(),
  close: vi.fn(),
  handlers: [] as Array<(job: { name: string; data: { reason: string; requestedAt: string }; attempt: number }) => Promise<void>>,
  runShoplinePoll: vi.fn(),
}));

vi.mock("../../_core/env", () => ({ ENV: state.env }));
vi.mock("../../jobQueue", () => ({ createQueue: state.createQueue }));
vi.mock("./scheduledSync", () => ({ runShoplinePoll: state.runShoplinePoll }));

const MINUTE = 60_000;
const INTERVAL = 15 * MINUTE;

/** The deployed production service, as Railway runs it. */
const PRODUCTION = { NODE_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "production" };
const WITH_REDIS = { ...PRODUCTION, REDIS_URL: "redis://synthetic.invalid:6379" };

const load = () => import("./pollSchedule");

let logs: {
  log: ReturnType<typeof vi.spyOn>;
  info: ReturnType<typeof vi.spyOn>;
  warn: ReturnType<typeof vi.spyOn>;
  error: ReturnType<typeof vi.spyOn>;
};

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  state.env.shoplineAppKey = "synthetic-key";
  state.env.shoplineAppSecret = "synthetic-secret";
  state.handlers.length = 0;
  state.enqueue.mockReset().mockResolvedValue(undefined);
  state.close.mockReset().mockResolvedValue(undefined);
  state.runShoplinePoll.mockReset().mockResolvedValue({});
  state.createQueue.mockReset().mockImplementation(async (_name: string, handler: Handler) => {
    state.handlers.push(handler);
    return { backend: "bullmq", enqueue: state.enqueue, stats: vi.fn(), close: state.close };
  });
  logs = {
    log: vi.spyOn(console, "log").mockImplementation(() => {}),
    info: vi.spyOn(console, "info").mockImplementation(() => {}),
    warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
    error: vi.spyOn(console, "error").mockImplementation(() => {}),
  };
});

afterEach(async () => {
  const { __resetShoplinePollSchedule } = await load();
  await __resetShoplinePollSchedule();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** The [name, payload, options] of every request so far. */
const requests = () =>
  state.enqueue.mock.calls.map(([name, payload, options]) => ({
    name: name as string,
    reason: (payload as Payload).reason,
    coalesceKey: (options as { coalesceKey?: string }).coalesceKey,
    delayMs: (options as { delayMs?: number }).delayMs ?? 0,
  }));

const loggedCode = (spy: ReturnType<typeof vi.spyOn>, code: string) =>
  spy.mock.calls.some((call: unknown[]) => (call[1] as { code?: string } | undefined)?.code === code);

describe("when the process is not the deployed production service", () => {
  // Each can hold the SHOPLINE keys and production's DATABASE_URL: a laptop's
  // .env names production, and a Railway PR or staging environment copies
  // production's variables. Polling from there would act on production's
  // stores from unmerged code.
  it.each([
    ["a developer's dev server", { NODE_ENV: "development", REDIS_URL: WITH_REDIS.REDIS_URL }],
    ["`pnpm start` off Railway", { NODE_ENV: "production" }],
    ["a Railway PR environment", { ...WITH_REDIS, RAILWAY_ENVIRONMENT_NAME: "pr-248" }],
    ["a Railway staging environment", { ...PRODUCTION, RAILWAY_ENVIRONMENT_NAME: "staging" }],
    ["an on-premise install", { ...WITH_REDIS, DEPLOYMENT_MODE: "on_premise" }],
    ["a test run", { ...WITH_REDIS, VITEST: "true" }],
  ])("should not schedule the poll in %s", async (_where, env) => {
    const { startShoplinePollSchedule } = await load();

    expect(startShoplinePollSchedule({ env })).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * INTERVAL);

    expect(state.createQueue).not.toHaveBeenCalled();
    expect(state.runShoplinePoll).not.toHaveBeenCalled();
  });

  it("should say why in the log, so a deploy that did not start it can tell", async () => {
    const { startShoplinePollSchedule } = await load();

    startShoplinePollSchedule({ env: { ...WITH_REDIS, RAILWAY_ENVIRONMENT_NAME: "pr-248" } });

    expect(logs.log).toHaveBeenCalledWith(
      expect.stringContaining("not the deployed production service"),
      expect.objectContaining({ code: "shopline_poll_disabled" }),
    );
  });

  it("should not schedule the poll under the real environment of a test run", async () => {
    const { startShoplinePollSchedule } = await load();
    expect(startShoplinePollSchedule()).toBeNull();
  });
});

describe("when the SHOPLINE app's credentials are not configured", () => {
  it("should not schedule the poll at all", async () => {
    state.env.shoplineAppSecret = "";
    const { startShoplinePollSchedule } = await load();

    expect(startShoplinePollSchedule({ env: WITH_REDIS })).toBeNull();
    await vi.advanceTimersByTimeAsync(2 * INTERVAL);

    expect(state.createQueue).not.toHaveBeenCalled();
    expect(state.runShoplinePoll).not.toHaveBeenCalled();
  });
});

describe("when Redis is configured", () => {
  it("should ask the shared queue for a poll a minute or two after boot, under the platform's one key", async () => {
    const { startShoplinePollSchedule, SHOPLINE_POLL_QUEUE, SHOPLINE_POLL_KEY } = await load();

    expect(startShoplinePollSchedule({ env: WITH_REDIS })).toBe("queue");
    await vi.advanceTimersByTimeAsync(0);

    expect(state.createQueue).toHaveBeenCalledWith(
      SHOPLINE_POLL_QUEUE,
      expect.any(Function),
      expect.objectContaining({ requireDurable: true, attempts: 1, concurrency: 1 }),
    );
    expect(requests()).toHaveLength(1);
    const [boot] = requests();
    expect(boot).toMatchObject({ name: "poll", reason: "boot", coalesceKey: SHOPLINE_POLL_KEY });
    expect(boot.delayMs).toBeGreaterThanOrEqual(MINUTE);
    expect(boot.delayMs).toBeLessThan(2 * MINUTE);
    // The queue runs it, not this process.
    expect(state.runShoplinePoll).not.toHaveBeenCalled();
  });

  it("should return at once, waiting on no Redis connection", async () => {
    let built!: (queue: unknown) => void;
    state.createQueue.mockImplementation(() => new Promise((resolve) => { built = resolve; }));
    const { startShoplinePollSchedule } = await load();

    expect(startShoplinePollSchedule({ env: WITH_REDIS })).toBe("queue");
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(state.enqueue).not.toHaveBeenCalled();

    // Redis answers at last: the boot request goes out then.
    built({ backend: "bullmq", enqueue: state.enqueue, stats: vi.fn(), close: state.close });
    await vi.advanceTimersByTimeAsync(0);
    expect(requests().map((r) => r.reason)).toEqual(["boot"]);
  });

  it("should ask again every five minutes, so a lost booking is replaced", async () => {
    const { startShoplinePollSchedule, SHOPLINE_POLL_WATCHDOG_MS } = await load();
    startShoplinePollSchedule({ env: WITH_REDIS });
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(SHOPLINE_POLL_WATCHDOG_MS);
    await vi.advanceTimersByTimeAsync(SHOPLINE_POLL_WATCHDOG_MS);

    expect(SHOPLINE_POLL_WATCHDOG_MS).toBe(5 * MINUTE);
    expect(requests().map((r) => r.reason)).toEqual(["boot", "watchdog", "watchdog"]);
    for (const request of requests()) expect(request.delayMs).toBeLessThan(2 * MINUTE);
    expect(state.createQueue).toHaveBeenCalledTimes(1);
  });

  it("should build the queue again on the next request after a failed build", async () => {
    state.createQueue.mockRejectedValueOnce(new Error("synthetic: bullmq unavailable"));
    const { startShoplinePollSchedule, SHOPLINE_POLL_WATCHDOG_MS } = await load();
    startShoplinePollSchedule({ env: WITH_REDIS });
    await vi.advanceTimersByTimeAsync(0);
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(loggedCode(logs.error, "shopline_poll_queue_unavailable")).toBe(true);

    await vi.advanceTimersByTimeAsync(SHOPLINE_POLL_WATCHDOG_MS);

    expect(state.createQueue).toHaveBeenCalledTimes(2);
    expect(requests().map((r) => r.reason)).toEqual(["watchdog"]);
  });

  it("should log a request the queue refused, and not throw", async () => {
    state.enqueue.mockRejectedValue(new Error("synthetic: enqueue did not complete within 3000ms"));
    const { startShoplinePollSchedule } = await load();

    startShoplinePollSchedule({ env: WITH_REDIS });
    await vi.advanceTimersByTimeAsync(0);

    expect(loggedCode(logs.warn, "shopline_poll_request_failed")).toBe(true);
  });

  it("should start once per process", async () => {
    const { startShoplinePollSchedule } = await load();

    expect(startShoplinePollSchedule({ env: WITH_REDIS })).toBe("queue");
    expect(startShoplinePollSchedule({ env: WITH_REDIS })).toBe("queue");
    await vi.advanceTimersByTimeAsync(0);

    expect(state.createQueue).toHaveBeenCalledTimes(1);
    expect(requests()).toHaveLength(1);
  });

  it("should stop asking when the server shuts down", async () => {
    const { startShoplinePollSchedule, stopShoplinePollSchedule } = await load();
    startShoplinePollSchedule({ env: WITH_REDIS });
    await vi.advanceTimersByTimeAsync(0);

    stopShoplinePollSchedule();
    await vi.advanceTimersByTimeAsync(4 * INTERVAL);

    expect(requests()).toHaveLength(1);
  });
});

describe("when a poll runs on the shared queue", () => {
  async function pollHandler(): Promise<Handler> {
    const { startShoplinePollSchedule } = await load();
    startShoplinePollSchedule({ env: WITH_REDIS });
    await vi.advanceTimersByTimeAsync(0);
    state.enqueue.mockClear();
    return state.handlers[0];
  }

  const booked = (reason: string) => ({ name: "poll", data: { reason, requestedAt: new Date().toISOString() }, attempt: 1 });

  it("should book its successor an interval after it ends, before polling and again after", async () => {
    const handler = await pollHandler();
    const order: string[] = [];
    state.enqueue.mockImplementation(async (_name: string, payload: Payload, options: { delayMs: number }) => {
      order.push(`book ${payload.reason} in ${options.delayMs}ms`);
    });
    state.runShoplinePoll.mockImplementation(async () => {
      order.push("poll");
      return {};
    });

    await handler(booked("next"));

    expect(order).toEqual([`book next in ${INTERVAL}ms`, "poll", `book next in ${INTERVAL}ms`]);
    expect(state.runShoplinePoll).toHaveBeenCalledWith({ trigger: "server" });
  });

  it("should still book its successor, and not fail, when the poll throws", async () => {
    const handler = await pollHandler();
    state.runShoplinePoll.mockRejectedValue(new Error("synthetic: database unavailable"));

    await expect(handler(booked("next"))).resolves.toBeUndefined();

    expect(requests().map((r) => [r.reason, r.delayMs])).toEqual([
      ["next", INTERVAL],
      ["next", INTERVAL],
    ]);
    expect(loggedCode(logs.error, "shopline_poll_failed")).toBe(true);
  });

  it("should still poll, and not fail, when Redis refuses its bookings", async () => {
    const handler = await pollHandler();
    state.enqueue.mockRejectedValue(new Error("synthetic: enqueue did not complete within 3000ms"));

    await expect(handler(booked("next"))).resolves.toBeUndefined();

    expect(state.runShoplinePoll).toHaveBeenCalledTimes(1);
    expect(loggedCode(logs.warn, "shopline_poll_request_failed")).toBe(true);
  });

  it("should say so when a request, not a booking, started the run", async () => {
    const handler = await pollHandler();

    await handler(booked("next"));
    expect(loggedCode(logs.info, "shopline_poll_chain_started")).toBe(false);

    await handler(booked("watchdog"));
    expect(loggedCode(logs.info, "shopline_poll_chain_started")).toBe(true);
  });
});

describe("when Redis is not configured", () => {
  it("should poll in this process a minute or two after boot, then every interval, building no queue", async () => {
    const { startShoplinePollSchedule } = await load();

    expect(startShoplinePollSchedule({ env: PRODUCTION })).toBe("timer");
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(state.runShoplinePoll).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MINUTE + 1);
    expect(state.runShoplinePoll).toHaveBeenCalledTimes(1);
    expect(state.runShoplinePoll).toHaveBeenCalledWith({ trigger: "server" });

    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(state.runShoplinePoll).toHaveBeenCalledTimes(2);
    expect(state.createQueue).not.toHaveBeenCalled();
  });

  it("should not start a poll while the last one is still running", async () => {
    let finish!: () => void;
    state.runShoplinePoll.mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { startShoplinePollSchedule } = await load();
    startShoplinePollSchedule({ env: PRODUCTION, firstDelayMs: MINUTE });

    await vi.advanceTimersByTimeAsync(MINUTE + 2 * INTERVAL);
    expect(state.runShoplinePoll).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(INTERVAL);
    expect(state.runShoplinePoll).toHaveBeenCalledTimes(2);
  });

  it("should keep polling after a poll fails", async () => {
    state.runShoplinePoll.mockRejectedValueOnce(new Error("synthetic: database unavailable"));
    const { startShoplinePollSchedule } = await load();
    startShoplinePollSchedule({ env: PRODUCTION, firstDelayMs: MINUTE });

    await vi.advanceTimersByTimeAsync(MINUTE + INTERVAL);

    expect(state.runShoplinePoll).toHaveBeenCalledTimes(2);
    expect(loggedCode(logs.error, "shopline_poll_failed")).toBe(true);
  });

  it("should stop polling when the server shuts down", async () => {
    const { startShoplinePollSchedule, stopShoplinePollSchedule } = await load();
    startShoplinePollSchedule({ env: PRODUCTION, firstDelayMs: MINUTE });
    await vi.advanceTimersByTimeAsync(MINUTE);

    stopShoplinePollSchedule();
    await vi.advanceTimersByTimeAsync(4 * INTERVAL);

    expect(state.runShoplinePoll).toHaveBeenCalledTimes(1);
  });
});
