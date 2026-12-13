import { SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown, sync: vi.fn(), evidence: vi.fn() }));
vi.mock("../db", async original => ({ ...(await original<typeof import("../db")>()), getDb: vi.fn(async () => state.db) }));
vi.mock("../_core/env", async original => ({ ...(await original<typeof import("../_core/env")>()), ENV: {
  ...(await original<typeof import("../_core/env")>()).ENV,
  shopifyClientId: "synthetic-staff-client", shopifyClientSecret: "synthetic-staff-secret-not-a-credential",
} }));
vi.mock("../connectors/shopify/manualSync", async original => ({ ...(await original<typeof import("../connectors/shopify/manualSync")>()), requestShopifyManualSync: state.sync }));
vi.mock("../connectors/shopify/settlementEvidence", async original => ({ ...(await original<typeof import("../connectors/shopify/settlementEvidence")>()), importShopifySettlementEvidence: state.evidence }));

import { shopifyAppHomeRouter } from "./shopifyAppHome";
import { resetShopifyCurrentStaffDecisionsForTests } from "../connectors/shopify/currentStaffAuthorization";
import { casesDb } from "../connectors/shopify/casesDb.testkit";
import { scriptedDb } from "../connectors/shopify/scriptedDb.testkit";

const NOW = new Date("2026-12-08T00:00:00Z");
const SECONDS = Math.floor(NOW.getTime() / 1000);
const shop = "store7.myshopify.com";
const store = { storeId: 7, organizationId: 42, shopDomain: shop, displayName: "Synthetic store", currency: "USD" };
const input = { fileName: "synthetic.csv", content: "order,amount\n1,10", contentEncoding: "utf8" as const, sourceLabel: "synthetic", dryRun: true };
const online = (scope = "read_orders", user = 123) => ({ access_token: "synthetic-online-token", scope: "read_orders", expires_in: 3600,
  associated_user_scope: scope, associated_user: { id: user, email: "private@example.invalid" } });
const probe = () => Response.json({ data: { orders: { pageInfo: { hasNextPage: false } } } });
async function token(user = "123", domain = shop) {
  return new SignJWT({ dest: `https://${domain}`, sid: "synthetic-session" }).setProtectedHeader({ alg: "HS256" })
    .setIssuer(`https://${domain}/admin`).setAudience("synthetic-staff-client").setSubject(user).setJti("synthetic-jti")
    .setIssuedAt(SECONDS - 5).setNotBefore(SECONDS - 5).setExpirationTime(SECONDS + 60)
    .sign(new TextEncoder().encode("synthetic-staff-secret-not-a-credential"));
}
function caller(bearer: string) {
  return shopifyAppHomeRouter.createCaller({ user: { id: 999, organizationId: 99, role: "super_admin" }, viewingAs: null,
    req: { headers: { authorization: `Bearer ${bearer}` } }, res: {} } as never);
}
function database() {
  const cases = casesDb();
  const auth = scriptedDb({ standing: { shopify_connector_stores: [store] } });
  const select = (auth.db as { select: (...args: unknown[]) => unknown }).select;
  state.db = { select, transaction: cases.db.transaction.bind(cases.db) };
  return { cases, auth };
}
const operations = ["context", "sync", "preview", "commit", "list", "detail"] as const;
type Operation = typeof operations[number];
function invoke(app: ReturnType<typeof caller>, operation: Operation) {
  switch (operation) {
    case "context": return app.context();
    case "sync": return app.syncNow();
    case "preview": return app.importSettlementEvidence(input);
    case "commit": return app.importSettlementEvidence({ ...input, dryRun: false });
    case "list": return app.exceptionList();
    case "detail": return app.exceptionDetail({ caseId: 1 });
  }
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(NOW);
  resetShopifyCurrentStaffDecisionsForTests();
  state.sync.mockReset().mockResolvedValue({ requestId: 777, requestNumber: 1, requestedAt: NOW });
  state.evidence.mockReset().mockResolvedValue({ committed: false, headers: [], mapping: {}, missingRequired: [], totalRows: 0,
    parseErrors: [], unalignedRows: 0, access_token: "synthetic-online-token", associated_user: { email: "private@example.invalid" } });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); state.db = null; });

describe("when an embedded request meets the current-staff boundary", () => {
  it.each(operations)("should block %s on missing current-user order permission, despite a privileged platform cookie", async operation => {
    const { cases } = database();
    const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json(online("")));
    vi.stubGlobal("fetch", send);
    await expect(invoke(caller(await token()), operation)).rejects.toMatchObject({ code: "FORBIDDEN", message: "required_permissions_not_granted" });
    expect(state.sync).not.toHaveBeenCalled(); expect(state.evidence).not.toHaveBeenCalled();
    expect(cases.queries).toHaveLength(0); expect(send).toHaveBeenCalledTimes(1);
  });
  it.each(operations)("should block %s on a revoked online session before any action or data access", async operation => {
    const { cases } = database();
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", send);
    await expect(invoke(caller(await token()), operation)).rejects.toMatchObject({ code: "UNAUTHORIZED", message: "authentication_required" });
    expect(state.sync).not.toHaveBeenCalled(); expect(state.evidence).not.toHaveBeenCalled(); expect(cases.queries).toHaveLength(0);
  });
  it.each(["sync", "preview", "commit", "list", "detail"] as const)("should admit %s only after an actual online exchange and current-user probe", async operation => {
    database(); const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(probe());
    vi.stubGlobal("fetch", send);
    const result = await invoke(caller(await token()), operation);
    expect(send).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result)).not.toMatch(/synthetic-online-token|private@|associated_user|shopifyUserId|organizationId|storeId/);
    if (operation === "sync") expect(state.sync).toHaveBeenCalledWith({ storeId: 7, organizationId: 42 });
    if (operation === "preview" || operation === "commit") expect(state.evidence).toHaveBeenCalledWith({ ...store, shopifyUserId: "123" },
      { ...input, dryRun: operation === "preview" }, state.db);
  });
  it("should not let one user's prior access authorize another user", async () => {
    const { cases } = database();
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(probe())
      .mockResolvedValueOnce(Response.json(online("", 456)));
    vi.stubGlobal("fetch", send);
    expect((await caller(await token()).exceptionList()).total).toBe(3);
    const previousQueries = cases.queries.length;
    await expect(caller(await token("456")).exceptionList()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(cases.queries).toHaveLength(previousQueries);
    expect(send).toHaveBeenCalledTimes(3);
  });
  it("should let polled reads rely on an allowed decision for under a minute, then catch revocation", async () => {
    const { cases } = database();
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(probe())
      .mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(new Response(null, { status: 401 }));
    vi.stubGlobal("fetch", send);
    expect((await caller(await token()).exceptionList()).total).toBe(3);
    // A page polling every five seconds for most of a minute makes no further provider call.
    for (let poll = 1; poll <= 11; poll += 1) {
      vi.setSystemTime(NOW.getTime() + poll * 5_000);
      expect((await caller(await token()).exceptionList()).total).toBe(3);
    }
    expect(send).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW.getTime() + 60_000);
    const previousQueries = cases.queries.length;
    await expect(caller(await token()).exceptionList()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(send).toHaveBeenCalledTimes(4);
    expect(cases.queries).toHaveLength(previousQueries);
  });
  it("should check every write live, and end the read decision at once when a write is refused", async () => {
    const { cases } = database();
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(probe())
      .mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(probe())
      .mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json(online("")));
    vi.stubGlobal("fetch", send);
    expect((await caller(await token()).exceptionList()).total).toBe(3);
    await caller(await token()).syncNow();
    expect(send).toHaveBeenCalledTimes(4);
    await expect(caller(await token()).importSettlementEvidence(input)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(state.evidence).not.toHaveBeenCalled();
    const previousQueries = cases.queries.length;
    await expect(caller(await token()).exceptionList()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(send).toHaveBeenCalledTimes(7);
    expect(cases.queries).toHaveLength(previousQueries);
  });
  it("should make one provider check for reads that arrive together", async () => {
    database();
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(probe());
    vi.stubGlobal("fetch", send);
    const bearer = await token();
    await Promise.all([caller(bearer).exceptionList(), caller(bearer).exceptionDetail({ caseId: 1 }), caller(bearer).exceptionList({ status: "all" })]);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("should log which step refused, and nothing from the provider", async () => {
    database();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(online("")))
      .mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(Response.json({ errors: [{ message: "secret-provider-text", extensions: { code: "INTERNAL_SERVER_ERROR" } }] }));
    vi.stubGlobal("fetch", send);
    await expect(caller(await token()).exceptionList()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(warn).toHaveBeenCalledWith("[shopify-app-home] current staff refused", { status: 403, reason: "scope_missing", storeId: 7 });
    await expect(caller(await token()).syncNow()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(error).toHaveBeenCalledWith("[shopify-app-home] authentication service failed", {
      category: "unavailable", error: "ShopifyEmbeddedAuthError", errorCode: "SERVICE_UNAVAILABLE", reason: "probe_errors", storeId: 7,
    });
    expect(JSON.stringify([warn.mock.calls, error.mock.calls])).not.toMatch(/secret-provider-text|synthetic-online-token|private@/);
  });
  it("should refuse an exchange user mismatch and a signed shop/store mismatch before local evidence reads", async () => {
    const { cases } = database();
    const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json(online("read_orders", 456))); vi.stubGlobal("fetch", send);
    await expect(caller(await token()).exceptionList()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(cases.queries).toHaveLength(0);
    send.mockClear();
    await expect(caller(await token("123", "other.myshopify.com")).exceptionList()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(send).not.toHaveBeenCalled(); expect(cases.queries).toHaveLength(0);
  });
  it("should not turn a provider outage into permission, leak payloads in DTOs or logs, or fall back to offline authority", async () => {
    const { cases, auth } = database();
    const logs = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn<typeof fetch>().mockRejectedValue(new Error("secret-token private@example.invalid provider payload")); vi.stubGlobal("fetch", send);
    await expect(caller(await token()).exceptionList()).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", message: "service_unavailable" });
    expect(cases.queries).toHaveLength(0); expect(auth.ops.every(op => op.kind === "select" && op.table === "shopify_connector_stores")).toBe(true);
    expect(JSON.stringify(logs.mock.calls)).not.toMatch(/secret-token|private@|provider payload/);
    expect(state.sync).not.toHaveBeenCalled(); expect(state.evidence).not.toHaveBeenCalled();
  });
});
