import { createHash } from "node:crypto";
import { z } from "zod";
import { SHOPIFY_API_VERSION, SHOPIFY_ORDER_LED_SCOPES } from "../../../drizzle/shopify_schema";
import { assertEgressAllowed } from "../../_core/egress";
import { normalizeShopDomain, requiredScopesGranted, tokenExpiryFromSeconds } from "./auth";
import type { VerifiedShopifyIdToken } from "./embeddedAuth";
import { shopifyThrottleWaitMs } from "./orders";

/**
 * Which part of the check refused, as a fixed code. Safe to log: it names a
 * step, never a token, a body or provider text.
 */
export type ShopifyCurrentStaffReason =
  | "invalid_request"
  | "egress_refused"
  | "exchange_unreachable"
  | "exchange_status"
  | "exchange_malformed"
  | "user_mismatch"
  | "scope_missing"
  | "token_expired"
  | "probe_unreachable"
  | "probe_status"
  | "probe_access_denied"
  | "probe_throttled"
  | "probe_errors"
  | "probe_malformed";

export class ShopifyCurrentStaffError extends Error {
  constructor(
    public readonly code: "AUTHENTICATION_REQUIRED" | "PERMISSION_DENIED" | "SERVICE_UNAVAILABLE",
    /** The step that refused. Optional only so callers outside this file can build one. */
    public readonly reason?: ShopifyCurrentStaffReason,
    /** The provider's HTTP status, when an HTTP status is what refused. */
    public readonly providerStatus?: number,
  ) {
    super(code);
    this.name = "ShopifyCurrentStaffError";
  }
}

/** No order/customer fields, IDs, or mutation; an empty authorized shop is valid. */
export const SHOPIFY_CURRENT_STAFF_ORDER_PROBE = `query ReconcileAICurrentStaffOrders {
  orders(first: 1) { pageInfo { hasNextPage } }
}`;

/**
 * Each provider call's deadline. Two calls run in sequence, so a check waits at
 * most about twice this (plus one throttle pause), not the minute two 30-second
 * deadlines allowed while the page kept polling.
 */
export const SHOPIFY_CURRENT_STAFF_CALL_TIMEOUT_MS = 10_000;

/**
 * The longest pause before the one retry of a cost-throttled probe. The probe
 * shares the store's GraphQL bucket with the order sync, so it is most likely
 * to be throttled while the merchant is watching a sync. A longer wait fails.
 */
export const SHOPIFY_CURRENT_STAFF_THROTTLE_WAIT_MAX_MS = 2_000;

const onlineResponse = z.object({
  access_token: z.string().trim().min(1),
  scope: z.string(),
  expires_in: z.number().finite().positive(),
  associated_user_scope: z.string(),
  associated_user: z.object({ id: z.union([z.number().int().positive().safe(), z.string()]) }),
});
const probeResponse = z.object({
  data: z.object({ orders: z.object({ pageInfo: z.object({ hasNextPage: z.boolean() }) }) }),
});
const probeErrors = z.object({
  errors: z.array(z.object({ extensions: z.object({ code: z.string().optional() }).optional() })),
});
/** Only the fields `shopifyThrottleWaitMs` reads; anything else means "do not retry". */
const probeCost = z.object({
  extensions: z.object({
    cost: z.object({
      requestedQueryCost: z.number().finite(),
      throttleStatus: z.object({ currentlyAvailable: z.number().finite(), restoreRate: z.number().finite() }),
    }),
  }),
});

function userId(value: string | number): string | null {
  const match = String(value).match(/^(?:gid:\/\/shopify\/(?:StaffMember|User)\/)?(\d{1,20})$/);
  return match?.[1] ?? null;
}

export interface ShopifyCurrentStaffParams {
  identity: VerifiedShopifyIdToken;
  /** Already verified locally; used only as an exchange input, never permission. */
  idToken: string;
  clientId: string;
  clientSecret: string;
}

export interface ShopifyCurrentStaffDeps {
  fetch?: typeof fetch;
  now?: () => number;
  /** Test seam for the throttle pause. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Per-request authorization, separate from the store's offline token core.
 * https://shopify.dev/docs/apps/build/authentication-authorization/implement-token-exchange
 * associated_user_scope is app scopes intersected with CURRENT user permissions.
 * A fresh online-token probe also catches logout/revocation/ACCESS_DENIED before
 * exposing local cached order evidence or admitting an import/refresh request.
 * No token is persisted, cached, queued, logged, or returned. No offline fallback.
 *
 * This is ONE live check. Request handling goes through
 * `authorizeShopifyCurrentStaff`, which decides when a read may rely on a
 * recent result instead.
 */
export async function authorizeShopifyCurrentStaffOrders(
  params: ShopifyCurrentStaffParams,
  deps: ShopifyCurrentStaffDeps = {},
): Promise<void> {
  const shop = normalizeShopDomain(params.identity.shopDomain);
  const subject = userId(params.identity.shopifyUserId);
  if (!shop || shop !== params.identity.shopDomain || !subject || !params.idToken || !params.clientId || !params.clientSecret) {
    throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED", "invalid_request");
  }
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const tokenEndpoint = `https://${shop}/admin/oauth/access_token`;
  const apiEndpoint = `https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
  const send = async (url: string, init: RequestInit, step: "exchange" | "probe"): Promise<Response> => {
    try {
      assertEgressAllowed(url, "Shopify current-staff authorization");
    } catch {
      throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE", "egress_refused");
    }
    try {
      return await (deps.fetch ?? fetch)(url, {
        ...init, redirect: "error", signal: AbortSignal.timeout(SHOPIFY_CURRENT_STAFF_CALL_TIMEOUT_MS),
      });
    } catch {
      // Transport errors may contain tokens, request bodies, or provider text.
      throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE", step === "exchange" ? "exchange_unreachable" : "probe_unreachable");
    }
  };
  const exchange = await send(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: params.idToken,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      requested_token_type: "urn:shopify:params:oauth:token-type:online-access-token",
    }),
  }, "exchange");
  if (exchange.status === 400 || exchange.status === 401) {
    throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED", "exchange_status", exchange.status);
  }
  if (exchange.status === 403) throw new ShopifyCurrentStaffError("PERMISSION_DENIED", "exchange_status", exchange.status);
  if (!exchange.ok) throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE", "exchange_status", exchange.status);
  const raw = await json(exchange, "exchange_malformed");
  const parsed = onlineResponse.safeParse(raw);
  if (!parsed.success) throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE", "exchange_malformed");
  const online = parsed.data;
  if (userId(online.associated_user.id) !== subject) throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED", "user_mismatch");
  if (!requiredScopesGranted(online.scope, SHOPIFY_ORDER_LED_SCOPES) ||
      !requiredScopesGranted(online.associated_user_scope, SHOPIFY_ORDER_LED_SCOPES)) {
    throw new ShopifyCurrentStaffError("PERMISSION_DENIED", "scope_missing");
  }
  // Conservative origin: request START, not response receipt; no hard-coded TTL.
  const expiresAt = tokenExpiryFromSeconds(online.expires_in, startedAt)?.getTime();
  const fresh = () => expiresAt !== undefined && Number.isFinite(expiresAt) && expiresAt > now();
  if (!fresh()) throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED", "token_expired");

  for (let attempt = 1; ; attempt += 1) {
    const probe = await send(apiEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-Shopify-Access-Token": online.access_token },
      body: JSON.stringify({ query: SHOPIFY_CURRENT_STAFF_ORDER_PROBE }),
    }, "probe");
    if (probe.status === 401) throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED", "probe_status", probe.status);
    if (probe.status === 403) throw new ShopifyCurrentStaffError("PERMISSION_DENIED", "probe_status", probe.status);
    if (!probe.ok) throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE", "probe_status", probe.status);
    const body = await json(probe, "probe_malformed");
    const errors = probeErrors.safeParse(body);
    if (errors.success && errors.data.errors.length) {
      const codes = errors.data.errors.map(error => error.extensions?.code);
      if (codes.includes("ACCESS_DENIED")) throw new ShopifyCurrentStaffError("PERMISSION_DENIED", "probe_access_denied");
      if (codes.every(code => code === "THROTTLED")) {
        // Shopify answers a cost throttle with HTTP 200. Wait for the bucket to
        // refill and ask once more, but only briefly, and only while the online
        // token is still fresh. Never a second retry: polling would compound it.
        const cost = probeCost.safeParse(body);
        const wait = cost.success ? shopifyThrottleWaitMs(cost.data.extensions.cost) : null;
        if (attempt === 1 && wait !== null && wait <= SHOPIFY_CURRENT_STAFF_THROTTLE_WAIT_MAX_MS) {
          await (deps.sleep ?? defaultSleep)(wait);
          if (!fresh()) throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED", "token_expired");
          continue;
        }
        throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE", "probe_throttled");
      }
      throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE", "probe_errors");
    }
    // Any malformed/nonempty errors fail closed, even beside partial valid data.
    if (body && typeof body === "object" && "errors" in body &&
        (!Array.isArray(body.errors) || body.errors.length)) throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE", "probe_errors");
    if (!probeResponse.safeParse(body).success) throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE", "probe_malformed");
    if (!fresh()) throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED", "token_expired");
    return;
  }
}

async function json(response: Response, reason: "exchange_malformed" | "probe_malformed"): Promise<unknown> {
  try { return await response.json(); }
  catch { throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE", reason); }
}

/**
 * How fresh a permission decision must be for this request.
 * - `live`: check Shopify now. Every write (a mutation) uses this.
 * - `recent`: a read may rely on an ALLOWED result whose check began under
 *   `SHOPIFY_CURRENT_STAFF_DECISION_TTL_MS` ago, or share a check in flight.
 */
export type ShopifyCurrentStaffFreshness = "live" | "recent";

/**
 * How long a read may rely on an allowed decision: one App Bridge ID token's
 * lifetime. So a staff member whose order access is removed can keep READING
 * the workspace for at most a minute, and cannot act at all. Shopify's own
 * library keeps an online session, and the permissions it was issued with, until
 * the token expires (about a day). Checking every request instead cost two
 * provider calls per page poll, one every five seconds while a sync runs.
 */
export const SHOPIFY_CURRENT_STAFF_DECISION_TTL_MS = 60_000;
const DECISION_CACHE_MAX_ENTRIES = 10_000;

interface Decision {
  /** When the newest check that ALLOWED began. */
  allowedFrom?: number;
  /** When the newest refusal was seen. An allowed check that began earlier cannot re-admit reads. */
  refusedAt?: number;
}

/**
 * Permission decisions for one process, keyed by shop, Shopify user and App
 * Bridge session. Holds no token or provider data: a key is a hash, and a value
 * is two timestamps. Only an allowed result is reused, and only by a read.
 */
export class ShopifyCurrentStaffDecisions {
  private readonly decisions = new Map<string, Decision>();
  private readonly inFlight = new Map<string, Promise<void>>();

  constructor(
    private readonly ttlMs = SHOPIFY_CURRENT_STAFF_DECISION_TTL_MS,
    private readonly maxEntries = DECISION_CACHE_MAX_ENTRIES,
  ) {}

  /** A clock that went backwards proves nothing, so it forces a live check. */
  allows(key: string, at: number): boolean {
    const from = this.decisions.get(key)?.allowedFrom;
    return from !== undefined && at >= from && at - from < this.ttlMs;
  }

  pending(key: string): Promise<void> | undefined {
    return this.inFlight.get(key);
  }

  /** Run one live check for this key, record its outcome, and let reads share it while it runs. */
  run(key: string, startedAt: number, now: () => number, check: () => Promise<void>): Promise<void> {
    // Every caller awaits `outcome`, so nothing here runs detached. `check` is
    // async, so the first await below always yields before `finally` reads
    // `outcome`, which is assigned by then.
    let outcome!: Promise<void>;
    outcome = (async () => {
      try {
        await check();
        this.allow(key, startedAt);
      } catch (error) {
        // A refusal ends reliance at once. An outage is not a refusal, but
        // nothing is cached for it either: the next read checks again.
        if (error instanceof ShopifyCurrentStaffError && error.code !== "SERVICE_UNAVAILABLE") this.refuse(key, now());
        throw error;
      } finally {
        if (this.inFlight.get(key) === outcome) this.inFlight.delete(key);
      }
    })();
    this.inFlight.set(key, outcome);
    return outcome;
  }

  private allow(key: string, from: number): void {
    const decision = this.decisions.get(key) ?? {};
    if (decision.refusedAt !== undefined && from <= decision.refusedAt) return;
    this.store(key, { ...decision, allowedFrom: Math.max(decision.allowedFrom ?? from, from) });
  }

  private refuse(key: string, at: number): void {
    this.store(key, { refusedAt: Math.max(this.decisions.get(key)?.refusedAt ?? at, at) });
  }

  private store(key: string, decision: Decision): void {
    this.decisions.delete(key);
    this.decisions.set(key, decision);
    // Oldest first. An evicted entry only costs a live check.
    while (this.decisions.size > this.maxEntries) {
      const oldest = this.decisions.keys().next().value;
      if (oldest === undefined) break;
      this.decisions.delete(oldest);
    }
  }
}

let processDecisions = new ShopifyCurrentStaffDecisions();

/** Forget every decision in this process. Tests only. */
export function resetShopifyCurrentStaffDecisionsForTests(): void {
  processDecisions = new ShopifyCurrentStaffDecisions();
}

/** No session id, or no usable user id: no key, so every request checks live. */
function decisionKey(identity: VerifiedShopifyIdToken): string | null {
  const subject = userId(identity.shopifyUserId);
  const session = identity.sessionId;
  if (!subject || typeof session !== "string" || !session) return null;
  return createHash("sha256").update(`${identity.shopDomain}\n${subject}\n${session}`).digest("hex");
}

/**
 * The request-handling entry point. A write (`live`) always checks Shopify now.
 * A read (`recent`) relies on an allowed decision under a minute old, or joins
 * a check already running for the same staff session, so a page that polls
 * makes at most one live check a minute however often it asks, and parallel
 * reads on page load make one.
 */
export async function authorizeShopifyCurrentStaff(
  params: ShopifyCurrentStaffParams & { freshness: ShopifyCurrentStaffFreshness },
  deps: ShopifyCurrentStaffDeps & { decisions?: ShopifyCurrentStaffDecisions } = {},
): Promise<void> {
  const { freshness, ...checkParams } = params;
  const check = () => authorizeShopifyCurrentStaffOrders(checkParams, deps);
  const key = decisionKey(params.identity);
  if (!key) return check();
  const decisions = deps.decisions ?? processDecisions;
  const now = deps.now ?? Date.now;
  if (freshness === "recent") {
    if (decisions.allows(key, now())) return;
    const pending = decisions.pending(key);
    if (pending) return pending;
  }
  return decisions.run(key, now(), now, check);
}
