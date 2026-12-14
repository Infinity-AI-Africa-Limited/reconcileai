/**
 * The staff desk for Shopify privacy requests that have stopped, or have not
 * moved for three days. The owner's daily reminder links to its page
 * (SHOPIFY_PRIVACY_STAFF_PAGE_PATH), and the list is the reminder's own
 * selection, so the two always name the same requests.
 *
 * Platform staff only: the queue spans every tenant, and each action is an
 * operator's decision, recorded in the merchant's own audit trail. A read-only
 * session may look; the base procedure refuses its writes.
 *
 * Every rule lives in the operations module and the shared resolution rules.
 * This file checks the caller and the input, and turns a refusal into the
 * answer the page shows.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  SHOPIFY_PRIVACY_CLOSE_OUTCOMES,
  SHOPIFY_PRIVACY_CLOSE_REFERENCE,
  SHOPIFY_PRIVACY_CLOSE_REFERENCE_RULE,
} from "@shared/shopifyPrivacyResolution";
import {
  closeShopifyPrivacyRequest,
  listShopifyPrivacyRequestsForStaff,
  retryShopifyPrivacyRequest,
  ShopifyPrivacyOperationError,
  type ShopifyPrivacyStaffActor,
} from "../connectors/shopify/privacyOperations";
import { isConcurrentWriteError, loggableError } from "../dbErrors";
import { router } from "../_core/trpc";
import { getClientInfo, superAdminProcedure } from "./shared";

/** What staff are told when another change reached the request first. */
export const SHOPIFY_PRIVACY_CONCURRENT_CHANGE =
  "This request changed while you were acting on it. Refresh the page and try again.";

const requestId = z.number().int().positive();
/** Where a page of the list starts: the last request of the page before it. */
const cursor = z.object({ receivedAt: z.date(), requestId }).strict();

function actorOf(ctx: { user: { id: number } }): ShopifyPrivacyStaffActor {
  const { ip, ua } = getClientInfo(ctx);
  return { userId: ctx.user.id, ipAddress: ip, userAgent: ua };
}

/**
 * Run one staff action and answer its refusals as tRPC errors, with the reason
 * the page shows.
 *
 * A deadlock or a lock that was not granted in time means another change got
 * there first. Its transaction rolled back, so nothing was written and staff
 * are told to refresh. It is logged by its code alone, because the desk takes
 * its locks in the workers' order precisely so that this should not happen.
 */
async function answer<T>(action: "retry" | "close", id: number, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ShopifyPrivacyOperationError) {
      throw new TRPCError({ code: error.code, message: error.message });
    }
    if (isConcurrentWriteError(error)) {
      console.warn(`[shopify-privacy-desk] ${action} of request ${id} met a concurrent change`, loggableError(error));
      throw new TRPCError({ code: "CONFLICT", message: SHOPIFY_PRIVACY_CONCURRENT_CHANGE });
    }
    throw error;
  }
}

export const shopifyPrivacyOperationsRouter = router({
  /**
   * One page of the requests a person must act on, or that have not moved for
   * three days, oldest first, with totals that count every page.
   */
  list: superAdminProcedure
    .input(z.object({ after: cursor.optional() }).strict().optional())
    .query(({ input }) => listShopifyPrivacyRequestsForStaff({ after: input?.after })),

  /** Put a stopped request back in its worker's queue; the worker repeats every one of its checks. */
  retry: superAdminProcedure
    .input(z.object({ requestId }).strict())
    .mutation(({ ctx, input }) =>
      answer("retry", input.requestId, () =>
        retryShopifyPrivacyRequest({ requestId: input.requestId, actor: actorOf(ctx) }),
      ),
    ),

  /** Close a stopped customer request by hand, naming what was done and where the evidence is kept. */
  close: superAdminProcedure
    .input(
      z
        .object({
          requestId,
          outcome: z.enum(SHOPIFY_PRIVACY_CLOSE_OUTCOMES),
          reference: z.string().regex(SHOPIFY_PRIVACY_CLOSE_REFERENCE, SHOPIFY_PRIVACY_CLOSE_REFERENCE_RULE),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      answer("close", input.requestId, () => closeShopifyPrivacyRequest({ ...input, actor: actorOf(ctx) })),
    ),
});
