/**
 * Combined #240 + #241 regression proof, with no provider or infrastructure.
 * The real token verifier, tRPC case procedures, case SQL and privacy worker run.
 * Scripted worker writes are explicitly transferred to the case fixture; this
 * proves contract compatibility, NOT MySQL locking, atomicity or live erasure.
 */
import type { Request, Response } from "express";
import { SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("../../db", async importOriginal => ({
  ...(await importOriginal<typeof import("../../db")>()),
  getDb: vi.fn(async () => state.db),
}));
vi.mock("../../_core/env", async importOriginal => {
  const original = await importOriginal<typeof import("../../_core/env")>();
  return { ...original, ENV: { ...original.ENV,
    shopifyClientId: "combined-test-public-client",
    shopifyClientSecret: "synthetic-combined-test-secret-not-a-credential",
  } };
});

import { shopifyAppHomeRouter } from "../../routers/shopifyAppHome";
import { casesDb } from "./casesDb.testkit";
import { handleShopifyCustomerRedactionJob } from "./customerRedaction";
import { rowOf, scriptedDb } from "./scriptedDb.testkit";
import { handleShopifyWebhook, SHOPIFY_PRIVACY_TOPICS } from "./webhooks";

const NOW = new Date("2026-12-07T00:00:00.000Z");
const SECONDS = Math.floor(NOW.getTime() / 1_000);
const STORES = "shopify_connector_stores";
const JOBS = "shopify_privacy_customer_redaction_jobs";
const REQUESTS = "shopify_privacy_requests";
const SECRET = "synthetic-combined-test-secret-not-a-credential";

async function token(expiration = SECONDS + 60) {
  return new SignJWT({ dest: "https://store7.myshopify.com", sid: "synthetic-session" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("https://store7.myshopify.com/admin")
    .setAudience("combined-test-public-client")
    .setSubject("123")
    .setJti("synthetic-token")
    .setIssuedAt(SECONDS - 5)
    .setNotBefore(SECONDS - 5)
    .setExpirationTime(expiration)
    .sign(new TextEncoder().encode(SECRET));
}

function caller(authorization: string) {
  // A privileged cookie must never substitute for the fresh Shopify identity.
  return shopifyAppHomeRouter.createCaller({
    user: { id: 999, organizationId: 99, role: "super_admin" }, viewingAs: null,
    req: { headers: { authorization } }, res: {},
  } as never);
}

function embeddedDatabase() {
  const cases = casesDb();
  const auth = scriptedDb({ standing: { [STORES]: [{
    storeId: 7, organizationId: 42, shopDomain: "store7.myshopify.com",
    displayName: "Synthetic Store", currency: "USD",
  }] } });
  // Authentication's store lookup is outside the reader's snapshot. Case reads
  // still execute their actual lifecycle/privacy predicate inside that snapshot.
  const select = (auth.db as { select: (...args: unknown[]) => unknown }).select;
  state.db = { select, transaction: cases.db.transaction.bind(cases.db) };
  return { cases, auth };
}

beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url === "https://store7.myshopify.com/admin/oauth/access_token") return Response.json({
      access_token: "synthetic-online-token", scope: "read_orders", expires_in: 3600,
      associated_user_scope: "read_orders", associated_user: { id: 123 },
    });
    if (url === "https://store7.myshopify.com/admin/api/2026-07/graphql.json") return Response.json({
      data: { orders: { pageInfo: { hasNextPage: false } } },
    });
    throw new Error("unexpected synthetic fetch");
  }));
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); state.db = null; });

describe("when customer-redaction review and embedded case reads coexist", () => {
  it("should reopen view-only evidence after the worker releases its own fence, without claiming privacy completion", async () => {
    const { cases, auth } = embeddedDatabase();
    const store = cases.data.stores[0];
    Object.assign(store, { privacyRedactionState: "customer_redacting", privacyRedactionRequestId: 901 });
    const app = caller(`Bearer ${await token()}`);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(app.exceptionList()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", message: "unavailable" });
    await expect(app.exceptionDetail({ caseId: 1 })).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", message: "unavailable" });

    const worker = scriptedDb({
      standing: { organizations: [{ deletionState: "active" }] },
      select: {
        [JOBS]: [[{ requestId: 901, organizationId: 42, storeId: 7, attempts: 1, manifestVersion: 1 }]],
        [REQUESTS]: [[{ id: 901, status: "received" }]],
        shopify_privacy_request_selectors: [[
          { resourceType: "customer", position: 0, externalIdEnc: "synthetic-customer" },
          { resourceType: "order", position: 0, externalIdEnc: "synthetic-order" },
        ]],
        [STORES]: [[{ ...store }]],
        transactions: [[{
          id: 1, transactionRef: "gid://shopify/Order/123", shopifyRefundId: "",
          externalRef: "#1001", description: "Shopify Order #1001", counterparty: "Shopify",
          originalTransactionRef: null, isReversal: false, debitCredit: "credit",
          currency: "USD", shopifyOrderCurrency: "USD", shopifyUpdatedAt: NOW,
          shopifyFinancialStatus: "PAID", rawData: null,
        }]],
      },
    });
    await handleShopifyCustomerRedactionJob(901, {
      db: worker.db as never, now: () => NOW, uuid: () => "synthetic-lease",
      decrypt: async (_tenant, encrypted) => encrypted === "synthetic-customer" ? "41" : "123",
      suppressionKeys: [{ version: "synthetic-v1", key: Buffer.alloc(32, 11) }],
    });
    expect(worker.committed().filter(op => op.kind === "delete")).toEqual([]);
    expect(rowOf(worker.writes("update", REQUESTS).at(-1))).toMatchObject({
      status: "manual_review", completedAt: null, recordsAffected: 0,
      completionNote: "privacy_scope_review_required",
    });
    expect(rowOf(worker.writes("update", JOBS).at(-1))).toMatchObject({
      status: "manual_review", completedAt: null, selectorDestroyedAt: null, transactionsDeleted: 0,
    });
    const release = worker.writes("update", STORES).at(-1);
    expect(release?.where?.params).toEqual([7, 42, "customer_redacting", 901]);
    Object.assign(store, rowOf(release)); // Deliberate bridge between the two infrastructure-free fixtures.

    expect((await app.exceptionList()).total).toBe(3);
    expect(await app.exceptionDetail({ caseId: 1 })).toMatchObject({ caseId: 1, sourceKind: "shopify_order" });
    await expect(app.exceptionDetail({ caseId: 5 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(app.exceptionDetail({ caseId: 6 })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(auth.ops.every(op => op.where?.params.join(",") === "store7.myshopify.com,active")).toBe(true);
    expect(cases.queries.every(query => query.sql.startsWith("select "))).toBe(true);
    expect(JSON.stringify(await app.exceptionList())).not.toMatch(/private@|RAW SECRET|transactionRef|shopifyUserId/);
  });

  it("should not refence or requeue a parked customer-redaction job on replay", async () => {
    const { cases } = embeddedDatabase();
    const parked = scriptedDb({ update: { [JOBS]: [0] }, select: { [JOBS]: [[{ status: "manual_review" }]] } });
    await handleShopifyCustomerRedactionJob(901, { db: parked.db as never, now: () => NOW });
    expect(parked.committed().filter(op => op.kind === "insert" || op.kind === "delete" || op.table === STORES)).toEqual([]);
    expect(cases.data.stores[0].privacyRedactionState).toBe("active");
    expect((await caller(`Bearer ${await token()}`).exceptionList()).total).toBe(3);
  });

  it.each([
    ["customer redaction", { privacyRedactionState: "customer_redacting" }],
    ["shop redaction", { status: "redacting" }],
  ] as const)("should honor a later %s fence despite an otherwise valid user token", async (_label, fence) => {
    const { cases } = embeddedDatabase();
    Object.assign(cases.data.stores[0], fence);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(caller(`Bearer ${await token()}`).exceptionDetail({ caseId: 1 })).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(cases.queries).toHaveLength(1);
  });

  it("should reject an offline installation bearer and an expired user token before store or case reads", async () => {
    const { cases, auth } = embeddedDatabase();
    for (const bearer of ["synthetic-offline-installation-token", await token(SECONDS - 11)]) {
      const app = caller(`Bearer ${bearer}`);
      await expect(app.exceptionList()).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "authentication_required" });
      await expect(app.exceptionDetail({ caseId: 1 })).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "authentication_required" });
    }
    expect(auth.ops).toEqual([]);
    expect(cases.queries).toEqual([]);
  });

  it.each([...SHOPIFY_PRIVACY_TOPICS])("should answer 401 before any database access for invalid-HMAC %s", async topic => {
    const fake = scriptedDb();
    state.db = fake.db;
    const headers: Record<string, string> = {
      "x-shopify-topic": topic, "x-shopify-shop-domain": "store7.myshopify.com",
      "x-shopify-hmac-sha256": "bm90LWEtc2lnbmF0dXJl",
    };
    const request = { rawBody: Buffer.from('{"shop_domain":"store7.myshopify.com"}'),
      header: (name: string) => headers[name.toLowerCase()],
    } as unknown as Request;
    const response = { status: vi.fn(), json: vi.fn() };
    response.status.mockReturnValue(response);
    response.json.mockReturnValue(response);
    await handleShopifyWebhook(request, response as unknown as Response);
    expect(response.status).toHaveBeenCalledWith(401);
    expect(response.json).toHaveBeenCalledWith({ error: "invalid_webhook_hmac" });
    expect(fake.ops).toEqual([]);
  });
});
