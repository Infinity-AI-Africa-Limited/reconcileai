import { randomUUID } from "node:crypto";
import { EXECUTION_VERSION, type ExecutionAccess, type ExecutionCommand, type ExecutionDetail, type ExecutionListItem, type ExecutionRun } from "../../shared/durableExecution";
import { executionAccess, type ExecutionEnrollment } from "./access";
import type { ExecutionSource } from "./source";
import type { ExecutionStore } from "./store";
import { admitRun, applyCommand, blockRun, canonicalDigest, claimRun, completeAttempt, dispatchAttempt, ExecutionError, failAttempt, prepareAttempt, recoverExpiredRun, type BlockReasonCode } from "./core";
import { executeActivity } from "./activities";

export class ExecutionServiceError extends Error {
  constructor(public readonly code: "DISABLED" | "FORBIDDEN" | "NOT_FOUND" | "SOURCE_CHANGED" | "UNAVAILABLE") { super(code); }
}
export interface ExecutionServiceDependencies {
  store: ExecutionStore;
  source: ExecutionSource;
  enrollment: () => ExecutionEnrollment;
  now?: () => number;
  id?: () => string;
}
export interface ExecutionCommandRequest {
  runId: string; command: ExecutionCommand; requestKey: string; expectedRevision: number; expectedSnapshotDigest: string; reason?: string;
}
const staleWorkerCodes = new Set(["LEASE_CONFLICT", "REVISION_CONFLICT", "INVALID_STATE", "FENCE_MISMATCH", "LEASE_EXPIRED", "ATTEMPT_CONFLICT"]);
export class ExecutionService {
  private readonly now: () => number;
  private readonly id: () => string;
  constructor(private readonly deps: ExecutionServiceDependencies) {
    this.now = deps.now ?? Date.now;
    this.id = deps.id ?? randomUUID;
  }
  async access(actorId: number, organizationId: number): Promise<ExecutionAccess> {
    const enrollment = this.deps.enrollment();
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
  async get(actorId: number, organizationId: number, id: string): Promise<ExecutionDetail> {
    const access = await this.authorize(actorId, organizationId);
    const run = await this.load(organizationId, id);
    let evidenceCurrent = false;
    try { evidenceCurrent = await this.isCurrent(run); } catch { /* Queries never repair or write. */ }
    return { run, highWaterMark: run.events.at(-1)?.sequence ?? 0, canOperate: access.canOperate, evidenceCurrent };
  }
  async create(actorId: number, organizationId: number, jobId: number, requestKey: string): Promise<ExecutionRun> {
    await this.authorize(actorId, organizationId, true);
    const snapshot = await this.deps.source.snapshot(organizationId, jobId);
    const now = this.now();
    const run = admitRun({ id: this.id(), organizationId, requestKey, snapshot, actorId, now, deadlineAt: now + 7 * 24 * 60 * 60 * 1000 });
    await this.authorize(actorId, organizationId, true);
    return this.deps.store.create(run);
  }
  async command(actorId: number, organizationId: number, input: ExecutionCommandRequest): Promise<ExecutionRun> {
    await this.authorize(actorId, organizationId, true);
    const run = await this.load(organizationId, input.runId);
    // Exact receipt replay still requires current authorization, but does not re-execute or re-approve evidence.
    const replay = run.commandReceipts.some(receipt => receipt.key === input.requestKey);
    if (!replay && (input.command === "resume" || input.command === "acknowledge")) {
      if (!(await this.isCurrent(run))) throw new ExecutionServiceError("SOURCE_CHANGED");
    }
    await this.authorize(actorId, organizationId, true);
    return this.deps.store.transact(organizationId, input.runId, current => applyCommand(current, { ...input, actorId, now: this.now() }));
  }
  private async block(observed: ExecutionRun, reasonCode: BlockReasonCode) {
    return this.deps.store.transact(observed.organizationId, observed.id, current => {
      const now = this.now();
      // A failed asynchronous read is authority only for the frontier that requested it.
      if (current.revision !== observed.revision || current.fence !== observed.fence
        || current.leaseOwner !== observed.leaseOwner || current.leaseUntil !== observed.leaseUntil) return current;
      if (observed.leaseOwner !== null && (current.leaseUntil === null || now >= current.leaseUntil)) return current;
      return blockRun(current, { now, reasonCode });
    });
  }
  private async prerequisite(run: ExecutionRun): Promise<BlockReasonCode | null> {
    if (run.workflowVersion !== EXECUTION_VERSION) return "VERSION_MISMATCH";
    if (this.now() >= run.deadlineAt) return "DEADLINE_EXCEEDED";
    try {
      if (!(await this.access(run.ownerUserId, run.organizationId)).canOperate) return "ACCESS_REVOKED";
      if (!(await this.isCurrent(run))) return "SNAPSHOT_CHANGED";
      return null;
    } catch { return "SOURCE_UNAVAILABLE"; }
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
      if (reason) return this.block(run, reason);
      const expectedRevision = run.revision;
      run = await this.deps.store.transact(organizationId, id, current => claimRun(current, { workerId, now: this.now(), leaseMs: 30_000, expectedVersion: expectedRevision }));
      const fence = run.fence;
      const attemptId = this.id();
      run = await this.deps.store.transact(organizationId, id, current => prepareAttempt(current, { workerId, fence, now: this.now(), attemptId }));
      const beforeDispatch = await this.prerequisite(run);
      if (beforeDispatch) return this.block(run, beforeDispatch);
      run = await this.deps.store.transact(organizationId, id, current => dispatchAttempt(current, { workerId, fence, now: this.now(), attemptId }));
      const attempt = run.attempts.find(item => item.id === attemptId)!;
      let output;
      try { output = executeActivity(run.snapshot, attempt.stepKey); }
      catch {
        return await this.deps.store.transact(organizationId, id, current => failAttempt(current, { workerId, fence, now: this.now(), attemptId, errorCode: "INVALID_INPUT", retryable: false }));
      }
      const beforeCommit = await this.prerequisite(run);
      if (beforeCommit) return this.block(run, beforeCommit);
      return await this.deps.store.transact(organizationId, id, current => completeAttempt(current, { workerId, fence, now: this.now(), attemptId, output }));
    } catch (error) {
      if (error instanceof ExecutionError && staleWorkerCodes.has(error.code)) return this.load(organizationId, id);
      throw error;
    }
  }
}
