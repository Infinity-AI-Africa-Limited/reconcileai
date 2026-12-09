import type { Request } from "express";
import { and, eq } from "drizzle-orm";
import { errors as joseErrors, jwtVerify } from "jose";
import { shopifyConnectorStores } from "../../../drizzle/shopify_schema";
import { ENV } from "../../_core/env";
import { getDb } from "../../db";
import { normalizeShopDomain } from "./auth";
import {
  authorizeShopifyCurrentStaff,
  ShopifyCurrentStaffError,
  type ShopifyCurrentStaffFreshness,
  type ShopifyCurrentStaffReason,
} from "./currentStaffAuthorization";

export interface ShopifyEmbeddedContext {
  storeId: number;
  organizationId: number;
  shopDomain: string;
  displayName: string;
  currency: string | null;
  /**
   * The Shopify staff member the token was issued to (its signed `sub`). This
   * is who is acting. ReconcileAI holds no user row for a Shopify staff member,
   * so a write still names the store's accountable ReconcileAI administrator as
   * its `userId` — and must record this id as the submitter, or the ledger
   * would say that administrator did something they may never have seen.
   */
  shopifyUserId: string;
}

/** Verified App Bridge identity, available before a ReconcileAI store row exists. */
export interface VerifiedShopifyIdToken {
  shopDomain: string;
  shopifyUserId: string;
  /**
   * The token's signed `sid`: the staff member's App Bridge session. Used only
   * to key a permission decision a read may reuse. Absent means none is reused.
   */
  sessionId?: string;
}

export type ShopifyEmbeddedAuthErrorCode =
  | "CONFIG_UNAVAILABLE"
  | "AUTHORIZATION_REQUIRED"
  | "TOKEN_INVALID"
  | "TOKEN_EXPIRED"
  | "TOKEN_NOT_ACTIVE"
  | "AUDIENCE_INVALID"
  | "CLAIMS_INVALID"
  | "SHOP_MISMATCH"
  | "STORE_UNAVAILABLE"
  | "CURRENT_STAFF_PERMISSION_DENIED"
  | "SERVICE_UNAVAILABLE";

/**
 * A non-sensitive failure that an HTTP caller can map without inspecting a JOSE
 * error (whose payload may contain token claims). Token text and JOSE causes are
 * deliberately not retained on this error.
 */
export class ShopifyEmbeddedAuthError extends Error {
  constructor(
    public readonly code: ShopifyEmbeddedAuthErrorCode,
    /** Static, loggable facts about a current-staff refusal; never provider text. */
    public readonly detail?: ShopifyEmbeddedAuthFailureDetail,
  ) {
    super(code);
    this.name = "ShopifyEmbeddedAuthError";
  }
}

export interface ShopifyEmbeddedAuthFailureDetail {
  /** Which step of the current-staff check refused. */
  reason?: ShopifyCurrentStaffReason;
  /** The provider's HTTP status, when an HTTP status is what refused. */
  providerStatus?: number;
  /** The store the signed shop resolved to. */
  storeId?: number;
}

export function shopifyEmbeddedAuthHttpStatus(error: ShopifyEmbeddedAuthError): 401 | 403 | 503 {
  if (error.code === "CURRENT_STAFF_PERMISSION_DENIED") return 403;
  return error.code === "CONFIG_UNAVAILABLE" || error.code === "SERVICE_UNAVAILABLE" ? 503 : 401;
}

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

export interface ShopifyIdTokenVerificationDeps {
  /** Test seam; production always reads the deployment's SHOPIFY_CLIENT_ID. */
  clientId?: string;
  /** Test seam; production always reads the deployment's SHOPIFY_CLIENT_SECRET. */
  clientSecret?: string;
  currentDate?: Date;
}

export interface ShopifyEmbeddedAuthDeps extends ShopifyIdTokenVerificationDeps {
  getDatabase?: () => Promise<Db | null>;
  /** Test seam; production always performs online exchange and permission probe. */
  authorizeCurrentStaff?: typeof authorizeShopifyCurrentStaff;
}

export interface ShopifyEmbeddedAuthOptions {
  /**
   * `live` unless the caller only reads: a read may rely on an allowed decision
   * under a minute old (see `authorizeShopifyCurrentStaff`); a write never does.
   */
  freshness?: ShopifyCurrentStaffFreshness;
}

/** A signed `sid` worth keying on: a short string. Anything else keys nothing. */
function sessionIdOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 512 ? value : undefined;
}

function configuredValue(override: string | undefined, configured: string): string {
  return (override === undefined ? configured : override).trim();
}

function bearerToken(authorization: string | undefined): string {
  const match = authorization?.match(/^Bearer ([^\s]+)$/i);
  if (!match) throw new ShopifyEmbeddedAuthError("AUTHORIZATION_REQUIRED");
  return match[1];
}

/**
 * Seconds of clock skew allowed on `exp`/`nbf`, matching Shopify's own library
 * (`JWT_PERMITTED_CLOCK_TOLERANCE` in @shopify/shopify-api). ID tokens live for
 * one minute and are minted per request, so a server clock even a second
 * behind Shopify's would otherwise refuse fresh tokens as "not yet valid" —
 * an intermittent 401 in the merchant's workspace that looks like a bad token.
 */
const ID_TOKEN_CLOCK_TOLERANCE_SECONDS = 10;

/** Shopify user ids are numeric; the pattern also admits a GID form, never free text. */
const SHOPIFY_USER_SUBJECT = /^(?:\d{1,20}|gid:\/\/shopify\/(?:StaffMember|User)\/\d{1,20})$/;

function httpsUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Verify one App Bridge ID token and return only its signed identity, NOT permissions.
 * This performs no provider call. Managed installation uses it before any store
 * exists; App Home then binds the same verified shop to an active store below.
 */
export async function verifyShopifyIdToken(
  authorization: Request["headers"]["authorization"],
  deps: ShopifyIdTokenVerificationDeps = {},
): Promise<VerifiedShopifyIdToken> {
  const clientId = configuredValue(deps.clientId, ENV.shopifyClientId);
  const clientSecret = configuredValue(deps.clientSecret, ENV.shopifyClientSecret);
  if (!clientId || !clientSecret) throw new ShopifyEmbeddedAuthError("CONFIG_UNAVAILABLE");

  const token = bearerToken(authorization);
  let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
  try {
    ({ payload } = await jwtVerify(token, new TextEncoder().encode(clientSecret), {
      algorithms: ["HS256"],
      audience: clientId,
      requiredClaims: ["iss", "dest", "aud", "sub", "exp", "nbf", "iat", "jti", "sid"],
      clockTolerance: ID_TOKEN_CLOCK_TOLERANCE_SECONDS,
      currentDate: deps.currentDate,
    }));
  } catch (error) {
    if (error instanceof joseErrors.JWTExpired) {
      throw new ShopifyEmbeddedAuthError("TOKEN_EXPIRED");
    }
    if (error instanceof joseErrors.JWTClaimValidationFailed) {
      if (error.claim === "aud") throw new ShopifyEmbeddedAuthError("AUDIENCE_INVALID");
      if (error.claim === "nbf") throw new ShopifyEmbeddedAuthError("TOKEN_NOT_ACTIVE");
      throw new ShopifyEmbeddedAuthError("CLAIMS_INVALID");
    }
    throw new ShopifyEmbeddedAuthError("TOKEN_INVALID");
  }

  // jose's audience option accepts an array containing the expected value. App
  // Bridge tokens for this boundary must instead name exactly this one app.
  if (payload.aud !== clientId) throw new ShopifyEmbeddedAuthError("AUDIENCE_INVALID");

  const destination = httpsUrl(payload.dest);
  const issuer = httpsUrl(payload.iss);
  if (!destination || !issuer || issuer.pathname !== "/admin" || issuer.search || issuer.hash) {
    throw new ShopifyEmbeddedAuthError("CLAIMS_INVALID");
  }

  // `sub` is required above but only as present; it must also be a Shopify
  // user id, because it becomes the recorded submitter of any write.
  if (typeof payload.sub !== "string" || !SHOPIFY_USER_SUBJECT.test(payload.sub)) {
    throw new ShopifyEmbeddedAuthError("CLAIMS_INVALID");
  }
  const shopifyUserId = payload.sub;

  const destinationShop = normalizeShopDomain(destination.hostname);
  const issuerShop = normalizeShopDomain(issuer.hostname);
  if (!destinationShop || !issuerShop || destinationShop !== issuerShop) {
    throw new ShopifyEmbeddedAuthError("SHOP_MISMATCH");
  }

  const sessionId = sessionIdOf(payload.sid);
  return sessionId ? { shopDomain: destinationShop, shopifyUserId, sessionId } : { shopDomain: destinationShop, shopifyUserId };
}

/**
 * Bind the signed identity to its active store, then authorize CURRENT staff
 * order access with a fresh online session. Neither an ID token nor the store's
 * offline credentials authorize embedded data access. Tokens never leave here.
 */
export async function authenticateShopifyEmbeddedRequest(
  authorization: Request["headers"]["authorization"],
  deps: ShopifyEmbeddedAuthDeps = {},
  options: ShopifyEmbeddedAuthOptions = {},
): Promise<ShopifyEmbeddedContext> {
  const verified = await verifyShopifyIdToken(authorization, deps);

  let db: Db | null;
  try {
    db = await (deps.getDatabase ?? getDb)();
  } catch {
    throw new ShopifyEmbeddedAuthError("SERVICE_UNAVAILABLE");
  }
  if (!db) throw new ShopifyEmbeddedAuthError("SERVICE_UNAVAILABLE");

  let storeId: number | undefined;
  try {
    const [store] = await db
      .select({
        storeId: shopifyConnectorStores.id,
        organizationId: shopifyConnectorStores.organizationId,
        shopDomain: shopifyConnectorStores.shopDomain,
        displayName: shopifyConnectorStores.displayName,
        currency: shopifyConnectorStores.currency,
      })
      .from(shopifyConnectorStores)
      .where(
        and(
          eq(shopifyConnectorStores.shopDomain, verified.shopDomain),
          eq(shopifyConnectorStores.status, "active"),
        ),
      )
      .limit(1);
    if (!store) throw new ShopifyEmbeddedAuthError("STORE_UNAVAILABLE");
    if (store.shopDomain !== verified.shopDomain) throw new ShopifyEmbeddedAuthError("SHOP_MISMATCH");
    storeId = store.storeId;
    await (deps.authorizeCurrentStaff ?? authorizeShopifyCurrentStaff)({
      identity: verified,
      idToken: bearerToken(authorization),
      clientId: configuredValue(deps.clientId, ENV.shopifyClientId),
      clientSecret: configuredValue(deps.clientSecret, ENV.shopifyClientSecret),
      freshness: options.freshness ?? "live",
    });
    return {
      storeId: store.storeId,
      organizationId: store.organizationId,
      shopDomain: store.shopDomain,
      displayName: store.displayName,
      currency: store.currency,
      shopifyUserId: verified.shopifyUserId,
    };
  } catch (error) {
    if (error instanceof ShopifyEmbeddedAuthError) throw error;
    if (error instanceof ShopifyCurrentStaffError) {
      const detail: ShopifyEmbeddedAuthFailureDetail = {};
      if (storeId !== undefined) detail.storeId = storeId;
      if (error.reason) detail.reason = error.reason;
      if (error.providerStatus !== undefined) detail.providerStatus = error.providerStatus;
      throw new ShopifyEmbeddedAuthError(error.code === "PERMISSION_DENIED"
        ? "CURRENT_STAFF_PERMISSION_DENIED"
        : error.code === "AUTHENTICATION_REQUIRED" ? "AUTHORIZATION_REQUIRED" : "SERVICE_UNAVAILABLE", detail);
    }
    throw new ShopifyEmbeddedAuthError("SERVICE_UNAVAILABLE");
  }
}
