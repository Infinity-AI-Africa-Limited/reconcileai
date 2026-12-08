import { z } from "zod";
import { SHOPIFY_API_VERSION, SHOPIFY_ORDER_LED_SCOPES } from "../../../drizzle/shopify_schema";
import { assertEgressAllowed } from "../../_core/egress";
import { normalizeShopDomain, requiredScopesGranted, tokenExpiryFromSeconds } from "./auth";
import type { VerifiedShopifyIdToken } from "./embeddedAuth";

export class ShopifyCurrentStaffError extends Error {
  constructor(public readonly code: "AUTHENTICATION_REQUIRED" | "PERMISSION_DENIED" | "SERVICE_UNAVAILABLE") {
    super(code);
    this.name = "ShopifyCurrentStaffError";
  }
}

/** No order/customer fields, IDs, or mutation; an empty authorized shop is valid. */
export const SHOPIFY_CURRENT_STAFF_ORDER_PROBE = `query ReconcileAICurrentStaffOrders {
  orders(first: 1) { pageInfo { hasNextPage } }
}`;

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

/**
 * Per-request authorization, separate from the store's offline token core.
 * https://shopify.dev/docs/apps/build/authentication-authorization/implement-token-exchange
 * associated_user_scope is app scopes intersected with CURRENT user permissions.
 * A fresh online-token probe also catches logout/revocation/ACCESS_DENIED before
 * exposing local cached order evidence or admitting an import/refresh request.
 * No token is persisted, cached, queued, logged, or returned. No offline fallback.
 */
export async function authorizeShopifyCurrentStaffOrders(
  params: ShopifyCurrentStaffParams,
  deps: { fetch?: typeof fetch; now?: () => number } = {},
): Promise<void> {
  const shop = normalizeShopDomain(params.identity.shopDomain);
  const subject = userId(params.identity.shopifyUserId);
  if (!shop || shop !== params.identity.shopDomain || !subject || !params.idToken || !params.clientId || !params.clientSecret) {
    throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED");
  }
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const tokenEndpoint = `https://${shop}/admin/oauth/access_token`;
  const apiEndpoint = `https://${shop}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
  const send = async (url: string, init: RequestInit): Promise<Response> => {
    try {
      assertEgressAllowed(url, "Shopify current-staff authorization");
      return await (deps.fetch ?? fetch)(url, {
        ...init, redirect: "error", signal: AbortSignal.timeout(30_000),
      });
    } catch {
      // Transport errors may contain tokens, request bodies, or provider text.
      throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE");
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
  });
  if (exchange.status === 400 || exchange.status === 401) throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED");
  if (exchange.status === 403) throw new ShopifyCurrentStaffError("PERMISSION_DENIED");
  if (!exchange.ok) throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE");
  const raw = await json(exchange);
  const parsed = onlineResponse.safeParse(raw);
  if (!parsed.success) throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE");
  const online = parsed.data;
  if (userId(online.associated_user.id) !== subject) throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED");
  if (!requiredScopesGranted(online.scope, SHOPIFY_ORDER_LED_SCOPES) ||
      !requiredScopesGranted(online.associated_user_scope, SHOPIFY_ORDER_LED_SCOPES)) {
    throw new ShopifyCurrentStaffError("PERMISSION_DENIED");
  }
  // Conservative origin: request START, not response receipt; no hard-coded TTL.
  const expiresAt = tokenExpiryFromSeconds(online.expires_in, startedAt)?.getTime();
  const fresh = () => expiresAt !== undefined && Number.isFinite(expiresAt) && expiresAt > now();
  if (!fresh()) throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED");
  const probe = await send(apiEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", "X-Shopify-Access-Token": online.access_token },
    body: JSON.stringify({ query: SHOPIFY_CURRENT_STAFF_ORDER_PROBE }),
  });
  if (probe.status === 401) throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED");
  if (probe.status === 403) throw new ShopifyCurrentStaffError("PERMISSION_DENIED");
  if (!probe.ok) throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE");
  const body = await json(probe);
  const errors = z.object({ errors: z.array(z.object({ extensions: z.object({ code: z.string().optional() }).optional() })) }).safeParse(body);
  if (errors.success && errors.data.errors.length) {
    if (errors.data.errors.some(error => error.extensions?.code === "ACCESS_DENIED")) throw new ShopifyCurrentStaffError("PERMISSION_DENIED");
    throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE");
  }
  // Any malformed/nonempty errors fail closed, even beside partial valid data.
  if (body && typeof body === "object" && "errors" in body &&
      (!Array.isArray(body.errors) || body.errors.length)) throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE");
  if (!probeResponse.safeParse(body).success) throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE");
  if (!fresh()) throw new ShopifyCurrentStaffError("AUTHENTICATION_REQUIRED");
}

async function json(response: Response): Promise<unknown> {
  try { return await response.json(); }
  catch { throw new ShopifyCurrentStaffError("SERVICE_UNAVAILABLE"); }
}
