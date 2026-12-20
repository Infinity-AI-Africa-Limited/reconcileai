import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXECUTION_STEP_KEYS,
  EXECUTION_VERSION,
  type CompletedJobSnapshot,
  type ExecutionCommand,
  type ExecutionRun,
} from "../../shared/durableExecution";
import type { ExecutionActor, ExecutionEnrollment } from "./access";
import { canonicalDigest, claimRun, EXECUTION_LIMITS, PAUSED_BEFORE_DISPATCH, recoverExpiredRun } from "./core";
import { EVIDENCE_CHECKS_KEPT, EVIDENCE_RECHECK_MS, ExecutionService, type ExecutionCommandRequest } from "./service";
import { ExecutionSourceError, type ExecutionSource } from "./source";
import { MemoryExecutionStore } from "./store";

// Deliberately no runtime composition, application database, environment or timers.
const ORG = 11;
const OWNER = 15;
const JOB = 7;
const snapshot = (): CompletedJobSnapshot => ({
  schemaVersion: 1,
  kind: "completed_job",
  organizationId: ORG,
  jobId: JOB,
  sourceRevision: "synthetic-revision-1",
  engineVersion: "synthetic-engine/v1",
  currency: "NGN",
  sourceCount: 10,
  targetCount: 9,
  matchedCount: 8,
  exceptionCount: 2,
  exceptionIds: [71, 72],
});
const actor = (): ExecutionActor => ({
  id: OWNER,
  organizationId: ORG,
  role: "operations",
  isActive: true,
  isGuest: false,
  isReadOnly: false,
});
function fixture() {
  const state = {
    actor: actor() as ExecutionActor | null,
    snapshot: snapshot(),
    enrollment: {
      enabled: true,
      tenants: new Set([ORG]),
      operators: new Set([`${ORG}:${OWNER}`]),
    } as ExecutionEnrollment,
    workerRunning: true,
    now: 1_000,
  };
  const store = new MemoryExecutionStore();
  const calls = {
    get: vi.spyOn(store, "get"),
    list: vi.spyOn(store, "list"),
    create: vi.spyOn(store, "create"),
    transact: vi.spyOn(store, "transact"),
  };
  const source = {
    actor: vi.fn<ExecutionSource["actor"]>(async id =>
      state.actor?.id === id ? structuredClone(state.actor) : null
    ),
    snapshot: vi.fn<ExecutionSource["snapshot"]>(
      async (organizationId, jobId) => {
        if (
          organizationId !== state.snapshot.organizationId ||
          jobId !== state.snapshot.jobId
        ) {
          throw new ExecutionSourceError("SOURCE_INELIGIBLE");
        }
        return structuredClone(state.snapshot);
      }
    ),
  };
  let sequence = 0;
  const service = new ExecutionService({
    store,
    source,
    enrollment: () => state.enrollment,
    workerRunning: () => state.workerRunning,
    now: () => state.now,
    id: () => `synthetic-${++sequence}`,
  });
  const create = (key = "admission-1") => service.create(OWNER, ORG, JOB, key);
  const command = (
    run: ExecutionRun,
    name: ExecutionCommand,
    key: string = name
  ): ExecutionCommandRequest => ({
    runId: run.id,
    command: name,
    requestKey: key,
    expectedRevision: run.revision,
    expectedSnapshotDigest: run.snapshotDigest,
  });
  const send = (run: ExecutionRun, name: ExecutionCommand, key: string = name) =>
    service.command(OWNER, ORG, command(run, name, key));
  return { state, store, calls, source, service, create, command, send };
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => {
    release = resolve;
  });
  return { promise, release };
}
function failSnapshotReadAt(f: ReturnType<typeof fixture>, boundary: number) {
  // An unreadable source is logged as it is retried; these tests assert on state.
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const reached = gate();
  const failRead = gate();
  let reads = 0;
  f.source.snapshot.mockImplementation(async () => {
    if (++reads === boundary) {
      reached.release();
      await failRead.promise;
      throw new Error("synthetic obsolete source failure");
    }
    return snapshot();
  });
  return { reached: reached.promise, release: failRead.release };
}
/** A dropped connection as drizzle reports it: its text holds the SQL, its cause names the code. */
function connectionReset() {
  return Object.assign(new Error("Failed query: synthetic upstream SQL details must not be retained"), {
    name: "DrizzleQueryError",
    cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", errno: -104 }),
  });
}
function quietWarnings() {
  return vi.spyOn(console, "warn").mockImplementation(() => undefined);
}
afterEach(() => vi.restoreAllMocks());

describe("ExecutionService authorization before data access", () => {
  it("when disabled should answer access and refuse user operations before actor, snapshot or store reads", async () => {
    const f = fixture();
    f.state.enrollment = {
      enabled: false,
      tenants: new Set(),
      operators: new Set(),
    };
    await expect(f.service.access(OWNER, ORG)).resolves.toEqual({
      enabled: false,
      canOperate: false,
      reason: "Durable investigations are not activated.",
      workflowVersion: EXECUTION_VERSION,
    });
    const command: ExecutionCommandRequest = {
      runId: "absent",
      command: "pause",
      requestKey: "pause-1",
      expectedRevision: 1,
      expectedSnapshotDigest: "a".repeat(64),
    };
    for (const operation of [
      () => f.service.list(OWNER, ORG),
      () => f.service.get(OWNER, ORG, "absent"),
      () => f.create(),
      () => f.service.command(OWNER, ORG, command),
    ])
      await expect(operation()).rejects.toMatchObject({ code: "DISABLED" });
    expect(f.source.actor).not.toHaveBeenCalled();
    expect(f.source.snapshot).not.toHaveBeenCalled();
    for (const call of Object.values(f.calls))
      expect(call).not.toHaveBeenCalled();
  });

  it.each(["user", "cfo", "compliance", "super_admin"])(
    "when an active enrolled tenant %s views should allow reads but never grant implicit mutation authority",
    async role => {
      const f = fixture();
      const run = await f.create();
      f.state.actor!.role = role;
      await expect(f.service.access(OWNER, ORG)).resolves.toMatchObject({
        enabled: true,
        canOperate: false,
      });
      await expect(f.service.list(OWNER, ORG)).resolves.toMatchObject([
        { id: run.id },
      ]);
      await expect(f.service.get(OWNER, ORG, run.id)).resolves.toMatchObject({
        canOperate: false,
        evidenceCurrent: true,
      });
      f.calls.create.mockClear();
      f.calls.transact.mockClear();
      f.source.snapshot.mockClear();
      await expect(f.create("denied")).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(f.send(run, "cancel")).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      expect(f.calls.create).not.toHaveBeenCalled();
      expect(f.calls.transact).not.toHaveBeenCalled();
      expect(f.source.snapshot).not.toHaveBeenCalled();
    }
  );

  it.each(["admin", "operations"])(
    "when an explicitly enrolled %s acts should admit and mutate its own run",
    async role => {
      const f = fixture();
      f.state.actor!.role = role;
      await expect(f.service.access(OWNER, ORG)).resolves.toMatchObject({
        enabled: true,
        canOperate: true,
      });
      const run = await f.create();
      await expect(f.send(run, "pause")).resolves.toMatchObject({
        state: "paused",
        ownerUserId: OWNER,
        organizationId: ORG,
      });
      expect(f.source.snapshot).toHaveBeenCalledWith(ORG, JOB);
    }
  );

  it.each([
    { name: "guest", patch: { isGuest: true }, enabled: false },
    { name: "inactive", patch: { isActive: false }, enabled: false },
    { name: "cross-tenant", patch: { organizationId: 22 }, enabled: false },
    { name: "no tenant", patch: { organizationId: null }, enabled: false },
    { name: "read-only", patch: { isReadOnly: true }, enabled: true },
  ])(
    "when the actor is $name should deny writes before reading evidence",
    async ({ patch, enabled }) => {
      const f = fixture();
      const run = await f.create();
      Object.assign(f.state.actor!, patch);
      await expect(f.service.access(OWNER, ORG)).resolves.toMatchObject({
        enabled,
        canOperate: false,
      });
      f.source.snapshot.mockClear();
      f.calls.get.mockClear();
      f.calls.transact.mockClear();
      f.calls.create.mockClear();
      const code = enabled ? "FORBIDDEN" : "DISABLED";
      await expect(f.create("denied")).rejects.toMatchObject({ code });
      await expect(f.send(run, "cancel")).rejects.toMatchObject({ code });
      expect(f.source.snapshot).not.toHaveBeenCalled();
      expect(f.calls.get).not.toHaveBeenCalled();
      expect(f.calls.transact).not.toHaveBeenCalled();
      expect(f.calls.create).not.toHaveBeenCalled();
      if (!enabled)
        await expect(f.service.list(OWNER, ORG)).rejects.toMatchObject({
          code: "DISABLED",
        });
    }
  );

  it.each(["missing actor", "unenrolled tenant", "unenrolled operator"])(
    "when %s should not admit work",
    async name => {
      const f = fixture();
      if (name === "missing actor") f.state.actor = null;
      if (name === "unenrolled tenant") f.state.enrollment.tenants = new Set();
      if (name === "unenrolled operator")
        f.state.enrollment.operators = new Set();
      await expect(f.create()).rejects.toMatchObject({
        code: name === "unenrolled operator" ? "FORBIDDEN" : "DISABLED",
      });
      expect(f.source.snapshot).not.toHaveBeenCalled();
      expect(f.calls.create).not.toHaveBeenCalled();
    }
  );

  it("when requested tenant differs from the active actor should refuse before store access", async () => {
    const f = fixture();
    await expect(f.service.access(OWNER, 22)).resolves.toMatchObject({
      enabled: false,
      canOperate: false,
    });
    await expect(f.service.list(OWNER, 22)).rejects.toMatchObject({
      code: "DISABLED",
    });
    expect(f.calls.list).not.toHaveBeenCalled();
  });

  it("when authority is revoked during admission should recheck before persisting", async () => {
    const f = fixture();
    f.source.snapshot.mockImplementation(async () => {
      f.state.actor!.isReadOnly = true;
      return snapshot();
    });
    await expect(f.create()).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(f.calls.create).not.toHaveBeenCalled();
  });
});

describe("ExecutionService admissions and receipts", () => {
  it("when concurrent admission retries share an identity should return one run and one admission event", async () => {
    const f = fixture();
    const [one, two] = await Promise.all([f.create(), f.create()]);
    expect(two).toEqual(one);
    expect(await f.store.list(ORG)).toEqual([one]);
    expect(await f.store.pendingOutbox()).toHaveLength(1);
    f.state.now += 1_000;
    await expect(f.create()).resolves.toEqual(one);
    expect(await f.store.pendingOutbox()).toHaveLength(1);
  });

  it("when an admission key is reused for changed source evidence should conflict without replacing original input", async () => {
    const f = fixture();
    const run = await f.create();
    f.state.snapshot.sourceRevision = "synthetic-revision-2";
    await expect(f.create()).rejects.toMatchObject({
      code: "REQUEST_KEY_CONFLICT",
    });
    expect(await f.store.get(ORG, run.id)).toEqual(run);
    expect(await f.store.pendingOutbox()).toHaveLength(1);
  });

  it("when three processOne calls succeed should stop at review and acknowledge receipt with no financial authority", async () => {
    const f = fixture();
    let run = await f.create();
    const original = structuredClone(run.snapshot);
    for (let i = 0; i < 3; i++) {
      run = await f.service.processOne(ORG, run.id, `worker-${i}`);
      expect(run.state).toBe(i === 2 ? "needs_review" : "queued");
      expect(run.attempts).toHaveLength(i + 1);
      expect(run.evidence).toHaveLength(i + 2);
      expect(run.leaseOwner).toBeNull();
    }
    expect(run.steps.map(step => step.key)).toEqual(EXECUTION_STEP_KEYS);
    expect(run.steps.every(step => step.status === "completed")).toBe(true);
    expect(run.attempts.map(attempt => attempt.outcome)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
    expect(run.reviewPack).toMatchObject({
      exceptionIds: [71, 72],
      financialAuthority: "none",
    });
    expect(run.acknowledgedBy).toBeNull();
    expect(run.acknowledgedAt).toBeNull();
    const noWork = await f.service.processOne(ORG, run.id, "extra-delivery");
    expect(noWork).toEqual(run);
    const completed = await f.send(run, "acknowledge");
    expect(completed).toMatchObject({
      state: "completed",
      acknowledgedBy: OWNER,
      acknowledgedAt: f.state.now,
    });
    expect(completed.snapshot).toEqual(original);
    expect(f.state.snapshot).toEqual(original);
    expect(completed.evidence).toEqual(run.evidence);
    expect(completed.reviewPack).toEqual(run.reviewPack);
    expect(completed.events.at(-1)?.summary).toBe(
      "Review pack receipt acknowledged only; no exception approval or closure."
    );
    expect(completed.events.map(event => event.sequence)).toEqual(
      Array.from({ length: completed.events.length }, (_, i) => i + 1)
    );
    expect(completed.revision).toBe(completed.events.length);
    expect(
      await f.service.processOne(ORG, run.id, "completed-delivery")
    ).toEqual(completed);
  });

  it.each(["resume", "acknowledge"] as const)(
    "when exact %s is retried after source drift should replay its receipt without duplicate event or checkpoint",
    async name => {
      const f = fixture();
      let run = await f.create();
      if (name === "resume") run = await f.send(run, "pause");
      else
        for (let i = 0; i < 3; i++)
          run = await f.service.processOne(ORG, run.id, "worker");
      const input = f.command(run, name);
      const first = await f.service.command(OWNER, ORG, input);
      const outbox = await f.store.pendingOutbox();
      f.state.snapshot.sourceRevision = "changed-after-receipt";
      f.source.snapshot.mockClear();
      f.state.now += 1_000;
      await expect(f.service.command(OWNER, ORG, input)).resolves.toEqual(
        first
      );
      expect(f.source.snapshot).not.toHaveBeenCalled();
      expect(await f.store.pendingOutbox()).toEqual(outbox);
      expect(await f.store.get(ORG, run.id)).toEqual(first);
      await expect(
        f.service.command(OWNER, ORG, { ...input, reason: "different intent" })
      ).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
      f.state.actor!.isReadOnly = true;
      await expect(f.service.command(OWNER, ORG, input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    }
  );

  it.each(["resume", "acknowledge"] as const)(
    "when a fresh %s sees source drift should refuse without recording a receipt",
    async name => {
      const f = fixture();
      let run = await f.create();
      if (name === "resume") run = await f.send(run, "pause");
      else
        for (let i = 0; i < 3; i++)
          run = await f.service.processOne(ORG, run.id, "worker");
      const outbox = await f.store.pendingOutbox();
      f.state.snapshot.sourceRevision = "drift";
      await expect(f.send(run, name)).rejects.toMatchObject({
        code: "SOURCE_CHANGED",
      });
      expect(await f.store.get(ORG, run.id)).toEqual(run);
      expect(await f.store.pendingOutbox()).toEqual(outbox);
    }
  );
});

describe("ExecutionService worker prerequisites and observational GET", () => {
  it.each([1, 2, 3])(
    "when source drift appears at worker prerequisite %s should block before publishing and retain original evidence",
    async boundary => {
      const f = fixture();
      const run = await f.create();
      f.source.snapshot.mockReset();
      let reads = 0;
      f.source.snapshot.mockImplementation(async () => ({
        ...snapshot(),
        sourceRevision:
          ++reads >= boundary ? "changed" : snapshot().sourceRevision,
      }));
      const blocked = await f.service.processOne(ORG, run.id, "worker");
      expect(blocked).toMatchObject({
        state: "blocked",
        blockedReason: "SNAPSHOT_CHANGED",
        leaseOwner: null,
        reviewPack: null,
      });
      expect(blocked.snapshot).toEqual(run.snapshot);
      expect(blocked.snapshotDigest).toBe(run.snapshotDigest);
      expect(blocked.evidence).toEqual(run.evidence);
      expect(
        blocked.events.filter(event => event.type === "checkpoint_committed")
      ).toHaveLength(0);
      expect(
        blocked.events.filter(event => event.type === "attempt_dispatched")
      ).toHaveLength(boundary === 3 ? 1 : 0);
      expect(blocked.attempts).toHaveLength(boundary === 1 ? 0 : 1);
      if (boundary > 1)
        expect(blocked.attempts[0]).toMatchObject({
          outcome: boundary === 3 ? "unknown" : "failed",
          errorCode: "SNAPSHOT_CHANGED",
        });
      expect(blocked.fence).toBeGreaterThan(run.fence);
      expect(await f.service.processOne(ORG, run.id, "late-worker")).toEqual(
        blocked
      );
      expect(reads).toBe(boundary);
    }
  );

  it.each([1, 2, 3])(
    "when one source read fails at prerequisite %s should retry instead of blocking, and finish once the source answers",
    async boundary => {
      const f = fixture();
      const run = await f.create();
      f.source.snapshot.mockReset();
      let reads = 0;
      f.source.snapshot.mockImplementation(async () => {
        if (++reads === boundary) throw connectionReset();
        return snapshot();
      });
      const warn = quietWarnings();
      const first = f.service.processOne(ORG, run.id, "worker");
      if (boundary === 1) {
        // Nothing is held before the claim: the delivery fails so the queue tries again.
        await expect(first).rejects.toMatchObject({ code: "UNAVAILABLE", message: "UNAVAILABLE" });
        expect(await f.store.get(ORG, run.id)).toEqual(run);
      } else {
        const retried = await first;
        expect(retried).toMatchObject({ state: "queued", blockedReason: null, leaseOwner: null });
        expect(retried.attempts).toEqual([expect.objectContaining({ outcome: "failed", errorCode: "TRANSIENT_FAILURE" })]);
        expect(retried.steps[0].status).toBe("pending");
        expect(retried.events.at(-1)?.type).toBe("attempt_retry_queued");
        expect(retried.evidence).toEqual(run.evidence);
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][1]).toEqual({
        organizationId: ORG, runId: run.id, revision: expect.any(Number),
        checkpoint: ["before_claim", "before_dispatch", "before_commit"][boundary - 1],
        error: "database", errorCode: "ECONNRESET",
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("upstream SQL");

      let latest = (await f.store.get(ORG, run.id))!;
      for (let pass = 0; pass < 3; pass++) latest = await f.service.processOne(ORG, run.id, "worker");
      expect(latest.state).toBe("needs_review");
      expect(latest.reviewPack).not.toBeNull();
      expect(latest.events.some(event => event.type === "run_blocked")).toBe(false);
      expect(JSON.stringify(latest)).not.toContain("upstream SQL");
    }
  );

  it("when the source stays unreachable should fail every delivery without touching the run, and block only at its deadline", async () => {
    const f = fixture();
    const run = await f.create();
    f.source.snapshot.mockRejectedValue(connectionReset());
    quietWarnings();
    for (let delivery = 0; delivery < 5; delivery++) {
      await expect(f.service.processOne(ORG, run.id, "worker")).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    expect(await f.store.get(ORG, run.id)).toEqual(run);
    f.state.now = run.deadlineAt;
    await expect(f.service.processOne(ORG, run.id, "worker")).resolves.toMatchObject({
      state: "blocked",
      blockedReason: "DEADLINE_EXCEEDED",
    });
  });

  it.each([
    { boundary: 1, code: "SOURCE_INELIGIBLE" },
    { boundary: 2, code: "SOURCE_TOO_LARGE" },
    { boundary: 3, code: "SOURCE_INELIGIBLE" },
  ] as const)(
    "when the job stops being an eligible source at prerequisite $boundary ($code) should block as source drift",
    async ({ boundary, code }) => {
      const f = fixture();
      const run = await f.create();
      let reads = 0;
      f.source.snapshot.mockImplementation(async () => {
        if (++reads === boundary) throw new ExecutionSourceError(code);
        return snapshot();
      });
      const blocked = await f.service.processOne(ORG, run.id, "worker");
      expect(blocked).toMatchObject({ state: "blocked", blockedReason: "SOURCE_DRIFT", leaseOwner: null, reviewPack: null });
      expect(blocked.evidence).toEqual(run.evidence);
    }
  );

  it("when the source returns a snapshot that cannot be digested should block it as invalid", async () => {
    const f = fixture();
    const run = await f.create();
    f.source.snapshot.mockResolvedValue({ ...snapshot(), sourceCount: Number.NaN });
    await expect(f.service.processOne(ORG, run.id, "worker")).resolves.toMatchObject({
      state: "blocked",
      blockedReason: "INVALID_SNAPSHOT",
      attempts: [],
    });
  });

  it("when the owner cannot be looked up should retry without claiming, then carry on once the lookup answers", async () => {
    const f = fixture();
    const run = await f.create();
    f.source.actor.mockRejectedValueOnce(connectionReset());
    const warn = quietWarnings();
    await expect(f.service.processOne(ORG, run.id, "worker")).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(await f.store.get(ORG, run.id)).toEqual(run);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("upstream SQL");
    const next = await f.service.processOne(ORG, run.id, "worker");
    expect(next).toMatchObject({ state: "queued", blockedReason: null });
    expect(next.attempts).toEqual([expect.objectContaining({ outcome: "succeeded" })]);
  });

  it("when owner enrollment is revoked should block rather than implicitly elevate the worker", async () => {
    const f = fixture();
    const run = await f.create();
    f.state.enrollment.operators = new Set();
    await expect(
      f.service.processOne(ORG, run.id, "worker")
    ).resolves.toMatchObject({
      state: "blocked",
      blockedReason: "ACCESS_REVOKED",
      attempts: [],
    });
  });

  it.each(["drift", "unavailable", "expired deadline"])(
    "when GET sees %s should report freshness without any repair, claim or event mutation",
    async condition => {
      const f = fixture();
      const run = await f.create();
      f.state.snapshot.sourceRevision = "stale";
      if (condition === "unavailable")
        f.source.snapshot.mockRejectedValue(
          new ExecutionSourceError("SOURCE_UNAVAILABLE")
        );
      if (condition === "expired deadline") f.state.now = run.deadlineAt + 1;
      const outbox = await f.store.pendingOutbox();
      f.calls.transact.mockClear();
      f.calls.create.mockClear();
      await expect(f.service.get(OWNER, ORG, run.id)).resolves.toEqual({
        run,
        highWaterMark: run.events.length,
        canOperate: true,
        evidenceCurrent: false,
      });
      expect(f.calls.transact).not.toHaveBeenCalled();
      expect(f.calls.create).not.toHaveBeenCalled();
      expect(await f.store.get(ORG, run.id)).toEqual(run);
      expect(await f.store.pendingOutbox()).toEqual(outbox);
    }
  );

  it("when GET observes an expired dispatched lease and stale source should not recover or replace its uncertain attempt", async () => {
    const f = fixture();
    const initial = await f.create();
    let checks = 0;
    f.source.snapshot.mockImplementation(async () => {
      if (++checks === 3) f.state.now += 30_000;
      return snapshot();
    });
    const dispatched = await f.service.processOne(ORG, initial.id, "worker");
    expect(dispatched.state).toBe("running");
    expect(dispatched.leaseUntil).toBe(f.state.now);
    expect(dispatched.attempts[0].outcome).toBe("dispatched");
    f.source.snapshot.mockImplementation(async () => ({
      ...snapshot(),
      sourceRevision: "stale",
    }));
    const outbox = await f.store.pendingOutbox();
    f.calls.transact.mockClear();
    await expect(f.service.get(OWNER, ORG, initial.id)).resolves.toEqual({
      run: dispatched,
      highWaterMark: dispatched.events.length,
      canOperate: true,
      evidenceCurrent: false,
    });
    expect(f.calls.transact).not.toHaveBeenCalled();
    expect(await f.store.get(ORG, initial.id)).toEqual(dispatched);
    expect(await f.store.pendingOutbox()).toEqual(outbox);
  });

  it("when an authorized tenant asks for another tenant's run should return not found without a source lookup", async () => {
    const f = fixture();
    const run = await f.create();
    f.state.actor!.organizationId = 22;
    f.state.enrollment.tenants = new Set([ORG, 22]);
    f.source.snapshot.mockClear();
    await expect(f.service.get(OWNER, 22, run.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(f.source.snapshot).not.toHaveBeenCalled();
    await expect(f.service.list(OWNER, 22)).resolves.toEqual([]);
  });
});

describe("ExecutionService concurrent delivery and control races", () => {
  it("when two workers compete at the same revision should commit exactly one checkpoint and one attempt", async () => {
    const f = fixture();
    const run = await f.create();
    const bothRead = gate();
    let reads = 0;
    f.source.snapshot.mockImplementation(async () => {
      const position = ++reads;
      if (position === 2) bothRead.release();
      if (position <= 2) await bothRead.promise;
      return snapshot();
    });
    await Promise.all([
      f.service.processOne(ORG, run.id, "worker-a"),
      f.service.processOne(ORG, run.id, "worker-b"),
    ]);
    const saved = (await f.store.get(ORG, run.id))!;
    expect(saved.state).toBe("queued");
    expect(saved.attempts).toHaveLength(1);
    expect(saved.attempts[0].outcome).toBe("succeeded");
    expect(saved.evidence).toHaveLength(2);
    expect(saved.events.filter(event => event.type === "claimed")).toHaveLength(
      1
    );
    expect(
      saved.events.filter(event => event.type === "checkpoint_committed")
    ).toHaveLength(1);
    const outbox = await f.store.pendingOutbox();
    expect(outbox).toHaveLength(saved.events.length);
    expect(new Set(outbox.map(entry => entry.eventSequence)).size).toBe(
      saved.events.length
    );
  });

  it.each([
    { command: "pause" as const, boundary: 2 },
    { command: "cancel" as const, boundary: 2 },
    { command: "cancel" as const, boundary: 3 },
  ])(
    "when $command wins at prerequisite $boundary should fence the late worker without publishing",
    async ({ command, boundary }) => {
      const f = fixture();
      const initial = await f.create();
      const reached = gate();
      const resumeWorker = gate();
      let reads = 0;
      f.source.snapshot.mockImplementation(async () => {
        if (++reads === boundary) {
          reached.release();
          await resumeWorker.promise;
        }
        return snapshot();
      });
      const worker = f.service.processOne(ORG, initial.id, "worker");
      await reached.promise;
      try {
        const current = (await f.store.get(ORG, initial.id))!;
        const controlled = await f.send(current, command);
        const outbox = await f.store.pendingOutbox();
        expect(controlled.state).toBe(
          command === "pause" ? "paused" : "cancelled"
        );
        resumeWorker.release();
        await expect(worker).resolves.toEqual(controlled);
        expect(await f.store.get(ORG, initial.id)).toEqual(controlled);
        expect(await f.store.pendingOutbox()).toEqual(outbox);
        expect(controlled.evidence).toEqual(initial.evidence);
        expect(
          controlled.events.some(event => event.type === "checkpoint_committed")
        ).toBe(false);
        expect(
          controlled.events.filter(event => event.type === "attempt_dispatched")
        ).toHaveLength(boundary === 3 ? 1 : 0);
      } finally {
        resumeWorker.release();
        await worker;
      }
    }
  );

  it("when pause follows dispatch should allow only the already dispatched safe checkpoint and then stop", async () => {
    const f = fixture();
    const initial = await f.create();
    const reached = gate();
    const resumeWorker = gate();
    let reads = 0;
    f.source.snapshot.mockImplementation(async () => {
      if (++reads === 3) {
        reached.release();
        await resumeWorker.promise;
      }
      return snapshot();
    });
    const worker = f.service.processOne(ORG, initial.id, "worker");
    await reached.promise;
    try {
      const current = (await f.store.get(ORG, initial.id))!;
      const pausing = await f.send(current, "pause");
      expect(pausing.state).toBe("pausing");
      resumeWorker.release();
      const paused = await worker;
      expect(paused.state).toBe("paused");
      expect(paused.attempts).toHaveLength(1);
      expect(paused.evidence).toHaveLength(2);
      expect(paused.reviewPack).toBeNull();
      expect(
        paused.events.filter(event => event.type === "checkpoint_committed")
      ).toHaveLength(1);
      await expect(
        f.service.processOne(ORG, initial.id, "another-worker")
      ).resolves.toEqual(paused);
    } finally {
      resumeWorker.release();
      await worker;
    }
  });

  it("when dispatch repeatedly expires should recover unknown local outcomes at most three times and never publish a late checkpoint", async () => {
    const f = fixture();
    const initial = await f.create();
    let checks = 0;
    f.source.snapshot.mockImplementation(async () => {
      // Expire each lease at the final prerequisite, after dispatch registration.
      if (++checks % 3 === 0) f.state.now += 30_000;
      return snapshot();
    });
    for (let i = 1; i <= 3; i++) {
      const interrupted = await f.service.processOne(
        ORG,
        initial.id,
        `worker-${i}`
      );
      expect(interrupted.state).toBe("running");
      expect(interrupted.attempts).toHaveLength(i);
      expect(interrupted.attempts.at(-1)?.outcome).toBe("dispatched");
      expect(interrupted.evidence).toEqual(initial.evidence);
    }
    const exhausted = await f.service.processOne(
      ORG,
      initial.id,
      "worker-four"
    );
    expect(exhausted).toMatchObject({
      state: "failed",
      blockedReason: "RETRY_EXHAUSTED",
      leaseOwner: null,
    });
    expect(exhausted.attempts).toHaveLength(3);
    expect(exhausted.attempts.map(attempt => attempt.number)).toEqual([
      1, 2, 3,
    ]);
    expect(
      exhausted.attempts.every(
        attempt =>
          attempt.outcome === "unknown" &&
          attempt.errorCode === "UNKNOWN_LOCAL_DISPATCH"
      )
    ).toBe(true);
    expect(
      exhausted.events.filter(event => event.type === "lease_recovered")
    ).toHaveLength(3);
    expect(
      exhausted.events.filter(event => event.type === "attempt_dispatched")
    ).toHaveLength(3);
    expect(exhausted.evidence).toEqual(initial.evidence);
    expect(exhausted.snapshotDigest).toBe(canonicalDigest(initial.snapshot));
    const outbox = await f.store.pendingOutbox();
    await expect(
      f.service.processOne(ORG, initial.id, "worker-five")
    ).resolves.toEqual(exhausted);
    expect(await f.store.pendingOutbox()).toEqual(outbox);
  });
});

describe("ExecutionService obsolete prerequisite failures", () => {
  it.each([
    { boundary: 1, frontier: "queued" },
    { boundary: 2, frontier: "queued" },
    { boundary: 3, frontier: "queued" },
    { boundary: 1, frontier: "needs_review" },
    { boundary: 2, frontier: "needs_review" },
    { boundary: 3, frontier: "needs_review" },
  ])(
    "when failed prerequisite $boundary arrives after a newer worker reaches $frontier should preserve its entire committed frontier",
    async ({ boundary, frontier }) => {
      const f = fixture();
      let initial = await f.create();
      if (frontier === "needs_review")
        for (let i = 0; i < 2; i++)
          initial = await f.service.processOne(ORG, initial.id, "setup-worker");
      const failedRead = failSnapshotReadAt(f, boundary);
      const oldWorker = f.service.processOne(ORG, initial.id, "old-worker");
      await failedRead.reached;
      try {
        const observed = (await f.store.get(ORG, initial.id))!;
        if (boundary > 1)
          expect(observed.attempts.at(-1)?.outcome).toBe(
            boundary === 2 ? "prepared" : "dispatched"
          );
        f.state.now = 32_000;
        const latest = await f.service.processOne(
          ORG,
          initial.id,
          "new-worker"
        );
        expect(latest.state).toBe(frontier);
        expect(latest.leaseOwner).toBeNull();
        expect(latest.blockedReason).toBeNull();
        expect(latest.evidence).toHaveLength(initial.evidence.length + 1);
        expect(latest.attempts).toHaveLength(
          initial.attempts.length + (boundary === 1 ? 1 : 2)
        );
        expect(latest.attempts.at(-1)?.outcome).toBe("succeeded");
        expect(
          latest.events.filter(event => event.type === "lease_recovered")
        ).toHaveLength(boundary === 1 ? 0 : 1);
        if (boundary > 1)
          expect(latest.attempts[initial.attempts.length]).toMatchObject({
            outcome: boundary === 2 ? "failed" : "unknown",
            errorCode:
              boundary === 2 ? "NOT_DISPATCHED" : "UNKNOWN_LOCAL_DISPATCH",
            finishedAt: 32_000,
          });
        const outbox = await f.store.pendingOutbox();
        failedRead.release();
        const returned = await oldWorker;
        expect(returned.revision).toBe(latest.revision);
        expect(returned.fence).toBe(latest.fence);
        expect(returned.attempts).toEqual(latest.attempts);
        expect(returned).toEqual(latest);
        expect(
          returned.events.some(event => event.type === "run_blocked")
        ).toBe(false);
        expect(await f.store.get(ORG, initial.id)).toEqual(latest);
        expect(await f.store.pendingOutbox()).toEqual(outbox);
      } finally {
        failedRead.release();
        await oldWorker;
      }
    }
  );

  it.each([1, 2, 3])(
    "when human pause wins during prerequisite %s should ignore the obsolete failed read without retiring more work",
    async boundary => {
      const f = fixture();
      const initial = await f.create();
      const failedRead = failSnapshotReadAt(f, boundary);
      const worker = f.service.processOne(ORG, initial.id, "old-worker");
      await failedRead.reached;
      try {
        const observed = (await f.store.get(ORG, initial.id))!;
        const controlled = await f.send(observed, "pause");
        expect(controlled.state).toBe(boundary === 3 ? "pausing" : "paused");
        const outbox = await f.store.pendingOutbox();
        failedRead.release();
        const returned = await worker;
        expect(returned.revision).toBe(controlled.revision);
        expect(returned.fence).toBe(controlled.fence);
        expect(returned.attempts).toEqual(controlled.attempts);
        expect(returned.leaseOwner).toBe(controlled.leaseOwner);
        expect(returned.leaseUntil).toBe(controlled.leaseUntil);
        expect(returned).toEqual(controlled);
        expect(
          returned.events.some(event => event.type === "run_blocked")
        ).toBe(false);
        expect(await f.store.get(ORG, initial.id)).toEqual(controlled);
        expect(await f.store.pendingOutbox()).toEqual(outbox);
      } finally {
        failedRead.release();
        await worker;
      }
    }
  );

  it.each([2, 3])(
    "when the replacement worker holds prerequisite %s should preserve its live lease and attempt after the old final read fails",
    async boundary => {
      const f = fixture();
      const initial = await f.create();
      const failedRead = failSnapshotReadAt(f, 3);
      const oldWorker = f.service.processOne(ORG, initial.id, "old-worker");
      await failedRead.reached;
      const reached = gate();
      const resumeNew = gate();
      let newWorker: Promise<ExecutionRun> | undefined;
      try {
        f.state.now = 32_000;
        let reads = 0;
        f.source.snapshot.mockImplementation(async () => {
          if (++reads === boundary) {
            reached.release();
            await resumeNew.promise;
          }
          return snapshot();
        });
        newWorker = f.service.processOne(ORG, initial.id, "new-worker");
        await reached.promise;
        const latest = (await f.store.get(ORG, initial.id))!;
        expect(latest).toMatchObject({
          state: "running",
          leaseOwner: "new-worker",
          leaseUntil: 62_000,
        });
        expect(latest.attempts.at(-1)?.outcome).toBe(
          boundary === 2 ? "prepared" : "dispatched"
        );
        const outbox = await f.store.pendingOutbox();
        failedRead.release();
        const returned = await oldWorker;
        expect(returned.revision).toBe(latest.revision);
        expect(returned.fence).toBe(latest.fence);
        expect(returned.attempts).toEqual(latest.attempts);
        expect(returned).toEqual(latest);
        expect(
          returned.events.some(event => event.type === "run_blocked")
        ).toBe(false);
        expect(await f.store.get(ORG, initial.id)).toEqual(latest);
        expect(await f.store.pendingOutbox()).toEqual(outbox);

        // Duplicate delivery must not even consult prerequisites for a live lease.
        const actorReads = f.source.actor.mock.calls.length;
        const snapshotReads = f.source.snapshot.mock.calls.length;
        await expect(
          f.service.processOne(ORG, initial.id, "duplicate-worker")
        ).resolves.toEqual(latest);
        expect(f.source.actor).toHaveBeenCalledTimes(actorReads);
        expect(f.source.snapshot).toHaveBeenCalledTimes(snapshotReads);
        expect(await f.store.pendingOutbox()).toEqual(outbox);
        resumeNew.release();
        const committed = await newWorker;
        expect(committed.state).toBe("queued");
        expect(committed.attempts.at(-1)?.outcome).toBe("succeeded");
        expect(committed.evidence).toHaveLength(2);
      } finally {
        failedRead.release();
        resumeNew.release();
        await Promise.all([oldWorker, newWorker]);
      }
    }
  );

  it.each([
    { boundary: 2, unavailable: false },
    { boundary: 3, unavailable: false },
    { boundary: 2, unavailable: true },
    { boundary: 3, unavailable: true },
  ])(
    "when prerequisite $boundary fails after lease expiry without takeover should defer accounting to recovery, then retry an unreadable source (source unavailable: $unavailable)",
    async ({ boundary, unavailable }) => {
      const f = fixture();
      const initial = await f.create();
      const failedRead = failSnapshotReadAt(f, boundary);
      const oldWorker = f.service.processOne(ORG, initial.id, "old-worker");
      await failedRead.reached;
      try {
        const expired = (await f.store.get(ORG, initial.id))!;
        const outbox = await f.store.pendingOutbox();
        f.state.now = 32_000;
        failedRead.release();
        const returned = await oldWorker;
        expect(returned.revision).toBe(expired.revision);
        expect(returned.fence).toBe(expired.fence);
        expect(returned.attempts).toEqual(expired.attempts);
        expect(returned).toEqual(expired);
        expect(
          returned.events.some(event => event.type === "run_blocked")
        ).toBe(false);
        expect(await f.store.get(ORG, initial.id)).toEqual(expired);
        expect(await f.store.pendingOutbox()).toEqual(outbox);

        if (unavailable) {
          quietWarnings();
          f.source.snapshot.mockRejectedValueOnce(connectionReset());
        }
        const recovering = f.service.processOne(
          ORG,
          initial.id,
          "recovery-worker"
        );
        // Recovery commits first; an unreadable source then fails the delivery, not the run.
        if (unavailable)
          await expect(recovering).rejects.toMatchObject({ code: "UNAVAILABLE" });
        const recovered = unavailable
          ? (await f.store.get(ORG, initial.id))!
          : await recovering;
        expect(recovered.state).toBe("queued");
        expect(recovered.leaseOwner).toBeNull();
        expect(recovered.attempts[0]).toMatchObject({
          outcome: boundary === 2 ? "failed" : "unknown",
          errorCode:
            boundary === 2 ? "NOT_DISPATCHED" : "UNKNOWN_LOCAL_DISPATCH",
          finishedAt: 32_000,
        });
        expect(recovered.events[expired.events.length]?.type).toBe(
          "lease_recovered"
        );
        expect(
          recovered.events.filter(event => event.type === "lease_recovered")
        ).toHaveLength(1);
        expect(
          recovered.events.filter(event => event.type === "run_blocked")
        ).toHaveLength(0);
        expect(recovered.attempts).toHaveLength(unavailable ? 1 : 2);
        expect(recovered.evidence).toHaveLength(unavailable ? 1 : 2);
        if (unavailable) {
          const resumed = await f.service.processOne(
            ORG,
            initial.id,
            "recovery-worker"
          );
          expect(resumed.attempts).toHaveLength(2);
          expect(resumed.attempts[1].outcome).toBe("succeeded");
        } else expect(recovered.attempts[1].outcome).toBe("succeeded");
      } finally {
        failedRead.release();
        await oldWorker;
      }
    }
  );
});

describe("ExecutionService when a run's history is full", () => {
  it("should block the run as over capacity instead of failing every delivery until its deadline", async () => {
    const f = fixture();
    let run = await f.create();
    // Claim and lose the lease, again and again: two events a round, and no attempt used.
    for (;;) {
      try {
        run = await f.store.transact(ORG, run.id, current =>
          claimRun(current, { workerId: "lost-worker", now: f.state.now, leaseMs: 30_000, expectedVersion: current.revision }));
        f.state.now += 30_000;
        run = await f.store.transact(ORG, run.id, current => recoverExpiredRun(current, { now: f.state.now }));
      } catch (error) {
        expect(error).toMatchObject({ code: "CAPACITY_EXCEEDED" });
        break;
      }
    }
    const full = (await f.store.get(ORG, run.id))!;
    expect(full.events).toHaveLength(EXECUTION_LIMITS.events - EXECUTION_LIMITS.terminalEventReserve);
    expect(full.state).toBe("running");

    const ended = await f.service.processOne(ORG, run.id, "worker");
    expect(ended).toMatchObject({ state: "blocked", blockedReason: "CAPACITY_EXCEEDED", leaseOwner: null });
    expect(ended.events.at(-1)?.type).toBe("run_blocked");
    expect(await f.service.processOne(ORG, run.id, "worker")).toEqual(ended);
  });

  it("should block a run whose attempts pauses have filled at the first delivery that finds it", async () => {
    const f = fixture();
    let run = await f.create();
    for (let i = 0; i < EXECUTION_LIMITS.attempts; i++) {
      // The worker prepares the step, then re-reads the job before dispatching
      // it. The person pauses during that read.
      const reading = gate(), resumeRead = gate();
      let reads = 0;
      f.source.snapshot.mockImplementation(async () => {
        if (++reads === 2) { reading.release(); await resumeRead.promise; }
        return snapshot();
      });
      const delivery = f.service.processOne(ORG, run.id, "worker");
      await reading.promise;
      const paused = await f.send((await f.store.get(ORG, run.id))!, "pause", `pause-${i}`);
      resumeRead.release();
      await delivery;
      expect(paused.attempts.at(-1)).toMatchObject({ outcome: "failed", errorCode: PAUSED_BEFORE_DISPATCH });
      run = await f.send(paused, "resume", `resume-${i}`);
      expect(run.state).toBe("queued");
    }
    f.source.snapshot.mockImplementation(async () => snapshot());
    // Far from its event limit, but no attempt fits: it ends now, not deliveries later.
    expect(run.events.length).toBeLessThan(EXECUTION_LIMITS.events / 2);
    const ended = await f.service.processOne(ORG, run.id, "worker");
    expect(ended).toMatchObject({ state: "blocked", blockedReason: "CAPACITY_EXCEEDED", leaseOwner: null });
    expect(await f.service.processOne(ORG, run.id, "worker")).toEqual(ended);
  });
});

describe("ExecutionService when a person keeps a run open", () => {
  const reads = (f: ReturnType<typeof fixture>) => f.source.snapshot.mock.calls.length;

  it("should read the job once per revision while the page refreshes within the recheck window", async () => {
    const f = fixture();
    const run = await f.create();
    f.source.snapshot.mockClear();
    expect((await f.service.get(OWNER, ORG, run.id)).evidenceCurrent).toBe(true);
    for (let elapsed = 10_000; elapsed < EVIDENCE_RECHECK_MS; elapsed += 10_000) {
      f.state.now += 10_000;
      expect((await f.service.get(OWNER, ORG, run.id)).evidenceCurrent).toBe(true);
    }
    expect(reads(f)).toBe(1);
    f.state.now += 10_000;
    await f.service.get(OWNER, ORG, run.id);
    expect(reads(f)).toBe(2);
  });

  it("should check again as soon as the run changes", async () => {
    const f = fixture();
    const run = await f.create();
    await f.service.get(OWNER, ORG, run.id);
    await f.send(run, "pause");
    f.source.snapshot.mockClear();
    await f.service.get(OWNER, ORG, run.id);
    expect(reads(f)).toBe(1);
  });

  it("should not keep a read that failed", async () => {
    const f = fixture();
    const run = await f.create();
    f.source.snapshot.mockRejectedValueOnce(new ExecutionSourceError("SOURCE_UNAVAILABLE"));
    expect((await f.service.get(OWNER, ORG, run.id)).evidenceCurrent).toBe(false);
    expect((await f.service.get(OWNER, ORG, run.id)).evidenceCurrent).toBe(true);
  });

  it("should never let a kept answer stand in for the check a command makes", async () => {
    const f = fixture();
    let run = await f.create();
    for (let step = 0; step < EXECUTION_STEP_KEYS.length; step++) run = await f.service.processOne(ORG, run.id, "worker");
    expect(run.state).toBe("needs_review");
    expect((await f.service.get(OWNER, ORG, run.id)).evidenceCurrent).toBe(true);
    // The job changes. The page may show the kept answer until the window passes...
    f.state.snapshot.sourceRevision = "changed";
    expect((await f.service.get(OWNER, ORG, run.id)).evidenceCurrent).toBe(true);
    // ...but acknowledging reads the job again, and refuses.
    await expect(f.send(run, "acknowledge")).rejects.toMatchObject({ code: "SOURCE_CHANGED" });
    expect((await f.store.get(ORG, run.id))!.state).toBe("needs_review");
    f.state.now += EVIDENCE_RECHECK_MS;
    expect((await f.service.get(OWNER, ORG, run.id)).evidenceCurrent).toBe(false);
  });

  it("should keep a bounded number of answers and drop the oldest first", async () => {
    const f = fixture();
    const runs: ExecutionRun[] = [];
    for (let i = 0; i <= EVIDENCE_CHECKS_KEPT; i++) runs.push(await f.create(`admission-${i}`));
    f.source.snapshot.mockClear();
    for (const run of runs) await f.service.get(OWNER, ORG, run.id);
    expect(reads(f)).toBe(runs.length);
    await f.service.get(OWNER, ORG, runs.at(-1)!.id);
    expect(reads(f)).toBe(runs.length);
    await f.service.get(OWNER, ORG, runs[0].id);
    expect(reads(f)).toBe(runs.length + 1);
  });

  it("should drop the answer checked longest ago, not one just checked again", async () => {
    const f = fixture();
    const runs: ExecutionRun[] = [];
    for (let i = 0; i <= EVIDENCE_CHECKS_KEPT; i++) runs.push(await f.create(`admission-${i}`));
    const first = runs[0], last = runs.at(-1)!;
    for (const run of runs.slice(0, -1)) await f.service.get(OWNER, ORG, run.id);
    // The first answer expires and is checked again, so it is now the newest.
    f.state.now += EVIDENCE_RECHECK_MS;
    await f.service.get(OWNER, ORG, first.id);
    // One answer too many: the one checked longest ago goes, and that is not the first.
    await f.service.get(OWNER, ORG, last.id);
    f.source.snapshot.mockClear();
    await f.service.get(OWNER, ORG, first.id);
    expect(reads(f)).toBe(0);
  });

  it("should check again rather than trust an answer stamped later than the clock now reads", async () => {
    const f = fixture();
    const run = await f.create();
    await f.service.get(OWNER, ORG, run.id);
    f.source.snapshot.mockClear();
    // The server's clock is set back, for example by a time sync.
    f.state.now -= 1_000;
    await f.service.get(OWNER, ORG, run.id);
    expect(reads(f)).toBe(1);
  });
});

describe("ExecutionService when no worker is running", () => {
  it("should offer people nothing, so no review is admitted to wait for good", async () => {
    const f = fixture();
    const run = await f.create();
    f.state.workerRunning = false;
    f.source.actor.mockClear();
    f.calls.create.mockClear();
    await expect(f.service.access(OWNER, ORG)).resolves.toMatchObject({
      enabled: false,
      canOperate: false,
      reason: "Durable investigations are not running: no worker has started.",
    });
    expect(f.source.actor).not.toHaveBeenCalled();
    await expect(f.create("while-stopped")).rejects.toMatchObject({ code: "DISABLED" });
    await expect(f.service.list(OWNER, ORG)).rejects.toMatchObject({ code: "DISABLED" });
    await expect(f.service.get(OWNER, ORG, run.id)).rejects.toMatchObject({ code: "DISABLED" });
    await expect(f.send(run, "pause")).rejects.toMatchObject({ code: "DISABLED" });
    expect(f.calls.create).not.toHaveBeenCalled();
    f.state.workerRunning = true;
    await expect(f.service.access(OWNER, ORG)).resolves.toMatchObject({ enabled: true, canOperate: true });
  });

  it("should still let a worker finishing its delivery see the owner's access", async () => {
    const f = fixture();
    const run = await f.create();
    // A stopping worker has left the registry while its last delivery runs.
    f.state.workerRunning = false;
    const progressed = await f.service.processOne(ORG, run.id, "worker");
    expect(progressed).toMatchObject({ state: "queued", blockedReason: null });
    expect(progressed.steps[0].status).toBe("completed");
  });

  it("should still report the feature not activated when the flags are off", async () => {
    const f = fixture();
    f.state.enrollment = { enabled: false, tenants: new Set(), operators: new Set() };
    f.state.workerRunning = false;
    await expect(f.service.access(OWNER, ORG)).resolves.toMatchObject({
      enabled: false,
      reason: "Durable investigations are not activated.",
    });
  });
});
