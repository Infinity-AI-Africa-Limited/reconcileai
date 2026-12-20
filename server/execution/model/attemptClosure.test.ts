import { describe, expect, it, vi } from "vitest";
import type { ExecutionRun } from "../../../shared/durableExecution";
import { executeActivity } from "../activities";
import {
  admitRun, applyCommand, blockRun, claimRun, completeAttempt, dispatchAttempt,
  failAttempt, prepareAttempt, recoverExpiredRun,
} from "../core";
import { MemoryExecutionStore } from "../store";
import { BudgetError, UNCONFIRMED_CLOSE_AFTER_MS, zeroBudget } from "./budget";
import { createMemoryBudgetStore } from "./budgetStore";
import { createAttemptBudgetReconciler, createAttemptBudgetSweep } from "./attemptClosure";

const held = { costMicros: 10, inputTokens: 10, outputTokens: 10, calls: 1 };
const worker = (run: ExecutionRun, now = run.updatedAt + 1) => ({
  workerId: run.leaseOwner!, fence: run.fence, now, attemptId: run.attempts.at(-1)!.id,
});
const command = (run: ExecutionRun, name: "pause" | "cancel", now = run.updatedAt + 1) =>
  applyCommand(run, { command: name, requestKey: name, actorId: 3,
    expectedRevision: run.revision, expectedSnapshotDigest: run.snapshotDigest, now });
async function setup(coreDispatched = false) {
  const executions = new MemoryExecutionStore();
  const budgets = createMemoryBudgetStore();
  let run = await executions.create(admitRun({ id: "run-1", organizationId: 201,
    requestKey: "admit-1", actorId: 3, now: 1000, deadlineAt: 100000,
    snapshot: { schemaVersion: 1, kind: "completed_job", organizationId: 201, jobId: 7,
      sourceRevision: "rev-1", engineVersion: "synthetic/v1", currency: "NGN",
      sourceCount: 10, targetCount: 9, matchedCount: 8, exceptionCount: 2, exceptionIds: [41, 42] },
  }));
  const change = async (mutate: (run: ExecutionRun) => ExecutionRun) => {
    run = await executions.transact(201, run.id, mutate);
    return run;
  };
  await change(current => claimRun(current, { workerId: "worker-1", now: 1001,
    leaseMs: 1000, expectedVersion: current.revision }));
  await change(current => prepareAttempt(current, { workerId: current.leaseOwner!,
    fence: current.fence, attemptId: "attempt-1", now: 1002 }));
  if (coreDispatched) await change(current => dispatchAttempt(current, worker(current)));
  await budgets.provisionTenant({ organizationId: 201, periodId: "period-1", startsAt: 1000,
    endsAt: 10000, limits: held });
  await budgets.provisionRun({ organizationId: 201, runId: run.id, limits: held });
  const reserve = (current: ExecutionRun, periodId = "period-1") => budgets.reserve({
    organizationId: current.organizationId, runId: current.id,
    invocationKey: current.attempts.at(-1)!.invocationKey, periodId,
    requestDigest: "a".repeat(64), requested: held, now: current.updatedAt,
  });
  await reserve(run);
  const key = { organizationId: 201, invocationKey: run.attempts[0].invocationKey, now: 1000 };
  return { executions, budgets, change, reserve, key, run: () => run,
    reconcile: createAttemptBudgetReconciler(executions, budgets) };
}

const closures: [string, boolean, (run: ExecutionRun) => ExecutionRun][] = [
  ["complete", true, run => completeAttempt(run, { ...worker(run), output: executeActivity(run.snapshot, run.attempts[0].stepKey) })],
  ["fail prepared", false, run => failAttempt(run, { ...worker(run), errorCode: "ACTIVITY_FAILED" })],
  ["fail dispatched", true, run => failAttempt(run, { ...worker(run), errorCode: "ACTIVITY_FAILED" })],
  ["recover prepared", false, run => recoverExpiredRun(run, { now: run.leaseUntil! })],
  ["recover dispatched", true, run => recoverExpiredRun(run, { now: run.leaseUntil! })],
  ["block prepared", false, run => blockRun(run, { now: run.updatedAt + 1, reasonCode: "ACCESS_REVOKED" })],
  ["block dispatched", true, run => blockRun(run, { now: run.updatedAt + 1, reasonCode: "CAPACITY_EXCEEDED" })],
  ["pause prepared while leased", false, run => command(run, "pause")],
  ["pause dispatched after lease", true, run => command(run, "pause", run.leaseUntil!)],
  ["cancel prepared", false, run => command(run, "cancel")],
  ["cancel dispatched", true, run => command(run, "cancel")],
];

describe("attempt-scoped budget reconciliation through the actual execution core", () => {
  it.each(closures)("when %s commits should release only its still-reserved hold and replay safely", async (_name, dispatched, close) => {
    const f = await setup(dispatched);
    const closed = await f.change(close);
    expect(closed.attempts[0].finishedAt).not.toBeNull();
    expect((await f.budgets.get(201, f.key.invocationKey))!.state).toBe("reserved");
    expect(await f.reconcile(201, closed.id)).toEqual({ closedAttempts: 1, released: 1, retained: 0 });
    expect((await f.budgets.get(201, f.key.invocationKey))!.state).toBe("released");
    expect((await f.budgets.getRun(201, closed.id))!.held).toEqual(zeroBudget());
    expect((await f.budgets.getTenant(201, "period-1"))!.held).toEqual(zeroBudget());
    expect((await f.reconcile(201, closed.id)).released).toBe(0);
    expect(await f.executions.get(201, closed.id)).toEqual(closed);
  });

  it.each([false, true])("when core dispatched=%s and its lease is recovered should release the old key and admit the actual new attempt", async dispatched => {
    const f = await setup(dispatched);
    const old = f.run();
    const closed = await f.change(run => recoverExpiredRun(run, { now: run.leaseUntil! }));
    expect(closed.revision).toBe(old.revision + 1);
    expect(closed.fence).toBe(old.fence + 1);
    await f.change(run => claimRun(run, { workerId: "worker-2", now: run.updatedAt + 1,
      leaseMs: 1000, expectedVersion: run.revision }));
    const next = await f.change(run => prepareAttempt(run, { workerId: run.leaseOwner!, fence: run.fence,
      attemptId: "attempt-2", now: run.updatedAt + 1 }));
    expect(next.revision).toBe(old.revision + 3);
    expect(next.fence).toBe(old.fence + 2);
    expect(next.attempts[1].number).toBe(2);
    expect(next.attempts[1].invocationKey).not.toBe(f.key.invocationKey);
    await expect(f.reserve(next)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    // Reconciliation reads the newer attempt too, but touches only the closed old key.
    await f.reconcile(201, next.id);
    await f.reserve(next);
    await f.reconcile(201, next.id);
    expect((await f.budgets.get(201, f.key.invocationKey))!.state).toBe("released");
    expect((await f.budgets.get(201, next.attempts[1].invocationKey))!.state).toBe("reserved");
    expect((await f.budgets.getRun(201, next.id))!.held).toEqual(held);
    expect((await f.budgets.getTenant(201, "period-1"))!.held).toEqual(held);
  });

  it("when a process crashes after core commit and a release fails should retry from persisted closure without another core mutation", async () => {
    const f = await setup(true);
    const closed = await f.change(run => recoverExpiredRun(run, { now: run.leaseUntil! }));
    const unavailable = createAttemptBudgetReconciler(f.executions, {
      get: f.budgets.get, release: vi.fn(async () => { throw new BudgetError("STORE_UNAVAILABLE"); }),
    });
    await expect(unavailable(201, closed.id)).rejects.toMatchObject({ code: "STORE_UNAVAILABLE" });
    expect((await f.budgets.getRun(201, closed.id))!.held).toEqual(held);
    // A newly constructed reconciler discovers closure from the store, not the lost return value.
    await createAttemptBudgetReconciler(f.executions, f.budgets)(201, closed.id);
    expect(await f.executions.get(201, closed.id)).toEqual(closed);
    expect((await f.budgets.getRun(201, closed.id))!.held).toEqual(zeroBudget());
  });

  it.each(["dispatched", "unknown"] as const)("when the model hold is %s should retain it after authoritative cancellation", async state => {
    const f = await setup(true);
    await f.budgets.dispatch({ ...f.key, dispatchDigest: "d".repeat(64) });
    if (state === "unknown") await f.budgets.markUnknown(f.key);
    await f.change(run => command(run, "cancel"));
    const release = vi.spyOn(f.budgets, "release");
    expect(await f.reconcile(201, f.run().id)).toEqual({ closedAttempts: 1, released: 0, retained: 1 });
    expect(release).not.toHaveBeenCalled();
    expect((await f.budgets.get(201, f.key.invocationKey))!.state).toBe(state);
    expect((await f.budgets.getRun(201, f.run().id))!.held).toEqual(held);
  });

  it.each(["settled", "closed_unconfirmed"] as const)("when the model hold is %s should neither release it nor count it as retained", async state => {
    const f = await setup(true);
    await f.budgets.dispatch({ ...f.key, dispatchDigest: "d".repeat(64) });
    if (state === "settled")
      await f.budgets.settle({ ...f.key, actual: held, receiptDigest: "b".repeat(64) });
    else
      expect((await f.budgets.closeUnconfirmed({ ...f.key, now: 1000 + UNCONFIRMED_CLOSE_AFTER_MS })).closed).toBe(true);
    await f.change(run => command(run, "cancel"));
    const release = vi.spyOn(f.budgets, "release");
    // Only dispatched and unknown holds still hold budget; the alerts count those alone.
    expect(await f.reconcile(201, f.run().id)).toEqual({ closedAttempts: 1, released: 0, retained: 0 });
    expect(release).not.toHaveBeenCalled();
    expect((await f.budgets.get(201, f.key.invocationKey))!.state).toBe(state);
    expect((await f.budgets.getRun(201, f.run().id))!.held).toEqual(zeroBudget());
  });

  it("when the lease expires or pause waits on a dispatched core attempt should not infer closure from time or run state", async () => {
    const f = await setup(true);
    await f.change(run => command(run, "pause"));
    expect(f.run().state).toBe("pausing");
    expect(f.run().attempts[0].finishedAt).toBeNull();
    const release = vi.spyOn(f.budgets, "release");
    expect((await f.reconcile(201, f.run().id)).closedAttempts).toBe(0);
    expect(release).not.toHaveBeenCalled();
    expect((await f.budgets.getRun(201, f.run().id))!.held).toEqual(held);
  });

  it.each(["release", "dispatch"] as const)("when %s wins the reserved CAS should prevent the other operation from changing the hold", async winner => {
    const f = await setup(true);
    await f.change(run => command(run, "cancel"));
    const invoke = vi.fn();
    let reached!: () => void;
    let resume!: () => void;
    const entered = new Promise<void>(resolve => { reached = resolve; });
    const gate = new Promise<void>(resolve => { resume = resolve; });
    const reconcile = createAttemptBudgetReconciler(f.executions, {
      get: f.budgets.get,
      release: async key => { reached(); await gate; return f.budgets.release(key); },
    });
    const releasing = reconcile(201, f.run().id);
    await entered;
    if (winner === "dispatch") {
      expect((await f.budgets.dispatch({ ...f.key, dispatchDigest: "d".repeat(64) })).dispatchGranted).toBe(true);
      invoke();
    }
    resume();
    const result = await releasing;
    if (winner === "release") {
      expect(result.released).toBe(1);
      await expect(f.budgets.dispatch({ ...f.key, dispatchDigest: "d".repeat(64) }))
        .rejects.toMatchObject({ code: "INVALID_STATE" });
      expect(invoke).not.toHaveBeenCalled();
      expect((await f.budgets.getRun(201, f.run().id))!.held).toEqual(zeroBudget());
    } else {
      expect(result.retained).toBe(1);
      expect((await f.budgets.getRun(201, f.run().id))!.held).toEqual(held);
    }
  });

  it("when closure happens after rollover should release the original period and not the new account", async () => {
    const f = await setup(true);
    await f.budgets.provisionTenant({ organizationId: 201, periodId: "period-2", startsAt: 10000,
      endsAt: 20000, limits: held });
    await f.change(run => blockRun(run, { now: 10000, reasonCode: "DEADLINE_EXCEEDED" }));
    await f.reconcile(201, f.run().id);
    expect((await f.budgets.getTenant(201, "period-1"))!.held).toEqual(zeroBudget());
    expect((await f.budgets.getTenant(201, "period-2"))!.held).toEqual(zeroBudget());
  });

  it("when the authoritative run or matching hold is absent should never invent an admission or expose another tenant", async () => {
    const f = await setup();
    await expect(f.reconcile(202, f.run().id)).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
    await f.change(run => command(run, "cancel"));
    const absent = createAttemptBudgetReconciler(f.executions, { get: async () => null, release: vi.fn() });
    expect((await absent(201, f.run().id)).released).toBe(0);
    expect((await f.budgets.getRun(201, f.run().id))!.held).toEqual(held);
  });

  it("when a hold key points at another run should refuse rather than release it", async () => {
    const f = await setup();
    await f.change(run => command(run, "cancel"));
    const reservation = (await f.budgets.get(201, f.key.invocationKey))!;
    const release = vi.fn(f.budgets.release);
    const wrong = createAttemptBudgetReconciler(f.executions, { get: async () => ({ ...reservation, runId: "other-run" }), release });
    await expect(wrong(201, f.run().id)).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
    expect(release).not.toHaveBeenCalled();
  });

  it("when a future closure outcome or invalid aggregate is read should use finishedAt only and enforce the history bound", async () => {
    const f = await setup();
    const closed = await f.change(run => command(run, "cancel"));
    const read = vi.fn(async () => ({ ...closed, attempts: [{ ...closed.attempts[0], outcome: "future_closed" }] } as unknown as ExecutionRun));
    await createAttemptBudgetReconciler({ get: read }, f.budgets)(201, closed.id);
    expect((await f.budgets.getRun(201, closed.id))!.held).toEqual(zeroBudget());
    const release = vi.fn(f.budgets.release);
    const oversized = createAttemptBudgetReconciler({ get: async () => ({ ...closed, attempts: Array(10).fill(closed.attempts[0]) }) }, { get: f.budgets.get, release });
    await expect(oversized(201, closed.id)).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
    expect(release).not.toHaveBeenCalled();
  });
});

describe("bounded terminal-inclusive cleanup discovery contract", () => {
  it("when a terminal run will never invoke another model should discover its durable closure and replay the same page harmlessly", async () => {
    const f = await setup(true);
    const closed = await f.change(run => command(run, "cancel"));
    expect(await f.executions.listRecoverable(100000)).toEqual([]);
    const page = vi.fn(async () => ({ runIds: [closed.id], nextCursor: "page-2" }));
    const sweep = createAttemptBudgetSweep(f.executions, f.budgets, { page });
    expect(await sweep(201)).toEqual({ runs: 1, closedAttempts: 1, released: 1, retained: 0, nextCursor: "page-2" });
    expect(page).toHaveBeenCalledWith(201, null, 100);
    expect((await sweep(201)).released).toBe(0);
    expect((await f.budgets.getRun(201, closed.id))!.held).toEqual(zeroBudget());
  });
  it("when release fails should return no successful cursor checkpoint and permit retry of the original page", async () => {
    const f = await setup();
    const closed = await f.change(run => command(run, "cancel"));
    const page = vi.fn(async () => ({ runIds: [closed.id], nextCursor: "page-2" }));
    const fail = createAttemptBudgetSweep(f.executions, {
      get: f.budgets.get, release: async () => { throw new BudgetError("STORE_UNAVAILABLE"); },
    }, { page });
    await expect(fail(201, "page-1")).rejects.toMatchObject({ code: "STORE_UNAVAILABLE" });
    expect((await createAttemptBudgetSweep(f.executions, f.budgets, { page })(201, "page-1")).released).toBe(1);
    expect(page).toHaveBeenNthCalledWith(2, 201, "page-1", 100);
  });
  it.each([
    { runIds: Array.from({ length: 101 }, (_, n) => `run-${n}`), nextCursor: null },
    { runIds: ["same", "same"], nextCursor: null },
    { runIds: ["bad key"], nextCursor: null },
    { runIds: [], nextCursor: "x".repeat(1025) },
    { runIds: [], nextCursor: "page-1" },
  ])("when discovery violates bounds %j should refuse before any core or hold read", async value => {
    const get = vi.fn(async () => null);
    const budgets = createMemoryBudgetStore();
    const sweep = createAttemptBudgetSweep({ get }, budgets, { page: async () => value });
    await expect(sweep(201, "page-1")).rejects.toMatchObject({ code: "INVALID_BUDGET" });
    expect(get).not.toHaveBeenCalled();
  });
});
