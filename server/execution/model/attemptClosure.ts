import type { ExecutionStore } from "../store";
import { EXECUTION_LIMITS } from "../core";
import { BudgetError, validateBudgetKey, type BudgetStore } from "./budget";

export interface AttemptClosureResult {
  closedAttempts: number;
  released: number;
  /**
   * Closed attempts whose call still holds budget: dispatched or unknown, so
   * unconfirmed until a receipt arrives or the 24-hour close counts it at its
   * maximum. Settled, closed and released calls hold nothing and are not counted.
   */
  retained: number;
}

/**
 * Internal reconciliation, callable after a committed core closure or a later
 * authoritative read. No worker, model invocation or startup is registered here.
 * The immutable closed attempt history is the durable retry record: a crash
 * between core commit and budget release needs no new admission or revision.
 */
export function createAttemptBudgetReconciler(
  executions: Pick<ExecutionStore, "get">,
  budgets: Pick<BudgetStore, "get" | "release">
) {
  return async function reconcile(
    organizationId: number,
    runId: string
  ): Promise<AttemptClosureResult> {
    validateBudgetKey({ organizationId, invocationKey: runId });
    // Never accept a caller's run snapshot or a caller-supplied list of keys.
    const run = await executions.get(organizationId, runId);
    if (!run) throw new BudgetError("RUN_NOT_FOUND");
    if (run.organizationId !== organizationId || run.id !== runId ||
        run.attempts.length > EXECUTION_LIMITS.attempts)
      throw new BudgetError("REQUEST_CONFLICT");
    const closed = run.attempts.filter(attempt => attempt.finishedAt !== null);
    // Validate every closed key before releasing anything. Closure, not outcome,
    // run state, lease expiry or a list of core paths, is the release authority.
    for (const attempt of closed) {
      validateBudgetKey({ organizationId, invocationKey: attempt.invocationKey });
      if (!Number.isSafeInteger(attempt.finishedAt) || attempt.finishedAt! < 0)
        throw new BudgetError("REQUEST_CONFLICT");
    }
    const result = { closedAttempts: closed.length, released: 0, retained: 0 };
    for (const attempt of closed) {
      const key = { organizationId, invocationKey: attempt.invocationKey };
      const reservation = await budgets.get(organizationId, key.invocationKey);
      if (!reservation) continue; // Most deterministic attempts have no model hold.
      if (reservation.organizationId !== organizationId ||
          reservation.runId !== runId || reservation.invocationKey !== key.invocationKey)
        throw new BudgetError("REQUEST_CONFLICT");
      if (reservation.state === "released" || reservation.state === "settled" ||
          reservation.state === "closed_unconfirmed") continue;
      if (reservation.state !== "reserved") {
        result.retained++;
        continue;
      }
      try {
        // release re-reads under tenant -> run -> reservation locks. Its reserved
        // CAS and dispatch's reserved CAS have exactly one winner, even if the
        // preceding read was stale. Never release a dispatched/unknown hold.
        await budgets.release(key);
        result.released++;
      } catch (error) {
        if (!(error instanceof BudgetError) || error.code !== "INVALID_STATE")
          throw error; // Store failures must surface so a later read can retry.
        result.retained++;
      }
    }
    return result;
  };
}

export interface AttemptClosurePage {
  /** Server-owned retained run IDs within the requested tenant, not attempt keys. */
  runIds: string[];
  nextCursor: string | null;
}
export interface AttemptClosureDiscovery {
  /**
   * Enumerate retained runs, INCLUDING terminal/paused runs, in a stable paged
   * inventory. Do not use listRecoverable (wake_at excludes terminal runs), or
   * rely on the next investigate call. Cursor checkpointing belongs to the
   * caller: advance only after this whole page succeeds; retry it after a crash.
   * No production discovery implementation or scheduling is activated here.
   */
  page(organizationId: number, cursor: string | null, limit: number): Promise<AttemptClosurePage>;
}

/** One explicit sweep page; all decisions still re-read authoritative core state. */
export function createAttemptBudgetSweep(
  executions: Pick<ExecutionStore, "get">,
  budgets: Pick<BudgetStore, "get" | "release">,
  discovery: AttemptClosureDiscovery
) {
  const reconcile = createAttemptBudgetReconciler(executions, budgets);
  return async (organizationId: number, cursor: string | null = null) => {
    validateBudgetKey({ organizationId, invocationKey: "attempt-closure-sweep" });
    if (cursor !== null && (typeof cursor !== "string" || cursor.length > 1024))
      throw new BudgetError("INVALID_BUDGET");
    const limit = 100;
    const page = await discovery.page(organizationId, cursor, limit);
    if (!Array.isArray(page.runIds) || page.runIds.length > limit ||
        new Set(page.runIds).size !== page.runIds.length ||
        (page.nextCursor !== null && (typeof page.nextCursor !== "string" ||
          page.nextCursor.length > 1024 || page.nextCursor === cursor)))
      throw new BudgetError("INVALID_BUDGET");
    // Capture the work list before awaits; never let discovery supply attempts.
    const runIds = [...page.runIds];
    const nextCursor = page.nextCursor;
    for (const runId of runIds) validateBudgetKey({ organizationId, invocationKey: runId });
    const result = { runs: runIds.length, closedAttempts: 0, released: 0, retained: 0, nextCursor };
    for (const runId of runIds) {
      const checked = await reconcile(organizationId, runId);
      result.closedAttempts += checked.closedAttempts;
      result.released += checked.released;
      result.retained += checked.retained;
    }
    return result;
  };
}
