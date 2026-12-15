/**
 * How the server schedules the SHOPLINE daily batch (dailyBatchSchedule.ts) and
 * webhook reconciler (webhookReconcilerSchedule.ts): what each runs, when, under
 * which queue and key, and where neither starts. The machinery they share is
 * pinned in server/scheduledChain.test.ts; the queue and the work here are
 * stand-ins, and nothing connects to Redis or a database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Payload = { reason: string; requestedAt: string };
type Handler = (job: { name: string; data: Payload; attempt: number }) => Promise<void>;

const state = vi.hoisted(() => ({
  env: { shoplineAppKey: "synthetic-key", shoplineAppSecret: "synthetic-secret", appUrl: "https://app.example.test" },
  createQueue: vi.fn(),
  enqueue: vi.fn(),
  close: vi.fn(),
  handlers: [] as Array<(job: { name: string; data: { reason: string; requestedAt: string }; attempt: number }) => Promise<void>>,
  runShoplineDailyBatch: vi.fn(),
  runShoplineWebhookReconciler: vi.fn(),
}));

vi.mock("../../_core/env", () => ({ ENV: state.env }));
vi.mock("../../jobQueue", () => ({ createQueue: state.createQueue }));
vi.mock("./scheduledSync", () => ({
  runShoplineDailyBatch: state.runShoplineDailyBatch,
  runShoplineWebhookReconciler: state.runShoplineWebhookReconciler,
}));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const PRODUCTION = { NODE_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "production" };
const WITH_REDIS = { ...PRODUCTION, REDIS_URL: "redis://synthetic.invalid:6379" };

/** Booted at 14:00 UTC: the next 02:20 is 12h20m away, the next 6-hourly slot (19:40) 5h40m. */
const BOOT = new Date("2026-12-04T14:00:00Z");

const schedules = [
  {
    name: "the daily batch",
    load: async () => {
      const m = await import("./dailyBatchSchedule");
      return {
        start: m.startShoplineDailyBatchSchedule,
        reset: m.__resetShoplineDailyBatchSchedule,
        queue: m.SHOPLINE_DAILY_BATCH_QUEUE,
        key: m.SHOPLINE_DAILY_BATCH_KEY,
      };
    },
    queue: "shopline-daily-batch",
    jobName: "dailyBatch",
    code: "shopline_daily_batch",
    firstRunInMs: 12 * HOUR + 20 * MINUTE,
    periodMs: DAY,
    work: () => state.runShoplineDailyBatch,
    args: { trigger: "server" },
  },
  {
    name: "the webhook reconciler",
    load: async () => {
      const m = await import("./webhookReconcilerSchedule");
      return {
        start: m.startShoplineWebhookReconcilerSchedule,
        reset: m.__resetShoplineWebhookReconcilerSchedule,
        queue: m.SHOPLINE_WEBHOOK_RECONCILER_QUEUE,
        key: m.SHOPLINE_WEBHOOK_RECONCILER_KEY,
      };
    },
    queue: "shopline-webhook-reconciler",
    jobName: "webhookReconciler",
    code: "shopline_webhook_reconciler",
    firstRunInMs: 5 * HOUR + 40 * MINUTE,
    periodMs: 6 * HOUR,
    work: () => state.runShoplineWebhookReconciler,
    // Registrations point at the canonical app URL: there is no request origin on the server.
    args: { trigger: "server", callbackBase: "https://app.example.test" },
  },
];

let resets: Array<() => Promise<void>> = [];
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(BOOT);
  state.env.shoplineAppKey = "synthetic-key";
  state.env.shoplineAppSecret = "synthetic-secret";
  state.handlers.length = 0;
  state.enqueue.mockReset().mockResolvedValue(undefined);
  state.close.mockReset().mockResolvedValue(undefined);
  state.runShoplineDailyBatch.mockReset().mockResolvedValue({});
  state.runShoplineWebhookReconciler.mockReset().mockResolvedValue({});
  state.createQueue.mockReset().mockImplementation(async (_name: string, handler: Handler) => {
    state.handlers.push(handler);
    return { backend: "bullmq", enqueue: state.enqueue, stats: vi.fn(), close: state.close };
  });
  log = vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(async () => {
  for (const reset of resets.splice(0)) await reset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(schedules)("when the server schedules $name", (schedule) => {
  async function loaded() {
    const m = await schedule.load();
    resets.push(m.reset);
    return m;
  }

  it("should not schedule it outside the deployed production service", async () => {
    const { start } = await loaded();

    expect(start({ env: { ...WITH_REDIS, RAILWAY_ENVIRONMENT_NAME: "staging" } })).toBeNull();
    expect(start({ env: { ...WITH_REDIS, VITEST: "true" } })).toBeNull();
    await vi.advanceTimersByTimeAsync(2 * DAY);

    expect(state.createQueue).not.toHaveBeenCalled();
    expect(schedule.work()).not.toHaveBeenCalled();
  });

  it("should not schedule it without the SHOPLINE app's credentials, and say why", async () => {
    state.env.shoplineAppSecret = "";
    const { start } = await loaded();

    expect(start({ env: WITH_REDIS })).toBeNull();
    await vi.advanceTimersByTimeAsync(2 * DAY);

    expect(state.createQueue).not.toHaveBeenCalled();
    expect(schedule.work()).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining("the SHOPLINE app credentials are not configured"),
      expect.objectContaining({ code: `${schedule.code}_disabled` }),
    );
  });

  it("should book its next slot on its own queue, under the platform's one key", async () => {
    const { start, queue, key } = await loaded();

    expect(start({ env: WITH_REDIS })).toBe("queue");
    await vi.advanceTimersByTimeAsync(0);

    expect(queue).toBe(schedule.queue);
    expect(state.createQueue).toHaveBeenCalledWith(
      schedule.queue,
      expect.any(Function),
      expect.objectContaining({ requireDurable: true, attempts: 1, concurrency: 1 }),
    );
    expect(state.enqueue).toHaveBeenCalledTimes(1);
    const [name, payload, options] = state.enqueue.mock.calls[0];
    expect(name).toBe(schedule.jobName);
    expect(payload).toMatchObject({ reason: "boot" });
    expect(options).toEqual({ coalesceKey: key, delayMs: schedule.firstRunInMs });
    expect(schedule.work()).not.toHaveBeenCalled();
  });

  it("should run the work when the queue starts the booked job, and book the slot after", async () => {
    const { start } = await loaded();
    start({ env: WITH_REDIS });
    await vi.advanceTimersByTimeAsync(0);
    state.enqueue.mockClear();
    vi.setSystemTime(new Date(BOOT.getTime() + schedule.firstRunInMs));

    await state.handlers[0]({ name: schedule.jobName, data: { reason: "next", requestedAt: "" }, attempt: 1 });

    expect(schedule.work()).toHaveBeenCalledWith(schedule.args);
    expect(state.enqueue.mock.calls.map((call) => (call[2] as { delayMs: number }).delayMs)).toEqual([
      schedule.periodMs,
      schedule.periodMs,
    ]);
  });

  it("should run it in this process at its slot when there is no Redis", async () => {
    const { start } = await loaded();

    expect(start({ env: PRODUCTION })).toBe("timer");
    await vi.advanceTimersByTimeAsync(schedule.firstRunInMs - 1);
    expect(schedule.work()).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(schedule.work()).toHaveBeenCalledWith(schedule.args);

    await vi.advanceTimersByTimeAsync(schedule.periodMs);
    expect(schedule.work()).toHaveBeenCalledTimes(2);
  });
});
