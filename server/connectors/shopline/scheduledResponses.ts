/**
 * What each scheduled SHOPLINE handler answers when it succeeds: counts of
 * stores and subscriptions, and nothing that names or measures a store.
 *
 * The caller is the scheduler workflow (.github/workflows/shopline-sync.yml),
 * whose log is public. Until December 2026 it printed every response whole,
 * per-store results included. So a field joins a list here only if it would
 * be safe in that log: a count of stores or subscriptions, a flag, a duration,
 * or the operator's own catch-up instant. A total of orders or payments does
 * not qualify. With one real merchant among our own test stores, a total IS
 * that merchant's figure.
 *
 * Held three ways:
 * - each handler builds its answer as a `ScheduledResponse`, so a field missing
 *   from its list does not compile;
 * - scheduledResponses.test.ts runs each handler and checks the answer against
 *   its list;
 * - schedulerWorkflowLogs.test.ts checks that the workflow reads no field from
 *   outside these lists.
 *
 * Per-store detail belongs in the server log; see scheduledSync.ts.
 *
 * No imports, so the workflow test can read this without loading the server.
 */
export const SCHEDULED_RESPONSE_FIELDS = {
  shoplineSyncCycle: [
    "ok",
    "storesProcessed",
    "successCount",
    "failCount",
    "caughtUpCount",
    "storesWithUndatedRows",
    "catchUpRewind",
    "durationMs",
  ],
  shoplineDailyBatch: ["ok", "storesProcessed", "successCount", "failCount", "storesWithUndatedRows", "durationMs"],
  shoplineWebhookReconciler: [
    "ok",
    "storesChecked",
    "storesBusy",
    "storesWithErrors",
    "totalMissing",
    "totalRegistered",
    "totalErrors",
    "subscriptionsListed",
    "subscriptionsNotPinned",
    "subscriptionsElsewhere",
    "durationMs",
  ],
} as const;

export type ScheduledHandler = keyof typeof SCHEDULED_RESPONSE_FIELDS;

/** The operator's catch-up instant, as the server applied it, and how many stores it moved. */
export interface CatchUpRewind {
  to: string;
  storesRewound: number;
}

/**
 * A handler's success answer: exactly its listed fields; every one a count
 * except these. `subscriptionsElsewhere` is null when the server has no
 * APP_URL to compare subscription addresses with, so the workflow prints "?"
 * rather than a 0 that no check produced.
 */
export type ScheduledResponse<H extends ScheduledHandler> = {
  [K in (typeof SCHEDULED_RESPONSE_FIELDS)[H][number]]: K extends "ok"
    ? true
    : K extends "catchUpRewind"
      ? CatchUpRewind | null
      : K extends "subscriptionsElsewhere"
        ? number | null
        : number;
};
