/**
 * The SHOPLINE webhook reconciler, scheduled by the server itself.
 *
 * The reconciler (`runShoplineWebhookReconciler`) lists each active store's
 * webhook subscriptions and registers any required topic that is missing:
 * SHOPLINE deletes a subscription after 19 failed deliveries, and the billing
 * topics have no polling backstop. Until December 2026 it ran only when the
 * scheduler workflow called it, and GitHub runs schedules on a best-effort
 * basis: from 2026-11-20 to 2026-12-04 it ran one to three times a day against
 * four scheduled.
 *
 * It runs every 6 hours from 01:40 UTC (01:40, 07:40, 13:40, 19:40), on the
 * machinery the server's schedules share (scheduledChain.ts): with Redis, one
 * booked job on the `shopline-webhook-reconciler` queue, so it runs once per
 * slot across every instance; without Redis, a timer in the one process. A
 * deploy, or a lost booking restarted by an instance's watchdog, books the next
 * slot and never runs one early. The workflow's own calls, on the hour every 6
 * hours, stay as the secondary trigger.
 *
 * Only the deployed production service schedules it (deployedService.ts), and
 * only with the SHOPLINE app's credentials. Registrations point at APP_URL; a
 * run without it lists only, and reports the missing topics it could not
 * register as errors.
 *
 * Two runs at once, the server's and the workflow's, are safe: each store is
 * checked under the store's webhook lease, so the second finds it busy and
 * leaves it (webhookSubscriptions.ts, webhookSubscriptionLease.db.test.ts).
 */
import { ENV } from "../../_core/env";
import type { EnqueueOptions, JobQueue } from "../../jobQueue";
import {
  defineScheduledChain,
  type ScheduledChainCadence,
  type ScheduledChainPayload,
  type ScheduledChainStartOptions,
  type ScheduleMode,
} from "../../scheduledChain";
import { shoplineScheduleUnavailable } from "./scheduleGate";
import { runShoplineWebhookReconciler } from "./scheduledSync";

export const SHOPLINE_WEBHOOK_RECONCILER_QUEUE = "shopline-webhook-reconciler";

/** One key for the whole platform: a run checks every store. */
export const SHOPLINE_WEBHOOK_RECONCILER_KEY = "shopline-webhook-reconciler";

/**
 * Every 6 hours from 01:40 UTC: between the workflow's runs on the hour, and
 * apart from the daily batch at 02:20.
 */
export const SHOPLINE_WEBHOOK_RECONCILER_CADENCE: ScheduledChainCadence = {
  kind: "anchored",
  periodMs: 6 * 60 * 60_000,
  offsetMs: (1 * 60 + 40) * 60_000,
};

const chain = defineScheduledChain({
  queue: SHOPLINE_WEBHOOK_RECONCILER_QUEUE,
  key: SHOPLINE_WEBHOOK_RECONCILER_KEY,
  jobName: "webhookReconciler",
  label: "shopline-webhook-reconciler",
  code: "shopline_webhook_reconciler",
  noun: "webhook check",
  cadence: SHOPLINE_WEBHOOK_RECONCILER_CADENCE,
  run: () => runShoplineWebhookReconciler({ trigger: "server", callbackBase: ENV.appUrl }),
  unavailable: shoplineScheduleUnavailable,
});

/** How a request is enqueued: one slot for the whole platform, coalesced under one key. */
export function shoplineWebhookReconcilerJob(
  reason: ScheduledChainPayload["reason"],
  delayMs: number,
): [name: string, payload: ScheduledChainPayload, options: EnqueueOptions] {
  return chain.job(reason, delayMs);
}

/** The reconciler's queue, under `name` (a real-Redis test uses its own name and a stand-in run). */
export function createShoplineWebhookReconcilerQueue(
  name: string = SHOPLINE_WEBHOOK_RECONCILER_QUEUE,
  overrides: { cadence?: ScheduledChainCadence; run?: () => Promise<unknown> } = {},
): Promise<JobQueue<ScheduledChainPayload>> {
  return chain.createQueue(name, overrides);
}

/**
 * Start this instance's part of the schedule, once per process. Answers how the
 * reconciler is scheduled, or null when it is not, and logs why not.
 * Fire-and-forget.
 */
export function startShoplineWebhookReconcilerSchedule(options: ScheduledChainStartOptions = {}): ScheduleMode | null {
  return chain.start(options);
}

/** Stop this instance's requests and ticks. A run already going stays tracked until it settles. */
export function stopShoplineWebhookReconcilerSchedule(): void {
  chain.stop();
}

/** Test seam: stop, close the queue, and forget that the schedule started. */
export function __resetShoplineWebhookReconcilerSchedule(): Promise<void> {
  return chain.reset();
}
