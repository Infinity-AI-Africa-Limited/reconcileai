import { SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import { authenticateShopifyEmbeddedRequest, ShopifyEmbeddedAuthError, verifyShopifyIdToken } from "./embeddedAuth";
import { scriptedDb } from "./scriptedDb.testkit";
import { ShopifyCurrentStaffError } from "./currentStaffAuthorization";

const CLIENT_ID = "shopify-client-id";
const CLIENT_SECRET = "shopify-client-secret";
const SHOP = "merchant.myshopify.com";
const NOW = new Date("2026-09-25T08:00:00.000Z");
const NOW_SECONDS = Math.floor(NOW.getTime() / 1_000);
const STORES = "shopify_connector_stores";

const activeStore = {
  storeId: 7,
  organizationId: 42,
  shopDomain: SHOP,
  displayName: "Merchant Store",
  currency: "USD",
};

async function idToken(overrides: {
  audience?: string | string[];
  destination?: string;
  issuer?: string;
  expiration?: number;
  notBefore?: number;
  subject?: string;
} = {}): Promise<string> {
  return new SignJWT({
    dest: overrides.destination ?? `https://${SHOP}`,
    sid: "session-id",
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setIssuer(overrides.issuer ?? `https://${SHOP}/admin`)
    .setAudience(overrides.audience ?? CLIENT_ID)
    .setSubject(overrides.subject ?? "gid://shopify/User/123")
    .setJti("token-id")
    .setIssuedAt(NOW_SECONDS - 5)
    .setNotBefore(overrides.notBefore ?? NOW_SECONDS - 5)
    .setExpirationTime(overrides.expiration ?? NOW_SECONDS + 60)
    .sign(new TextEncoder().encode(CLIENT_SECRET));
}

function auth(token: string, db = scriptedDb({ select: { [STORES]: [[activeStore]] } }), authorizeCurrentStaff = vi.fn(async () => {})) {
  return {
    result: authenticateShopifyEmbeddedRequest(`Bearer ${token}`, {
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      getDatabase: async () => db.db as never,
      authorizeCurrentStaff,
      currentDate: NOW,
    }),
    db,
  };
}

async function expectCode(promise: Promise<unknown>, code: ShopifyEmbeddedAuthError["code"]): Promise<void> {
  await expect(promise).rejects.toMatchObject({ name: "ShopifyEmbeddedAuthError", code });
}

describe("Shopify embedded App Home authentication", () => {
  it("exposes a verified shop identity for managed installation before a store row exists", async () => {
    await expect(
      verifyShopifyIdToken(`Bearer ${await idToken()}`, {
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        currentDate: NOW,
      }),
    ).resolves.toEqual({ shopDomain: SHOP, shopifyUserId: "gid://shopify/User/123", sessionId: "session-id" });
  });

  it("accepts a valid HS256 ID token and returns only the active store's minimal context", async () => {
    const { result, db } = auth(await idToken());

    await expect(result).resolves.toEqual({ ...activeStore, shopifyUserId: "gid://shopify/User/123" });
    const lookup = db.ops.find((op) => op.kind === "select" && op.table === STORES);
    expect(lookup?.where?.params).toEqual([SHOP, "active"]);
  });

  describe("when the token names the Shopify staff member acting", () => {
    it("should carry that verified subject as the submitter of any write", async () => {
      const { result } = auth(await idToken({ subject: "548380009" }));
      await expect(result).resolves.toMatchObject({ shopifyUserId: "548380009" });
    });

    it("should refuse a subject that is not a Shopify user id, before any store lookup", async () => {
      for (const subject of ["person@example.com", "gid://shopify/Order/1", "12 34", "x".repeat(30)]) {
        const attempt = auth(await idToken({ subject }));
        await expectCode(attempt.result, "CLAIMS_INVALID");
        expect(attempt.db.ops).toEqual([]);
      }
    });
  });

  it("rejects malformed and expired tokens before any store lookup", async () => {
    const malformed = auth("not-a-jwt");
    await expectCode(malformed.result, "TOKEN_INVALID");
    expect(malformed.db.ops).toEqual([]);

    const expired = auth(await idToken({ expiration: NOW_SECONDS - 11 }));
    await expectCode(expired.result, "TOKEN_EXPIRED");
    expect(expired.db.ops).toEqual([]);

    const notActive = auth(await idToken({ notBefore: NOW_SECONDS + 30 }));
    await expectCode(notActive.result, "TOKEN_NOT_ACTIVE");
    expect(notActive.db.ops).toEqual([]);
  });

  describe("when the server clock is a few seconds off Shopify's", () => {
    it("should accept a fresh token within Shopify's 10-second tolerance", async () => {
      await expect(auth(await idToken({ notBefore: NOW_SECONDS + 3 })).result).resolves.toMatchObject({ storeId: 7 });
      await expect(auth(await idToken({ expiration: NOW_SECONDS - 3 })).result).resolves.toMatchObject({ storeId: 7 });
    });

    it("should still refuse a token outside that tolerance", async () => {
      await expectCode(auth(await idToken({ notBefore: NOW_SECONDS + 11 })).result, "TOKEN_NOT_ACTIVE");
      await expectCode(auth(await idToken({ expiration: NOW_SECONDS - 11 })).result, "TOKEN_EXPIRED");
    });
  });

  it("requires the audience to be exactly the configured client id", async () => {
    const wrong = auth(await idToken({ audience: "another-client" }));
    await expectCode(wrong.result, "AUDIENCE_INVALID");
    expect(wrong.db.ops).toEqual([]);

    const ambiguous = auth(await idToken({ audience: [CLIENT_ID, "another-client"] }));
    await expectCode(ambiguous.result, "AUDIENCE_INVALID");
    expect(ambiguous.db.ops).toEqual([]);
  });

  it("rejects a destination/issuer shop mismatch and a non-/admin issuer", async () => {
    const mismatch = auth(await idToken({ issuer: "https://other.myshopify.com/admin" }));
    await expectCode(mismatch.result, "SHOP_MISMATCH");
    expect(mismatch.db.ops).toEqual([]);

    const wrongPath = auth(await idToken({ issuer: `https://${SHOP}/admin/oauth` }));
    await expectCode(wrongPath.result, "CLAIMS_INVALID");
    expect(wrongPath.db.ops).toEqual([]);
  });

  it("rejects a signed token whose exact normalized shop has no active store", async () => {
    const db = scriptedDb({ select: { [STORES]: [[]] } });
    const attempt = auth(await idToken(), db);
    await expectCode(attempt.result, "STORE_UNAVAILABLE");
    expect(db.ops[0]?.where?.params).toEqual([SHOP, "active"]);
  });

  it("fails closed when either required Shopify credential is absent", async () => {
    await expectCode(
      authenticateShopifyEmbeddedRequest(`Bearer ${await idToken()}`, {
        clientId: "",
        clientSecret: CLIENT_SECRET,
        getDatabase: async () => scriptedDb().db as never,
      }),
      "CONFIG_UNAVAILABLE",
    );
  });

  it("uses the verified store/user and original request token for current-staff authorization", async () => {
    const token = await idToken();
    const authorize = vi.fn(async () => {});
    await auth(token, undefined, authorize).result;
    expect(authorize).toHaveBeenCalledWith({ identity: { shopDomain: SHOP, shopifyUserId: "gid://shopify/User/123", sessionId: "session-id" },
      idToken: token, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, freshness: "live" });
  });

  it("checks live unless the caller says it only reads", async () => {
    const token = await idToken();
    const authorize = vi.fn(async () => {});
    await authenticateShopifyEmbeddedRequest(`Bearer ${token}`, {
      clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, currentDate: NOW, authorizeCurrentStaff: authorize,
      getDatabase: async () => scriptedDb({ select: { [STORES]: [[activeStore]] } }).db as never,
    }, { freshness: "recent" });
    expect(authorize).toHaveBeenCalledWith(expect.objectContaining({ freshness: "recent" }));
  });

  it.each([["", undefined], ["x".repeat(513), undefined], [42, undefined], ["x".repeat(512), "x".repeat(512)]] as const)(
    "keys a reusable decision only on a usable session id (%j)", async (sid, expected) => {
      const token = await new SignJWT({ dest: `https://${SHOP}`, sid })
        .setProtectedHeader({ alg: "HS256", typ: "JWT" }).setIssuer(`https://${SHOP}/admin`).setAudience(CLIENT_ID)
        .setSubject("123").setJti("token-id").setIssuedAt(NOW_SECONDS - 5).setNotBefore(NOW_SECONDS - 5)
        .setExpirationTime(NOW_SECONDS + 60).sign(new TextEncoder().encode(CLIENT_SECRET));
      const identity = await verifyShopifyIdToken(`Bearer ${token}`, { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, currentDate: NOW });
      expect(identity.sessionId).toBe(expected);
    });

  it("carries the refusing step and the store, never provider detail, onto the auth error", async () => {
    const { result } = auth(await idToken(), undefined, vi.fn(async () => {
      throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE", "probe_status", 502);
    }));
    await expect(result).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE", detail: { reason: "probe_status", providerStatus: 502, storeId: 7 } });
  });

  it.each([
    ["PERMISSION_DENIED", "CURRENT_STAFF_PERMISSION_DENIED"],
    ["AUTHENTICATION_REQUIRED", "AUTHORIZATION_REQUIRED"],
    ["SERVICE_UNAVAILABLE", "SERVICE_UNAVAILABLE"],
  ] as const)("fails closed on current-staff %s without retaining provider detail", async (providerCode, expected) => {
    const authorize = vi.fn(async () => { throw new ShopifyCurrentStaffError(providerCode); });
    await expectCode(auth(await idToken(), undefined, authorize).result, expected);
  });

  it("never asks for online authority for an invalid ID token or a different stored shop", async () => {
    const authorize = vi.fn(async () => {});
    await expectCode(auth("not-a-token", undefined, authorize).result, "TOKEN_INVALID");
    const db = scriptedDb({ select: { [STORES]: [[{ ...activeStore, shopDomain: "other.myshopify.com" }]] } });
    await expectCode(auth(await idToken(), db, authorize).result, "SHOP_MISMATCH");
    expect(authorize).not.toHaveBeenCalled();
  });
});
