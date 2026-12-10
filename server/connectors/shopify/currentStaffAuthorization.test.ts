import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV } from "../../_core/env";
import {
  authorizeShopifyCurrentStaff,
  authorizeShopifyCurrentStaffOrders,
  SHOPIFY_CURRENT_STAFF_CALL_TIMEOUT_MS,
  SHOPIFY_CURRENT_STAFF_DECISION_TTL_MS,
  SHOPIFY_CURRENT_STAFF_ORDER_PROBE,
  ShopifyCurrentStaffDecisions,
  ShopifyCurrentStaffError,
} from "./currentStaffAuthorization";

const SHOP = "synthetic.myshopify.com";
const NOW = Date.parse("2026-12-08T00:00:00Z");
const params = {
  identity: { shopDomain: SHOP, shopifyUserId: "gid://shopify/User/123" },
  clientId: "synthetic-client", clientSecret: "synthetic-secret-not-a-credential", idToken: "synthetic-id-token",
};
const online = (patch: Record<string, unknown> = {}) => ({
  access_token: "synthetic-online-token", scope: "read_orders", expires_in: 3600,
  associated_user_scope: "read_orders", associated_user: { id: 123, email: "private@example.invalid", account_owner: true }, ...patch,
});
const allowed = () => Response.json({ data: { orders: { pageInfo: { hasNextPage: false } } } });
function transport(token: unknown = online(), probe: Response = allowed()) {
  return vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(token)).mockResolvedValueOnce(probe);
}
const run = (send: typeof fetch, now = () => NOW) => authorizeShopifyCurrentStaffOrders(params, { fetch: send, now });
const denied = (code: ShopifyCurrentStaffError["code"]) => ({ name: "ShopifyCurrentStaffError", code, message: code });
afterEach(() => vi.restoreAllMocks());

describe("when the current staff member's order access is checked", () => {
  it("should request only ONLINE access for the signed shop and user, and probe with that token, including an empty shop", async () => {
    const send = transport();
    await expect(run(send)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
    const [url, exchange] = send.mock.calls[0];
    expect(url).toBe(`https://${SHOP}/admin/oauth/access_token`);
    expect(exchange).toMatchObject({ method: "POST", redirect: "error" });
    expect(Object.fromEntries(exchange?.body as URLSearchParams)).toEqual({
      client_id: params.clientId, client_secret: params.clientSecret, subject_token: params.idToken,
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      requested_token_type: "urn:shopify:params:oauth:token-type:online-access-token",
    });
    expect(send.mock.calls[1]).toMatchObject([`https://${SHOP}/admin/api/2026-07/graphql.json`, {
      method: "POST", redirect: "error", headers: { "X-Shopify-Access-Token": "synthetic-online-token" },
      body: JSON.stringify({ query: SHOPIFY_CURRENT_STAFF_ORDER_PROBE }),
    }]);
    expect(SHOPIFY_CURRENT_STAFF_ORDER_PROBE).not.toMatch(/mutation|nodes|customer|email|amount|lineItems/);
  });

  it.each(["", "read_products", "read_all_orders", "read_marketplace_orders", "read_orders_extra"])(
    "should refuse user permission %j even if app scope and owner flag claim authority", async associated_user_scope => {
      const send = transport(online({ associated_user_scope }));
      await expect(run(send)).rejects.toMatchObject(denied("PERMISSION_DENIED"));
      expect(send).toHaveBeenCalledTimes(1);
    });
  it("should also require the app grant, not only the user intersection", async () => {
    await expect(run(transport(online({ scope: "read_products" })))).rejects.toMatchObject(denied("PERMISSION_DENIED"));
  });
  it("should use existing read/write-scope semantics without requesting any write scope", async () => {
    await expect(run(transport(online({ scope: "write_orders", associated_user_scope: "write_orders" })))).resolves.toBeUndefined();
  });
  it.each([
    { associated_user_scope: undefined }, { associated_user: undefined }, { associated_user: { id: 124 } },
    { associated_user: { id: "owner@example.invalid" } }, { associated_user: { id: 9007199254740992 } },
    { access_token: "" }, { expires_in: 0 }, { expires_in: -1 }, { expires_in: "3600" },
    { refresh_token: "synthetic-offline", associated_user_scope: undefined, associated_user: undefined },
  ])("should reject an incomplete, offline or unbound online response %j", async patch => {
    const send = transport(online(patch));
    await expect(run(send)).rejects.toBeInstanceOf(ShopifyCurrentStaffError);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("should accept only exact numeric or equivalent Shopify user subjects, not unsafe numeric coercion", async () => {
    await expect(run(transport(online({ associated_user: { id: "gid://shopify/StaffMember/123" } })))).resolves.toBeUndefined();
  });
  it("should refuse a token already expired during exchange without doing the probe", async () => {
    let time = NOW;
    const send = vi.fn<typeof fetch>().mockImplementationOnce(async () => { time += 1001; return Response.json(online({ expires_in: 1 })); });
    await expect(run(send, () => time)).rejects.toMatchObject(denied("AUTHENTICATION_REQUIRED"));
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("should refuse expiry while the online probe is running", async () => {
    let time = NOW;
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online({ expires_in: 1 })))
      .mockImplementationOnce(async () => { time += 1001; return allowed(); });
    await expect(run(send, () => time)).rejects.toMatchObject(denied("AUTHENTICATION_REQUIRED"));
  });
  it.each([400, 401, 403, 429, 500, 302])("should fail closed on exchange HTTP %s without leaking the body", async status => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("provider-secret-token", { status }));
    await expect(run(send)).rejects.toMatchObject(denied(status === 400 || status === 401 ? "AUTHENTICATION_REQUIRED" : status === 403 ? "PERMISSION_DENIED" : "SERVICE_UNAVAILABLE"));
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([401, 403, 429, 500, 302])("should fail closed on current-user probe HTTP %s", async status => {
    await expect(run(transport(online(), new Response("provider-secret", { status })))).rejects.toMatchObject(
      denied(status === 401 ? "AUTHENTICATION_REQUIRED" : status === 403 ? "PERMISSION_DENIED" : "SERVICE_UNAVAILABLE"));
  });
  it.each([
    { errors: [{ extensions: { code: "ACCESS_DENIED" }, message: "provider-secret" }] },
    { data: { orders: { pageInfo: { hasNextPage: false } } }, errors: [{ extensions: { code: "ACCESS_DENIED" } }] },
  ])("should reject provider ACCESS_DENIED even beside partial data", async body => {
    await expect(run(transport(online(), Response.json(body)))).rejects.toMatchObject(denied("PERMISSION_DENIED"));
  });
  it.each([null, {}, { data: { orders: null } }, { data: { orders: { pageInfo: {} } } },
    { errors: [{ message: "secret-provider-data" }] }, { errors: "malformed" },
    { data: { orders: { pageInfo: { hasNextPage: false } } }, errors: [null] },
  ])("should reject missing or malformed probe data or errors %j", async body => {
    await expect(run(transport(online(), Response.json(body)))).rejects.toMatchObject(denied("SERVICE_UNAVAILABLE"));
  });
  it("should sanitize unreadable token JSON, unreadable probe JSON and transport exceptions without causes or logs", async () => {
    const logging = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const send of [
      vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('{"access_token":"synthetic-secret')),
      transport(online(), new Response('{"provider":"synthetic-secret')),
      vi.fn<typeof fetch>().mockRejectedValue(new Error("synthetic-secret token request")),
    ]) {
      try { await run(send); expect.fail("authorization should fail"); }
      catch (error) {
        expect(error).toMatchObject(denied("SERVICE_UNAVAILABLE"));
        expect((error as Error).cause).toBeUndefined();
        expect(JSON.stringify(error)).not.toContain("synthetic-secret");
      }
    }
    expect(logging).not.toHaveBeenCalled();
  });
  it("should not reuse a prior user's allowed result after revocation or a user switch", async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(allowed())
      .mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json(online({ associated_user: { id: 456 }, associated_user_scope: "" })));
    await run(send);
    await expect(run(send)).rejects.toMatchObject(denied("AUTHENTICATION_REQUIRED"));
    await expect(authorizeShopifyCurrentStaffOrders({ ...params, identity: { ...params.identity, shopifyUserId: "456" } }, { fetch: send, now: () => NOW }))
      .rejects.toMatchObject(denied("PERMISSION_DENIED"));
    expect(send).toHaveBeenCalledTimes(5);
  });
  it.each(["evil.example", "synthetic.myshopify.com.evil.example", "https://synthetic.myshopify.com", "synthetic.myshopify.com:443"])(
    "should reject untrusted shop endpoint %s before sending credentials", async shopDomain => {
      const send = transport();
      await expect(authorizeShopifyCurrentStaffOrders({ ...params, identity: { ...params.identity, shopDomain } }, { fetch: send })).rejects.toBeInstanceOf(ShopifyCurrentStaffError);
      expect(send).not.toHaveBeenCalled();
    });
  it("should honor deployment egress restrictions without a permissive fallback", async () => {
    const mode = ENV.deploymentMode, allowlist = ENV.egressAllowlist;
    ENV.deploymentMode = "on_premise"; ENV.egressAllowlist = "";
    try {
      const send = transport();
      await expect(run(send)).rejects.toMatchObject(denied("SERVICE_UNAVAILABLE"));
      expect(send).not.toHaveBeenCalled();
    } finally { ENV.deploymentMode = mode; ENV.egressAllowlist = allowlist; }
  });
});

/** A cost-throttled probe, as Shopify sends it: HTTP 200, code THROTTLED, and the bucket's state. */
const throttled = (currentlyAvailable: number, restoreRate = 100, requestedQueryCost = 3) => Response.json({
  errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }],
  extensions: { cost: { requestedQueryCost, actualQueryCost: null, throttleStatus: { maximumAvailable: 2000, currentlyAvailable, restoreRate } } },
});

describe("when Shopify throttles the current-staff probe", () => {
  it("should wait for the bucket and ask once more when the wait is short", async () => {
    const sleep = vi.fn(async () => {});
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online()))
      .mockResolvedValueOnce(throttled(0)).mockResolvedValueOnce(allowed());
    await expect(authorizeShopifyCurrentStaffOrders(params, { fetch: send, now: () => NOW, sleep })).resolves.toBeUndefined();
    // 3 points needed, 0 available, 100 restored a second: 30ms.
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(30);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[2][1]).toMatchObject({ headers: { "X-Shopify-Access-Token": "synthetic-online-token" } });
  });
  it("should fail without waiting when the bucket needs longer than two seconds", async () => {
    const sleep = vi.fn(async () => {});
    const send = transport(online(), throttled(0, 1));
    await expect(authorizeShopifyCurrentStaffOrders(params, { fetch: send, now: () => NOW, sleep }))
      .rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", reason: "probe_throttled" });
    expect(sleep).not.toHaveBeenCalled();
  });
  it("should retry only once, however short the second wait", async () => {
    const sleep = vi.fn(async () => {});
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online()))
      .mockResolvedValueOnce(throttled(0)).mockResolvedValueOnce(throttled(0));
    await expect(authorizeShopifyCurrentStaffOrders(params, { fetch: send, now: () => NOW, sleep }))
      .rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", reason: "probe_throttled" });
    expect(send).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(1);
  });
  it.each([
    { errors: [{ extensions: { code: "THROTTLED" } }] },
    { errors: [{ extensions: { code: "THROTTLED" } }], extensions: { cost: { requestedQueryCost: 3, throttleStatus: { currentlyAvailable: 0, restoreRate: 0 } } } },
    { errors: [{ extensions: { code: "THROTTLED" } }, { extensions: { code: "INTERNAL_SERVER_ERROR" } }], extensions: { cost: { requestedQueryCost: 3, throttleStatus: { currentlyAvailable: 0, restoreRate: 100 } } } },
  ])("should not retry a throttle it cannot measure, or one mixed with another error: %j", async body => {
    const sleep = vi.fn(async () => {});
    await expect(authorizeShopifyCurrentStaffOrders(params, { fetch: transport(online(), Response.json(body)), now: () => NOW, sleep }))
      .rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(sleep).not.toHaveBeenCalled();
  });
  it("should still refuse ACCESS_DENIED rather than retry it as a throttle", async () => {
    const sleep = vi.fn(async () => {});
    const body = Response.json({ errors: [{ extensions: { code: "THROTTLED" } }, { extensions: { code: "ACCESS_DENIED" } }],
      extensions: { cost: { requestedQueryCost: 3, throttleStatus: { currentlyAvailable: 0, restoreRate: 100 } } } });
    await expect(authorizeShopifyCurrentStaffOrders(params, { fetch: transport(online(), body), now: () => NOW, sleep }))
      .rejects.toMatchObject({ code: "PERMISSION_DENIED", reason: "probe_access_denied" });
    expect(sleep).not.toHaveBeenCalled();
  });
  it("should refuse when the online token expires during the pause", async () => {
    let time = NOW;
    const sleep = vi.fn(async (ms: number) => { time += ms + 1_000; });
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online({ expires_in: 1 }))).mockResolvedValueOnce(throttled(0));
    await expect(authorizeShopifyCurrentStaffOrders(params, { fetch: send, now: () => time, sleep }))
      .rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED", reason: "token_expired" });
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("when the current-staff check refuses", () => {
  it.each([
    ["exchange HTTP 500", () => vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("x", { status: 500 })), { code: "SERVICE_UNAVAILABLE", reason: "exchange_status", providerStatus: 500 }],
    ["exchange HTTP 403", () => vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("x", { status: 403 })), { code: "PERMISSION_DENIED", reason: "exchange_status", providerStatus: 403 }],
    ["transport failure on exchange", () => vi.fn<typeof fetch>().mockRejectedValue(new Error("synthetic-secret")), { code: "SERVICE_UNAVAILABLE", reason: "exchange_unreachable" }],
    ["unreadable exchange JSON", () => vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("{")), { code: "SERVICE_UNAVAILABLE", reason: "exchange_malformed" }],
    ["another user's token", () => transport(online({ associated_user: { id: 124 } })), { code: "AUTHENTICATION_REQUIRED", reason: "user_mismatch" }],
    ["no order permission", () => transport(online({ associated_user_scope: "" })), { code: "PERMISSION_DENIED", reason: "scope_missing" }],
    ["probe HTTP 401", () => transport(online(), new Response(null, { status: 401 })), { code: "AUTHENTICATION_REQUIRED", reason: "probe_status", providerStatus: 401 }],
    ["probe ACCESS_DENIED", () => transport(online(), Response.json({ errors: [{ extensions: { code: "ACCESS_DENIED" } }] })), { code: "PERMISSION_DENIED", reason: "probe_access_denied" }],
    ["another probe error", () => transport(online(), Response.json({ errors: [{ message: "synthetic-secret" }] })), { code: "SERVICE_UNAVAILABLE", reason: "probe_errors" }],
    ["a malformed probe", () => transport(online(), Response.json({ data: {} })), { code: "SERVICE_UNAVAILABLE", reason: "probe_malformed" }],
  ] as const)("should name the step for %s, and nothing from the provider", async (_name, make, expected) => {
    const error = await run(make()).then(() => null, (caught: unknown) => caught);
    expect(error).toMatchObject(expected);
    expect(JSON.stringify(error)).not.toMatch(/synthetic-secret|synthetic-online-token|private@/);
  });
  it("should give each provider call its own ten-second deadline", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    await run(transport());
    expect(SHOPIFY_CURRENT_STAFF_CALL_TIMEOUT_MS).toBe(10_000);
    expect(timeout.mock.calls).toEqual([[10_000], [10_000]]);
  });
});

describe("when a request may rely on a recent permission decision", () => {
  const SESSION = "synthetic-session";
  const identity = { ...params.identity, sessionId: SESSION };
  const check = (decisions: ShopifyCurrentStaffDecisions, send: typeof fetch, now: () => number,
    freshness: "live" | "recent" = "recent", who: Partial<typeof identity> = {}) =>
    authorizeShopifyCurrentStaff({ ...params, identity: { ...identity, ...who }, freshness }, { fetch: send, now, decisions });
  const allowedTwice = () => vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(allowed())
    .mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(allowed());

  it("should let reads reuse an allowed decision for under a minute, then check Shopify again", async () => {
    let time = NOW;
    const decisions = new ShopifyCurrentStaffDecisions();
    const send = allowedTwice();
    await check(decisions, send, () => time);
    expect(send).toHaveBeenCalledTimes(2);
    time = NOW + SHOPIFY_CURRENT_STAFF_DECISION_TTL_MS - 1;
    await check(decisions, send, () => time);
    expect(send).toHaveBeenCalledTimes(2);
    time = NOW + SHOPIFY_CURRENT_STAFF_DECISION_TTL_MS;
    await check(decisions, send, () => time);
    expect(send).toHaveBeenCalledTimes(4);
    expect(SHOPIFY_CURRENT_STAFF_DECISION_TTL_MS).toBe(60_000);
  });
  it("should check live for every write, even straight after an allowed read", async () => {
    const decisions = new ShopifyCurrentStaffDecisions();
    const send = allowedTwice();
    await check(decisions, send, () => NOW);
    await check(decisions, send, () => NOW, "live");
    expect(send).toHaveBeenCalledTimes(4);
  });
  it("should end reliance at once when a write is refused", async () => {
    const decisions = new ShopifyCurrentStaffDecisions();
    const send = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(allowed())
      .mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json(online({ associated_user_scope: "" })));
    await check(decisions, send, () => NOW);
    await expect(check(decisions, send, () => NOW, "live")).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    await expect(check(decisions, send, () => NOW)).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(send).toHaveBeenCalledTimes(5);
  });
  it("should keep relying on an allowed decision through a provider outage, which says nothing about revocation", async () => {
    const decisions = new ShopifyCurrentStaffDecisions();
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(allowed())
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    await check(decisions, send, () => NOW);
    await expect(check(decisions, send, () => NOW + 1, "live")).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    await expect(check(decisions, send, () => NOW + 2)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(3);
  });
  it.each([
    ["a refusal", () => Response.json(online({ associated_user_scope: "" })), "PERMISSION_DENIED"],
    ["an outage", () => new Response(null, { status: 503 }), "SERVICE_UNAVAILABLE"],
  ] as const)("should never reuse %s: the next read checks Shopify again", async (_name, answer, code) => {
    const decisions = new ShopifyCurrentStaffDecisions();
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(answer())
      .mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(allowed());
    await expect(check(decisions, send, () => NOW)).rejects.toMatchObject({ code });
    await expect(check(decisions, send, () => NOW)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(3);
  });
  it("should give each shop, staff member and App Bridge session its own decision", async () => {
    const decisions = new ShopifyCurrentStaffDecisions();
    const send = vi.fn<typeof fetch>().mockImplementation(async (url, init) =>
      String(url).endsWith("/access_token")
        ? Response.json(online({ associated_user: { id: Number(new URLSearchParams(init?.body as URLSearchParams).get("subject_token")) } }))
        : allowed());
    const as = (shopifyUserId: string, sessionId = SESSION, shopDomain = SHOP) =>
      authorizeShopifyCurrentStaff({ ...params, idToken: shopifyUserId, identity: { shopDomain, shopifyUserId, sessionId }, freshness: "recent" },
        { fetch: send, now: () => NOW, decisions });
    await as("123");
    await as("123");
    expect(send).toHaveBeenCalledTimes(2);
    await as("456");
    expect(send).toHaveBeenCalledTimes(4);
    await as("123", "another-session");
    expect(send).toHaveBeenCalledTimes(6);
    await as("123", SESSION, "other.myshopify.com");
    expect(send).toHaveBeenCalledTimes(8);
  });
  it("should treat equivalent user id spellings as one staff member", async () => {
    const decisions = new ShopifyCurrentStaffDecisions();
    const send = allowedTwice();
    await check(decisions, send, () => NOW, "recent", { shopifyUserId: "gid://shopify/User/123" });
    await check(decisions, send, () => NOW, "recent", { shopifyUserId: "123" });
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("should never reuse a decision for an identity with no App Bridge session", async () => {
    const decisions = new ShopifyCurrentStaffDecisions();
    const send = allowedTwice();
    const noSession = { shopDomain: SHOP, shopifyUserId: "123" };
    await authorizeShopifyCurrentStaff({ ...params, identity: noSession, freshness: "recent" }, { fetch: send, now: () => NOW, decisions });
    await authorizeShopifyCurrentStaff({ ...params, identity: noSession, freshness: "recent" }, { fetch: send, now: () => NOW, decisions });
    expect(send).toHaveBeenCalledTimes(4);
  });
  it("should let parallel reads share one live check", async () => {
    const decisions = new ShopifyCurrentStaffDecisions();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const send = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => { await gate; return Response.json(online()); })
      .mockResolvedValueOnce(allowed());
    const reads = [check(decisions, send, () => NOW), check(decisions, send, () => NOW), check(decisions, send, () => NOW)];
    release();
    await expect(Promise.all(reads)).resolves.toEqual([undefined, undefined, undefined]);
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("should share a refusal with every read waiting on the same check", async () => {
    const decisions = new ShopifyCurrentStaffDecisions();
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online({ associated_user_scope: "" })));
    const reads = [check(decisions, send, () => NOW), check(decisions, send, () => NOW)];
    await expect(Promise.allSettled(reads)).resolves.toMatchObject([
      { status: "rejected", reason: { code: "PERMISSION_DENIED" } }, { status: "rejected", reason: { code: "PERMISSION_DENIED" } },
    ]);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("should not let a write join a read's check that began before it", async () => {
    const decisions = new ShopifyCurrentStaffDecisions();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    // Replies go out in call order: the read's exchange (held), the write's
    // exchange and probe, then the read's probe once released.
    const send = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => { await gate; return Response.json(online()); })
      .mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(allowed());
    const read = check(decisions, send, () => NOW);
    const write = check(decisions, send, () => NOW, "live");
    await expect(write).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    release();
    await expect(read).resolves.toBeUndefined();
    // The read's allowed result began before the write's refusal, so it cannot re-admit reads.
    const after = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online())).mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(check(decisions, after, () => NOW + 1)).rejects.toMatchObject({ code: "AUTHENTICATION_REQUIRED" });
    expect(after).toHaveBeenCalledTimes(2);
  });
  it("should check live after the clock goes backwards", async () => {
    const decisions = new ShopifyCurrentStaffDecisions();
    const send = allowedTwice();
    await check(decisions, send, () => NOW);
    await check(decisions, send, () => NOW - 1);
    expect(send).toHaveBeenCalledTimes(4);
  });
  it("should forget the oldest decision beyond its size limit", async () => {
    const decisions = new ShopifyCurrentStaffDecisions(SHOPIFY_CURRENT_STAFF_DECISION_TTL_MS, 1);
    const send = vi.fn<typeof fetch>().mockImplementation(async url =>
      String(url).endsWith("/access_token") ? Response.json(online()) : allowed());
    await check(decisions, send, () => NOW, "recent", { sessionId: "first" });
    await check(decisions, send, () => NOW, "recent", { sessionId: "second" });
    expect(send).toHaveBeenCalledTimes(4);
    await check(decisions, send, () => NOW, "recent", { sessionId: "second" });
    expect(send).toHaveBeenCalledTimes(4);
    await check(decisions, send, () => NOW, "recent", { sessionId: "first" });
    expect(send).toHaveBeenCalledTimes(6);
  });
});
