import { publicProcedure, router } from "../_core/trpc";
import { ENV } from "../_core/env";
import { getDb } from "../db";
import { loggableError } from "../dbErrors";
import {
  authenticateShopifyEmbeddedRequest,
  ShopifyEmbeddedAuthError,
  shopifyEmbeddedAuthHttpStatus,
} from "../connectors/shopify/embeddedAuth";
import {
  appHomeError,
  loadAppHomeView,
  manualSyncFailure,
  managedInstallFailure,
  safeSettlementEvidenceResult,
  settlementEvidenceFailure,
  settlementEvidenceInput,
} from "../connectors/shopify/appHome";
import { completeShopifyManagedInstall } from "../connectors/shopify/managedInstall";
import { requestShopifyManualSync } from "../connectors/shopify/manualSync";
import { importShopifySettlementEvidence } from "../connectors/shopify/settlementEvidence";
import { createShopifyCaseProcedures } from "./shopifyAppHomeCases";

/**
 * Shopify App Home: the workspace embedded in Shopify Admin.
 *
 * App Bridge's fresh ID token supplies identity, not permission. The shared
 * authenticator also exchanges it for a current-user ONLINE token and checks
 * order access before any protected procedure. These procedures never read
 * `ctx.user`; tenant/store binding comes only from the verified Shopify shop.
 *
 * A query may rely on an allowed decision under a minute old; anything else
 * checks Shopify live (`authorizeShopifyCurrentStaff`).
 */
export const embeddedProcedure = publicProcedure.use(async ({ ctx, type, next }) => {
  try {
    const shopify = await authenticateShopifyEmbeddedRequest(ctx.req.headers?.authorization, {}, {
      freshness: type === "query" ? "recent" : "live",
    });
    return next({ ctx: { ...ctx, shopify } });
  } catch (error) {
    const status = error instanceof ShopifyEmbeddedAuthError ? shopifyEmbeddedAuthHttpStatus(error) : 503;
    // Only the current-staff check sets a detail, and it runs only for a token
    // that verified against an active store, so this cannot be flooded with
    // junk tokens. Static fields only: a step, a provider HTTP status, a store id.
    const detail = error instanceof ShopifyEmbeddedAuthError && error.detail ? { ...error.detail } : {};
    if (status !== 503 && error instanceof ShopifyEmbeddedAuthError && error.detail) {
      console.warn("[shopify-app-home] current staff refused", { status, ...detail });
    }
    if (status === 401) throw appHomeError("UNAUTHORIZED", "authentication_required");
    if (status === 403) throw appHomeError("FORBIDDEN", "required_permissions_not_granted");
    // A refused token is an answer; an outage is a failure and is logged. The
    // auth error's own code is static (CONFIG_UNAVAILABLE says the deployment
    // is missing its Shopify credentials). Anything else is named by its type
    // and structured code, never its text, which at this boundary may carry
    // token claims or a query's parameters.
    const { error: kind, errorCode } = error instanceof ShopifyEmbeddedAuthError
      ? { error: error.name, errorCode: error.code }
      : loggableError(error);
    console.error("[shopify-app-home] authentication service failed", {
      category: "unavailable", error: kind, ...(errorCode ? { errorCode } : {}), ...detail,
    });
    throw appHomeError("SERVICE_UNAVAILABLE", "service_unavailable");
  }
});

async function database() {
  const db = await getDb();
  if (!db) throw appHomeError("SERVICE_UNAVAILABLE", "service_unavailable");
  return db;
}

export const shopifyAppHomeRouter = router({
  ...createShopifyCaseProcedures(embeddedProcedure, database),
  /** Public configuration: the app's API key, which App Bridge needs to start. */
  config: publicProcedure.query(() => {
    const apiKey = ENV.shopifyClientId.trim();
    if (!apiKey) throw appHomeError("SERVICE_UNAVAILABLE", "configuration_unavailable");
    return { apiKey };
  }),

  /**
   * Shopify-managed installation happens from App Home, not a callback URL.
   * A fresh App Bridge token is verified and exchanged only when this shop has
   * no active ReconcileAI connection; repeated opens do not rotate credentials.
   */
  initialize: publicProcedure.mutation(async ({ ctx }) => {
    const origin = ENV.appUrl.trim().replace(/\/+$/, "");
    if (ENV.isProduction && !origin) throw appHomeError("SERVICE_UNAVAILABLE", "configuration_unavailable");
    try {
      return await completeShopifyManagedInstall({
        authorization: ctx.req.headers?.authorization,
        origin: origin || "http://localhost:3000",
      });
    } catch (error) {
      const refusal = managedInstallFailure(error);
      if (refusal.message === "service_unavailable") {
        console.error("[shopify-app-home] managed installation unavailable", {
          category: refusal.message,
        });
      }
      throw refusal;
    }
  }),

  context: embeddedProcedure.query(async ({ ctx }) => {
    try {
      return await loadAppHomeView(await database(), ctx.shopify);
    } catch (error) {
      console.error("[shopify-app-home] context lookup failed", {
        storeId: ctx.shopify.storeId,
        organizationId: ctx.shopify.organizationId,
        ...loggableError(error),
      });
      throw appHomeError("SERVICE_UNAVAILABLE", "service_unavailable");
    }
  }),

  /**
   * Queues a sync and answers at once; the sync itself runs on the job queue
   * (connectors/shopify/manualSync.ts) and `context` reports its outcome.
   */
  syncNow: embeddedProcedure.mutation(async ({ ctx }) => {
    try {
      const { requestNumber, requestedAt } = await requestShopifyManualSync({
        storeId: ctx.shopify.storeId,
        organizationId: ctx.shopify.organizationId,
      });
      return { status: "queued" as const, requestNumber, requestedAt: requestedAt.toISOString() };
    } catch (error) {
      const refusal = manualSyncFailure(error);
      console.error("[shopify-app-home] manual sync could not be queued", {
        storeId: ctx.shopify.storeId,
        organizationId: ctx.shopify.organizationId,
        category: refusal.message,
        ...loggableError(error),
      });
      throw refusal;
    }
  }),

  importSettlementEvidence: embeddedProcedure.input(settlementEvidenceInput).mutation(async ({ ctx, input }) => {
    try {
      return safeSettlementEvidenceResult(await importShopifySettlementEvidence(ctx.shopify, input, await database()));
    } catch (error) {
      const refusal = settlementEvidenceFailure(error);
      if (refusal.message === "service_unavailable") {
        console.error("[shopify-app-home] settlement evidence import failed", {
          storeId: ctx.shopify.storeId,
          organizationId: ctx.shopify.organizationId,
          ...loggableError(error),
        });
      }
      throw refusal;
    }
  }),
});
