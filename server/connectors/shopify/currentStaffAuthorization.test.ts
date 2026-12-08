import { afterEach, describe, expect, it, vi } from "vitest";
import { ENV } from "../../_core/env";
import { authorizeShopifyCurrentStaffOrders, SHOPIFY_CURRENT_STAFF_ORDER_PROBE, ShopifyCurrentStaffError } from "./currentStaffAuthorization";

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

describe("current Shopify staff order authorization", () => {
  it("requests only ONLINE access for the signed shop/user and probes with that token, including an empty shop", async () => {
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
    "refuses user permission %j even if app scope and owner flag claim authority", async associated_user_scope => {
      const send = transport(online({ associated_user_scope }));
      await expect(run(send)).rejects.toMatchObject(denied("PERMISSION_DENIED"));
      expect(send).toHaveBeenCalledTimes(1);
    });
  it("also requires the app grant, not only the user intersection", async () => {
    await expect(run(transport(online({ scope: "read_products" })))).rejects.toMatchObject(denied("PERMISSION_DENIED"));
  });
  it("uses existing read/write-scope semantics without requesting any write scope", async () => {
    await expect(run(transport(online({ scope: "write_orders", associated_user_scope: "write_orders" })))).resolves.toBeUndefined();
  });
  it.each([
    { associated_user_scope: undefined }, { associated_user: undefined }, { associated_user: { id: 124 } },
    { associated_user: { id: "owner@example.invalid" } }, { associated_user: { id: 9007199254740992 } },
    { access_token: "" }, { expires_in: 0 }, { expires_in: -1 }, { expires_in: "3600" },
    { refresh_token: "synthetic-offline", associated_user_scope: undefined, associated_user: undefined },
  ])("rejects incomplete/offline/unbound online response %j", async patch => {
    const send = transport(online(patch));
    await expect(run(send)).rejects.toBeInstanceOf(ShopifyCurrentStaffError);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("accepts only exact numeric or equivalent Shopify user subjects, not unsafe numeric coercion", async () => {
    await expect(run(transport(online({ associated_user: { id: "gid://shopify/StaffMember/123" } })))).resolves.toBeUndefined();
  });
  it("refuses a token already expired during exchange without doing the probe", async () => {
    let time = NOW;
    const send = vi.fn<typeof fetch>().mockImplementationOnce(async () => { time += 1001; return Response.json(online({ expires_in: 1 })); });
    await expect(run(send, () => time)).rejects.toMatchObject(denied("AUTHENTICATION_REQUIRED"));
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("refuses expiry while the online probe is running", async () => {
    let time = NOW;
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(online({ expires_in: 1 })))
      .mockImplementationOnce(async () => { time += 1001; return allowed(); });
    await expect(run(send, () => time)).rejects.toMatchObject(denied("AUTHENTICATION_REQUIRED"));
  });
  it.each([400, 401, 403, 429, 500, 302])("fails closed on exchange HTTP %s without leaking body", async status => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("provider-secret-token", { status }));
    await expect(run(send)).rejects.toMatchObject(denied(status === 400 || status === 401 ? "AUTHENTICATION_REQUIRED" : status === 403 ? "PERMISSION_DENIED" : "SERVICE_UNAVAILABLE"));
    expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([401, 403, 429, 500, 302])("fails closed on current-user probe HTTP %s", async status => {
    await expect(run(transport(online(), new Response("provider-secret", { status })))).rejects.toMatchObject(
      denied(status === 401 ? "AUTHENTICATION_REQUIRED" : status === 403 ? "PERMISSION_DENIED" : "SERVICE_UNAVAILABLE"));
  });
  it.each([
    { errors: [{ extensions: { code: "ACCESS_DENIED" }, message: "provider-secret" }] },
    { data: { orders: { pageInfo: { hasNextPage: false } } }, errors: [{ extensions: { code: "ACCESS_DENIED" } }] },
  ])("rejects provider ACCESS_DENIED even beside partial data", async body => {
    await expect(run(transport(online(), Response.json(body)))).rejects.toMatchObject(denied("PERMISSION_DENIED"));
  });
  it.each([null, {}, { data: { orders: null } }, { data: { orders: { pageInfo: {} } } },
    { errors: [{ message: "secret-provider-data" }] }, { errors: "malformed" },
    { data: { orders: { pageInfo: { hasNextPage: false } } }, errors: [null] },
  ])("rejects missing/malformed probe data or errors %j", async body => {
    await expect(run(transport(online(), Response.json(body)))).rejects.toMatchObject(denied("SERVICE_UNAVAILABLE"));
  });
  it("sanitizes unreadable token JSON, unreadable probe JSON and transport exceptions without causes or logs", async () => {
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
  it("does not reuse a prior user's allowed result after revocation or a user switch", async () => {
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
    "rejects untrusted shop endpoint %s before sending credentials", async shopDomain => {
      const send = transport();
      await expect(authorizeShopifyCurrentStaffOrders({ ...params, identity: { ...params.identity, shopDomain } }, { fetch: send })).rejects.toBeInstanceOf(ShopifyCurrentStaffError);
      expect(send).not.toHaveBeenCalled();
    });
  it("honors deployment egress restrictions without a permissive fallback", async () => {
    const mode = ENV.deploymentMode, allowlist = ENV.egressAllowlist;
    ENV.deploymentMode = "on_premise"; ENV.egressAllowlist = "";
    try {
      const send = transport();
      await expect(run(send)).rejects.toMatchObject(denied("SERVICE_UNAVAILABLE"));
      expect(send).not.toHaveBeenCalled();
    } finally { ENV.deploymentMode = mode; ENV.egressAllowlist = allowlist; }
  });
});
