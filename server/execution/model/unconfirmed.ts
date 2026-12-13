import {
  BudgetError,
  UNCONFIRMED_PAUSE_THRESHOLD,
  UNCONFIRMED_PAUSE_WINDOW_MS,
  budgetInputSnapshot,
  budgetInteger,
  type BudgetReservation,
  type BudgetStore,
  type BudgetVector,
  type RaiseTenantLimits,
  type TenantBudget,
  type UnconfirmedTenantSummary,
} from "./budget";

/**
 * Model calls whose cost was never confirmed (owner decision on #263).
 *
 * The store closes such a call 24 hours after dispatch at its FULL reserved
 * amount and refuses new reservations while too many became unconfirmed in
 * the last hour. This module tells people: a log line per call, an immediate
 * owner email when the pause trips, and one owner email a day. It also holds
 * the operator's top-up. Nothing here is registered, scheduled or wired at
 * startup; a future worker calls `run()` on a timer.
 *
 * Cost figures go to operator logs, the owner's email and the PLATFORM audit
 * chain only, never a tenant's Audit Trail, which tenants can read and export.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** How long one process may take to send an alert before another may try. */
export const PAUSE_ALERT_SENDING_MS = 10 * 60 * 1000;
/** Kept past the clock hour it names, so that hour gets at most one pause email. */
export const PAUSE_ALERT_KEPT_MS = 2 * HOUR_MS;
export const DAILY_ALERT_SENDING_MS = 30 * 60 * 1000;
/** Kept past the UTC day it names, whenever in that day it was sent. */
export const DAILY_ALERT_KEPT_MS = 2 * DAY_MS;
/** The daily email lists at most this many tenants. */
export const DAILY_ALERT_TENANTS = 100;

/** A call that has just become unconfirmed: what the log line and the pause need. */
export interface UnconfirmedHold {
  organizationId: number;
  runId: string;
  invocationKey: string;
  /** The reserved maximum it holds, and counts at if no receipt arrives. */
  requested: BudgetVector;
  unconfirmedAt: number;
  /**
   * unknown_outcome: a timeout, a cancellation after dispatch, or a receipt
   * that could not be used. no_receipt_24h: still dispatched a day later, for
   * example because the worker died between dispatch and recording the outcome.
   */
  cause: "unknown_outcome" | "no_receipt_24h";
}

export function unconfirmedHold(
  reservation: BudgetReservation,
  cause: UnconfirmedHold["cause"]
): UnconfirmedHold {
  if (reservation.unconfirmedAt === null)
    throw new BudgetError("INVALID_STATE");
  return {
    organizationId: reservation.organizationId,
    runId: reservation.runId,
    invocationKey: reservation.invocationKey,
    requested: structuredClone(reservation.requested),
    unconfirmedAt: reservation.unconfirmedAt,
    cause,
  };
}

/** Operator log lines. They carry cost figures, so never a tenant's Audit Trail. */
export type UnconfirmedLogLine =
  | {
      event: "model_call_unconfirmed";
      organizationId: number;
      runId: string;
      invocationKey: string;
      reservedCostMicros: number;
      reservedInputTokens: number;
      reservedOutputTokens: number;
      cause: UnconfirmedHold["cause"];
      unconfirmedAt: number;
    }
  | {
      event: "model_call_closed_at_maximum";
      organizationId: number;
      runId: string;
      invocationKey: string;
      reservedCostMicros: number;
      reservedInputTokens: number;
      reservedOutputTokens: number;
      dispatchedAt: number;
      closedAt: number;
    }
  | {
      event: "model_call_alert_failed";
      alert: "pause" | "daily_summary";
      /** send: a later run retries. keep: another process may send it too. */
      step: "send" | "release" | "keep" | "prune";
    };

/** Owner-only alerts. */
export type OwnerAlert =
  | {
      kind: "pause";
      /** Calls that became unconfirmed in the last hour, platform-wide. */
      unconfirmedLastHour: number;
      threshold: number;
      at: number;
    }
  | {
      kind: "daily_summary";
      /** The UTC day the calls became unconfirmed, YYYY-MM-DD. */
      day: string;
      holds: number;
      /** Their reserved maximum: what they count at if no receipt arrives. */
      maximumCostMicros: number;
      tenants: UnconfirmedTenantSummary[];
      /** More tenants were affected than listed; the totals cover those listed. */
      moreTenants: boolean;
    };

export interface UnconfirmedMonitorDependencies {
  store: Pick<
    BudgetStore,
    | "closeUnconfirmed"
    | "listUnconfirmedDue"
    | "countUnconfirmedSince"
    | "summarizeUnconfirmed"
    | "acquireAlert"
    | "releaseAlert"
    | "keepAlert"
    | "pruneAlerts"
  >;
  /** The owner's email only (OWNER_EMAIL), never a tenant's user or trail. */
  notifyOwner(alert: OwnerAlert): Promise<void>;
  log(line: UnconfirmedLogLine): void;
  now(): number;
}

function reserved(requested: BudgetVector) {
  return {
    reservedCostMicros: requested.costMicros,
    reservedInputTokens: requested.inputTokens,
    reservedOutputTokens: requested.outputTokens,
  };
}

export function createUnconfirmedMonitor(deps: UnconfirmedMonitorDependencies) {
  if (
    !deps.store ||
    typeof deps.notifyOwner !== "function" ||
    typeof deps.log !== "function" ||
    typeof deps.now !== "function"
  )
    throw new BudgetError("INVALID_BUDGET");
  function clock(): number {
    const now = deps.now();
    budgetInteger(now);
    return now;
  }
  function say(line: UnconfirmedLogLine): void {
    try {
      deps.log(line);
    } catch {
      // A broken logger never stops a close or an alert.
    }
  }

  /**
   * Send one alert at most once across every process, through the database.
   * A failed send gives the claim back, so a later run retries; a run that dies
   * mid-send leaves a claim that lapses for the same reason. So an alert can
   * repeat (a send that succeeds but is not recorded), never silently vanish.
   */
  async function alertOnce(
    alertKey: string,
    sendingMs: number,
    keptMs: number,
    now: number,
    alert: OwnerAlert
  ): Promise<boolean> {
    const name = alert.kind;
    const claim = await deps.store.acquireAlert(alertKey, sendingMs, now);
    if (!claim) return false;
    try {
      await deps.notifyOwner(alert);
    } catch {
      say({ event: "model_call_alert_failed", alert: name, step: "send" });
      try {
        await deps.store.releaseAlert(claim);
      } catch {
        say({ event: "model_call_alert_failed", alert: name, step: "release" });
      }
      return false;
    }
    try {
      if (!(await deps.store.keepAlert(claim, keptMs, now)))
        say({ event: "model_call_alert_failed", alert: name, step: "keep" });
    } catch {
      say({ event: "model_call_alert_failed", alert: name, step: "keep" });
    }
    return true;
  }

  /** At most one pause email per clock hour, while the store's pause holds. */
  async function checkPause(now = clock()) {
    // The same window as the store's admission check, from the same table.
    const recent = await deps.store.countUnconfirmedSince(
      Math.max(0, now - UNCONFIRMED_PAUSE_WINDOW_MS + 1)
    );
    if (recent < UNCONFIRMED_PAUSE_THRESHOLD)
      return { paused: false, alerted: false, recent };
    const alerted = await alertOnce(
      `pause:${Math.floor(now / HOUR_MS)}`,
      PAUSE_ALERT_SENDING_MS,
      PAUSE_ALERT_KEPT_MS,
      now,
      {
        kind: "pause",
        unconfirmedLastHour: recent,
        threshold: UNCONFIRMED_PAUSE_THRESHOLD,
        at: now,
      }
    );
    return { paused: true, alerted, recent };
  }

  /** For the coordinator's `unconfirmed` dependency. */
  async function onUnconfirmed(hold: UnconfirmedHold): Promise<void> {
    say({
      event: "model_call_unconfirmed",
      organizationId: hold.organizationId,
      runId: hold.runId,
      invocationKey: hold.invocationKey,
      ...reserved(hold.requested),
      cause: hold.cause,
      unconfirmedAt: hold.unconfirmedAt,
    });
    await checkPause();
  }

  /** Close every due call (a bounded page; the next run continues). */
  async function closeDue(now = clock()) {
    const due = await deps.store.listUnconfirmedDue(now);
    let closed = 0;
    let becameUnconfirmed = 0;
    for (const key of due) {
      // Re-read under the tenant's locks: a late receipt may have settled it.
      const result = await deps.store.closeUnconfirmed({ ...key, now });
      if (!result.closed) continue;
      closed++;
      const call = result.reservation;
      if (result.becameUnconfirmed) {
        becameUnconfirmed++;
        const hold = unconfirmedHold(call, "no_receipt_24h");
        say({
          event: "model_call_unconfirmed",
          organizationId: hold.organizationId,
          runId: hold.runId,
          invocationKey: hold.invocationKey,
          ...reserved(hold.requested),
          cause: hold.cause,
          unconfirmedAt: hold.unconfirmedAt,
        });
      }
      say({
        event: "model_call_closed_at_maximum",
        organizationId: call.organizationId,
        runId: call.runId,
        invocationKey: call.invocationKey,
        ...reserved(call.requested),
        dispatchedAt: call.dispatchedAt!,
        closedAt: now,
      });
    }
    return { due: due.length, closed, becameUnconfirmed };
  }

  /** The previous UTC day's email: only if there were any, at most once. */
  async function sendDailySummary(now = clock()) {
    const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
    const from = dayStart - DAY_MS;
    const day = new Date(Math.max(0, from)).toISOString().slice(0, 10);
    if (from < 0) return { day, holds: 0, sent: false };
    const found = await deps.store.summarizeUnconfirmed(from, dayStart);
    const tenants = found.slice(0, DAILY_ALERT_TENANTS);
    const holds = tenants.reduce((sum, tenant) => sum + tenant.holds, 0);
    if (holds === 0) return { day, holds, sent: false };
    const sent = await alertOnce(
      `daily:${day}`,
      DAILY_ALERT_SENDING_MS,
      DAILY_ALERT_KEPT_MS,
      now,
      {
        kind: "daily_summary",
        day,
        holds,
        maximumCostMicros: tenants.reduce(
          (sum, tenant) => sum + tenant.maximumCostMicros,
          0
        ),
        tenants,
        moreTenants: found.length > tenants.length,
      }
    );
    if (sent) {
      try {
        // Once a day keeps the claim table small.
        await deps.store.pruneAlerts(now - DAY_MS);
      } catch {
        say({ event: "model_call_alert_failed", alert: "daily_summary", step: "prune" });
      }
    }
    return { day, holds, sent };
  }

  /** One pass for a future timer: close, then the pause check, then the daily email. */
  async function run() {
    const now = clock();
    const closing = await closeDue(now);
    const pause = await checkPause(now);
    const daily = await sendDailySummary(now);
    return { ...closing, pause, daily };
  }

  return { onUnconfirmed, closeDue, checkPause, sendDailySummary, run };
}

/** One entry in the PLATFORM audit chain. */
export interface PlatformAuditEntry {
  readonly userId: number;
  /**
   * Always null: the platform's own chain. A tenant's Audit Trail is readable
   * and exportable by that tenant, and this entry carries cost limits.
   */
  readonly organizationId: null;
  readonly action: "model_budget.limits_raised";
  readonly entityType: "model_budget_tenant_period";
  readonly details: {
    readonly tenantOrganizationId: number;
    readonly periodId: string;
    readonly previousLimits: BudgetVector;
    readonly limits: BudgetVector;
    readonly reason: string;
    /** True when the limits were already raised: a retried request. */
    readonly replayed: boolean;
  };
}
export interface TopUp extends RaiseTenantLimits {
  /** The operator's user id. */
  actorId: number;
  reason: string;
}

/**
 * Correct an outage's effect on a tenant by raising that tenant's limit for
 * the period, with a reason. Reservation records are never edited: they stay
 * the account of what was dispatched.
 *
 * `audit` must propagate its failure (logAuditStrict, not logAudit). The raise
 * is committed first; if the audit then fails the operator sees the error, and
 * a retry with the same request is a replay that records the audit, marked
 * `replayed`.
 */
export async function raiseTenantModelBudget(
  deps: {
    store: Pick<BudgetStore, "raiseTenantLimits">;
    audit(entry: PlatformAuditEntry): Promise<void>;
  },
  source: TopUp
): Promise<{ account: TenantBudget; raised: boolean }> {
  const input = budgetInputSnapshot(source, [
    "organizationId",
    "periodId",
    "expectedLimits",
    "limits",
    "actorId",
    "reason",
  ]);
  budgetInteger(input.actorId);
  if (
    input.actorId === 0 ||
    typeof input.reason !== "string" ||
    input.reason.trim().length === 0 ||
    input.reason.length > 500 ||
    /[\u0000-\u001f\u007f]/.test(input.reason)
  )
    throw new BudgetError("INVALID_BUDGET");
  const result = await deps.store.raiseTenantLimits({
    organizationId: input.organizationId,
    periodId: input.periodId,
    expectedLimits: input.expectedLimits,
    limits: input.limits,
  });
  await deps.audit({
    userId: input.actorId,
    organizationId: null,
    action: "model_budget.limits_raised",
    entityType: "model_budget_tenant_period",
    details: {
      tenantOrganizationId: input.organizationId,
      periodId: input.periodId,
      previousLimits: input.expectedLimits,
      limits: input.limits,
      reason: input.reason.trim(),
      replayed: !result.raised,
    },
  });
  return result;
}
