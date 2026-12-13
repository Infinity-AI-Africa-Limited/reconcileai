/**
 * shopifyAppHome — the embedded Shopify Admin workspace's tRPC boundary.
 *
 * The authority here is the App Bridge ID token in `Authorization`, never the
 * ReconcileAI session, and every answer is an allow-list. Calls go through the
 * real procedures; only the token verifier, the sync request, the import and
 * the database are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";

vi.hoisted(() => {
  process.env.DATABASE_URL = "";
});
const state = vi.hoisted(() => ({
  db: null as unknown,
  authenticate: vi.fn(),
  initialize: vi.fn(),
  requestSync: vi.fn(),
  importEvidence: vi.fn(),
}));

vi.mock("../db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db")>()),
  getDb: vi.fn(async () => state.db),
}));
vi.mock("../connectors/shopify/embeddedAuth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../connectors/shopify/embeddedAuth")>()),
  authenticateShopifyEmbeddedRequest: state.authenticate,
}));
vi.mock("../connectors/shopify/managedInstall", () => ({
  completeShopifyManagedInstall: state.initialize,
  ShopifyManagedInstallError: class ShopifyManagedInstallError extends Error {
    constructor(public readonly code: string) {
      super(code);
    }
  },
}));
vi.mock("../connectors/shopify/manualSync", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../connectors/shopify/manualSync")>()),
  requestShopifyManualSync: state.requestSync,
}));
vi.mock("../connectors/shopify/settlementEvidence", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../connectors/shopify/settlementEvidence")>()),
  importShopifySettlementEvidence: state.importEvidence,
}));

import { ENV } from "../_core/env";
import { ShopifyEmbeddedAuthError, type ShopifyEmbeddedContext } from "../connectors/shopify/embeddedAuth";
import { ShopifyManagedInstallError } from "../connectors/shopify/managedInstall";
import { scriptedDb } from "../connectors/shopify/scriptedDb.testkit";
import { ShopifyManualSyncError } from "../connectors/shopify/manualSync";
import { ShopifySettlementEvidenceError } from "../connectors/shopify/settlementEvidence";
import { shopifyAppHomeRouter } from "./shopifyAppHome";
import { casesDb } from "../connectors/shopify/casesDb.testkit";

const CURSORS = "shopify_sync_cursors";
const REQUESTS = "shopify_sync_requests";
const TOKEN = "Bearer signed-id-token";
const context: ShopifyEmbeddedContext = {
  storeId: 7,
  organizationId: 42,
  shopDomain: "merchant.myshopify.com",
  displayName: "Merchant Store",
  currency: "USD",
  shopifyUserId: "548380009",
};

/** An embedded caller; `sessionUser` is a ReconcileAI cookie the browser may also hold. */
function caller(authorization: string | undefined = TOKEN, sessionUser: unknown = null) {
  return shopifyAppHomeRouter.createCaller({
    user: sessionUser,
    viewingAs: null,
    req: { headers: authorization === undefined ? {} : { authorization } },
    res: {},
  } as never);
}

async function refusal(run: () => Promise<unknown>): Promise<{ code: string; message: string } | null> {
  try {
    await run();
    return null;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { code: error.code, message: error.message };
  }
}

const evidenceInput = {
  fileName: "evidence.csv",
  content: "Order ID,Amount\n#1001,12.34",
  contentEncoding: "utf8" as const,
  sourceLabel: "Courier COD",
  dryRun: true,
};

let clientId: string;
beforeEach(() => {
  clientId = ENV.shopifyClientId;
  state.authenticate.mockReset().mockResolvedValue(context);
  state.initialize.mockReset().mockResolvedValue({ status: "already_connected" });
  state.requestSync.mockReset();
  state.importEvidence.mockReset();
  state.db = scriptedDb().db;
});
afterEach(() => {
  (ENV as { shopifyClientId: string }).shopifyClientId = clientId;
});

describe("when App Bridge asks for its configuration", () => {
  it("should serve only the public API key", async () => {
    (ENV as { shopifyClientId: string }).shopifyClientId = "public-api-key";
    await expect(caller(undefined).config()).resolves.toEqual({ apiKey: "public-api-key" });
  });

  it("should answer a stable code, not a detail, when the key is not configured", async () => {
    (ENV as { shopifyClientId: string }).shopifyClientId = "";
    expect(await refusal(() => caller(undefined).config())).toEqual({
      code: "SERVICE_UNAVAILABLE",
      message: "configuration_unavailable",
    });
  });
});

describe("when App Home ensures Shopify-managed installation", () => {
  it("should pass only the fresh App Bridge authorization and configured origin to the onboarding boundary", async () => {
    await expect(caller().initialize()).resolves.toEqual({ status: "already_connected" });
    expect(state.initialize).toHaveBeenCalledWith({ authorization: TOKEN, origin: ENV.appUrl.replace(/\/+$/, "") || "http://localhost:3000" });
  });

  it.each([
    [new ShopifyManagedInstallError("INSTALLATION_IN_PROGRESS"), "CONFLICT", "installation_in_progress"],
    [new ShopifyManagedInstallError("REQUIRED_PERMISSIONS_NOT_GRANTED"), "PRECONDITION_FAILED", "required_permissions_not_granted"],
    [new ShopifyManagedInstallError("ID_TOKEN_REJECTED"), "UNAUTHORIZED", "authentication_required"],
    [new ShopifyManagedInstallError("DURABLE_QUEUE_UNAVAILABLE"), "SERVICE_UNAVAILABLE", "service_unavailable"],
    [new ShopifyEmbeddedAuthError("TOKEN_EXPIRED"), "UNAUTHORIZED", "authentication_required"],
  ] as const)("should map %s to a stable App Home error", async (error, code, message) => {
    state.initialize.mockRejectedValue(error);
    expect(await refusal(() => caller().initialize())).toEqual({ code, message });
  });
});

describe("when the ID token does not verify", () => {
  it("should refuse as unauthenticated before anything runs", async () => {
    state.authenticate.mockRejectedValue(new ShopifyEmbeddedAuthError("TOKEN_INVALID"));
    expect(await refusal(() => caller().syncNow())).toEqual({ code: "UNAUTHORIZED", message: "authentication_required" });
    expect(state.requestSync).not.toHaveBeenCalled();
  });

  it("should answer an outage, not an authentication failure, when verification itself is unavailable", async () => {
    const logging = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      state.authenticate.mockRejectedValue(new ShopifyEmbeddedAuthError("CONFIG_UNAVAILABLE"));
      expect(await refusal(() => caller().context())).toMatchObject({ code: "SERVICE_UNAVAILABLE" });
      state.authenticate.mockRejectedValue(new Error("pool exhausted"));
      expect(await refusal(() => caller().context())).toEqual({ code: "SERVICE_UNAVAILABLE", message: "service_unavailable" });
    } finally { logging.mockRestore(); }
  });

  it("should log an outage by its code alone, and a refused token not at all", async () => {
    const logging = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      state.authenticate.mockRejectedValue(new ShopifyEmbeddedAuthError("TOKEN_EXPIRED"));
      await refusal(() => caller().context());
      expect(logging).not.toHaveBeenCalled();

      // A missing credential must be one log line away from diagnosis (CLAUDE.md §2B.9b).
      state.authenticate.mockRejectedValue(new ShopifyEmbeddedAuthError("CONFIG_UNAVAILABLE"));
      await refusal(() => caller().context());
      expect(logging).toHaveBeenLastCalledWith("[shopify-app-home] authentication service failed",
        { category: "unavailable", error: "ShopifyEmbeddedAuthError", errorCode: "CONFIG_UNAVAILABLE" });

      const driver = Object.assign(new Error("connect ECONNRESET"), { code: "ECONNRESET" });
      state.authenticate.mockRejectedValue(Object.assign(
        new Error("Failed query: select `id` from `shopify_connector_stores` where `shopDomain` = ?\nparams: secret-shop.myshopify.com"),
        { cause: driver },
      ));
      await refusal(() => caller().context());
      expect(logging).toHaveBeenLastCalledWith("[shopify-app-home] authentication service failed",
        { category: "unavailable", error: "Error", errorCode: "ECONNRESET" });
      expect(JSON.stringify(logging.mock.calls)).not.toMatch(/secret-shop|Failed query|params/);
    } finally { logging.mockRestore(); }
  });
});

describe("when the workspace loads its context", () => {
  it("should return a PII-free store view, scoped sync evidence and fixed Scope A capabilities", async () => {
    const db = scriptedDb({
      select: {
        [CURSORS]: [[{
          lastSuccessfulAt: new Date("2026-09-25T07:30:00.000Z"),
          lastErrorCode: null,
          lastErrorAt: null,
          requestCount: 4,
        }]],
        [REQUESTS]: [
          [{ status: "succeeded", answeredAt: new Date("2026-09-25T07:30:00.000Z") }],
          [],
        ],
      },
    });
    state.db = db.db;
    state.authenticate.mockResolvedValue({ ...context, contactEmail: "owner@example.com", accessToken: "must-not-leak" });

    const view = await caller().context();

    expect(state.authenticate).toHaveBeenCalledWith(TOKEN, {}, { freshness: "recent" });
    expect(view).toEqual({
      store: { shopDomain: context.shopDomain, displayName: context.displayName, currency: context.currency },
      sync: {
        lastSuccessfulAt: "2026-09-25T07:30:00.000Z",
        lastErrorCode: null,
        lastErrorAt: null,
        latestRequest: { status: "succeeded", answeredAt: "2026-09-25T07:30:00.000Z" },
        pendingSince: null,
        requestCount: 4,
      },
      capabilities: { scope: "read_orders", readOrders: true, manualSync: true, shopifyPayments: false, mutations: false },
    });
    // No id leaves the server — not even a request id, which is a platform-wide count.
    expect(JSON.stringify(view)).not.toMatch(/owner@example\.com|must-not-leak|storeId|organizationId|shopifyUserId|"id"/);
    expect(db.ops[0]?.where?.params).toEqual([7, 42, "orders"]);
    const requestLookups = db.ops.filter((op) => op.kind === "select" && op.table === REQUESTS);
    expect(requestLookups.map((op) => op.where?.params)).toEqual([[7, 42], [7, 42, "queued"]]);
    // Every read in one transaction, so one snapshot: a run settling between
    // separate reads could make a pending request look finished.
    const reads = db.ops.filter((op) => op.kind === "select");
    expect(reads).toHaveLength(3);
    expect(new Set(reads.map((op) => op.txId)).size).toBe(1);
    expect(reads[0]?.txId).not.toBeNull();
  });
});

describe("when the merchant starts a sync", () => {
  it("should queue a sync for only the store the token names, even if the browser also holds a ReconcileAI session", async () => {
    state.requestSync.mockResolvedValue({ requestId: 88, requestNumber: 5, requestedAt: new Date("2026-09-25T08:00:00.000Z") });
    const result = await caller(TOKEN, { id: 1, role: "super_admin", organizationId: 999, isReadOnly: false }).syncNow();

    expect(state.requestSync).toHaveBeenCalledWith({ storeId: 7, organizationId: 42 });
    // A write never relies on an earlier permission decision.
    expect(state.authenticate).toHaveBeenCalledWith(TOKEN, {}, { freshness: "live" });
    expect(result).toEqual({ status: "queued", requestNumber: 5, requestedAt: "2026-09-25T08:00:00.000Z" });
    expect(JSON.stringify(result)).not.toMatch(/storeId|organizationId|88/);
  });

  it.each([
    [new ShopifyManualSyncError("STORE_UNAVAILABLE"), "PRECONDITION_FAILED", "store_action_required"],
    [new ShopifyManualSyncError("QUEUE_UNAVAILABLE"), "SERVICE_UNAVAILABLE", "service_unavailable"],
    [new Error("database host and password details"), "SERVICE_UNAVAILABLE", "service_unavailable"],
  ] as const)("should map a refused request (%s) to a stable code without its detail", async (error, code, message) => {
    state.requestSync.mockRejectedValue(error);
    expect(await refusal(() => caller().syncNow())).toEqual({ code, message });
  });
});

describe("when the merchant imports settlement evidence", () => {
  it("should strip browser tenant, store and channel fields and return only the safe dry-run summary", async () => {
    const db = {};
    state.db = db;
    state.importEvidence.mockResolvedValue({
      committed: false,
      headers: ["Order ID", "Amount"],
      mapping: { orderRef: "Order ID", amount: "Amount" },
      missingRequired: [],
      totalRows: 1,
      parseErrors: [],
      unalignedRows: 1,
      sampleRows: [{ "Order ID": "customer@example.com", Amount: "12.34" }],
      channelId: 987,
    });

    const result = await caller().importSettlementEvidence({
      ...evidenceInput,
      storeId: 999,
      organizationId: 888,
      channelId: 987,
    } as never);

    expect(state.importEvidence).toHaveBeenCalledWith(context, evidenceInput, db);
    expect(result).toEqual({
      committed: false,
      headers: ["Order ID", "Amount"],
      mapping: { orderRef: "Order ID", amount: "Amount" },
      missingRequired: [],
      totalRows: 1,
      parseErrors: [],
      unalignedRows: 1,
    });
    expect(JSON.stringify(result)).not.toMatch(/customer@example\.com|12\.34|channelId|987/);
  });

  it("should return only committed counters, whatever else the import reports", async () => {
    state.importEvidence.mockResolvedValue({
      committed: true,
      mapping: { orderRef: "order_number", amount: "paid_amount" },
      totalRows: 4,
      imported: 3,
      duplicates: 1,
      failed: 0,
      matchedCount: 2,
      exceptionCount: 1,
      unalignedRows: 1,
      sampleRows: [{ order_number: "PII-SECRET" }],
      batchId: 112233,
    });
    const result = await caller().importSettlementEvidence({ ...evidenceInput, dryRun: false });
    expect(JSON.stringify(result)).not.toMatch(/PII-SECRET|112233|batchId|sampleRows/);
    expect(result).toMatchObject({ committed: true, imported: 3, duplicates: 1, matchedCount: 2, exceptionCount: 1, unalignedRows: 1 });
  });

  it("should accept a confirmed mapping that names only some fields, and forward it", async () => {
    state.importEvidence.mockResolvedValue({ committed: false, headers: [], mapping: {}, missingRequired: [], totalRows: 0, parseErrors: [] });
    const columnMapping = { orderRef: "Merchant Ref", amount: "Net" };

    await caller().importSettlementEvidence({ ...evidenceInput, columnMapping });

    expect(state.importEvidence).toHaveBeenCalledWith(context, { ...evidenceInput, columnMapping }, expect.anything());
  });

  it("should refuse a mapping naming a field that does not exist", async () => {
    expect(
      await refusal(() => caller().importSettlementEvidence({ ...evidenceInput, columnMapping: { customerEmail: "Email" } } as never)),
    ).toMatchObject({ code: "BAD_REQUEST" });
    expect(state.importEvidence).not.toHaveBeenCalled();
  });

  it.each([
    ["INVALID_REQUEST", "BAD_REQUEST", "invalid_request"],
    ["ORDER_SYNC_REQUIRED", "PRECONDITION_FAILED", "order_sync_required"],
    ["ACTOR_UNAVAILABLE", "FORBIDDEN", "active_admin_required"],
    ["STORE_UNAVAILABLE", "PRECONDITION_FAILED", "store_action_required"],
    ["SERVICE_UNAVAILABLE", "SERVICE_UNAVAILABLE", "service_unavailable"],
  ] as const)("should map %s to %s with a stable code", async (serviceCode, code, message) => {
    state.importEvidence.mockRejectedValue(new ShopifySettlementEvidenceError(serviceCode));
    expect(await refusal(() => caller().importSettlementEvidence(evidenceInput))).toEqual({ code, message });
  });
});

describe("when embedded callers inspect cases", () => {
  it("should use only the fresh token context even beside another tenant's super-admin cookie", async () => {
    const fake = casesDb(); state.db = fake.db;
    state.authenticate.mockResolvedValue({ ...context, shopDomain: "store7.myshopify.com" });
    const app = caller(TOKEN, { id: 888, organizationId: 99, role: "super_admin" });
    expect((await app.exceptionList()).total).toBe(3);
    expect((await app.exceptionDetail({ caseId: 2 })).sourceKind).toBe("shopify_refund");
    expect(await refusal(() => app.exceptionDetail({ caseId: 5 }))).toEqual({ code: "NOT_FOUND", message: "not_found" });
    expect(state.authenticate).toHaveBeenCalledWith(TOKEN, {}, { freshness: "recent" });
  });
  it("should reject browser identity overrides rather than strip or forward them", async () => {
    const fake = casesDb(); state.db = fake.db;
    for (const key of ["storeId", "organizationId", "channelId", "shop", "userId", "portalOrg", "jobId"]) {
      expect(await refusal(() => caller().exceptionList({ [key]: 99 } as never))).toMatchObject({ code: "BAD_REQUEST" });
      expect(await refusal(() => caller().exceptionDetail({ caseId: 1, [key]: 99 } as never))).toMatchObject({ code: "BAD_REQUEST" });
    }
    expect(fake.queries).toHaveLength(0);
  });
  it("should refuse invalid tokens before either case read even with a privileged cookie", async () => {
    const fake = casesDb(); state.db = fake.db;
    state.authenticate.mockRejectedValue(new ShopifyEmbeddedAuthError("TOKEN_EXPIRED"));
    const app = caller(TOKEN, { role: "super_admin", organizationId: 42 });
    expect(await refusal(() => app.exceptionList())).toEqual({ code: "UNAUTHORIZED", message: "authentication_required" });
    expect(await refusal(() => app.exceptionDetail({ caseId: 1 }))).toEqual({ code: "UNAUTHORIZED", message: "authentication_required" });
    expect(fake.queries).toHaveLength(0);
  });
  it("should map database failure to static unavailable, logged by type alone, with no retained cause", async () => {
    const fake = casesDb(); fake.setOutage(); state.db = fake.db;
    const logging = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await refusal(() => caller().exceptionList())).toEqual({ code: "SERVICE_UNAVAILABLE", message: "unavailable" });
      expect(await refusal(() => caller().exceptionDetail({ caseId: 1 }))).toEqual({ code: "SERVICE_UNAVAILABLE", message: "unavailable" });
      // One line per failed read, from the reader; nothing raw from the router.
      expect(logging.mock.calls.map(([message, fields]) => [message, (fields as { operation: string }).operation]))
        .toEqual([["[shopify-app-home] case read unavailable", "list"], ["[shopify-app-home] case read unavailable", "detail"]]);
      expect(JSON.stringify(logging.mock.calls)).not.toMatch(/RAW SQL|private@|Failed query|params/);
    } finally { logging.mockRestore(); }
  });
});
