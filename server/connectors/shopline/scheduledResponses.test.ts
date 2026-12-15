/**
 * The scheduled SHOPLINE handlers answer the scheduler workflow, whose log is
 * public. So each answer holds exactly its listed counts (scheduledResponses.ts)
 * and nothing that names or measures a store. Each store's result goes to the
 * server log instead, where the team reads it.
 *
 * Until December 2026 the answers carried every store's name, volumes and
 * errors, and a failure carried its stack frames and the request URL. The
 * workflow printed all of it.
 *
 * Every fixture plants a store name, an error and a volume. None may reach an
 * answer, and each must reach the log, where an operator needs it.
 */
import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { SyncOptions, SyncReport } from "./syncOrchestrator";

const planted = vi.hoisted(() => ({
  store: "planted-shop-9f3c",
  error: "SHOPLINE answered 503 for planted-shop-9f3c.myshopline.com",
  volume: 424242,
  /** An API version only a store's own subscription list could hold. */
  version: "v20240101-9f3c",
}));

/** Anything planted, anywhere in an answer, fails the test. */
const PLANTED = /9f3c|424242/;

const state = vi.hoisted(() => ({
  stores: [] as Array<{
    id: number;
    organizationId: number;
    storeHandle: string;
    storeId: string;
    currency: string;
    apiVersion: string;
    syncedThroughAt: Date | null;
  }>,
  /** Thrown by the read of the active stores, when set. */
  storesError: null as Error | null,
  /** Overrides for one store's sync report. */
  sync: (_slStoreId: number): Partial<SyncReport> => ({}),
  /** Stores with no usable token. */
  tokenless: new Set<number>(),
  webhooks: [] as Array<{ topic: string; api_version?: string }>,
}));

vi.mock("../../db", () => ({
  getDb: vi.fn(async () => ({
    select: () => ({
      from: () => ({
        where: async () => {
          if (state.storesError) throw state.storesError;
          return state.stores;
        },
      }),
    }),
  })),
}));
vi.mock("./syncOrchestrator", () => ({
  SHOPLINE_BACKFILL_DAYS: 90,
  rewindCatchUp: vi.fn(async () => state.stores.length),
  runSyncCycle: vi.fn(
    async (opts: SyncOptions): Promise<SyncReport> => ({
      success: true,
      organizationId: opts.organizationId,
      storeHandle: state.stores.find((s) => s.id === opts.slStoreId)?.storeHandle ?? "unknown",
      window: { from: opts.from as Date, to: opts.to as Date },
      ordersIngested: planted.volume,
      paymentsIngested: planted.volume,
      payoutsIngested: planted.volume,
      totalPersisted: planted.volume,
      matchedCount: planted.volume,
      exceptionCount: planted.volume,
      durationMs: 5,
      ...state.sync(opts.slStoreId),
    }),
  ),
}));
vi.mock("./webhookHandler", () => ({
  replayStalledWebhookEvents: vi.fn(async () => ({
    examined: planted.volume,
    processed: planted.volume,
    failed: 0,
    movedToDlq: 0,
    skipped: 0,
  })),
}));
vi.mock("./gdprDeadlines", () => ({ reportOpenShoplineGdprRequestsOncePerDay: vi.fn() }));
vi.mock("./tokenStore", () => ({
  getValidToken: vi.fn(async (_db: unknown, slStoreId: number) => (state.tokenless.has(slStoreId) ? null : "token")),
}));
vi.mock("./apiClient", () => ({
  listWebhooks: vi.fn(async () => state.webhooks),
  registerWebhook: vi.fn(async () => ({})),
}));
// Belt and braces: any request that still escapes fails the suite loudly.
vi.stubGlobal(
  "fetch",
  vi.fn(async () => {
    throw new Error("scheduledResponses.test.ts must not reach the network");
  }),
);

import { SHOPLINE_API_VERSION, SHOPLINE_BILLING_WEBHOOK_TOPICS, SHOPLINE_WEBHOOK_TOPICS } from "../../../shared/shoplineConstants";
import { SCHEDULED_RESPONSE_FIELDS, type ScheduledHandler } from "./scheduledResponses";
import { handleShoplineDailyBatch, handleShoplineSyncCycle, handleShoplineWebhookReconciler } from "./scheduledSync";

const HANDLERS: Record<ScheduledHandler, (req: Request, res: Response) => Promise<void>> = {
  shoplineSyncCycle: handleShoplineSyncCycle,
  shoplineDailyBatch: handleShoplineDailyBatch,
  shoplineWebhookReconciler: handleShoplineWebhookReconciler,
};
const REQUIRED_TOPICS = [...SHOPLINE_WEBHOOK_TOPICS, ...SHOPLINE_BILLING_WEBHOOK_TOPICS];

function store(id: number, storeHandle: string) {
  return { id, organizationId: 7, storeHandle, storeId: String(id), currency: "USD", apiVersion: SHOPLINE_API_VERSION, syncedThroughAt: null };
}

async function call(handler: ScheduledHandler, query: Record<string, string> = {}) {
  let status = 200;
  let body: Record<string, unknown> = {};
  const res = {
    status(code: number) {
      status = code;
      return this;
    },
    json(payload: Record<string, unknown>) {
      body = payload;
      return this;
    },
  } as unknown as Response;
  const req = { url: `/api/scheduled/${handler}`, query, headers: {} } as unknown as Request;
  await HANDLERS[handler](req, res);
  return { status, body };
}

const LEVELS = ["log", "info", "warn", "error"] as const;
let logSpies: MockInstance[] = [];

/** Every line a handler logged, at any level, with that level. */
function logged(): Array<{ level: string; line: string }> {
  return logSpies.flatMap((spy, i) =>
    spy.mock.calls.map((args) => ({ level: LEVELS[i], line: args.map(String).join(" ") })),
  );
}

/** The one line a handler logged for this store. */
function storeLine(handle: string): { level: string; line: string } {
  const lines = logged().filter(({ line }) => line.includes(`store=${handle} `));
  expect(lines).toHaveLength(1);
  return lines[0];
}

beforeEach(() => {
  state.stores = [];
  state.storesError = null;
  state.sync = () => ({});
  state.tokenless = new Set();
  state.webhooks = [];
  logSpies = LEVELS.map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
});

afterEach(() => {
  for (const spy of logSpies) spy.mockRestore();
});

describe("when the 15-minute poll syncs a store that fails and one that skipped rows", () => {
  beforeEach(() => {
    state.stores = [store(1, planted.store), store(2, `${planted.store}-b`)];
    state.sync = (id) => (id === 2 ? { success: false, error: planted.error, ordersIngested: 0 } : { undatedRowsSkipped: 3 });
  });

  it("should answer with its listed counts, and nothing that names or measures a store", async () => {
    const { status, body } = await call("shoplineSyncCycle");

    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual([...SCHEDULED_RESPONSE_FIELDS.shoplineSyncCycle].sort());
    expect(body).toMatchObject({
      ok: true,
      storesProcessed: 2,
      successCount: 1,
      failCount: 1,
      caughtUpCount: 1,
      storesWithUndatedRows: 1,
      catchUpRewind: null,
    });
    expect(JSON.stringify(body)).not.toMatch(PLANTED);
  });

  it("should put each store's result in the server log instead", async () => {
    await call("shoplineSyncCycle");

    const failed = storeLine(`${planted.store}-b`);
    expect(failed.level).toBe("error");
    expect(failed.line).toContain(`FAILED after 1 step(s)`);
    expect(failed.line).toContain(planted.error);
    const partial = storeLine(planted.store);
    expect(partial.level).toBe("warn");
    expect(partial.line).toContain(`orders=${planted.volume} `);
    expect(partial.line).toContain("undatedSkipped=3 ");
    expect(logged().map(({ line }) => line)).toContainEqual(expect.stringMatching(/^\[shoplineSyncCycle\] trigger=workflow 1\/2 store\(s\) OK, 1 caught up, 1 failed, 1 skipped undated rows, \d+ms$/));
  });
});

describe("when the daily batch syncs a store that fails and one that skipped rows", () => {
  beforeEach(() => {
    state.stores = [store(1, planted.store), store(2, `${planted.store}-b`)];
    state.sync = (id) => (id === 2 ? { success: false, error: planted.error, ordersIngested: 0 } : { undatedRowsSkipped: 3 });
  });

  it("should answer with its listed counts, and nothing that names or measures a store", async () => {
    const { status, body } = await call("shoplineDailyBatch");

    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual([...SCHEDULED_RESPONSE_FIELDS.shoplineDailyBatch].sort());
    expect(body).toMatchObject({ ok: true, storesProcessed: 2, successCount: 1, failCount: 1, storesWithUndatedRows: 1 });
    expect(JSON.stringify(body)).not.toMatch(PLANTED);
  });

  it("should put each store's failure, and its skipped rows, in the server log instead", async () => {
    await call("shoplineDailyBatch");

    expect(storeLine(`${planted.store}-b`)).toEqual({
      level: "error",
      line: `[shoplineDailyBatch] store=${planted.store}-b FAILED: ${planted.error}`,
    });
    expect(storeLine(planted.store)).toEqual({
      level: "warn",
      line: `[shoplineDailyBatch] store=${planted.store} skipped 3 undated row(s)`,
    });
  });
});

describe("when the webhook reconciler checks a store with a legacy subscription and one with no token", () => {
  beforeEach(() => {
    state.stores = [store(1, planted.store), store(2, `${planted.store}-b`)];
    state.tokenless = new Set([2]);
    state.webhooks = [
      ...REQUIRED_TOPICS.map((topic) => ({ topic, api_version: SHOPLINE_API_VERSION })),
      { topic: "orders/paid", api_version: planted.version },
    ];
  });

  it("should answer with its listed counts, and nothing that names a store or lists its subscriptions", async () => {
    const { status, body } = await call("shoplineWebhookReconciler");

    expect(status).toBe(200);
    expect(Object.keys(body).sort()).toEqual([...SCHEDULED_RESPONSE_FIELDS.shoplineWebhookReconciler].sort());
    expect(body).toMatchObject({
      ok: true,
      storesChecked: 2,
      storesWithErrors: 1,
      totalMissing: 0,
      totalRegistered: 0,
      totalErrors: 1,
      subscriptionsListed: REQUIRED_TOPICS.length + 1,
      subscriptionsNotPinned: 1,
    });
    expect(JSON.stringify(body)).not.toMatch(PLANTED);
  });

  it("should log every store's inventory, and its errors, instead", async () => {
    await call("shoplineWebhookReconciler");

    const inventory = storeLine(planted.store);
    expect(inventory.level).toBe("info");
    expect(inventory.line).toContain(`listed=${REQUIRED_TOPICS.length + 1} `);
    expect(inventory.line).toContain(`orders/paid@${planted.version}`);
    expect(inventory.line).toContain(" missing=none ");
    const tokenless = storeLine(`${planted.store}-b`);
    expect(tokenless.level).toBe("warn");
    expect(tokenless.line).toContain("errors=No valid token");
  });
});

describe.each(Object.keys(HANDLERS) as ScheduledHandler[])("when %s finds no active store", (handler) => {
  it("should say it skipped, and nothing more", async () => {
    const { status, body } = await call(handler);

    expect(status).toBe(200);
    expect(body).toEqual({
      ok: true,
      skipped: "no_active_stores",
      ...(handler === "shoplineSyncCycle" ? { catchUpRewind: null } : {}),
      durationMs: expect.any(Number),
    });
  });
});

describe.each(Object.keys(HANDLERS) as ScheduledHandler[])("when %s fails outright", (handler) => {
  it("should answer a database error by its code alone: no message, stack or URL", async () => {
    // A driver error, as loggableError recognises one; its message names a value.
    state.storesError = Object.assign(new Error(`Access denied for user '${planted.store}'`), {
      code: "ER_ACCESS_DENIED_ERROR",
      sqlMessage: `Access denied for user '${planted.store}'`,
    });

    const { status, body } = await call(handler);

    expect(status).toBe(500);
    expect(body).toEqual({ error: "database error (ER_ACCESS_DENIED_ERROR)", timestamp: expect.any(String) });
  });

  it("should answer any other error as an internal error, and log it instead", async () => {
    state.storesError = new Error(planted.error);

    const { status, body } = await call(handler);

    expect(status).toBe(500);
    expect(body).toEqual({ error: "internal error", timestamp: expect.any(String) });
    expect(logged()).toContainEqual({ level: "error", line: expect.stringContaining(`[${handler}] fatal error:`) });
  });
});
