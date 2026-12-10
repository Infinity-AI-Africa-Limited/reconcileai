import {
  EXECUTION_VERSION, EXECUTION_STEP_KEYS,
  type CompletedJobSnapshot, type ExecutionAttempt, type ExecutionCommand,
  type ExecutionReviewPack, type ExecutionRun, type ExecutionStepKey,
} from "../../shared/durableExecution";
import { canonicalDigest, executeActivity, ExecutionError, validateSnapshot } from "./activities";
export { canonicalDigest, ExecutionError } from "./activities";
export type { ExecutionErrorCode } from "./activities";

interface OutputBase { schemaVersion: 1; snapshotDigest: string; financialAuthority: "none" }
export type ActivityOutput =
  | (OutputBase & { stepKey: "verify_snapshot"; jobId: number; sourceRevision: string; engineVersion: string })
  | (OutputBase & { stepKey: "record_results"; currency: string; reportedCounts: { source: number; target: number; matched: number; exceptions: number } })
  | (OutputBase & { stepKey: "prepare_review_pack"; reviewPack: ExecutionReviewPack });
export interface AdmitRunInput {
  id: string; organizationId: number; requestKey: string; snapshot: CompletedJobSnapshot;
  actorId: number; now: number; deadlineAt: number;
}
export interface ClaimRunInput { workerId: string; now: number; leaseMs: number; expectedVersion: number }
export interface WorkerInput { workerId: string; fence: number; now: number }
export interface AttemptInput extends WorkerInput { attemptId: string }
export interface CompleteAttemptInput extends AttemptInput { output: ActivityOutput }
export type ActivityFailureCode = "ACTIVITY_FAILED" | "ACTIVITY_TIMEOUT" | "TRANSIENT_FAILURE" | "INVALID_INPUT" | "INVALID_SNAPSHOT" | "INVALID_OUTPUT" | "INTEGRITY_ERROR";
export interface FailAttemptInput extends AttemptInput { errorCode: ActivityFailureCode; retryable?: boolean }
export type BlockReasonCode = "SOURCE_DRIFT" | "SNAPSHOT_CHANGED" | "ACCESS_REVOKED" | "DEADLINE_EXCEEDED" | "SOURCE_UNAVAILABLE" | "VERSION_MISMATCH" | "INVALID_SNAPSHOT" | "CAPACITY_EXCEEDED";
export interface BlockRunInput { now: number; reasonCode: BlockReasonCode }
export interface CommandInput {
  command: ExecutionCommand; requestKey: string; actorId: number; expectedRevision: number;
  expectedSnapshotDigest: string; now: number; reason?: string;
}
/**
 * `events` and `commands` are hard caps on a run's history. The last few slots
 * of each are kept for the transitions that END a run (cancel, acknowledge,
 * block, fail), so a run can always be closed however much history it has.
 * Without the reserve, a run that used its 64 receipts on pause and resume could
 * never be cancelled or acknowledged again, and stayed open for good.
 *
 * `attemptsPerStep` limits a step's TRIES; `attempts` caps the run's attempt
 * history. Attempts a pause stopped before dispatch are not tries but do take
 * history, so a run whose history is full can have a step that still has tries
 * left. `prepareAttempt` then refuses with CAPACITY_EXCEEDED. Trying again
 * cannot help, so whatever runs the worker must end the run for that reason.
 */
export const EXECUTION_LIMITS = Object.freeze({
  events: 128, commands: 64, attempts: 9, attemptsPerStep: 3, evidence: 4, leaseMs: 30000,
  terminalEventReserve: 4, terminalCommandReserve: 2,
});
const endedStates: ReadonlySet<ExecutionRun["state"]> = new Set(["completed", "cancelled", "blocked", "failed"]);
const validId = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9._:@/\-]{1,160}$/.test(value);
const validTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const positive = (value: unknown): value is number => validTime(value) && value > 0;
function fail(code: ConstructorParameters<typeof ExecutionError>[0]): never { throw new ExecutionError(code); }
const activeAttempt = (run: ExecutionRun) => run.attempts.find(a => a.finishedAt === null && (a.outcome === "prepared" || a.outcome === "dispatched"));
const allCompleted = (run: ExecutionRun) => run.steps.every(s => s.status === "completed");
/**
 * Recorded on an attempt a person's pause stopped before it was dispatched,
 * while its worker still held the lease. Nothing ran and nothing failed, so it
 * is not one of the step's tries. It still has its own number: every attempt
 * stays unique, and the run's history cap (`EXECUTION_LIMITS.attempts`) still
 * bounds how many there can be.
 */
export const PAUSED_BEFORE_DISPATCH = "PAUSED_BEFORE_DISPATCH";
const stoppedByPause = (a: ExecutionAttempt) => a.outcome === "failed" && a.errorCode === PAUSED_BEFORE_DISPATCH;
/** Every attempt the step has had: numbers each new attempt, so none is reused. */
const attemptsMade = (run: ExecutionRun, key: ExecutionStepKey) => run.attempts.filter(a => a.stepKey === key).length;
/** The step's tries, against `attemptsPerStep`: attempts a pause stopped before dispatch are not tries. */
const triesUsed = (run: ExecutionRun, key: ExecutionStepKey) => run.attempts.filter(a => a.stepKey === key && !stoppedByPause(a)).length;

function assertRun(run: ExecutionRun): void {
  if (run.workflowVersion !== EXECUTION_VERSION) fail("VERSION_MISMATCH");
  if (!positive(run.revision) || !validTime(run.fence)
    || run.events.length > EXECUTION_LIMITS.events || run.commandReceipts.length > EXECUTION_LIMITS.commands
    || run.attempts.length > EXECUTION_LIMITS.attempts || run.evidence.length > EXECUTION_LIMITS.evidence) fail("INTEGRITY_ERROR");
  const snapshot = validateSnapshot(run.snapshot);
  if (snapshot.organizationId !== run.organizationId || canonicalDigest(snapshot) !== run.snapshotDigest
    || run.steps.length !== EXECUTION_STEP_KEYS.length
    || run.steps.some((s, i) => s.key !== EXECUTION_STEP_KEYS[i] || s.inputDigest !== run.snapshotDigest)
    || run.events.some((e, i) => e.sequence !== i + 1)) fail("INTEGRITY_ERROR");
}
function assertNow(run: ExecutionRun, now: number): void {
  if (!validTime(now) || now < run.updatedAt) fail("INVALID_INPUT");
}
function assertDeadline(run: ExecutionRun, now: number): void {
  if (now >= run.deadlineAt) fail("DEADLINE_EXCEEDED");
}
function copy(run: ExecutionRun): ExecutionRun { return structuredClone(run); }
function release(run: ExecutionRun): void { run.leaseOwner = null; run.leaseUntil = null; }
function event(run: ExecutionRun, type: string, now: number, actorId: number | null, summary: string): ExecutionRun {
  // Callers set the new state first, so this knows whether the transition ends the run.
  const limit = endedStates.has(run.state) ? EXECUTION_LIMITS.events : EXECUTION_LIMITS.events - EXECUTION_LIMITS.terminalEventReserve;
  if (run.events.length >= limit || run.revision >= Number.MAX_SAFE_INTEGER) fail("CAPACITY_EXCEEDED");
  run.revision++;
  run.updatedAt = now;
  const sequence = run.events.length + 1;
  run.events.push({ id: `${run.id}:event:${sequence}`, sequence, type, at: now, actorId, summary });
  return run;
}
function assertWorker(run: ExecutionRun, input: WorkerInput): void {
  assertRun(run);
  assertNow(run, input.now);
  assertDeadline(run, input.now);
  if (!validId(input.workerId) || !validTime(input.fence)) fail("INVALID_INPUT");
  if (run.fence !== input.fence) fail("FENCE_MISMATCH");
  if (run.leaseOwner !== input.workerId) fail("LEASE_CONFLICT");
  if (run.leaseUntil === null || input.now >= run.leaseUntil) fail("LEASE_EXPIRED");
}
function findAttempt(run: ExecutionRun, input: AttemptInput, outcomes: ExecutionAttempt["outcome"][]): ExecutionAttempt {
  if (!validId(input.attemptId)) fail("INVALID_INPUT");
  const attempt = run.attempts.find(a => a.id === input.attemptId);
  if (!attempt || attempt.fence !== input.fence || attempt.finishedAt !== null || !outcomes.includes(attempt.outcome)) fail("ATTEMPT_CONFLICT");
  return attempt;
}

export function admitRun(input: AdmitRunInput): ExecutionRun {
  if (!validId(input.id) || !validId(input.requestKey) || !positive(input.organizationId) || !positive(input.actorId)
    || !validTime(input.now) || !validTime(input.deadlineAt) || input.deadlineAt <= input.now) fail("INVALID_INPUT");
  const snapshot = validateSnapshot(input.snapshot);
  if (snapshot.organizationId !== input.organizationId) fail("INVALID_SNAPSHOT");
  const snapshotDigest = canonicalDigest(snapshot);
  // Generated IDs/times are not admission identity. The repository enforces tenant/key uniqueness.
  const requestDigest = canonicalDigest({ workflowVersion: EXECUTION_VERSION, organizationId: input.organizationId, snapshotDigest, actorId: input.actorId });
  return {
    id: input.id, organizationId: input.organizationId, requestKey: input.requestKey, requestDigest,
    workflowVersion: EXECUTION_VERSION, snapshot, snapshotDigest, state: "queued", revision: 1,
    ownerUserId: input.actorId, createdAt: input.now, updatedAt: input.now, deadlineAt: input.deadlineAt,
    leaseOwner: null, leaseUntil: null, fence: 0,
    steps: EXECUTION_STEP_KEYS.map(key => ({ key, status: "pending", inputDigest: snapshotDigest, outputDigest: null, completedAt: null })),
    attempts: [], evidence: [{ id: `${input.id}:input`, kind: "input_snapshot", digest: snapshotDigest, stepKey: null, createdAt: input.now, summary: "Pinned completed-job snapshot; no source mutation or financial decision." }],
    events: [{ id: `${input.id}:event:1`, sequence: 1, type: "admitted", at: input.now, actorId: input.actorId, summary: "Completed-job review admitted." }],
    commandReceipts: [], reviewPack: null, blockedReason: null, acknowledgedBy: null, acknowledgedAt: null,
  };
}

export function claimRun(run: ExecutionRun, input: ClaimRunInput): ExecutionRun {
  assertRun(run);
  assertNow(run, input.now);
  if (!positive(input.expectedVersion) || input.expectedVersion !== run.revision) fail("REVISION_CONFLICT");
  assertDeadline(run, input.now);
  if (!validId(input.workerId) || !positive(input.leaseMs) || input.leaseMs > EXECUTION_LIMITS.leaseMs) fail("INVALID_INPUT");
  if (run.leaseOwner !== null) fail("LEASE_CONFLICT"); // Expired owners require explicit recovery/accounting first.
  if (run.state !== "queued" || activeAttempt(run) || !run.steps.some(s => s.status === "pending")) fail("INVALID_STATE");
  if (run.fence >= Number.MAX_SAFE_INTEGER) fail("CAPACITY_EXCEEDED");
  const next = copy(run);
  next.state = "running";
  next.leaseOwner = input.workerId;
  next.leaseUntil = Math.min(input.now + input.leaseMs, run.deadlineAt);
  next.fence++;
  return event(next, "claimed", input.now, null, "Worker lease acquired.");
}

export function prepareAttempt(run: ExecutionRun, input: AttemptInput): ExecutionRun {
  assertWorker(run, input);
  if (run.state !== "running" || activeAttempt(run)) fail("INVALID_STATE");
  if (!validId(input.attemptId) || run.attempts.some(a => a.id === input.attemptId)) fail("ATTEMPT_CONFLICT");
  const step = run.steps.find(s => s.status !== "completed");
  if (!step || step.status !== "pending") fail("INVALID_STATE");
  if (triesUsed(run, step.key) >= EXECUTION_LIMITS.attemptsPerStep) fail("RETRY_EXHAUSTED");
  if (run.attempts.length >= EXECUTION_LIMITS.attempts) fail("CAPACITY_EXCEEDED");
  const next = copy(run);
  next.steps.find(s => s.key === step.key)!.status = "running";
  const number = attemptsMade(run, step.key) + 1;
  next.attempts.push({ id: input.attemptId, stepKey: step.key, number,
    fence: run.fence, invocationKey: canonicalDigest({ runId: run.id, workflowVersion: run.workflowVersion, snapshotDigest: run.snapshotDigest, stepKey: step.key, attemptNumber: number }),
    outcome: "prepared", startedAt: input.now, finishedAt: null, errorCode: null });
  return event(next, "attempt_prepared", input.now, null, `Prepared ${step.key}.`);
}

export function dispatchAttempt(run: ExecutionRun, input: AttemptInput): ExecutionRun {
  assertWorker(run, input);
  if (run.state !== "running") fail("INVALID_STATE");
  findAttempt(run, input, ["prepared"]);
  const next = copy(run);
  next.attempts.find(a => a.id === input.attemptId)!.outcome = "dispatched";
  return event(next, "attempt_dispatched", input.now, null, "Registered deterministic activity dispatched.");
}

export function completeAttempt(run: ExecutionRun, input: CompleteAttemptInput): ExecutionRun {
  assertWorker(run, input);
  if (run.state !== "running" && run.state !== "pausing") fail("INVALID_STATE");
  const attempt = findAttempt(run, input, ["dispatched"]);
  let outputDigest: string;
  try {
    outputDigest = canonicalDigest(input.output);
    if (outputDigest !== canonicalDigest(executeActivity(run.snapshot, attempt.stepKey))) fail("INVALID_OUTPUT");
  } catch { fail("INVALID_OUTPUT"); }
  if (run.evidence.length >= EXECUTION_LIMITS.evidence) fail("CAPACITY_EXCEEDED");
  const next = copy(run);
  const saved = next.attempts.find(a => a.id === input.attemptId)!;
  saved.outcome = "succeeded";
  saved.finishedAt = input.now;
  const step = next.steps.find(s => s.key === attempt.stepKey)!;
  step.status = "completed"; step.outputDigest = outputDigest; step.completedAt = input.now;
  next.evidence.push({ id: `${run.id}:checkpoint:${attempt.stepKey}`, kind: attempt.stepKey === "prepare_review_pack" ? "review_pack" : "checkpoint",
    digest: canonicalDigest({ workflowVersion: run.workflowVersion, stepKey: attempt.stepKey, inputDigest: run.snapshotDigest, outputDigest }),
    stepKey: attempt.stepKey, createdAt: input.now, summary: `Committed deterministic ${attempt.stepKey}; financial authority: none.` });
  if (input.output.stepKey === "prepare_review_pack") next.reviewPack = structuredClone(input.output.reviewPack);
  next.state = run.state === "pausing" ? "paused" : allCompleted(next) ? "needs_review" : "queued";
  release(next);
  return event(next, "checkpoint_committed", input.now, null, "Deterministic checkpoint committed; no financial decision.");
}

export function failAttempt(run: ExecutionRun, input: FailAttemptInput): ExecutionRun {
  assertWorker(run, input);
  if (run.state !== "running" && run.state !== "pausing") fail("INVALID_STATE");
  const attempt = findAttempt(run, input, ["prepared", "dispatched"]);
  const retryCodes: ActivityFailureCode[] = ["ACTIVITY_FAILED", "ACTIVITY_TIMEOUT", "TRANSIENT_FAILURE"];
  const safeCodes: ActivityFailureCode[] = [...retryCodes, "INVALID_INPUT", "INVALID_SNAPSHOT", "INVALID_OUTPUT", "INTEGRITY_ERROR"];
  if (!safeCodes.includes(input.errorCode) || (input.retryable !== undefined && typeof input.retryable !== "boolean")) fail("INVALID_INPUT");
  const retry = input.retryable !== false && retryCodes.includes(input.errorCode) && triesUsed(run, attempt.stepKey) < EXECUTION_LIMITS.attemptsPerStep;
  const next = copy(run);
  const saved = next.attempts.find(a => a.id === input.attemptId)!;
  saved.outcome = "failed"; saved.finishedAt = input.now; saved.errorCode = input.errorCode;
  next.steps.find(s => s.key === attempt.stepKey)!.status = retry ? "pending" : "failed";
  next.state = !retry ? "failed" : run.state === "pausing" ? "paused" : "queued";
  next.blockedReason = retry ? null : input.errorCode;
  release(next);
  return event(next, retry ? "attempt_retry_queued" : "attempt_failed", input.now, null, retry ? "Activity failed safely; bounded retry queued." : "Activity failed; no further automatic retry.");
}

/** Only this workflow's pure registry permits replay after an uncertain dispatch. */
export function recoverExpiredRun(run: ExecutionRun, input: { now: number }): ExecutionRun {
  assertRun(run);
  assertNow(run, input.now);
  if (run.leaseOwner === null || run.leaseUntil === null) return copy(run);
  if (input.now < run.leaseUntil) fail("LEASE_CONFLICT");
  if (run.state !== "running" && run.state !== "pausing") fail("INVALID_STATE");
  if (run.fence >= Number.MAX_SAFE_INTEGER) fail("CAPACITY_EXCEEDED");
  const next = copy(run);
  const attempt = activeAttempt(next);
  let exhausted = false;
  if (attempt) {
    const dispatched = attempt.outcome === "dispatched";
    attempt.outcome = dispatched ? "unknown" : "failed";
    attempt.errorCode = dispatched ? "UNKNOWN_LOCAL_DISPATCH" : "NOT_DISPATCHED";
    attempt.finishedAt = input.now;
    exhausted = triesUsed(next, attempt.stepKey) >= EXECUTION_LIMITS.attemptsPerStep;
    next.steps.find(s => s.key === attempt.stepKey)!.status = exhausted ? "failed" : "pending";
  }
  const expired = input.now >= run.deadlineAt;
  next.state = expired ? "blocked" : exhausted ? "failed" : run.state === "pausing" ? "paused" : "queued";
  next.blockedReason = expired ? "DEADLINE_EXCEEDED" : exhausted ? "RETRY_EXHAUSTED" : null;
  next.fence++;
  release(next);
  return event(next, "lease_recovered", input.now, null, "Expired lease fenced; local deterministic replay only, within retry limit.");
}

/** Service supplies only a safe prerequisite code after independently checking source/access. */
export function blockRun(run: ExecutionRun, input: BlockRunInput): ExecutionRun {
  assertRun(run);
  assertNow(run, input.now);
  if (!["SOURCE_DRIFT", "SNAPSHOT_CHANGED", "ACCESS_REVOKED", "DEADLINE_EXCEEDED", "SOURCE_UNAVAILABLE", "VERSION_MISMATCH", "INVALID_SNAPSHOT", "CAPACITY_EXCEEDED"].includes(input.reasonCode)) fail("INVALID_INPUT");
  if (endedStates.has(run.state)) return copy(run);
  if (run.fence >= Number.MAX_SAFE_INTEGER) fail("CAPACITY_EXCEEDED");
  const next = copy(run);
  const active = activeAttempt(next);
  if (active) {
    active.outcome = active.outcome === "dispatched" ? "unknown" : "failed";
    active.errorCode = input.reasonCode;
    active.finishedAt = input.now;
    next.steps.find(s => s.key === active.stepKey)!.status = active.outcome === "unknown" ? "unknown" : "pending";
  }
  next.state = "blocked";
  next.blockedReason = input.reasonCode;
  next.fence++;
  release(next);
  return event(next, "run_blocked", input.now, null, `Execution blocked: ${input.reasonCode}. Original evidence preserved.`);
}

export function applyCommand(run: ExecutionRun, input: CommandInput): ExecutionRun {
  assertRun(run);
  if (!["pause", "resume", "cancel", "acknowledge"].includes(input.command) || !validId(input.requestKey)
    || !positive(input.actorId) || !positive(input.expectedRevision)
    || typeof input.expectedSnapshotDigest !== "string" || !/^[a-f0-9]{64}$/.test(input.expectedSnapshotDigest)
    || (input.reason !== undefined && (typeof input.reason !== "string" || input.reason.length > 240 || /[\u0000-\u001f]/.test(input.reason)))) fail("INVALID_INPUT");
  const digest = canonicalDigest({ command: input.command, actorId: input.actorId, expectedRevision: input.expectedRevision, expectedSnapshotDigest: input.expectedSnapshotDigest, reason: input.reason ?? null });
  const receipt = run.commandReceipts.find(r => r.key === input.requestKey);
  if (receipt) {
    if (receipt.digest !== digest) fail("REQUEST_CONFLICT");
    return copy(run); // Replay before stale-revision/deadline checks; never dispatch again.
  }
  assertNow(run, input.now);
  if (input.expectedRevision !== run.revision) fail("REVISION_CONFLICT");
  if (input.expectedSnapshotDigest !== run.snapshotDigest) fail("SNAPSHOT_CHANGED");
  // Pause and resume stop short of the cap; cancel and acknowledge may use the reserve.
  const ends = input.command === "cancel" || input.command === "acknowledge";
  if (run.commandReceipts.length >= EXECUTION_LIMITS.commands - (ends ? 0 : EXECUTION_LIMITS.terminalCommandReserve)) fail("CAPACITY_EXCEEDED");
  if (run.state === "completed" || run.state === "cancelled") fail("INVALID_STATE");
  const next = copy(run);
  switch (input.command) {
    case "pause": {
      if (!["queued", "running", "needs_review"].includes(run.state)) fail("INVALID_STATE");
      const active = activeAttempt(next);
      const leaseHeld = run.leaseUntil !== null && input.now < run.leaseUntil && input.now < run.deadlineAt;
      if (active?.outcome === "dispatched" && leaseHeld) {
        next.state = "pausing"; // No new dispatch; only the existing result may reach its safe checkpoint.
      } else {
        if (active) {
          // With the lease held, the worker could have carried on: the pause stopped
          // this attempt, so it is not a try. Once the lease has run out the worker
          // had already lost it, and the attempt counts exactly as recovery counts it.
          const byPause = active.outcome === "prepared" && leaseHeld;
          active.outcome = active.outcome === "dispatched" ? "unknown" : "failed";
          active.errorCode = byPause ? PAUSED_BEFORE_DISPATCH : active.outcome === "unknown" ? "UNKNOWN_LOCAL_DISPATCH" : "NOT_DISPATCHED";
          active.finishedAt = input.now;
          next.steps.find(s => s.key === active.stepKey)!.status = "pending";
        }
        next.state = "paused";
        if (next.fence >= Number.MAX_SAFE_INTEGER) fail("CAPACITY_EXCEEDED");
        next.fence++;
        release(next);
      }
      break;
    }
    case "resume":
      assertDeadline(run, input.now);
      if (run.state !== "paused" || activeAttempt(run)) fail("INVALID_STATE");
      if (next.steps.some(s => s.status !== "completed" && triesUsed(next, s.key) >= EXECUTION_LIMITS.attemptsPerStep)) fail("RETRY_EXHAUSTED");
      next.state = allCompleted(next) ? "needs_review" : "queued";
      break;
    case "cancel": {
      const active = activeAttempt(next);
      if (active) {
        active.outcome = active.outcome === "dispatched" ? "unknown" : "failed";
        active.finishedAt = input.now;
        active.errorCode = "CANCELLED";
        next.steps.find(s => s.key === active.stepKey)!.status = "failed";
      }
      next.state = "cancelled";
      if (next.fence >= Number.MAX_SAFE_INTEGER) fail("CAPACITY_EXCEEDED");
      next.fence++;
      release(next);
      break;
    }
    case "acknowledge":
      assertDeadline(run, input.now);
      if (run.state !== "needs_review" || !run.reviewPack || !allCompleted(run)) fail("INVALID_STATE");
      next.state = "completed";
      next.acknowledgedBy = input.actorId;
      next.acknowledgedAt = input.now;
      break;
  }
  event(next, `command_${input.command}`, input.now, input.actorId, input.command === "acknowledge" ? "Review pack receipt acknowledged only; no exception approval or closure." : `Run ${input.command} recorded.`);
  next.commandReceipts.push({ key: input.requestKey, digest, revision: next.revision });
  return next;
}
