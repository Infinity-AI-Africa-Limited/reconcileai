import { MySqlDialect } from "drizzle-orm/mysql-core";
import { afterEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({ shopifyClientId: "client-id", shopifyClientSecret: "client-secret" }));
vi.mock("../../_core/env", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../_core/env")>();
  return {
    ...mod,
    ENV: {
      ...mod.ENV,
      get shopifyClientId() {
        return env.shopifyClientId;
      },
      get shopifyClientSecret() {
        return env.shopifyClientSecret;
      },
    },
  };
});

const orchestrator = vi.hoisted(() => ({
  runShopifyOrderSync: vi.fn(async () => undefined),
  runShopifyOrderSyncToNow: vi.fn(async () => []),
}));
vi.mock("./syncOrchestrator", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./syncOrchestrator")>()),
  ...orchestrator,
}));

// Every test here passes its database explicitly. The loop's default tick finds
// none through getDb, so its backstop returns at once whether or not the
// environment holds a DATABASE_URL — otherwise a real query would still be in
// flight when the fake clock moves, and the test would depend on the machine.
vi.mock("../../db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../db")>()),
  getDb: vi.fn(async () => null),
}));

const classification = vi.hoisted(() => ({
  recheckShopifyStoreClassifications: vi.fn(async () => ({ scanned: 0, changed: 0, unknown: 0, failed: 0 })),
}));
vi.mock("./storeClassification", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./storeClassification")>()),
  ...classification,
}));

import {
  runShopifyOrderBackstop,
  SHOPIFY_ORDER_BACKSTOP_BATCH,
  SHOPIFY_ORDER_BACKSTOP_INTERVAL_MS,
  SHOPIFY_ORDER_BACKSTOP_TICK_BUDGET_MS,
  startShopifyOrderBackstopLoop,
  stopShopifyOrderBackstopLoop,
} from "./orderBackstop";
import { scriptedDb } from "./scriptedDb.testkit";

const STORES = "shopify_connector_stores";
const CURSORS = "shopify_sync_cursors";
const NOW = new Date("2026-09-28T12:00:00.000Z");

afterEach(() => {
  stopShopifyOrderBackstopLoop();
  vi.useRealTimers();
  env.shopifyClientId = "client-id";
  env.shopifyClientSecret = "client-secret";
});

describe("when the order sync backstop syncs a store", () => {
  it("should catch it up to now, not advance it one 7-day window per tick", async () => {
    const fake = scriptedDb({ select: { [STORES]: [[{ storeId: 7, organizationId: 42 }]] } });
    await runShopifyOrderBackstop({ db: fake.db as never, now: () => NOW });
    expect(orchestrator.runShopifyOrderSyncToNow).toHaveBeenCalledWith(
      { storeId: 7, organizationId: 42, trigger: "backstop" },
      // A lone store may use the whole tick, not a 25th of it.
      { budgetMs: SHOPIFY_ORDER_BACKSTOP_TICK_BUDGET_MS },
    );
    expect(orchestrator.runShopifyOrderSync).not.toHaveBeenCalled();
  });

  it("should share the tick's time among the stores picked, passing on what a store leaves unused", async () => {
    const fake = scriptedDb({
      select: { [STORES]: [[{ storeId: 1, organizationId: 9 }, { storeId: 2, organizationId: 9 }, { storeId: 3, organizationId: 9 }]] },
    });
    let clock = NOW.getTime();
    const spent = [10_000, 40_000, 0];
    const sync = vi.fn(async () => {
      clock += spent.shift()!;
    });

    await runShopifyOrderBackstop({ db: fake.db as never, now: () => new Date(clock), sync, tickBudgetMs: 90_000 });

    // 90s across 3; then the 80s left across 2; then the 40s left for the last.
    expect(sync.mock.calls.map((call) => (call as unknown[])[1])).toEqual([
      { budgetMs: 30_000 },
      { budgetMs: 40_000 },
      { budgetMs: 40_000 },
    ]);
  });
});

describe("when the order sync backstop ticks", () => {
  it("should pick only stores a sync would accept that have not synced within the interval, stalest first", async () => {
    const fake = scriptedDb({ select: { [STORES]: [[]] } });

    await runShopifyOrderBackstop({ db: fake.db as never, now: () => NOW, sync: vi.fn() });

    const [pick] = fake.ops.filter((op) => op.kind === "select" && op.table === STORES);
    // Active store, no customer-redaction fence, tenant not being redacted.
    expect(pick?.where?.sql).toMatch(/`shopify_connector_stores`\.`status` = \?/);
    expect(pick?.where?.sql).toMatch(/`shopify_connector_stores`\.`privacyRedactionState` = \?/);
    expect(pick?.where?.sql).toMatch(/`organizations`\.`deletionState` = \?/);
    expect(pick?.where?.params.filter((param) => param === "active")).toHaveLength(3);
    // Never synced, or last synced before now - interval.
    expect(pick?.where?.sql).toMatch(/`shopify_sync_cursors`\.`lastSuccessfulAt` is null or `shopify_sync_cursors`\.`lastSuccessfulAt` <= \?/);
    const staleBefore = new Date(NOW.getTime() - SHOPIFY_ORDER_BACKSTOP_INTERVAL_MS);
    expect(pick?.where?.params).toContain(staleBefore.toISOString().slice(0, -1).replace("T", " "));
  });

  it("should sync each store in turn as the backstop, and let one failure stop none of the rest", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fake = scriptedDb({
      select: { [STORES]: [[{ storeId: 7, organizationId: 42 }, { storeId: 8, organizationId: 43 }, { storeId: 9, organizationId: 44 }]] },
    });
    const sync = vi.fn(async ({ storeId }: { storeId: number }) => {
      if (storeId === 8) {
        throw Object.assign(new Error("Failed query: update … params: owner@merchant.com"), {
          name: "DrizzleQueryError",
          cause: Object.assign(new Error("Lock wait timeout exceeded"), { code: "ER_LOCK_WAIT_TIMEOUT" }),
        });
      }
      return {} as never;
    });

    const report = await runShopifyOrderBackstop({ db: fake.db as never, now: () => NOW, sync: sync as never });

    expect(report).toEqual({ scanned: 3, synced: 2, failed: 1 });
    expect(sync.mock.calls.map(([params]) => params)).toEqual([
      { storeId: 7, organizationId: 42, trigger: "backstop" },
      { storeId: 8, organizationId: 43, trigger: "backstop" },
      { storeId: 9, organizationId: 44, trigger: "backstop" },
    ]);
    expect(logged.mock.calls[0]?.[1]).toMatchObject({
      code: "shopify_backstop_store_failed",
      storeId: 8,
      organizationId: 43,
      error: "database",
      errorCode: "ER_LOCK_WAIT_TIMEOUT",
    });
    expect(JSON.stringify(logged.mock.calls)).not.toMatch(/owner@merchant\.com|Failed query|Lock wait/);
    vi.restoreAllMocks();
  });

  it("should record each store's turn on its cursor before its sync runs", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const fake = scriptedDb({ select: { [STORES]: [[{ storeId: 7, organizationId: 42 }, { storeId: 8, organizationId: 43 }]] } });
    const opsAtSync: number[] = [];
    const sync = vi.fn(async () => {
      opsAtSync.push(fake.ops.length);
      return {} as never;
    });

    await runShopifyOrderBackstop({ db: fake.db as never, now: () => NOW, sync: sync as never });

    const touches = fake.writes("insert", CURSORS);
    expect(touches.map((op) => op.data)).toEqual([
      { storeId: 7, organizationId: 42, resource: "orders" },
      { storeId: 8, organizationId: 43, resource: "orders" },
    ]);
    expect(touches.every((op) => op.upsert)).toBe(true);
    // Each store's touch is already recorded when its sync starts.
    const touchIndex = (storeId: number) =>
      fake.ops.findIndex((op) => op.kind === "insert" && op.table === CURSORS && (op.data as { storeId: number }).storeId === storeId);
    expect(touchIndex(7)).toBeLessThan(opsAtSync[0]);
    expect(touchIndex(8)).toBeLessThan(opsAtSync[1]);
    vi.restoreAllMocks();
  });

  it("should take the stores whose turn came least recently, not the least recently successful", async () => {
    const orderedBy: unknown[] = [];
    const chain: Record<string, unknown> = {};
    for (const step of ["from", "innerJoin", "leftJoin", "where"]) chain[step] = () => chain;
    chain.orderBy = (...columns: unknown[]) => {
      orderedBy.push(...columns);
      return chain;
    };
    chain.limit = async () => [];

    await runShopifyOrderBackstop({ db: { select: () => chain } as never, now: () => NOW, sync: vi.fn() });

    const dialect = new MySqlDialect();
    const rendered = orderedBy.map((column) => dialect.sqlToQuery(column as never).sql);
    expect(rendered[0]).toBe("`shopify_sync_cursors`.`updatedAt` asc");
    expect(rendered.join(" ")).not.toMatch(/lastSuccessfulAt/);
  });

  it("should reach every store even when a full batch of them always fails", async () => {
    // A model of the table: the pick returns the least recently attempted, and
    // a touch records the attempt — as the SQL above does.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const ids = Array.from({ length: 30 }, (_, index) => index + 1);
    const lastAttempt = new Map<number, number>();
    let clock = 0;
    const chain: Record<string, unknown> = {};
    for (const step of ["from", "innerJoin", "leftJoin", "where", "orderBy"]) chain[step] = () => chain;
    chain.limit = async (n: number) =>
      [...ids]
        .sort((a, b) => (lastAttempt.get(a) ?? 0) - (lastAttempt.get(b) ?? 0) || a - b)
        .slice(0, n)
        .map((storeId) => ({ storeId, organizationId: 1 }));
    const db = {
      select: () => chain,
      insert: () => ({
        values: (row: { storeId: number }) => ({
          onDuplicateKeyUpdate: async (update: { set: Record<string, unknown> }) => {
            sets.push(update);
            lastAttempt.set(row.storeId, ++clock);
          },
        }),
      }),
    };
    const reached = new Set<number>();
    const sets: Array<{ set: Record<string, unknown> }> = [];
    const sync = vi.fn(async ({ storeId }: { storeId: number }) => {
      reached.add(storeId);
      if (storeId <= 25) throw new Error("always fails");
      return {} as never;
    });

    await runShopifyOrderBackstop({ db: db as never, now: () => NOW, sync: sync as never });
    await runShopifyOrderBackstop({ db: db as never, now: () => NOW, sync: sync as never });

    expect([...reached].sort((a, b) => a - b)).toEqual(ids);
    // On the database clock, like the column's own ON UPDATE — never a JS date.
    expect(new MySqlDialect().sqlToQuery(sets[0]?.set.updatedAt as never).sql).toBe("CURRENT_TIMESTAMP");
    errors.mockRestore();
    vi.restoreAllMocks();
  });

  it("should never sync one store twice at once: stores run one after another", async () => {
    const fake = scriptedDb({ select: { [STORES]: [[{ storeId: 7, organizationId: 42 }, { storeId: 8, organizationId: 42 }]] } });
    let running = 0;
    let overlapped = false;
    const sync = vi.fn(async () => {
      running += 1;
      if (running > 1) overlapped = true;
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return {} as never;
    });
    vi.spyOn(console, "log").mockImplementation(() => {});

    await runShopifyOrderBackstop({ db: fake.db as never, now: () => NOW, sync: sync as never });

    expect(sync).toHaveBeenCalledTimes(2);
    expect(overlapped).toBe(false);
    vi.restoreAllMocks();
  });

  it("should bound each tick to its batch", async () => {
    const limits: number[] = [];
    const chain: Record<string, unknown> = {};
    for (const step of ["from", "innerJoin", "leftJoin", "where", "orderBy"]) chain[step] = () => chain;
    chain.limit = async (n: number) => {
      limits.push(n);
      return [];
    };
    const db = { select: () => chain };

    await runShopifyOrderBackstop({ db: db as never, now: () => NOW, sync: vi.fn() });
    await runShopifyOrderBackstop({ db: db as never, now: () => NOW, sync: vi.fn(), batchSize: 3 });

    expect(limits).toEqual([SHOPIFY_ORDER_BACKSTOP_BATCH, 3]);
  });

  it("should log by code and not throw when the stores cannot be read", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const fake = scriptedDb({ select: { [STORES]: [new Error("Failed query: select … params: owner@merchant.com")] } });

    await expect(runShopifyOrderBackstop({ db: fake.db as never, now: () => NOW, sync: vi.fn() }))
      .resolves.toEqual({ scanned: 0, synced: 0, failed: 0 });
    expect(logged.mock.calls[0]?.[1]).toMatchObject({ code: "shopify_backstop_unavailable" });
    vi.restoreAllMocks();
  });
});

describe("when the backstop loop starts", () => {
  // Where it may run is pinned in server/deployedServiceLoops.test.ts. These
  // start it as the deployed production service, so each tests what it names
  // rather than passing because a test run is refused.
  const PRODUCTION = { NODE_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "production" };

  it("should not start without Shopify app credentials", () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    env.shopifyClientSecret = "";
    const run = vi.fn(async () => {});

    expect(startShopifyOrderBackstopLoop({ run, firstDelayMs: 0, env: PRODUCTION })).toBe(false);
    expect(logged).toHaveBeenCalledWith(
      "[shopify-backstop] not started: Shopify app credentials are not configured",
      { code: "shopify_backstop_disabled" },
    );
    vi.restoreAllMocks();
  });

  it("should wait for its first tick, then tick every interval, never overlapping itself", async () => {
    vi.useFakeTimers();
    let release: () => void = () => {};
    const run = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));

    expect(startShopifyOrderBackstopLoop({ run, firstDelayMs: 1_000, intervalMs: 10_000, env: PRODUCTION })).toBe(true);
    expect(startShopifyOrderBackstopLoop({ run, firstDelayMs: 1_000, intervalMs: 10_000, env: PRODUCTION })).toBe(true); // once per process
    expect(run).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(run).toHaveBeenCalledTimes(1);

    // Still running when the interval fires: the tick is skipped.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(1);

    release();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("should ask Shopify again about development stores on every tick", async () => {
    // Without this a development store taken live would stay a test tenant
    // until someone reinstalled it — a paying client's SLA alerts silenced.
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    classification.recheckShopifyStoreClassifications.mockClear();

    expect(startShopifyOrderBackstopLoop({ firstDelayMs: 1_000, intervalMs: 10_000, env: PRODUCTION })).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(classification.recheckShopifyStoreClassifications).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(classification.recheckShopifyStoreClassifications).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });
});

describe("when a successful sync writes its watermark", () => {
  it("should never keep a NULL: GREATEST is wrapped so a missing watermark takes the new one", async () => {
    const { advancedOrderWatermark } = await import("./syncOrchestrator");
    const { MySqlDialect: Dialect } = await import("drizzle-orm/mysql-core");
    expect(new Dialect().sqlToQuery(advancedOrderWatermark()).sql).toBe(
      "COALESCE(GREATEST(`shopify_sync_cursors`.`watermarkUpdatedAt`, VALUES(`shopify_sync_cursors`.`watermarkUpdatedAt`)), VALUES(`shopify_sync_cursors`.`watermarkUpdatedAt`))",
    );
  });
});
