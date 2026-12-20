import { randomUUID } from "node:crypto";
import { EXECUTION_VERSION, type ExecutionAccess, type ExecutionCommand, type ExecutionDetail, type ExecutionListItem, type ExecutionRun } from "../../shared/durableExecution";
import { loggableError } from "../dbErrors";
import { executionAccess, type ExecutionEnrollment } from "./access";
import { ExecutionSourceError, type ExecutionSource } from "./source";
import type { ExecutionStore } from "./store";
import { admitRun, applyCommand, blockRun, canonicalDigest, claimRun, completeAttempt, dispatchAttempt, EXECUTION_LIMITS, ExecutionError, failAttempt, prepareAttempt, recoverExpiredRun, type BlockReasonCode } from "./core";
import { executeActivity } from "./activities";

export class ExecutionServiceError extends Error {
  constructor(public readonly code: "DISABLED" | "FORBIDDEN" | "NOT_FOUND" | "SOURCE_CHANGED" | "UNAVAILABLE") { super(code); }
}
export interface ExecutionServiceDependencies {
  store: ExecutionStore;
  source: ExecutionSource;
  enrollment: () => ExecutionEnrollment;
  /** Whether a worker runs here to carry what people admit (workerRegistry.ts). */
  workerRunning: () => boolean;
  now?: () => number;
  id?: () => string;
}
/**
 * Records a person's change once it has committed, for the tenant's Audit Trail.
 * Called only when THIS call changed the run: never for a replayed request key,
 * so a retried click is not filed twice.
 */
export type ExecutionChangeRecorder = (run: ExecutionRun) => Promise<void>;
export interface ExecutionCommandRequest {
  runId: string; command: ExecutionCommand; requestKey: string; expectedRevision: number; expectedSnapshotDigest: string; reason?: string;
}
const staleWorkerCodes = new Set(["LEASE_CONFLICT", "REVISION_CONFLICT", "INVALID_STATE", "FENCE_MISMATCH", "LEASE_EXPIRED", "ATTEMPT_CONFLICT"]);
/**
 * How long refreshes of one run, at one revision, reuse the last check that its
 * job's results are unchanged. The page refreshes every 10 seconds, and each
 * check reads the job and up to 501 exception rows. The answer only informs the
 * page: resume and acknowledge check the job afresh before they act, and the
 * worker before every step, so none of them ever uses a kept answer.
 */
export const EVIDENCE_RECHECK_MS = 60_000;
export const EVIDENCE_CHECKS_KEPT = 1_000;
/** The source could not be read, which says nothing about whether it changed. */
class SourceUnreachable {
  constructor(readonly error: unknown) {}
}
/**
 * Only positive evidence ends a run. A job that stopped being an eligible
 * completed source, or a snapshot that no longer validates, is final. Anything
 * else (a dropped connection, a lock timeout, a changed credential) is a failure
 * to READ, so the run waits and tries again; its deadline still bounds the wait.
 * Blocking on one passing database error ended a review for good (#261).
 */
function finalSourceReason(error: unknown): BlockReasonCode | null {
  if (error instanceof ExecutionSourceError) return error.code === "SOURCE_UNAVAILABLE" ? null : "SOURCE_DRIFT";
  if (error instanceof ExecutionError) return "INVALID_SNAPSHOT";
  return null;
}
export class ExecutionService {
  private readonly now: () => number;
  private readonly id: () => string;
  private readonly evidenceChecks = new Map<string, { revision: number; checkedAt: number; current: boolean }>();
  constructor(private readonly deps: ExecutionServiceDependencies) {
    this.now = deps.now ?? Date.now;
    this.id = deps.id ?? randomUUID;
  }
  /**
   * What a person may do now. Off while no worker runs here: a review admitted
   * then would wait for good. The worker's own checks use `standing`, which never
   * depends on this, so a stopping worker cannot block runs as access revoked.
   */
  async access(actorId: number, organizationId: number): Promise<ExecutionAccess> {
    const enrollment = this.deps.enrollment();
    if (enrollment.enabled && !this.deps.workerRunning()) {
      return { enabled: false, canOperate: false, reason: "Durable investigations are not running: no worker has started.", workflowVersion: EXECUTION_VERSION };
    }
    return this.standing(actorId, organizationId, enrollment);
  }
  /** The actor's enrollment and role, as people and the worker's checks both see them. */
  private async standing(actorId: number, organizationId: number, enrollment = this.deps.enrollment()): Promise<ExecutionAccess> {
    if (!enrollment.enabled) return executionAccess(null, enrollment);
    const actor = await this.deps.source.actor(actorId);
    return executionAccess(actor, enrollment, organizationId);
  }
  private async authorize(actorId: number, organizationId: number, write = false) {
    const access = await this.access(actorId, organizationId);
    if (!access.enabled) throw new ExecutionServiceError("DISABLED");
    if (write && !access.canOperate) throw new ExecutionServiceError("FORBIDDEN");
    return access;
  }
  async list(actorId: number, organizationId: number, limit = 50): Promise<ExecutionListItem[]> {
    await this.authorize(actorId, organizationId);
    return (await this.deps.store.list(organizationId, Math.min(100, Math.max(1, limit)))).map(run => ({ id: run.id, jobId: run.snapshot.jobId, state: run.state, revision: run.revision, ownerUserId: run.ownerUserId, updatedAt: run.updatedAt, exceptionCount: run.snapshot.exceptionCount, snapshotDigest: run.snapshotDigest }));
  }
  private async load(organizationId: number, id: string) {
    const run = await this.deps.store.get(organizationId, id);
    if (!run) throw new ExecutionServiceError("NOT_FOUND");
    return run;
  }
  private async isCurrent(run: ExecutionRun): Promise<boolean> {
    const snapshot = await this.deps.source.snapshot(run.organizationId, run.snapshot.jobId);
    return canonicalDigest(snapshot) === run.snapshotDigest;
  }
  /** For the page only (EVIDENCE_RECHECK_MS). Queries never repair or write. */
  private async evidenceCurrent(run: ExecutionRun): Promise<boolean> {
    const key = `${run.organizationId}:${run.id}`;
    const now = this.now();
    const kept = this.evidenceChecks.get(key);
    if (kept && kept.revision === run.revision && now >= kept.checkedAt && now - kept.checkedAt < EVIDENCE_RECHECK_MS) return kept.current;
    let current: boolean;
    try { current = await this.isCurrent(run); }
    catch { return false; } // Not kept: the next refresh asks again.
    this.evidenceChecks.delete(key); // Re-inserted last, so the oldest check is the one dropped.
    this.evidenceChecks.set(key, { revision: run.revision, checkedAt: now, current });
    if (this.evidenceChecks.size > EVIDENCE_CHECKS_KEPT) {
      const oldest = this.evidenceChecks.keys().next();
      if (!oldest.done) this.evidenceChecks.delete(oldest.value);
    }
    return current;
  }
  async get(actorId: number, organizationId: number, id: string): Promise<ExecutionDetail> {
    const access = await this.authorize(actorId, organizationId);
    const run = await this.load(organizationId, id);
    return { run, highWaterMark: run.events.at(-1)?.sequence ?? 0, canOperate: access.canOperate, evidenceCurrent: await this.evidenceCurrent(run) };
  }
  async create(actorId: number, organizationId: number, jobId: number, requestKey: string, recordAdmission?: ExecutionChangeRecorder): Promise<ExecutionRun> {
    await this.authorize(actorId, organizationId, true);
    const snapshot = await this.deps.source.snapshot(organizationId, jobId);
    const now = this.now();
    const id = this.id();
    const run = admitRun({ id, organizationId, requestKey, snapshot, actorId, now, deadlineAt: now + 7 * 24 * 60 * 60 * 1000 });
    await this.authorize(actorId, organizationId, true);
    const stored = await this.deps.store.create(run);
    // A replayed key returns the run admitted earlier, under its own id.
    if (stored.id === id) await recordAdmission?.(stored);
    return stored;
  }
  async command(actorId: number, organizationId: number, input: ExecutionCommandRequest, recordChange?: ExecutionChangeRecorder): Promise<ExecutionRun> {
    await this.authorize(actorId, organizationId, true);
    const run = await this.load(organizationId, input.runId);
    // Exact receipt replay still requires current authorization, but does not re-execute or re-approve evidence.
    const replay = run.commandReceipts.some(receipt => receipt.key === input.requestKey);
    if (!replay && (input.command === "resume" || input.command === "acknowledge")) {
      if (!(await this.isCurrent(run))) throw new ExecutionServiceError("SOURCE_CHANGED");
    }
    await this.authorize(actorId, organizationId, true);
    // Decided inside the locked transaction: two identical requests racing both
    // pass the receipt check above, and only the one that lands changes the run.
    let applied = false;
    const result = await this.deps.store.transact(organizationId, input.runId, current => {
      const next = applyCommand(current, { ...input, actorId, now: this.now() });
      applied = next.revision !== current.revision;
      return next;
    });
    if (applied) await recordChange?.(result);
    return result;
  }
  /** A failed asynchronous read is authority only for the frontier that requested it. */
  private async settle(observed: ExecutionRun, change: (current: ExecutionRun, now: number) => ExecutionRun) {
    return this.deps.store.transact(observed.organizationId, observed.id, current => {
      const now = this.now();
      if (current.revision !== observed.revision || current.fence !== observed.fence
        || current.leaseOwner !== observed.leaseOwner || current.leaseUntil !== observed.leaseUntil) return current;
      if (observed.leaseOwner !== null && (current.leaseUntil === null || now >= current.leaseUntil)) return current;
      return change(current, now);
    });
  }
  private async block(observed: ExecutionRun, reasonCode: BlockReasonCode) {
    return this.settle(observed, (current, now) => blockRun(current, { now, reasonCode }));
  }
  /**
   * After the claim, a source that could not be read closes this attempt as a
   * retryable failure. The run goes back to the queue at once, and a step gets
   * the same bounded attempts as any other failure.
   */
  private async retryAttempt(observed: ExecutionRun, workerId: string, attemptId: string) {
    return this.settle(observed, (current, now) => failAttempt(current, { workerId, fence: observed.fence, now, attemptId, errorCode: "TRANSIENT_FAILURE", retryable: true }));
  }
  /**
   * No worker step fits in the run's history any more, so nothing can move it on.
   * Either its events are spent, or its attempts are: attempts a pause stopped
   * before dispatch take history without using a try (core.ts), so a run can
   * fill its attempts with tries still left. Ending it says why at once, instead
   * of failing every delivery until the deadline. Blocking uses the slots kept
   * for ending a run.
   */
  private async closeFullRun(organizationId: number, id: string) {
    return this.deps.store.transact(organizationId, id, current =>
      current.events.length < EXECUTION_LIMITS.events - EXECUTION_LIMITS.terminalEventReserve
        && current.attempts.length < EXECUTION_LIMITS.attempts
        ? current
        : blockRun(current, { now: this.now(), reasonCode: "CAPACITY_EXCEEDED" }));
  }
  private unreachable(run: ExecutionRun, checkpoint: "before_claim" | "before_dispatch" | "before_commit", error: unknown) {
    // Identifiers and the driver's code only: never the error's text (dbErrors.ts).
    console.warn("[execution] source unreachable; the run will retry", { organizationId: run.organizationId, runId: run.id, revision: run.revision, checkpoint, ...loggableError(error) });
  }
  private async prerequisite(run: ExecutionRun): Promise<BlockReasonCode | SourceUnreachable | null> {
    if (run.workflowVersion !== EXECUTION_VERSION) return "VERSION_MISMATCH";
    if (this.now() >= run.deadlineAt) return "DEADLINE_EXCEEDED";
    try {
      if (!(await this.standing(run.ownerUserId, run.organizationId)).canOperate) return "ACCESS_REVOKED";
      if (!(await this.isCurrent(run))) return "SNAPSHOT_CHANGED";
      return null;
    } catch (error) {
      return finalSourceReason(error) ?? new SourceUnreachable(error);
    }
  }
  /** One bounded pure activity. Queue delivery is not the execution authority. */
  async processOne(organizationId: number, id: string, workerId: string): Promise<ExecutionRun> {
    let run = await this.load(organizationId, id);
    if (["completed", "cancelled", "blocked", "failed", "paused", "needs_review"].includes(run.state)) return run;
    try {
      if (run.leaseOwner !== null) {
        if (run.leaseUntil !== null && this.now() < run.leaseUntil) return run;
        run = await this.deps.store.transact(organizationId, id, current => recoverExpiredRun(current, { now: this.now() }));
        if (run.state !== "queued") return run;
      }
      const reason = await this.prerequisite(run);
      if (reason instanceof SourceUnreachable) {
        this.unreachable(run, "before_claim", reason.error);
        // Nothing is held yet. If the run moved on meanwhile, that newer frontier
        // stands. Otherwise fail this delivery: a queued run's recovery job keeps
        // one name per revision, so a delivery that returned normally would leave
        // nothing to try again. A failed one is re-armed on the next tick.
        const latest = await this.load(organizationId, id);
        if (latest.revision !== run.revision) return latest;
        throw new ExecutionServiceError("UNAVAILABLE");
      }
      if (reason) return this.block(run, reason);
      const expectedRevision = run.revision;
      run = await this.deps.store.transact(organizationId, id, current => claimRun(current, { workerId, now: this.now(), leaseMs: 30_000, expectedVersion: expectedRevision }));
      const fence = run.fence;
      const attemptId = this.id();
      run = await this.deps.store.transact(organizationId, id, current => prepareAttempt(current, { workerId, fence, now: this.now(), attemptId }));
      const beforeDispatch = await this.prerequisite(run);
      if (beforeDispatch instanceof SourceUnreachable) {
        this.unreachable(run, "before_dispatch", beforeDispatch.error);
        return await this.retryAttempt(run, workerId, attemptId);
      }
      if (beforeDispatch) return this.block(run, beforeDispatch);
      run = await this.deps.store.transact(organizationId, id, current => dispatchAttempt(current, { workerId, fence, now: this.now(), attemptId }));
      const attempt = run.attempts.find(item => item.id === attemptId)!;
      let output;
      try { output = executeActivity(run.snapshot, attempt.stepKey); }
      catch {
        return await this.deps.store.transact(organizationId, id, current => failAttempt(current, { workerId, fence, now: this.now(), attemptId, errorCode: "INVALID_INPUT", retryable: false }));
      }
      const beforeCommit = await this.prerequisite(run);
      if (beforeCommit instanceof SourceUnreachable) {
        this.unreachable(run, "before_commit", beforeCommit.error);
        return await this.retryAttempt(run, workerId, attemptId);
      }
      if (beforeCommit) return this.block(run, beforeCommit);
      return await this.deps.store.transact(organizationId, id, current => completeAttempt(current, { workerId, fence, now: this.now(), attemptId, output }));
    } catch (error) {
      if (error instanceof ExecutionError && staleWorkerCodes.has(error.code)) return this.load(organizationId, id);
      if (error instanceof ExecutionError && error.code === "CAPACITY_EXCEEDED") return this.closeFullRun(organizationId, id);
      throw error;
    }
  }
}
