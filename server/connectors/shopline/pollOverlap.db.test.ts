/**
 * Two polls walking one store at the same moment, against a REAL MySQL — gated
 * like the other *.db.test.ts files because the local .env names production
 * and this test writes rows.
 *
 * Since December 2026 the server polls every 15 minutes (pollSchedule.ts), and
 * the scheduler workflow still calls the same poll. With Redis the server's
 * poll runs on one instance at a time, but a workflow-triggered poll, a stalled
 * run re-run, or an instance on its own timer can still walk a store while
 * another poll does. That is safe only because every step takes the store's row
 * lock to ingest and to reconcile, and the watermark only moves forward. This
 * pins it: two walks from the same watermark, run together, must leave exactly
 * what one walk leaves.
 *
 * The real runSyncCycle runs each step: real ingest, persistence, the retail
 * engine and the watermark write. Only SHOPLINE's network is stubbed, and the
 * stub answers each step with exactly the records its window covers.
 */
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { classifyDatabaseTarget } from "../../dbTarget";

type Payload = Record<string, unknown>;

const network = vi.hoisted(() => ({ orders: [] as Payload[], payments: [] as Payload[] }));

vi.mock("./tokenStore", () => ({ getValidToken: vi.fn(async () => "token") }));
vi.mock("./billingWebhook", () => ({ isSyncBlockedBySubscription: vi.fn(async () => ({ blocked: false })) }));
vi.mock("./apiClient", async (importOriginal) => {
  const within = (at: unknown, min: string, max: string) =>
    typeof at === "string" && Date.parse(at) >= Date.parse(min) && Date.parse(at) <= Date.parse(max);
  return {
    ...(await importOriginal<typeof import("./apiClient")>()),
    fetchOrders: vi.fn(async (_opts: unknown, p: { updatedAtMin: string; updatedAtMax: string }) => ({
      data: network.orders.filter((o) => within(o.updated_at, p.updatedAtMin, p.updatedAtMax)),
      nextPageInfo: null,
    })),
    fetchPaymentTransactions: vi.fn(async (_opts: unknown, p: { dateMin: string; dateMax: string }) => ({
      data: network.payments.filter((t) => within(t.create_time, p.dateMin, p.dateMax)),
      nextPageInfo: null,
    })),
    fetchPayouts: vi.fn(async () => ({ data: [], nextPageInfo: null })),
  };
});
// Any request that escapes the stubs fails the suite rather than reaching SHOPLINE.
vi.stubGlobal("fetch", vi.fn(async () => {
  throw new Error("pollOverlap.db.test.ts must not reach the network");
}));

import { slConnectorStores } from "../../../drizzle/connector_schema";
import { channels, exceptions, transactions, uploadBatches } from "../../../drizzle/schema";
import { getDb } from "../../db";
import { catchUpStep, catchUpStore, type StoreRow } from "./scheduledSync";
import { resolveChannelIds } from "./syncOrchestrator";

const url = process.env.DATABASE_URL;
const localDatabase = Boolean(url) && classifyDatabaseTarget(url).local;

const ROUNDS = 5;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const NOW = new Date("2026-11-20T12:00:00Z");
// Dark for 30 hours: each walk takes two steps.
const WATERMARK = new Date(NOW.getTime() - 30 * HOUR);
const SEAM = catchUpStep(WATERMARK, NOW).to;
const at = (offsetMinutes: number) => new Date(SEAM.getTime() + offsetMinutes * MINUTE).toISOString();

function order(id: string, createdAt: string): Payload {
  return {
    id,
    name: `#${id}`,
    created_at: createdAt,
    updated_at: createdAt,
    currency: "USD",
    financial_status: "paid",
    current_total_price_set: { shop_money: { amount: "50.00" } },
  };
}

function payment(orderId: string, createdAt: string): Payload {
  return {
    trade_order_id: `pay-${orderId}`,
    seller_order_id: orderId,
    amount: "50.00",
    paid_amount: "50.00",
    currency: "USD",
    create_time: createdAt,
    status: "SUCCEEDED",
    payment_method: "card",
  };
}

describe.runIf(localDatabase)("when two polls walk one store at the same moment", () => {
  // An organisation no real tenant uses, cleaned up after.
  const organizationId = 960_000_000 + Math.floor(Math.random() * 1_000_000);

  async function db() {
    const found = await getDb();
    if (!found) throw new Error("no database");
    return found;
  }

  /** A store dark since WATERMARK, with the channels onboarding gives it. */
  async function storeDarkSinceWatermark(handle: string): Promise<StoreRow> {
    const [row] = await (await db()).insert(slConnectorStores).values({
      organizationId,
      storeHandle: handle,
      storeId: handle,
      status: "active",
      currency: "USD",
      lastSyncAt: WATERMARK,
      syncedThroughAt: WATERMARK,
    });
    await resolveChannelIds(await db(), organizationId, handle);
    return {
      id: (row as unknown as { insertId: number }).insertId,
      organizationId,
      storeHandle: handle,
      storeId: handle,
      currency: "USD",
      apiVersion: "v20260601",
      syncedThroughAt: WATERMARK,
    };
  }

  async function rowsFor(ref: string) {
    return (await db())
      .select({ id: transactions.id, status: transactions.status })
      .from(transactions)
      .where(and(eq(transactions.organizationId, organizationId), eq(transactions.transactionRef, ref)));
  }

  async function exceptionsFor(transactionIds: number[]) {
    if (transactionIds.length === 0) return [];
    return (await db())
      .select({ transactionId: exceptions.transactionId, subCategory: exceptions.subCategory })
      .from(exceptions)
      .where(and(eq(exceptions.organizationId, organizationId), inArray(exceptions.transactionId, transactionIds)));
  }

  beforeAll(async () => {
    await db();
  });

  afterAll(async () => {
    const found = await getDb();
    if (!found) return;
    await found.delete(exceptions).where(eq(exceptions.organizationId, organizationId));
    await found.delete(transactions).where(eq(transactions.organizationId, organizationId));
    await found.delete(uploadBatches).where(eq(uploadBatches.organizationId, organizationId));
    await found.delete(channels).where(eq(channels.organizationId, organizationId));
    await found.delete(slConnectorStores).where(eq(slConnectorStores.organizationId, organizationId));
  });

  it.each(Array.from({ length: ROUNDS }, (_, round) => round))(
    "should record each order, payment and exception once, as one walk would (round %i)",
    async (round) => {
      const handle = `overlap-${organizationId}-${round}`;
      const store = await storeDarkSinceWatermark(handle);
      const paidEarly = `${handle}-A`; // paid within the first step
      const paidAcrossSeam = `${handle}-B`; // placed before the seam, paid after it
      const unpaid = `${handle}-C`; // never paid
      network.orders = [order(paidEarly, at(-20 * 60)), order(paidAcrossSeam, at(-10)), order(unpaid, at(60))];
      network.payments = [payment(paidEarly, at(-20 * 60 + 2)), payment(paidAcrossSeam, at(10))];

      const pollStartedAt = Date.now();
      const walks = await Promise.all([
        catchUpStore(store, NOW, pollStartedAt),
        catchUpStore(store, NOW, pollStartedAt),
      ]);

      for (const walk of walks) {
        expect(walk.report.error ?? "").toBe("");
        expect(walk.caughtUp).toBe(true);
      }
      for (const ref of [paidEarly, paidAcrossSeam]) {
        const rows = await rowsFor(ref);
        expect(rows.map((r) => r.status).sort()).toEqual(["matched", "matched"]);
        expect(await exceptionsFor(rows.map((r) => r.id))).toEqual([]);
      }
      const unpaidRows = await rowsFor(unpaid);
      expect(unpaidRows.map((r) => r.status)).toEqual(["unmatched"]);
      expect(await exceptionsFor(unpaidRows.map((r) => r.id))).toHaveLength(1);

      const [stored] = await (await db())
        .select({ syncedThroughAt: slConnectorStores.syncedThroughAt })
        .from(slConnectorStores)
        .where(eq(slConnectorStores.id, store.id));
      expect(stored.syncedThroughAt?.getTime()).toBe(NOW.getTime());
    },
  );
});
