/**
 * Two checks of one store's webhook subscriptions at the same moment, against a
 * REAL MySQL: CI's database only, gated like the other *.db.test.ts files
 * because the local .env names production and this test writes rows.
 *
 * Since December 2026 the webhook reconciler runs on the server's schedule and
 * from the scheduler workflow, and an install registers its store's topics in
 * the background. Each check lists the store's subscriptions, then registers the
 * topics the list lacks. Two checks that both listed before either registered
 * would each register every missing topic, and SHOPLINE would deliver each of
 * those topics' events twice. The store's lease in `scheduled_work_leases`
 * prevents that; this pins it.
 *
 * Only SHOPLINE's network is stubbed: a store's subscriptions live in memory,
 * and every registration is recorded. The lease is the real one, in MySQL.
 */
import crypto from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({
  /** Each store's subscriptions, by handle. */
  subscriptions: new Map<string, string[]>(),
  /** Every registration made, in order. */
  registrations: [] as { handle: string; topic: string }[],
  beforeList: null as null | ((handle: string) => Promise<void>),
  beforeRegister: null as null | ((handle: string, topic: string) => Promise<void>),
}));

vi.mock("./apiClient", async (importOriginal) => {
  const registration = (topic: string) => ({
    id: `sub-${topic}`,
    topic,
    address: "https://app.example.test/api/webhooks/shopline",
    api_version: "v20260601",
    created_at: "2026-12-04T00:00:00Z",
  });
  return {
    ...(await importOriginal<typeof import("./apiClient")>()),
    listWebhooks: vi.fn(async (opts: { storeHandle: string }) => {
      await network.beforeList?.(opts.storeHandle);
      return (network.subscriptions.get(opts.storeHandle) ?? []).map(registration);
    }),
    registerWebhook: vi.fn(async (
      opts: { storeHandle: string },
      topic: string,
      _callbackUrl: string,
      guard?: { beforeAttempt: () => Promise<void> },
    ) => {
      // As the real client does before each attempt (one attempt here; the
      // retries are in webhookRegistrationAttempts.db.test.ts).
      await guard?.beforeAttempt();
      await network.beforeRegister?.(opts.storeHandle, topic);
      network.registrations.push({ handle: opts.storeHandle, topic });
      network.subscriptions.set(opts.storeHandle, [...(network.subscriptions.get(opts.storeHandle) ?? []), topic]);
      return registration(topic);
    }),
  };
});
// Any request that escapes the stubs fails the suite rather than reaching SHOPLINE.
vi.stubGlobal(
  "fetch",
  vi.fn(async () => {
    throw new Error("webhookSubscriptionLease.db.test.ts must not reach the network");
  }),
);

import { scheduledWorkLeases } from "../../../drizzle/schema";
import type { DbExecutor } from "../../db";
import { createAppPool } from "../../dbSession";
import { classifyDatabaseTarget } from "../../dbTarget";
import {
  ensureShoplineWebhooks,
  SHOPLINE_REQUIRED_WEBHOOK_TOPICS,
  shoplineWebhookLeaseKey,
  type StoreWebhookCheck,
} from "./webhookSubscriptions";

const url = process.env.DATABASE_URL;
const localDatabase = Boolean(url) && classifyDatabaseTarget(url).local;

const ROUNDS = 5;
const CALLBACK = "https://app.example.test/api/webhooks/shopline";

/** How many times each required topic was registered for one store. */
function registrationsOf(handle: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const { handle: h, topic } of network.registrations) {
    if (h === handle) counts.set(topic, (counts.get(topic) ?? 0) + 1);
  }
  return counts;
}

function expectEachTopicRegisteredOnce(handle: string) {
  const counts = registrationsOf(handle);
  expect([...counts.keys()].sort(), handle).toEqual([...SHOPLINE_REQUIRED_WEBHOOK_TOPICS].sort());
  expect([...counts.values()].every((n) => n === 1), `${handle}: ${JSON.stringify([...counts])}`).toBe(true);
}

/**
 * Hold each list until a second list of the same store arrives, or `ms` passes.
 * Two unguarded checks then both list before either registers, every time,
 * rather than only when the scheduler happens to interleave them that way.
 */
function pairListsWithin(ms: number) {
  const waiting = new Map<string, () => void>();
  network.beforeList = (handle) =>
    new Promise<void>((resolve) => {
      const other = waiting.get(handle);
      if (other) {
        waiting.delete(handle);
        other();
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        waiting.delete(handle);
        resolve();
      }, ms);
      waiting.set(handle, () => {
        clearTimeout(timer);
        resolve();
      });
    });
}

describe.runIf(localDatabase)("when two checks of one store's webhooks run at once in MySQL", () => {
  let pool: Pool;
  let db: DbExecutor;
  // Store ids no other run of this file, nor any real store, will use.
  const base = 1_500_000_000 + crypto.randomInt(0, 1_000_000) * 100;
  const usedKeys: string[] = [];
  let nextStore = 0;

  function store() {
    const slStoreId = base + nextStore++;
    usedKeys.push(shoplineWebhookLeaseKey(slStoreId));
    const handle = `lease-test-${slStoreId}`;
    return {
      slStoreId,
      handle,
      check: (waitMs?: number) =>
        ensureShoplineWebhooks(db, {
          slStoreId,
          api: { storeHandle: handle, accessToken: "token" },
          callbackUrl: CALLBACK,
          waitMs,
        }),
    };
  }

  beforeAll(async () => {
    // Built as production builds its pools: every session in UTC (CLAUDE.md §12).
    pool = createAppPool(url!).promise();
    db = drizzle(pool) as unknown as DbExecutor;
  });

  beforeEach(() => {
    network.beforeList = null;
    network.beforeRegister = null;
  });

  afterAll(async () => {
    if (!pool) return;
    if (usedKeys.length) {
      await (db as unknown as MySql2Database)
        .delete(scheduledWorkLeases)
        .where(inArray(scheduledWorkLeases.workKey, usedKeys));
    }
    await pool.end();
  });

  it("should register each missing topic once, leaving the store to whichever check holds its lease", async () => {
    pairListsWithin(200);
    for (let round = 0; round < ROUNDS; round++) {
      const { handle, check } = store();
      const results = await Promise.all([check(), check()]);

      expectEachTopicRegisteredOnce(handle);
      const checked = results.filter((r): r is Extract<StoreWebhookCheck, { status: "checked" }> => r.status === "checked");
      expect(checked, `round ${round}`).toHaveLength(1);
      expect(results.filter((r) => r.status === "busy"), `round ${round}`).toHaveLength(1);
      expect(checked[0]!.registered.sort()).toEqual([...SHOPLINE_REQUIRED_WEBHOOK_TOPICS].sort());
    }
  });

  it("should let a check that waits for the lease see what the first registered, and register nothing", async () => {
    const { handle, check } = store();
    let started!: () => void;
    const firstRegistration = new Promise<void>((resolve) => (started = resolve));
    // Slow registrations, so the second check asks while the first is mid-way.
    network.beforeRegister = async () => {
      started();
      await new Promise((resolve) => setTimeout(resolve, 40));
    };

    const first = check();
    await firstRegistration;
    // As an install does: wait for the store's lease rather than give up.
    const second = await check(30_000);

    expect((await first).status).toBe("checked");
    expectEachTopicRegisteredOnce(handle);
    expect(second).toMatchObject({ status: "checked", missing: [], registered: [], errors: [] });
  });

  it("should stop registering once its lease was taken over, and leave the new holder's lease alone", async () => {
    const { slStoreId, handle, check } = store();
    const workKey = shoplineWebhookLeaseKey(slStoreId);
    // During the first registration, the lease passes to another check: what
    // happens when a check outlives its lease and another takes it over.
    network.beforeRegister = async () => {
      network.beforeRegister = null;
      await (db as unknown as MySql2Database)
        .update(scheduledWorkLeases)
        .set({ leaseId: "another-check" })
        .where(eq(scheduledWorkLeases.workKey, workKey));
    };

    const result = await check();

    expect(result.status).toBe("checked");
    if (result.status !== "checked") return;
    expect(result.registered).toEqual([SHOPLINE_REQUIRED_WEBHOOK_TOPICS[0]]);
    expect(result.errors).toEqual([
      `stopped before registering ${SHOPLINE_REQUIRED_WEBHOOK_TOPICS[1]}: this check's lease lapsed and another check took it over`,
    ]);
    expect(registrationsOf(handle).size).toBe(1);
    const [row] = await (db as unknown as MySql2Database)
      .select({ leaseId: scheduledWorkLeases.leaseId })
      .from(scheduledWorkLeases)
      .where(eq(scheduledWorkLeases.workKey, workKey));
    expect(row?.leaseId).toBe("another-check");
  });
});
