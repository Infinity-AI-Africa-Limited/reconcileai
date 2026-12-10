/**
 * Making sure a SHOPLINE store holds a subscription to every topic the
 * connector needs, one process at a time per store.
 *
 * The check lists the store's subscriptions, then registers each required topic
 * the list lacks. Two checks of one store that both listed before either
 * registered would each register the same topic. SHOPLINE would then hold two
 * subscriptions to it and deliver each of its events twice: order topics
 * tolerate that, but `appsubscription/create` and `/expiration` are not
 * idempotent across subscriptions (CLAUDE.md §2B.2).
 *
 * Since December 2026 that can happen. The webhook reconciler runs on the
 * server's schedule and from the scheduler workflow, an operator can dispatch
 * it by hand, and an install registers its store's topics in the background
 * while a reconciler may be checking the same store.
 *
 * So each check holds the store's lease in `scheduled_work_leases`
 * (`shoplineWebhookLeaseKey`) from before it lists until it has registered:
 * - A second check of the store is refused, or waits, while the lease is held.
 *   It lists only after the first released it, so it sees what the first
 *   registered.
 * - The lease is renewed right before each attempt to register, retries
 *   included. A retry followed a 429 by as long as SHOPLINE's `Retry-After`
 *   said (Greptile, #250), so renewing only before each topic let a retry
 *   outlive the lease. The wait is now capped (SHOPLINE_MAX_RETRY_WAIT_MS,
 *   apiClient.ts). A check that lost its lease to another check stops, unsent,
 *   rather than race the new holder.
 * - Each attempt is abandoned after SHOPLINE_WEBHOOK_ATTEMPT_TIMEOUT_MS. Sent
 *   just after a renewal, it therefore ends long before the lease could lapse.
 * - A registration that ended without a definite answer (a timeout, a broken
 *   connection, a 5xx) may still have created the subscription. The check then
 *   leaves its lease to lapse instead of releasing it, so the store's next
 *   check lists no sooner than SHOPLINE_WEBHOOK_LEASE_MS after the request.
 * - Nothing is ever deleted or altered here: a duplicate created elsewhere is
 *   reported by the reconciler, never removed (CLAUDE.md §2B.14).
 *
 * Assumed, not proven: that SHOPLINE's `/webhooks.json` lists a subscription
 * as soon as the request registering it has answered, and that a request left
 * unanswered has been acted on or dropped within SHOPLINE_WEBHOOK_LEASE_MS.
 * The lease is checked here, never by SHOPLINE, which does not see it. So it
 * also assumes that no check stalls for SHOPLINE_WEBHOOK_LEASE_MS between
 * renewing the lease and sending.
 */
import type { DbExecutor } from "../../db";
import { loggableError } from "../../dbErrors";
import { errorSummary } from "../../errorText";
import { applicationLifecycle } from "../../maintenance/lifecycle";
import {
  acquireWorkLease,
  releaseWorkLease,
  renewWorkLease,
  type WorkLease,
} from "../../scheduledWorkLease";
import { SHOPLINE_BILLING_WEBHOOK_TOPICS, SHOPLINE_WEBHOOK_TOPICS } from "../../../shared/shoplineConstants";
import {
  listWebhooks,
  registerWebhook,
  ShoplineApiError,
  type ShoplineApiOptions,
  type ShoplineAttemptGuard,
  type ShoplineWebhookRegistration,
} from "./apiClient";

/**
 * Every topic a store must be subscribed to: the order topics reconciliation
 * runs on, and the billing topics that keep a store's plan current, which have
 * no polling backstop.
 */
export const SHOPLINE_REQUIRED_WEBHOOK_TOPICS: readonly string[] = [
  ...SHOPLINE_WEBHOOK_TOPICS,
  ...SHOPLINE_BILLING_WEBHOOK_TOPICS,
];

/**
 * How long a check holds a store's lease, from taking it or from its last
 * renewal. A check takes seconds; a lease lasts far longer, so it lapses only
 * when its holder has died or hung.
 */
export const SHOPLINE_WEBHOOK_LEASE_MS = 15 * 60_000;

/** How often a check that waits for a store's lease asks for it again. */
export const SHOPLINE_WEBHOOK_LEASE_POLL_MS = 2_000;

/**
 * How long one attempt to register a topic may take before it is abandoned:
 * far inside the lease, which is renewed just before each attempt.
 */
export const SHOPLINE_WEBHOOK_ATTEMPT_TIMEOUT_MS = 30_000;

/** Thrown before an attempt is sent, when this check cannot show it still holds the store's lease. */
class StoreLeaseNotHeld extends Error {
  constructor(
    /** True when another check holds it; false when the lease could not be read. */
    readonly takenOver: boolean,
    options?: ErrorOptions,
  ) {
    super(takenOver ? "another check holds the store's webhook lease" : "the store's webhook lease could not be renewed", options);
    this.name = "StoreLeaseNotHeld";
  }
}

/**
 * Whether SHOPLINE answered a failed registration definitely: a 4xx means it
 * created nothing. Anything else (a timeout, a broken connection, a 5xx) may
 * have created the subscription.
 */
function answeredDefinitely(err: unknown): boolean {
  return err instanceof ShoplineApiError && err.status >= 400 && err.status < 500;
}

/** The lease on one store's webhook subscriptions. */
export function shoplineWebhookLeaseKey(slStoreId: number): string {
  return `shopline:webhooks:store:${slStoreId}`;
}

export type StoreWebhookCheck =
  /** Another check of this store held its lease: it is doing this work. */
  | { status: "busy" }
  | {
      status: "checked";
      /** What `/webhooks.json` listed before anything was registered. */
      existing: ShoplineWebhookRegistration[];
      /** Required topics the list lacked. */
      missing: string[];
      /** Those registered by this check. */
      registered: string[];
      /** Each registration that failed, or why registering stopped. Names topics, never payloads. */
      errors: string[];
    };

export interface EnsureShoplineWebhooksOptions {
  slStoreId: number;
  api: ShoplineApiOptions;
  /** Where SHOPLINE delivers: APP_URL + SHOPLINE_WEBHOOK_PATH (`/api/webhooks/shopline`), the route routes.ts serves. */
  callbackUrl: string;
  /** How long to wait for another check of this store to finish. Default: not at all. */
  waitMs?: number;
  /** Tests only. Default: SHOPLINE_WEBHOOK_ATTEMPT_TIMEOUT_MS. */
  attemptTimeoutMs?: number;
}

async function takeStoreLease(db: DbExecutor, slStoreId: number, waitMs: number): Promise<WorkLease | null> {
  const key = shoplineWebhookLeaseKey(slStoreId);
  const giveUpAt = Date.now() + waitMs;
  for (;;) {
    const lease = await acquireWorkLease(db, key, SHOPLINE_WEBHOOK_LEASE_MS);
    if (lease || Date.now() + SHOPLINE_WEBHOOK_LEASE_POLL_MS > giveUpAt) return lease;
    // A shutdown does not wait for another process's check to finish.
    if (!applicationLifecycle.isAcceptingWork()) return null;
    await new Promise((resolve) => setTimeout(resolve, SHOPLINE_WEBHOOK_LEASE_POLL_MS));
  }
}

/**
 * List the store's subscriptions and register each required topic missing
 * from them, holding the store's lease throughout (see the header).
 *
 * Throws if the lease cannot be taken or the list fails. A failed
 * registration is reported in `errors` and the rest are still tried; a lease
 * that can no longer be renewed is reported there too, and stops the check.
 */
export async function ensureShoplineWebhooks(
  db: DbExecutor,
  options: EnsureShoplineWebhooksOptions,
): Promise<StoreWebhookCheck> {
  const lease = await takeStoreLease(db, options.slStoreId, options.waitMs ?? 0);
  if (!lease) return { status: "busy" };
  // Set once a registration ends without a definite answer (see the header).
  let leaveLeaseToLapse = false;
  const guard: ShoplineAttemptGuard = {
    beforeAttempt: async () => {
      let renewed: boolean;
      try {
        renewed = await renewWorkLease(db, lease, SHOPLINE_WEBHOOK_LEASE_MS);
      } catch (err) {
        throw new StoreLeaseNotHeld(false, { cause: err });
      }
      if (!renewed) throw new StoreLeaseNotHeld(true);
    },
    attemptTimeoutMs: options.attemptTimeoutMs ?? SHOPLINE_WEBHOOK_ATTEMPT_TIMEOUT_MS,
  };
  try {
    const existing = await listWebhooks(options.api);
    const listed = new Set(existing.map((subscription) => subscription.topic));
    const missing = SHOPLINE_REQUIRED_WEBHOOK_TOPICS.filter((topic) => !listed.has(topic));
    const registered: string[] = [];
    const errors: string[] = [];
    for (const topic of missing) {
      try {
        await registerWebhook(options.api, topic, options.callbackUrl, guard);
        registered.push(topic);
      } catch (err) {
        if (err instanceof StoreLeaseNotHeld) {
          errors.push(
            err.takenOver
              ? `stopped before registering ${topic}: this check's lease lapsed and another check took it over`
              : `stopped before registering ${topic}: this check's lease could not be renewed (${errorSummary(err.cause)})`,
          );
          break;
        }
        if (answeredDefinitely(err)) {
          errors.push(`Failed to register ${topic}: ${errorSummary(err)}`);
        } else {
          leaveLeaseToLapse = true;
          errors.push(`Failed to register ${topic}, which SHOPLINE may still have created: ${errorSummary(err)}`);
        }
      }
    }
    return { status: "checked", existing, missing, registered, errors };
  } finally {
    if (leaveLeaseToLapse) {
      console.warn("[shopline-webhooks] a registration had no definite answer; the store's webhook lease is left to lapse", {
        code: "shopline_webhook_lease_left_to_lapse",
        slStoreId: options.slStoreId,
      });
    } else {
      // A lease that cannot be released lapses after SHOPLINE_WEBHOOK_LEASE_MS,
      // and the store's next check runs then.
      await releaseWorkLease(db, lease).catch((err: unknown) => {
        console.warn("[shopline-webhooks] could not release a store's webhook lease; it lapses within 15 minutes", {
          code: "shopline_webhook_lease_release_failed",
          slStoreId: options.slStoreId,
          ...loggableError(err),
        });
      });
    }
  }
}
