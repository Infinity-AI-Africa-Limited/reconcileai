import { describe, expect, it } from "vitest";
import { EXECUTION_VERSION, type CompletedJobSnapshot, type ExecutionCommand, type ExecutionRun } from "../../shared/durableExecution";
import { executeActivity } from "./activities";
import {
  admitRun, applyCommand, blockRun, canonicalDigest, claimRun, completeAttempt, dispatchAttempt,
  ExecutionError, EXECUTION_LIMITS, failAttempt, PAUSED_BEFORE_DISPATCH, prepareAttempt, recoverExpiredRun,
} from "./core";

const snapshot = (): CompletedJobSnapshot => ({ schemaVersion: 1, kind: "completed_job", organizationId: 1, jobId: 7,
  sourceRevision: "rev-1", engineVersion: "existing-engine/v1", currency: "NGN", sourceCount: 10, targetCount: 9,
  matchedCount: 8, exceptionCount: 2, exceptionIds: [41, 42] });
const admission = () => ({ id: "run-1", organizationId: 1, requestKey: "admission-1", snapshot: snapshot(), actorId: 3, now: 1000, deadlineAt: 100000 });
const fresh = () => admitRun(admission());
const lease = (run: ExecutionRun, now = run.updatedAt + 1, workerId = "worker-1") => claimRun(run, { workerId, now, leaseMs: 1000, expectedVersion: run.revision });
const worker = (run: ExecutionRun, attemptId = "attempt-1", now = run.updatedAt + 1) => ({ workerId: run.leaseOwner ?? "worker-1", fence: run.fence, attemptId, now });
function dispatched(run = fresh(), attemptId = "attempt-1") {
  let next = lease(run);
  next = prepareAttempt(next, worker(next, attemptId));
  return dispatchAttempt(next, worker(next, attemptId));
}
function finish(run: ExecutionRun, attemptId = run.attempts.at(-1)!.id) {
  const step = run.attempts.find(a => a.id === attemptId)!.stepKey;
  return completeAttempt(run, { ...worker(run, attemptId), output: executeActivity(run.snapshot, step) });
}
function readyForReview() {
  let run = fresh();
  for (let i = 0; i < 3; i++) run = finish(dispatched(run, `attempt-${i}`));
  return run;
}
const command = (run: ExecutionRun, name: ExecutionCommand, key: string = name) => ({ command: name, requestKey: key, actorId: 3,
  expectedRevision: run.revision, expectedSnapshotDigest: run.snapshotDigest, now: run.updatedAt + 1 });
function shouldFail(action: () => unknown, code: string) {
  try { action(); throw new Error("Expected failure"); } catch (error) {
    expect(error).toBeInstanceOf(ExecutionError);
    expect((error as ExecutionError).code).toBe(code);
  }
}
function freezeDeep<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) freezeDeep(entry);
    Object.freeze(value);
  }
  return value;
}

describe("admitRun", () => {
  it("when admitted should pin a detached snapshot with revision one and bounded explicit steps", () => {
    const input = admission(); const run = admitRun(input);
    expect(run.state).toBe("queued"); expect(run.revision).toBe(1);
    expect(run.workflowVersion).toBe(EXECUTION_VERSION);
    expect(run.steps.map(s => s.key)).toEqual(["verify_snapshot", "record_results", "prepare_review_pack"]);
    expect(run.events[0].sequence).toBe(1);
    expect(run.evidence[0].digest).toBe(canonicalDigest(input.snapshot));
    input.snapshot.exceptionIds.push(100);
    expect(run.snapshot.exceptionIds).toEqual([41, 42]);
  });
  it("when retrying admission should retain the request digest across generated run IDs and times", () => {
    const first = fresh();
    const retry = admitRun({ ...admission(), id: "run-new", now: 2000, deadlineAt: 120000 });
    expect(retry.requestDigest).toBe(first.requestDigest);
    expect(admitRun({ ...admission(), actorId: 4 }).requestDigest).not.toBe(first.requestDigest);
    expect(admitRun({ ...admission(), snapshot: { ...snapshot(), sourceRevision: "new-revision" } }).requestDigest).not.toBe(first.requestDigest);
  });
  it.each([{ actorId: 0 }, { now: NaN }, { deadlineAt: 1000 }, { organizationId: 2 }, { id: "" }, { requestKey: "x\nsecret" }])(
    "when admission input %j is invalid should reject without source changes", patch => {
      const input = { ...admission(), ...patch };
      shouldFail(() => admitRun(input), patch.organizationId ? "INVALID_SNAPSHOT" : "INVALID_INPUT");
    },
  );
});

describe("worker claims and attempts", () => {
  it("when competing workers claim should reject the active lease and stale revision", () => {
    const run = lease(fresh());
    shouldFail(() => claimRun(run, { workerId: "worker-2", now: 1002, leaseMs: 1000, expectedVersion: run.revision }), "LEASE_CONFLICT");
    shouldFail(() => claimRun(run, { workerId: "worker-2", now: 1002, leaseMs: 1000, expectedVersion: run.revision - 1 }), "REVISION_CONFLICT");
    shouldFail(() => prepareAttempt(run, { ...worker(run), workerId: "worker-2" }), "LEASE_CONFLICT");
    shouldFail(() => prepareAttempt(run, { ...worker(run), fence: run.fence + 1 }), "FENCE_MISMATCH");
  });
  it("when a lease expires should require explicit recovery before another claim", () => {
    const run = lease(fresh());
    shouldFail(() => lease(run, run.leaseUntil!, "worker-2"), "LEASE_CONFLICT");
    const recovered = recoverExpiredRun(run, { now: run.leaseUntil! });
    const next = lease(recovered, recovered.updatedAt + 1, "worker-2");
    expect(next.leaseOwner).toBe("worker-2"); expect(next.fence).toBeGreaterThan(run.fence);
    shouldFail(() => prepareAttempt(next, { workerId: "worker-1", fence: run.fence, now: next.updatedAt + 1, attemptId: "stale" }), "FENCE_MISMATCH");
  });
  it("when preparing should select only the first pending step and reject duplicate preparation or dispatch", () => {
    const run = lease(fresh()); const before = structuredClone(run);
    const next = prepareAttempt(freezeDeep(run), worker(run));
    expect(run).toEqual(before); expect(next.attempts[0].outcome).toBe("prepared");
    expect(next.steps.map(s => s.status)).toEqual(["running", "pending", "pending"]);
    shouldFail(() => prepareAttempt(next, worker(next, "other")), "INVALID_STATE");
    shouldFail(() => completeAttempt(next, { ...worker(next), output: executeActivity(next.snapshot, "verify_snapshot") }), "ATTEMPT_CONFLICT");
    const sent = dispatchAttempt(next, worker(next));
    shouldFail(() => dispatchAttempt(sent, worker(sent)), "ATTEMPT_CONFLICT");
  });
  it("when a preparation fails should leave no partial mutation", () => {
    const run = lease(fresh()); const before = structuredClone(run);
    shouldFail(() => prepareAttempt(run, worker(run, "")), "ATTEMPT_CONFLICT");
    expect(run).toEqual(before);
  });
  it("when lease sizes exceed the cap or time regresses should reject", () => {
    const run = fresh();
    shouldFail(() => claimRun(run, { workerId: "worker-1", now: 1001, leaseMs: 30001, expectedVersion: 1 }), "INVALID_INPUT");
    shouldFail(() => lease(run, 999), "INVALID_INPUT");
  });
  it("when workflow versions differ should block workers rather than silently upgrade", () => {
    shouldFail(() => lease({ ...fresh(), workflowVersion: "other/v2" as never }), "VERSION_MISMATCH");
  });
});

describe("checkpoint commits", () => {
  it("when three checkpoints succeed should release each lease and stop at human review", () => {
    const run = readyForReview();
    expect(run.state).toBe("needs_review"); expect(run.leaseOwner).toBeNull();
    expect(run.steps.every(s => s.status === "completed")).toBe(true);
    expect(run.attempts.map(a => a.outcome)).toEqual(["succeeded", "succeeded", "succeeded"]);
    expect(run.evidence).toHaveLength(4); expect(run.reviewPack?.financialAuthority).toBe("none");
    expect(run.acknowledgedAt).toBeNull();
    expect(run.events.map(e => e.sequence)).toEqual(Array.from({ length: run.events.length }, (_, i) => i + 1));
    expect(run.revision).toBe(run.events.length);
    shouldFail(() => lease(run), "INVALID_STATE");
  });
  it("when committing at or after lease expiry should reject and preserve all evidence", () => {
    const run = dispatched(); const before = structuredClone(run);
    shouldFail(() => completeAttempt(run, { ...worker(run), now: run.leaseUntil!, output: executeActivity(run.snapshot, "verify_snapshot") }), "LEASE_EXPIRED");
    expect(run).toEqual(before); expect(run.evidence).toHaveLength(1);
  });
  it("when output is forged or carries extra payload should reject even if typed as valid", () => {
    const run = dispatched(); const output = executeActivity(run.snapshot, "verify_snapshot");
    shouldFail(() => completeAttempt(run, { ...worker(run), output: { ...output, approved: true } as never }), "INVALID_OUTPUT");
    shouldFail(() => completeAttempt(run, { ...worker(run), output: executeActivity(run.snapshot, "record_results") }), "INVALID_OUTPUT");
    shouldFail(() => completeAttempt(run, { ...worker(run), output: { ...output, financialAuthority: "approve" } as never }), "INVALID_OUTPUT");
    expect(run.attempts[0].outcome).toBe("dispatched");
  });
  it("when a checkpoint has committed should reject duplicate publication", () => {
    const run = dispatched(); const next = finish(run);
    shouldFail(() => completeAttempt(next, { ...worker(run), now: next.updatedAt + 1, output: executeActivity(run.snapshot, "verify_snapshot") }), "LEASE_CONFLICT");
    expect(next.evidence).toHaveLength(2);
  });
  it("when a pinned snapshot is tampered with should reject without replacing its evidence", () => {
    const run = dispatched(); const changed = { ...run, snapshot: { ...run.snapshot, sourceCount: 999 } };
    shouldFail(() => finish(changed), "INTEGRITY_ERROR");
    expect(changed.evidence).toEqual(run.evidence);
  });
  it("when evidence and review outputs are changed by the caller should keep prior aggregate copies detached", () => {
    const sent = dispatched(); const before = structuredClone(sent); const committed = finish(freezeDeep(sent));
    committed.evidence[0].summary = "changed"; committed.snapshot.exceptionIds.push(1000);
    expect(sent).toEqual(before);
    let run = fresh();
    for (let i = 0; i < 2; i++) run = finish(dispatched(run, `prior-${i}`));
    const last = dispatched(run, "last"); const output = executeActivity(last.snapshot, "prepare_review_pack");
    const completed = completeAttempt(last, { ...worker(last, "last"), output });
    if (output.stepKey === "prepare_review_pack") output.reviewPack.exceptionIds.push(999);
    expect(completed.reviewPack?.exceptionIds).toEqual([41, 42]);
    expect(completed.evidence.slice(0, 3)).toEqual(last.evidence);
  });
});

describe("crash recovery and bounded retries", () => {
  it("when crashing after prepared intent should retire undispatched work and safely retry", () => {
    const claimed = lease(fresh()); const prepared = prepareAttempt(claimed, worker(claimed));
    const recovered = recoverExpiredRun(prepared, { now: prepared.leaseUntil! });
    expect(recovered.attempts[0]).toMatchObject({ outcome: "failed", errorCode: "NOT_DISPATCHED" });
    expect(recovered.steps[0].status).toBe("pending"); expect(recovered.state).toBe("queued");
    const retry = prepareAttempt(lease(recovered), worker(lease(recovered), "retry"));
    expect(retry.attempts[1].number).toBe(2);
    expect(retry.attempts[1].invocationKey).not.toBe(prepared.attempts[0].invocationKey);
    expect(retry.steps[0].inputDigest).toBe(prepared.steps[0].inputDigest);
  });
  it("when crashing after dispatch should preserve unknown outcome and explicitly allow bounded local replay", () => {
    const sent = dispatched(); const recovered = recoverExpiredRun(sent, { now: sent.leaseUntil! });
    expect(recovered.attempts[0].outcome).toBe("unknown");
    expect(recovered.attempts[0].errorCode).toBe("UNKNOWN_LOCAL_DISPATCH");
    const repeated = dispatched(recovered, "retry");
    expect(finish(repeated).steps[0].status).toBe("completed");
    shouldFail(() => completeAttempt(repeated, { workerId: "worker-1", fence: sent.fence, now: repeated.updatedAt + 1, attemptId: sent.attempts[0].id, output: executeActivity(sent.snapshot, "verify_snapshot") }), "FENCE_MISMATCH");
  });
  it("when recovery is too early should reject and when no lease exists should return a detached no-op", () => {
    const run = dispatched(); shouldFail(() => recoverExpiredRun(run, { now: run.updatedAt + 1 }), "LEASE_CONFLICT");
    const idle = fresh(); const copied = recoverExpiredRun(idle, { now: 1001 });
    expect(copied).toEqual(idle); expect(copied).not.toBe(idle);
  });
  it("when transient failures repeat should allow at most three total attempts", () => {
    let run = fresh();
    for (let i = 0; i < 3; i++) {
      const sent = dispatched(run, `retry-${i}`);
      run = failAttempt(sent, { ...worker(sent, `retry-${i}`), errorCode: "TRANSIENT_FAILURE", retryable: true });
      expect(run.state).toBe(i < 2 ? "queued" : "failed");
    }
    expect(run.attempts).toHaveLength(3); expect(run.steps[0].status).toBe("failed");
    shouldFail(() => lease(run), "INVALID_STATE");
  });
  it("when dispatch keeps crashing should also exhaust the three-attempt bound", () => {
    let run = fresh();
    for (let i = 0; i < 3; i++) {
      const sent = dispatched(run, `crash-${i}`);
      run = recoverExpiredRun(sent, { now: sent.leaseUntil! });
    }
    expect(run.state).toBe("failed"); expect(run.blockedReason).toBe("RETRY_EXHAUSTED");
    expect(run.attempts.every(a => a.outcome === "unknown")).toBe(true);
  });
  it("when input failures are marked retryable should still fail without retry or unsafe error text", () => {
    const sent = dispatched();
    const failed = failAttempt(sent, { ...worker(sent), errorCode: "INVALID_SNAPSHOT", retryable: true });
    expect(failed.state).toBe("failed"); expect(failed.attempts[0].errorCode).toBe("INVALID_SNAPSHOT");
    shouldFail(() => failAttempt(sent, { ...worker(sent), errorCode: "provider-password=secret" as never }), "INVALID_INPUT");
  });
});

describe("when a person pauses a step before it is dispatched", () => {
  /** Claim, prepare, then pause at `pauseAt` (default: while the lease is held), and resume when asked. */
  function pauseAfterPrepare(run: ExecutionRun, i: number, pauseAt?: (prepared: ExecutionRun) => number) {
    const claimed = lease(run);
    const prepared = prepareAttempt(claimed, worker(claimed, `prepared-${i}`));
    const pause = command(prepared, "pause", `pause-${i}`);
    return applyCommand(prepared, { ...pause, now: pauseAt?.(prepared) ?? pause.now });
  }
  const resume = (run: ExecutionRun, i: number) => applyCommand(run, command(run, "resume", `resume-${i}`));

  it("should record the attempt as stopped by the pause and keep every try for the step", () => {
    let run = fresh();
    for (let i = 0; i < EXECUTION_LIMITS.attemptsPerStep; i++) {
      const paused = pauseAfterPrepare(run, i);
      expect(paused.attempts[i]).toMatchObject({ outcome: "failed", errorCode: PAUSED_BEFORE_DISPATCH, number: i + 1 });
      expect(paused.steps[0].status).toBe("pending");
      run = resume(paused, i);
      expect(run.state).toBe("queued");
    }
    // All three tries are still there: two temporary failures are retried and the third ends the step.
    for (let i = 0; i < EXECUTION_LIMITS.attemptsPerStep; i++) {
      const sent = dispatched(run, `retry-${i}`);
      run = failAttempt(sent, { ...worker(sent, `retry-${i}`), errorCode: "TRANSIENT_FAILURE", retryable: true });
      expect(run.state).toBe(i < 2 ? "queued" : "failed");
    }
    // Numbers keep counting past the stopped attempts, so no attempt reuses another's identity.
    expect(run.attempts.map(a => a.number)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(new Set(run.attempts.map(a => a.invocationKey)).size).toBe(6);
  });

  it("should still let a crashing worker use up the step's tries once a pause has stopped an attempt", () => {
    let run = resume(pauseAfterPrepare(fresh(), 0), 0);
    for (let i = 0; i < EXECUTION_LIMITS.attemptsPerStep; i++) {
      const sent = dispatched(run, `crash-${i}`);
      run = recoverExpiredRun(sent, { now: sent.leaseUntil! });
    }
    expect(run.state).toBe("failed"); expect(run.blockedReason).toBe("RETRY_EXHAUSTED");
  });

  it("should count the attempt as recovery would when the worker's lease had already run out", () => {
    const lateDispatch = dispatched();
    expect(applyCommand(lateDispatch, { ...command(lateDispatch, "pause"), now: lateDispatch.leaseUntil! }).attempts[0])
      .toMatchObject({ outcome: "unknown", errorCode: "UNKNOWN_LOCAL_DISPATCH" });
    let run = fresh();
    for (let i = 0; i < EXECUTION_LIMITS.attemptsPerStep; i++) {
      const paused = pauseAfterPrepare(run, i, prepared => prepared.leaseUntil!);
      expect(paused.attempts[i]).toMatchObject({ outcome: "failed", errorCode: "NOT_DISPATCHED" });
      if (i < 2) run = resume(paused, i);
      else shouldFail(() => resume(paused, i), "RETRY_EXHAUSTED");
    }
  });

  it("should refuse another attempt for lack of room, not of tries, once stopped attempts fill the history", () => {
    let run = fresh();
    for (let i = 0; i < EXECUTION_LIMITS.attempts; i++) run = resume(pauseAfterPrepare(run, i), i);
    expect(run.attempts).toHaveLength(EXECUTION_LIMITS.attempts);
    expect(run.state).toBe("queued"); expect(run.steps[0].status).toBe("pending");
    const claimed = lease(run);
    shouldFail(() => prepareAttempt(claimed, worker(claimed, "one-too-many")), "CAPACITY_EXCEEDED");
    // The worker ends such a run for that reason; ending must land.
    const closed = blockRun(claimed, { now: claimed.updatedAt + 1, reasonCode: "CAPACITY_EXCEEDED" });
    expect(closed.state).toBe("blocked"); expect(closed.blockedReason).toBe("CAPACITY_EXCEEDED");
  });
});

describe("commands and review acknowledgment", () => {
  it("when exact command is retried should return unchanged state before checking stale revision", () => {
    const run = fresh(); const input = command(run, "pause");
    const paused = applyCommand(run, input); const resumed = applyCommand(paused, command(paused, "resume"));
    const replay = applyCommand(resumed, { ...input, now: resumed.updatedAt + 1 });
    expect(replay).toEqual(resumed); expect(replay.commandReceipts).toHaveLength(2);
    expect(replay.revision).toBe(resumed.revision);
    shouldFail(() => applyCommand(resumed, { ...input, reason: "changed" }), "REQUEST_CONFLICT");
    shouldFail(() => applyCommand(resumed, { ...input, actorId: 4 }), "REQUEST_CONFLICT");
    shouldFail(() => applyCommand(resumed, { ...input, command: "cancel" }), "REQUEST_CONFLICT");
  });
  it("when command snapshot or revision is stale should reject without partial mutation", () => {
    const run = fresh(); const before = structuredClone(run);
    shouldFail(() => applyCommand(run, { ...command(run, "pause"), expectedRevision: 2 }), "REVISION_CONFLICT");
    shouldFail(() => applyCommand(run, { ...command(run, "pause"), expectedSnapshotDigest: "a".repeat(64) }), "SNAPSHOT_CHANGED");
    expect(run).toEqual(before);
  });
  it("when paused before preparation should stop dispatch and resume only the existing frontier", () => {
    const claimed = lease(fresh()); const paused = applyCommand(claimed, command(claimed, "pause"));
    expect(paused.state).toBe("paused"); expect(paused.leaseOwner).toBeNull();
    shouldFail(() => prepareAttempt(paused, { ...worker(claimed), now: paused.updatedAt + 1 }), "FENCE_MISMATCH");
    expect(applyCommand(paused, command(paused, "resume")).state).toBe("queued");
  });
  it("when paused after prepare but before dispatch should fence the worker and retire only its intent", () => {
    const claimed = lease(fresh()); const prepared = prepareAttempt(claimed, worker(claimed));
    const paused = applyCommand(prepared, command(prepared, "pause"));
    expect(paused.state).toBe("paused"); expect(paused.attempts[0].outcome).toBe("failed");
    expect(paused.steps[0].status).toBe("pending");
    shouldFail(() => dispatchAttempt(paused, { ...worker(prepared), now: paused.updatedAt + 1 }), "FENCE_MISMATCH");
  });
  it("when paused after dispatch should account for the active pure result at a safe checkpoint", () => {
    const sent = dispatched(); const pausing = applyCommand(sent, command(sent, "pause"));
    expect(pausing.state).toBe("pausing");
    shouldFail(() => dispatchAttempt(pausing, worker(pausing)), "INVALID_STATE");
    const paused = finish(pausing);
    expect(paused.state).toBe("paused"); expect(paused.steps[0].status).toBe("completed");
    const resumed = applyCommand(paused, command(paused, "resume"));
    expect(resumed.steps[0].status).toBe("completed"); expect(resumed.state).toBe("queued");
  });
  it("when pausing work crashes should recover to paused without dispatching a new attempt", () => {
    const sent = dispatched(); const pausing = applyCommand(sent, command(sent, "pause"));
    const paused = recoverExpiredRun(pausing, { now: pausing.leaseUntil! });
    expect(paused.state).toBe("paused"); expect(paused.attempts[0].outcome).toBe("unknown");
    shouldFail(() => lease(paused), "INVALID_STATE");
  });
  it("when cancelled after dispatch should fence stale results and preserve history", () => {
    const sent = dispatched(); const cancelled = applyCommand(sent, command(sent, "cancel"));
    expect(cancelled.state).toBe("cancelled"); expect(cancelled.leaseOwner).toBeNull();
    expect(cancelled.attempts[0].outcome).toBe("unknown"); expect(cancelled.evidence).toEqual(sent.evidence);
    shouldFail(() => completeAttempt(cancelled, { ...worker(sent), now: cancelled.updatedAt + 1, output: executeActivity(sent.snapshot, "verify_snapshot") }), "FENCE_MISMATCH");
    shouldFail(() => applyCommand(cancelled, command(cancelled, "resume")), "INVALID_STATE");
  });
  it("when acknowledging should record pack receipt only and keep all exception IDs and evidence unchanged", () => {
    const review = readyForReview(); const before = structuredClone(review);
    const completed = applyCommand(freezeDeep(review), command(review, "acknowledge"));
    expect(completed.state).toBe("completed"); expect(completed.acknowledgedBy).toBe(3);
    expect(completed.reviewPack).toEqual(before.reviewPack); expect(completed.evidence).toEqual(before.evidence);
    expect(completed.snapshot).toEqual(before.snapshot); expect(completed.reviewPack?.financialAuthority).toBe("none");
    expect(completed.events.at(-1)?.summary).toContain("no exception approval or closure");
    shouldFail(() => lease(completed), "INVALID_STATE");
    expect(review).toEqual(before);
  });
  it("when a review pack is paused should disable acknowledgment until resumed", () => {
    const review = readyForReview(); const paused = applyCommand(review, command(review, "pause"));
    shouldFail(() => applyCommand(paused, command(paused, "acknowledge")), "INVALID_STATE");
    const resumed = applyCommand(paused, command(paused, "resume"));
    expect(resumed.state).toBe("needs_review");
    expect(applyCommand(resumed, command(resumed, "acknowledge")).state).toBe("completed");
  });
  it("when review does not exist should never acknowledge queued work", () => {
    const run = fresh(); shouldFail(() => applyCommand(run, command(run, "acknowledge")), "INVALID_STATE");
  });
  it("when pause and resume fill the ordinary receipt budget should refuse more but still accept cancel", () => {
    const ordinary = EXECUTION_LIMITS.commands - EXECUTION_LIMITS.terminalCommandReserve;
    let run = fresh();
    for (let i = 0; i < ordinary; i++) run = applyCommand(run, command(run, i % 2 ? "resume" : "pause", `command-${i}`));
    expect(run.commandReceipts).toHaveLength(ordinary);
    shouldFail(() => applyCommand(run, command(run, "pause", "overflow")), "CAPACITY_EXCEEDED");
    const cancelled = applyCommand(run, command(run, "cancel", "final"));
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.commandReceipts).toHaveLength(ordinary + 1);
  });
  it("when the ordinary receipt budget is spent before review should still accept acknowledge", () => {
    const ordinary = EXECUTION_LIMITS.commands - EXECUTION_LIMITS.terminalCommandReserve;
    let run = fresh();
    for (let i = 0; i < ordinary; i++) run = applyCommand(run, command(run, i % 2 ? "resume" : "pause", `command-${i}`));
    for (let i = 0; i < 3; i++) run = finish(dispatched(run, `attempt-${i}`));
    expect(run.state).toBe("needs_review");
    const acknowledged = applyCommand(run, command(run, "acknowledge", "final"));
    expect(acknowledged.state).toBe("completed");
    expect(acknowledged.acknowledgedBy).toBe(3);
  });
  it("when worker progress fills the ordinary event budget should refuse more progress but still block and cancel", () => {
    // A worker that keeps dying between claiming and preparing spends two events a round and no attempt.
    let run = fresh();
    let refused: unknown;
    while (refused === undefined) {
      try {
        run = lease(run);
        run = recoverExpiredRun(run, { now: run.leaseUntil! });
      } catch (error) { refused = error; }
    }
    expect(refused).toBeInstanceOf(ExecutionError);
    expect((refused as ExecutionError).code).toBe("CAPACITY_EXCEEDED");
    expect(run.events.length).toBe(EXECUTION_LIMITS.events - EXECUTION_LIMITS.terminalEventReserve);
    const blocked = blockRun(run, { now: run.leaseUntil ?? run.updatedAt + 1, reasonCode: "CAPACITY_EXCEEDED" });
    expect(blocked.state).toBe("blocked");
    expect(blocked.blockedReason).toBe("CAPACITY_EXCEEDED");
    const cancelled = applyCommand(blocked, command(blocked, "cancel", "final"));
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.events.length).toBeLessThanOrEqual(EXECUTION_LIMITS.events);
  });
});

describe("when a run's history fills up", () => {
  // Seeded, so a failure names a walk that replays exactly.
  function random(seed: number) {
    return () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const settled = (run: ExecutionRun) => ["completed", "cancelled", "blocked", "failed"].includes(run.state);
  const active = (run: ExecutionRun) => run.attempts.find(a => a.finishedAt === null && (a.outcome === "prepared" || a.outcome === "dispatched"));
  const byPerson = (run: ExecutionRun, name: ExecutionCommand, requestKey: string, now: number) =>
    applyCommand(run, { command: name, requestKey, actorId: 3, expectedRevision: run.revision, expectedSnapshotDigest: run.snapshotDigest, now });

  function expectClosable(run: ExecutionRun, where: string) {
    if (run.state === "completed" || run.state === "cancelled") return;
    const now = Math.max(run.updatedAt + 1, run.leaseUntil ?? 0);
    expect(byPerson(run, "cancel", "close", now).state, where).toBe("cancelled");
    if (run.state === "needs_review") expect(byPerson(run, "acknowledge", "close", now).state, where).toBe("completed");
  }

  /**
   * One move a person or a worker could make now. `crashiness` is how often this
   * walk's worker dies holding its lease: a crashy worker fills a run's history
   * with claims and recoveries, which is the limit this suite exists to reach.
   */
  function move(run: ExecutionRun, roll: () => number, crashiness: number, key: string): { by: "person" | "worker"; make: () => ExecutionRun } {
    const now = run.updatedAt + 1;
    if (roll() < 0.002) return { by: "worker", make: () => blockRun(run, { now, reasonCode: "SOURCE_DRIFT" }) };
    if (run.state === "paused") return { by: "person", make: () => byPerson(run, "resume", key, now) };
    if (roll() < 0.35) return { by: "person", make: () => byPerson(run, "pause", key, now) };
    if (run.leaseOwner === null) return { by: "worker", make: () => claimRun(run, { workerId: "worker-1", now, leaseMs: 1000, expectedVersion: run.revision }) };
    if (roll() < crashiness) return { by: "worker", make: () => recoverExpiredRun(run, { now: run.leaseUntil! }) };
    const worker = { workerId: run.leaseOwner, fence: run.fence, now };
    const attempt = active(run);
    if (!attempt) return { by: "worker", make: () => prepareAttempt(run, { ...worker, attemptId: key }) };
    if (roll() < 0.1) return { by: "worker", make: () => failAttempt(run, { ...worker, attemptId: attempt.id, errorCode: "TRANSIENT_FAILURE" }) };
    if (attempt.outcome === "prepared") return { by: "worker", make: () => dispatchAttempt(run, { ...worker, attemptId: attempt.id }) };
    return { by: "worker", make: () => completeAttempt(run, { ...worker, attemptId: attempt.id, output: executeActivity(run.snapshot, attempt.stepKey) }) };
  }

  it("should accept cancel, and acknowledge once a pack is ready, from every state a random walk reaches", () => {
    let checked = 0, receiptsFull = 0, eventsFull = 0;
    for (let walk = 1; walk <= 120; walk++) {
      const roll = random(walk);
      const crashiness = walk % 2 ? 0.97 : roll() * 0.5;
      let run = admitRun({ ...admission(), deadlineAt: 1_000_000_000 });
      for (let i = 0; i < 400 && !settled(run); i++) {
        const next = move(run, roll, crashiness, `move-${i}`);
        try {
          run = next.make();
        } catch (error) {
          if (!(error instanceof ExecutionError)) throw error;
          // A person's refused pause or resume changes nothing. The service ends a run
          // whose WORKER is refused for lack of room, and ending must always land.
          if (error.code === "CAPACITY_EXCEEDED" && next.by === "worker") {
            run = blockRun(run, { now: Math.max(run.updatedAt + 1, run.leaseUntil ?? 0), reasonCode: "CAPACITY_EXCEEDED" });
          }
        }
        expect(run.events.length).toBeLessThanOrEqual(EXECUTION_LIMITS.events);
        expectClosable(run, `walk ${walk}, move ${i}`);
        checked++;
      }
      if (run.commandReceipts.length >= EXECUTION_LIMITS.commands - EXECUTION_LIMITS.terminalCommandReserve) receiptsFull++;
      if (run.events.length >= EXECUTION_LIMITS.events - EXECUTION_LIMITS.terminalEventReserve) eventsFull++;
    }
    // The property is only interesting at the limits: make sure walks reached both.
    // The walks are seeded, so these counts are fixed: today 16,738 states, 56 and 47 walks.
    expect(checked).toBeGreaterThan(15_000);
    expect(receiptsFull).toBeGreaterThan(25);
    expect(eventsFull).toBeGreaterThan(25);
  });
});

describe("deadlines and integrity", () => {
  it("when source drift is detected should block, preserve evidence and fence the dispatched worker", () => {
    const sent = dispatched(); const before = structuredClone(sent);
    const blocked = blockRun(freezeDeep(sent), { now: sent.updatedAt + 1, reasonCode: "SOURCE_DRIFT" });
    expect(blocked.state).toBe("blocked"); expect(blocked.blockedReason).toBe("SOURCE_DRIFT");
    expect(blocked.leaseOwner).toBeNull(); expect(blocked.fence).toBeGreaterThan(sent.fence);
    expect(blocked.attempts[0].outcome).toBe("unknown"); expect(blocked.steps[0].status).toBe("unknown");
    expect(blocked.evidence).toEqual(sent.evidence); expect(blocked.snapshot).toEqual(sent.snapshot);
    expect(sent).toEqual(before);
    shouldFail(() => completeAttempt(blocked, { ...worker(sent), now: blocked.updatedAt + 1, output: executeActivity(sent.snapshot, "verify_snapshot") }), "FENCE_MISMATCH");
    expect(blockRun(blocked, { now: blocked.updatedAt + 1, reasonCode: "SOURCE_DRIFT" })).toEqual(blocked);
    expect(blockRun(blocked, { now: blocked.updatedAt + 1, reasonCode: "ACCESS_REVOKED" })).toEqual(blocked);
    shouldFail(() => applyCommand(blocked, command(blocked, "resume")), "INVALID_STATE");
  });
  it("when a prerequisite is revoked before dispatch should safely retire prepared work", () => {
    const claimed = lease(fresh()); const prepared = prepareAttempt(claimed, worker(claimed));
    const blocked = blockRun(prepared, { now: prepared.updatedAt + 1, reasonCode: "ACCESS_REVOKED" });
    expect(blocked.attempts[0].outcome).toBe("failed"); expect(blocked.steps[0].status).toBe("pending");
    shouldFail(() => blockRun(prepared, { now: prepared.updatedAt + 1, reasonCode: "raw secret" as never }), "INVALID_INPUT");
  });
  it("when blocking terminal completed or cancelled runs should leave their history unchanged", () => {
    const review = readyForReview(); const completed = applyCommand(review, command(review, "acknowledge"));
    expect(blockRun(completed, { now: completed.updatedAt + 1, reasonCode: "SOURCE_DRIFT" })).toEqual(completed);
    const run = fresh(); const cancelled = applyCommand(run, command(run, "cancel"));
    expect(blockRun(cancelled, { now: cancelled.updatedAt + 1, reasonCode: "ACCESS_REVOKED" })).toEqual(cancelled);
  });
  it("when the deadline has elapsed should reject work and acknowledgments while still allowing cancellation", () => {
    const run = fresh(); shouldFail(() => lease(run, run.deadlineAt), "DEADLINE_EXCEEDED");
    const review = readyForReview();
    shouldFail(() => applyCommand(review, { ...command(review, "acknowledge"), now: review.deadlineAt }), "DEADLINE_EXCEEDED");
    expect(applyCommand(run, { ...command(run, "cancel"), now: run.deadlineAt }).state).toBe("cancelled");
  });
  it("when a worker reaches deadline during dispatch should reject publication and recover blocked", () => {
    const input = { ...admission(), deadlineAt: 1010 }; const sent = dispatched(admitRun(input));
    expect(sent.leaseUntil).toBe(1010);
    shouldFail(() => completeAttempt(sent, { ...worker(sent), now: 1010, output: executeActivity(sent.snapshot, "verify_snapshot") }), "DEADLINE_EXCEEDED");
    const recovered = recoverExpiredRun(sent, { now: 1010 });
    expect(recovered.state).toBe("blocked"); expect(recovered.blockedReason).toBe("DEADLINE_EXCEEDED");
  });
  it("when events have gaps or step inputs drift should reject corrupt aggregates", () => {
    const run = fresh(); run.events[0].sequence = 3;
    shouldFail(() => lease(run), "INTEGRITY_ERROR");
    const changed = fresh(); changed.steps[0].inputDigest = "a".repeat(64);
    shouldFail(() => lease(changed), "INTEGRITY_ERROR");
  });
});
