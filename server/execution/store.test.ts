import { describe, expect, it, vi } from "vitest";
import type { Pool } from "mysql2/promise";
import {
  EXECUTION_STEP_KEYS,
  EXECUTION_VERSION,
  type ExecutionRun,
} from "../../shared/durableExecution";
import {
  createSqlExecutionStore,
  ExecutionStoreError,
  MemoryExecutionStore,
} from "./store";

const digest = "a".repeat(64);
function fixture(overrides: Partial<ExecutionRun> = {}): ExecutionRun {
  return {
    id: "run-one",
    organizationId: 11,
    requestKey: "request-one",
    requestDigest: digest,
    workflowVersion: EXECUTION_VERSION,
    snapshot: {
      schemaVersion: 1,
      kind: "completed_job",
      organizationId: 11,
      jobId: 7,
      sourceRevision: "synthetic-v1",
      engineVersion: "synthetic",
      currency: "NGN",
      sourceCount: 3,
      targetCount: 3,
      matchedCount: 2,
      exceptionCount: 1,
      exceptionIds: [71],
    },
    snapshotDigest: digest,
    state: "queued",
    revision: 0,
    ownerUserId: 15,
    createdAt: 1000,
    updatedAt: 1000,
    deadlineAt: 10000,
    leaseOwner: null,
    leaseUntil: null,
    fence: 0,
    steps: EXECUTION_STEP_KEYS.map(key => ({
      key,
      status: "pending",
      inputDigest: digest,
      outputDigest: null,
      completedAt: null,
    })),
    attempts: [],
    evidence: [
      {
        id: "input-one",
        kind: "input_snapshot",
        digest,
        stepKey: null,
        createdAt: 1000,
        summary: "Synthetic counts only.",
      },
    ],
    events: [
      {
        id: "event-one",
        sequence: 1,
        type: "created",
        at: 1000,
        actorId: 15,
        summary: "Queued synthetic execution.",
      },
    ],
    commandReceipts: [],
    reviewPack: null,
    blockedReason: null,
    acknowledgedBy: null,
    acknowledgedAt: null,
    ...overrides,
  };
}
function advance(run: ExecutionRun): ExecutionRun {
  run.revision++;
  run.updatedAt++;
  run.events.push({
    id: `event-${run.id}-${run.events.length + 1}`,
    sequence: run.events.length + 1,
    type: "transition",
    at: run.updatedAt,
    actorId: null,
    summary: "Synthetic transition.",
  });
  return run;
}
function claim(run: ExecutionRun): ExecutionRun {
  if (run.leaseUntil !== null && run.leaseUntil > 1000) return run;
  advance(run);
  run.state = "running";
  run.leaseOwner = "worker-one";
  run.leaseUntil = 2000;
  run.fence++;
  run.steps[0].status = "running";
  run.attempts.push({
    id: "attempt-one",
    stepKey: "verify_snapshot",
    number: 1,
    fence: run.fence,
    invocationKey: "invocation-one",
    outcome: "prepared",
    startedAt: 1001,
    finishedAt: null,
    errorCode: null,
  });
  return run;
}

describe("MemoryExecutionStore", () => {
  it("when recovery scans queued and leased runs should return only due nonterminal identities with current revisions", async () => {
    const store = new MemoryExecutionStore();
    const variants: Array<Partial<ExecutionRun>> = [
      { id: "queued-now" },
      { id: "future", updatedAt: 3000 },
      {
        id: "expired",
        state: "running",
        leaseOwner: "worker",
        leaseUntil: 1500,
      },
      {
        id: "leased",
        state: "running",
        leaseOwner: "worker",
        leaseUntil: 4000,
      },
      ...(
        [
          "paused",
          "needs_review",
          "completed",
          "cancelled",
          "blocked",
          "failed",
        ] as const
      ).map(state => ({ id: state, state })),
    ];
    for (const variant of variants) {
      const run = fixture({ ...variant, requestKey: `request-${variant.id}` });
      run.events[0].id = `event-${variant.id}`;
      run.evidence[0].id = `evidence-${variant.id}`;
      await store.create(run);
    }
    expect(await store.listRecoverable(999)).toEqual([]);
    expect(await store.listRecoverable(2000)).toEqual([
      { organizationId: 11, runId: "queued-now", revision: 0 },
      { organizationId: 11, runId: "expired", revision: 0 },
    ]);
    await store.transact(11, "queued-now", advance);
    expect(await store.listRecoverable(2000, 1)).toEqual([
      { organizationId: 11, runId: "queued-now", revision: 1 },
    ]);
    await expect(store.listRecoverable(NaN)).rejects.toMatchObject({
      code: "INVALID_AGGREGATE",
    });
  });

  it("when admission races should return the one existing run and publish its event once", async () => {
    const store = new MemoryExecutionStore();
    const runs = await Promise.all(
      Array.from({ length: 20 }, (_, n) =>
        store.create(fixture({ id: `candidate-${n}` }))
      )
    );
    expect(new Set(runs.map(run => run.id)).size).toBe(1);
    expect(await store.list(11)).toHaveLength(1);
    expect(await store.pendingOutbox()).toHaveLength(1);
  });

  it("when a request key has a different digest should throw a safe typed conflict", async () => {
    const store = new MemoryExecutionStore();
    await store.create(fixture());
    const error = await store
      .create(fixture({ requestDigest: "b".repeat(64) }))
      .catch(error => error);
    expect(error).toBeInstanceOf(ExecutionStoreError);
    expect(error.code).toBe("REQUEST_KEY_CONFLICT");
    expect(error.message).not.toContain(digest);
    expect(await store.pendingOutbox()).toHaveLength(1);
  });

  it("when competing workers claim should serialize their mutations on the current snapshot", async () => {
    const store = new MemoryExecutionStore();
    await store.create(fixture());
    const runs = await Promise.all(
      Array.from({ length: 20 }, () => store.transact(11, "run-one", claim))
    );
    expect(
      runs.every(
        run =>
          run.fence === 1 && run.attempts.length === 1 && run.revision === 1
      )
    ).toBe(true);
    expect(await store.pendingOutbox()).toHaveLength(2);
  });

  it("when caller mutates input returned snapshots or retained callback references should keep stored history isolated", async () => {
    const store = new MemoryExecutionStore();
    const input = fixture();
    const created = await store.create(input);
    input.events[0].summary = "input tamper";
    created.snapshot.exceptionIds.push(99);
    const fetched = (await store.get(11, "run-one"))!;
    fetched.evidence[0].summary = "read tamper";
    const listed = await store.list(11);
    listed[0].events.length = 0;
    let retained!: ExecutionRun;
    const updated = await store.transact(11, "run-one", run => {
      retained = run;
      return advance(run);
    });
    retained.events[0].summary = "callback tamper";
    updated.events[0].summary = "return tamper";
    const final = (await store.get(11, "run-one"))!;
    expect(final.snapshot.exceptionIds).toEqual([71]);
    expect(final.events[0].summary).toBe("Queued synthetic execution.");
    expect(final.evidence[0].summary).toBe("Synthetic counts only.");
  });

  it("when a mutation throws should roll back aggregate and outbox and release its lock", async () => {
    const store = new MemoryExecutionStore();
    const original = await store.create(fixture());
    await expect(
      store.transact(11, "run-one", run => {
        advance(run);
        throw new Error("synthetic rollback");
      })
    ).rejects.toThrow("synthetic rollback");
    expect(await store.get(11, "run-one")).toEqual(original);
    expect(await store.pendingOutbox()).toHaveLength(1);
    expect((await store.transact(11, "run-one", advance)).revision).toBe(1);
  });

  it.each(["replace", "delete", "reorder"])(
    "when a mutation tries to %s historical events should reject it atomically",
    async mode => {
      const store = new MemoryExecutionStore();
      await store.create(fixture());
      await store.transact(11, "run-one", advance);
      const original = await store.get(11, "run-one");
      await expect(
        store.transact(11, "run-one", run => {
          advance(run);
          if (mode === "replace") run.events[0].summary = "tampered";
          if (mode === "delete") run.events.splice(0, 1);
          if (mode === "reorder")
            [run.events[0], run.events[1]] = [run.events[1], run.events[0]];
          return run;
        })
      ).rejects.toMatchObject({ code: "INVALID_AGGREGATE" });
      expect(await store.get(11, "run-one")).toEqual(original);
      expect(await store.pendingOutbox()).toHaveLength(2);
    }
  );

  it("when evidence or a terminal attempt is edited should preserve its frozen history", async () => {
    const store = new MemoryExecutionStore();
    await store.create(fixture());
    await store.transact(11, "run-one", claim);
    await store.transact(11, "run-one", run => {
      advance(run);
      run.attempts[0].outcome = "succeeded";
      run.attempts[0].finishedAt = 1002;
      return run;
    });
    await expect(
      store.transact(11, "run-one", run => {
        advance(run);
        run.evidence[0].summary = "changed";
        return run;
      })
    ).rejects.toMatchObject({ code: "INVALID_AGGREGATE" });
    await expect(
      store.transact(11, "run-one", run => {
        advance(run);
        run.attempts[0].outcome = "prepared";
        return run;
      })
    ).rejects.toMatchObject({ code: "INVALID_AGGREGATE" });
    await expect(
      store.transact(11, "run-one", run => {
        advance(run);
        run.attempts[0].invocationKey = "different";
        return run;
      })
    ).rejects.toMatchObject({ code: "INVALID_AGGREGATE" });
    expect(await store.pendingOutbox()).toHaveLength(3);
  });

  it("when mutations omit events or use stale revisions should reject without changing projections", async () => {
    const store = new MemoryExecutionStore();
    await store.create(fixture());
    await expect(
      store.transact(11, "run-one", run => {
        run.revision++;
        run.state = "running";
        return run;
      })
    ).rejects.toMatchObject({ code: "INVALID_AGGREGATE" });
    await expect(
      store.transact(11, "run-one", run => {
        advance(run);
        run.revision = 3;
        return run;
      })
    ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
    expect((await store.get(11, "run-one"))!.revision).toBe(0);
    expect(await store.pendingOutbox()).toHaveLength(1);
  });

  it("when another tenant reuses identities should remain independent and scoped", async () => {
    const store = new MemoryExecutionStore();
    await store.create(fixture());
    expect(await store.get(12, "run-one")).toBeNull();
    expect(await store.list(12)).toEqual([]);
    await expect(store.transact(12, "run-one", advance)).rejects.toMatchObject({
      code: "RUN_NOT_FOUND",
    });
    const other = fixture({ organizationId: 12 });
    other.snapshot.organizationId = 12;
    await store.create(other);
    await expect(
      store.transact(11, "run-one", run => {
        advance(run);
        run.organizationId = 12;
        run.snapshot.organizationId = 12;
        return run;
      })
    ).rejects.toMatchObject({ code: "INVALID_AGGREGATE" });
    expect((await store.list(11)).map(run => run.organizationId)).toEqual([11]);
    expect((await store.list(12)).map(run => run.organizationId)).toEqual([12]);
    expect(await store.pendingOutbox()).toHaveLength(2);
  });

  it("when an invocation collides within a tenant should reject the entire transaction", async () => {
    const store = new MemoryExecutionStore();
    await store.create(fixture());
    await store.transact(11, "run-one", claim);
    const other = fixture({ id: "run-two", requestKey: "request-two" });
    other.events[0].id = "event-two";
    other.evidence[0].id = "input-two";
    await store.create(other);
    await expect(store.transact(11, "run-two", claim)).rejects.toMatchObject({
      code: "IDENTITY_CONFLICT",
    });
    expect((await store.get(11, "run-two"))!.attempts).toHaveLength(0);
    expect(await store.pendingOutbox()).toHaveLength(3);
  });

  it("when dispatch repeats should mark only the selected durable event and retain history", async () => {
    const store = new MemoryExecutionStore();
    await store.create(fixture());
    await store.transact(11, "run-one", advance);
    const pending = await store.pendingOutbox(1);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      organizationId: 11,
      runId: "run-one",
      eventSequence: 1,
    });
    await store.markDispatched(pending[0].id);
    await store.markDispatched(pending[0].id);
    await store.markDispatched("unknown");
    expect(
      (await store.pendingOutbox()).map(entry => entry.eventSequence)
    ).toEqual([2]);
    expect((await store.get(11, "run-one"))!.events).toHaveLength(2);
  });

  it("when request keys differ only by case should preserve case-sensitive admission", async () => {
    const store = new MemoryExecutionStore();
    await store.create(fixture());
    const second = fixture({ id: "run-two", requestKey: "Request-one" });
    second.events[0].id = "event-two";
    second.evidence[0].id = "input-two";
    await store.create(second);
    expect(await store.list(11)).toHaveLength(2);
  });

  it("when an aggregate has duplicate step invocation or event sequence should reject admission without an outbox", async () => {
    const store = new MemoryExecutionStore();
    const duplicateStep = fixture();
    duplicateStep.steps.push({ ...duplicateStep.steps[0] });
    await expect(store.create(duplicateStep)).rejects.toMatchObject({
      code: "INVALID_AGGREGATE",
    });
    const wrongSequence = fixture();
    wrongSequence.events[0].sequence = 2;
    await expect(store.create(wrongSequence)).rejects.toMatchObject({
      code: "INVALID_AGGREGATE",
    });
    expect(await store.list(11)).toHaveLength(0);
    expect(await store.pendingOutbox()).toHaveLength(0);
  });
});

describe("SQL store dependency and redaction boundary", () => {
  it("when a store is constructed should not construct connect or query any pool", () => {
    const pool = { execute: vi.fn(), getConnection: vi.fn() };
    createSqlExecutionStore(pool as unknown as Pool);
    expect(pool.execute).not.toHaveBeenCalled();
    expect(pool.getConnection).not.toHaveBeenCalled();
  });
  it("when SQL GET fails should expose no query parameters driver cause or SQL text", async () => {
    const driverError = Object.assign(
      new Error(
        "SELECT secret FROM secret WHERE tenant=12 AND payload='SENSITIVE'"
      ),
      {
        sql: "secret query",
        sqlMessage: "SENSITIVE",
        parameters: ["SENSITIVE"],
      }
    );
    const pool = { execute: vi.fn().mockRejectedValue(driverError) };
    const store = createSqlExecutionStore(pool as unknown as Pool);
    const error = await store.get(12, "SENSITIVE").catch(error => error);
    expect(error).toBeInstanceOf(ExecutionStoreError);
    expect(error.code).toBe("STORE_UNAVAILABLE");
    expect(error.message).toBe("Execution store unavailable.");
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toMatch(
      /SENSITIVE|SELECT|parameters|secret/
    );
  });
  it("when given a way to reach a pool should look it up for each use and never before", async () => {
    const pool = { execute: vi.fn().mockResolvedValue([[]]) };
    const reach = vi.fn().mockResolvedValue(pool);
    const store = createSqlExecutionStore(reach);
    expect(reach).not.toHaveBeenCalled();
    expect(await store.get(12, "run-1")).toBeNull();
    expect(await store.pendingOutbox()).toEqual([]);
    expect(reach).toHaveBeenCalledTimes(2);
    expect(pool.execute).toHaveBeenCalledTimes(2);
  });
  it("when the pool cannot be reached should expose nothing of why", async () => {
    const reach = vi
      .fn()
      .mockRejectedValue(new Error("mysql://user:SENSITIVE@db.internal/app"));
    const store = createSqlExecutionStore(reach);
    // A plain read, and a write that opens a transaction.
    for (const attempt of [store.get(12, "run-1"), store.create(fixture())]) {
      const error = await attempt.catch(error => error);
      expect(error).toBeInstanceOf(ExecutionStoreError);
      expect(error.code).toBe("STORE_UNAVAILABLE");
      expect(JSON.stringify(error)).not.toMatch(/SENSITIVE|mysql:|internal/);
    }
  });
});
