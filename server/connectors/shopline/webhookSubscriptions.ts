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
 * - The lease is renewed before each registration. A check that somehow
 *   outlived its lease, and lost it to another check, stops registering rather
 *   than race the new holder.
 * - Nothing is ever deleted or altered here: a duplicate created elsewhere is
 *   reported by the reconciler, never removed (CLAUDE.md §2B.14).
 *
 * Assumed, not proven: that SHOPLINE's `/webhooks.json` lists a subscription
 * as soon as the request registering it has answered.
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
  type ShoplineApiOptions,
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
  /** Where SHOPLINE delivers: `<app URL>/api/webhooks/shopline`. */
  callbackUrl: string;
  /** How long to wait for another check of this store to finish. Default: not at all. */
  waitMs?: number;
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
 * Throws if the lease cannot be read or the list fails; a failed registration
 * is reported in `errors` and the rest are still tried.
 */
export async function ensureShoplineWebhooks(
  db: DbExecutor,
  options: EnsureShoplineWebhooksOptions,
): Promise<StoreWebhookCheck> {
  const lease = await takeStoreLease(db, options.slStoreId, options.waitMs ?? 0);
  if (!lease) return { status: "busy" };
  try {
    const existing = await listWebhooks(options.api);
    const listed = new Set(existing.map((subscription) => subscription.topic));
    const missing = SHOPLINE_REQUIRED_WEBHOOK_TOPICS.filter((topic) => !listed.has(topic));
    const registered: string[] = [];
    const errors: string[] = [];
    for (const topic of missing) {
      if (!(await renewWorkLease(db, lease, SHOPLINE_WEBHOOK_LEASE_MS))) {
        errors.push(`stopped before registering ${topic}: this check's lease lapsed and another check took it over`);
        break;
      }
      try {
        await registerWebhook(options.api, topic, options.callbackUrl);
        registered.push(topic);
      } catch (err) {
        errors.push(`Failed to register ${topic}: ${errorSummary(err)}`);
      }
    }
    return { status: "checked", existing, missing, registered, errors };
  } finally {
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
