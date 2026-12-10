import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { lstat, readFile, realpath } from "node:fs/promises";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { createAppPool } from "../dbSession";
import { classifyDatabaseTarget } from "../dbTarget";
import {
  admitRun,
  claimRun,
  prepareAttempt,
  dispatchAttempt,
  completeAttempt,
  ExecutionError,
} from "./core";
import { executeActivity } from "./activities";
import {
  EXECUTION_STEP_KEYS,
  EXECUTION_VERSION,
  type ExecutionRun,
} from "../../shared/durableExecution";
import { createSqlExecutionStore, type ExecutionStore } from "./store";

// Two ways in, each a throwaway server by construction:
//  - EXECUTION_TEST_MYSQL_SOCKET: a private instance with TCP disabled, checked below;
//  - a DATABASE_URL naming a loopback host: CI's own MySQL, by the rule every
//    *.db.test.ts follows (server/dbTarget.ts). The local .env names production,
//    and classifyDatabaseTarget refuses any host it cannot prove is local.
// Either way the suite creates and drops only `reconcileai_execution_synthetic`,
// never the database the URL names. Until #261 only the socket opted in, so CI
// never ran these tests against a real database.
const socketPath = process.env.EXECUTION_TEST_MYSQL_SOCKET;
const databaseUrl = process.env.DATABASE_URL;
const loopbackUrl =
  !socketPath && databaseUrl && classifyDatabaseTarget(databaseUrl).local
    ? databaseUrl
    : null;
const database = "reconcileai_execution_synthetic";
const allowedSocket = "/tmp/rai-exec-mysql/mysql.sock";
const digest = "a".repeat(64);
function syntheticUri(withDatabase: boolean): string {
  if (socketPath)
    return `mysql://root@localhost/${withDatabase ? database : ""}?socketPath=${encodeURIComponent(allowedSocket)}&connectionLimit=8&multipleStatements=false`;
  const url = new URL(loopbackUrl!);
  url.pathname = withDatabase ? `/${database}` : "/";
  url.search = "connectionLimit=8&multipleStatements=false";
  return url.toString();
}
function fixture(id = "synthetic-run", organizationId = 201): ExecutionRun {
  return {
    id,
    organizationId,
    requestKey: `request-${id}`,
    requestDigest: digest,
    workflowVersion: EXECUTION_VERSION,
    snapshot: {
      schemaVersion: 1,
      kind: "completed_job",
      organizationId,
      jobId: 77,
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
        id: `evidence-${id}`,
        kind: "input_snapshot",
        digest,
        stepKey: null,
        createdAt: 1000,
        summary: "Synthetic input counts.",
      },
    ],
    events: [
      {
        id: `event-${id}-1`,
        sequence: 1,
        type: "created",
        at: 1000,
        actorId: 15,
        summary: "Synthetic queued execution.",
      },
    ],
    commandReceipts: [],
    reviewPack: null,
    blockedReason: null,
    acknowledgedBy: null,
    acknowledgedAt: null,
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
  run.fence++;
  run.leaseOwner = "worker-synthetic";
  run.leaseUntil = 2000;
  run.steps[0].status = "running";
  run.attempts.push({
    id: `attempt-${run.id}`,
    stepKey: "verify_snapshot",
    number: 1,
    fence: run.fence,
    invocationKey: "synthetic-invocation",
    outcome: "prepared",
    startedAt: 1001,
    finishedAt: null,
    errorCode: null,
  });
  return run;
}

// The missing gate skips the whole suite before any socket/database operation.
describe.skipIf(!socketPath && !loopbackUrl)(
  "SQL execution store on explicitly isolated synthetic MySQL",
  () => {
    let admin: PoolConnection | undefined;
    let adminPool: Pool | undefined;
    let pool: Pool;
    let store: ExecutionStore;
    let authorized = false;

    beforeAll(async () => {
      if (socketPath) {
        if (socketPath !== allowedSocket)
          throw new Error(
            "Synthetic MySQL requires the exact approved private Unix socket."
          );
        if (
          (await realpath("/tmp/rai-exec-mysql")) !== "/tmp/rai-exec-mysql" ||
          !(await lstat(socketPath)).isSocket() ||
          (await lstat(socketPath)).isSymbolicLink()
        ) {
          throw new Error(
            "Synthetic MySQL socket must be a real socket in the approved non-symlink directory."
          );
        }
      }
      adminPool = createAppPool(syntheticUri(false)).promise();
      admin = await adminPool.getConnection();
      if (socketPath) {
        const [isolation] = await admin.execute<
          (RowDataPacket & { disabled: number })[]
        >("SELECT @@skip_networking AS disabled");
        if (Number(isolation[0]?.disabled) !== 1)
          throw new Error("Synthetic MySQL must have TCP networking disabled.");
      }
      authorized = true;
      // This literal is the only database the suite may create or drop.
      await admin.query(
        "DROP DATABASE IF EXISTS `reconcileai_execution_synthetic`"
      );
      await admin.query(
        "CREATE DATABASE `reconcileai_execution_synthetic` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"
      );
      await admin.changeUser({ database });
      const sql = (
        await readFile(
          new URL("../../docs/execution/SCHEMA_REVIEW.sql", import.meta.url),
          "utf8"
        )
      )
        .split("\n")
        .filter(line => !line.trimStart().startsWith("--"))
        .join("\n");
      for (const statement of sql
        .split(";")
        .map(statement => statement.trim())
        .filter(Boolean))
        await admin.query(statement);
      // Repeat candidate DDL to verify non-destructive idempotence, not migration registration.
      for (const statement of sql
        .split(";")
        .map(statement => statement.trim())
        .filter(Boolean))
        await admin.query(statement);
      pool = createAppPool(syntheticUri(true)).promise();
      // Reached through a lookup, as the runtime reaches the server's own pool,
      // so every test below runs that path. The restart test uses a plain pool.
      store = createSqlExecutionStore(async () => pool);
    }, 30000);

    beforeEach(async () => {
      for (const table of [
        "execution_outbox",
        "execution_events",
        "execution_evidence",
        "execution_attempts",
        "execution_steps",
        "execution_runs",
      ])
        await admin!.query(`DELETE FROM ${table}`);
    });
    afterEach(async () => {
      if (!authorized) return;
      await admin!.query("DROP TRIGGER IF EXISTS synthetic_reject_outbox");
      await admin!.query("DROP TRIGGER IF EXISTS synthetic_reject_evidence");
    });
    afterAll(async () => {
      await pool?.end();
      try {
        if (authorized)
          await admin!.query(
            "DROP DATABASE IF EXISTS `reconcileai_execution_synthetic`"
          );
      } finally {
        admin?.release();
        await adminPool?.end();
      }
    });

    async function counts(): Promise<Record<string, number>> {
      const counts: Record<string, number> = {};
      for (const table of [
        "execution_runs",
        "execution_steps",
        "execution_attempts",
        "execution_evidence",
        "execution_events",
        "execution_outbox",
      ]) {
        const [rows] = await admin!.query<
          (RowDataPacket & { count: number })[]
        >(`SELECT COUNT(*) AS count FROM ${table}`);
        counts[table] = Number(rows[0].count);
      }
      return counts;
    }

    it("when create is repeated or raced should admit one aggregate and one initial outbox event", async () => {
      const base = fixture();
      const admitted = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          store.create({ ...structuredClone(base), id: `candidate-${index}` })
        )
      );
      expect(new Set(admitted.map(run => run.id)).size).toBe(1);
      await expect(
        store.create({ ...base, requestDigest: "b".repeat(64) })
      ).rejects.toMatchObject({ code: "REQUEST_KEY_CONFLICT" });
      expect(await counts()).toEqual({
        execution_runs: 1,
        execution_steps: 3,
        execution_attempts: 0,
        execution_evidence: 1,
        execution_events: 1,
        execution_outbox: 1,
      });
    });

    it("when recovery scans queued and expired leases should return due current revisions and exclude terminal runs", async () => {
      const queued = fixture("queued-now");
      const expired = fixture("expired");
      expired.state = "running";
      expired.leaseOwner = "worker";
      expired.leaseUntil = 1500;
      const leased = fixture("leased");
      leased.state = "running";
      leased.leaseOwner = "worker";
      leased.leaseUntil = 4000;
      const future = fixture("future");
      future.updatedAt = 3000;
      for (const run of [queued, expired, leased, future])
        await store.create(run);
      for (const state of [
        "paused",
        "needs_review",
        "completed",
        "blocked",
        "failed",
        "cancelled",
      ] as const) {
        const run = fixture(state);
        run.state = state;
        await store.create(run);
      }
      expect(await store.listRecoverable(999)).toEqual([]);
      expect(await store.listRecoverable(2000)).toEqual([
        { organizationId: 201, runId: "queued-now", revision: 0 },
        { organizationId: 201, runId: "expired", revision: 0 },
      ]);
      await store.transact(201, "queued-now", advance);
      expect(await store.listRecoverable(2000, 1)).toEqual([
        { organizationId: 201, runId: "queued-now", revision: 1 },
      ]);
      const [rows] = await admin!.query<RowDataPacket[]>(
        "SELECT wake_at FROM execution_runs WHERE organization_id=201 AND id='expired'"
      );
      expect(rows[0].wake_at).toBe(1500);
    });

    it("when workers compete through injected mutate should lock the row and claim exactly once", async () => {
      await store.create(fixture());
      const claims = await Promise.all(
        Array.from({ length: 16 }, () =>
          store.transact(201, "synthetic-run", claim)
        )
      );
      expect(
        claims.every(
          run =>
            run.revision === 1 && run.fence === 1 && run.attempts.length === 1
        )
      ).toBe(true);
      const [attempts] = await admin!.query<RowDataPacket[]>(
        "SELECT outcome,fence,invocation_key FROM execution_attempts WHERE organization_id=201"
      );
      expect(attempts).toHaveLength(1);
      expect(attempts[0]).toMatchObject({
        outcome: "prepared",
        fence: 1,
        invocation_key: "synthetic-invocation",
      });
      const [steps] = await admin!.query<RowDataPacket[]>(
        "SELECT status FROM execution_steps WHERE organization_id=201 AND step_key='verify_snapshot'"
      );
      expect(steps[0].status).toBe("running");
      expect(await store.pendingOutbox()).toHaveLength(2);
    });

    it("when a mutator throws should roll back and permit the next locked transaction", async () => {
      const original = await store.create(fixture());
      await expect(
        store.transact(201, original.id, run => {
          advance(run);
          throw new Error("synthetic rollback only");
        })
      ).rejects.toMatchObject({ code: "STORE_UNAVAILABLE" });
      expect(await store.get(201, original.id)).toEqual(original);
      expect(await store.pendingOutbox()).toHaveLength(1);
      expect((await store.transact(201, original.id, advance)).revision).toBe(
        1
      );
    });

    it("when an outbox projection insert fails should roll back snapshot events and step attempt projections atomically", async () => {
      const original = await store.create(fixture());
      const before = await counts();
      await admin!.query(
        "CREATE TRIGGER synthetic_reject_outbox BEFORE INSERT ON execution_outbox FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic outbox failure'"
      );
      await expect(
        store.transact(201, original.id, claim)
      ).rejects.toMatchObject({ code: "STORE_UNAVAILABLE" });
      expect(await store.get(201, original.id)).toEqual(original);
      expect(await counts()).toEqual(before);
      await admin!.query("DROP TRIGGER synthetic_reject_outbox");
      expect((await store.transact(201, original.id, claim)).revision).toBe(1);
    });

    it("when initial evidence projection fails should leave no partial admission or delivery record", async () => {
      await admin!.query(
        "CREATE TRIGGER synthetic_reject_evidence BEFORE INSERT ON execution_evidence FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic evidence failure'"
      );
      await expect(store.create(fixture())).rejects.toMatchObject({
        code: "STORE_UNAVAILABLE",
      });
      expect(Object.values(await counts()).every(count => count === 0)).toBe(
        true
      );
    });

    it("when a past event evidence or revision changes should reject and retain normalized history", async () => {
      const original = await store.create(fixture());
      await expect(
        store.transact(201, original.id, run => {
          advance(run);
          run.events[0].summary = "mutated";
          return run;
        })
      ).rejects.toMatchObject({ code: "INVALID_AGGREGATE" });
      await expect(
        store.transact(201, original.id, run => {
          advance(run);
          run.evidence[0].digest = "b".repeat(64);
          return run;
        })
      ).rejects.toMatchObject({ code: "INVALID_AGGREGATE" });
      await expect(
        store.transact(201, original.id, run => {
          advance(run);
          run.revision = 100;
          return run;
        })
      ).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
      expect(await store.get(201, original.id)).toEqual(original);
      expect(await store.pendingOutbox()).toHaveLength(1);
      const [events] = await admin!.query<RowDataPacket[]>(
        "SELECT summary FROM execution_events"
      );
      expect(events[0].summary).toBe(original.events[0].summary);
    });

    it("when tenant identity or request source is mutated should reject and never read a neighboring tenant", async () => {
      await store.create(fixture());
      expect(await store.get(202, "synthetic-run")).toBeNull();
      expect(await store.list(202)).toEqual([]);
      await expect(
        store.transact(202, "synthetic-run", advance)
      ).rejects.toMatchObject({ code: "RUN_NOT_FOUND" });
      await store.create(fixture("synthetic-run", 202));
      await expect(
        store.transact(201, "synthetic-run", run => {
          advance(run);
          run.organizationId = 202;
          run.snapshot.organizationId = 202;
          return run;
        })
      ).rejects.toMatchObject({ code: "INVALID_AGGREGATE" });
      await expect(
        store.transact(201, "synthetic-run", run => {
          advance(run);
          run.requestKey = "tampered";
          return run;
        })
      ).rejects.toMatchObject({ code: "INVALID_AGGREGATE" });
      expect((await store.list(201)).map(run => run.organizationId)).toEqual([
        201,
      ]);
      expect((await store.list(202)).map(run => run.organizationId)).toEqual([
        202,
      ]);
    });

    it("when an invocation is reused within a tenant should roll back while other tenants remain independent", async () => {
      await store.create(fixture());
      await store.transact(201, "synthetic-run", claim);
      await store.create(fixture("second-run"));
      await expect(
        store.transact(201, "second-run", claim)
      ).rejects.toMatchObject({ code: "IDENTITY_CONFLICT" });
      expect((await store.get(201, "second-run"))!.revision).toBe(0);
      await store.create(fixture("synthetic-run", 202));
      await store.transact(202, "synthetic-run", claim);
      expect((await counts()).execution_attempts).toBe(2);
    });

    it("when real core admission claim prepare dispatch and completion are persisted should survive reopen and preserve safe stale-revision errors", async () => {
      const admitted = admitRun({
        id: "core-roundtrip",
        organizationId: 201,
        requestKey: "core-roundtrip-request",
        snapshot: fixture().snapshot,
        actorId: 15,
        now: 1000,
        deadlineAt: 10000,
      });
      let run = await store.create(admitted);
      await expect(
        store.transact(201, run.id, current =>
          claimRun(current, {
            workerId: "worker-core",
            now: 1001,
            leaseMs: 1000,
            expectedVersion: current.revision + 1,
          })
        )
      ).rejects.toBeInstanceOf(ExecutionError);
      await expect(
        store.transact(201, run.id, current =>
          claimRun(current, {
            workerId: "worker-core",
            now: 1001,
            leaseMs: 1000,
            expectedVersion: current.revision + 1,
          })
        )
      ).rejects.toMatchObject({
        code: "REVISION_CONFLICT",
        message: "REVISION_CONFLICT",
      });
      expect(await store.get(201, run.id)).toEqual(admitted);
      expect(await store.pendingOutbox()).toHaveLength(1);
      run = await store.transact(201, run.id, current =>
        claimRun(current, {
          workerId: "worker-core",
          now: 1001,
          leaseMs: 1000,
          expectedVersion: current.revision,
        })
      );
      const attempt = {
        workerId: "worker-core",
        fence: run.fence,
        attemptId: "core-attempt",
        now: 1002,
      };
      run = await store.transact(201, run.id, current =>
        prepareAttempt(current, attempt)
      );
      run = await store.transact(201, run.id, current =>
        dispatchAttempt(current, { ...attempt, now: 1003 })
      );
      run = await store.transact(201, run.id, current =>
        completeAttempt(current, {
          ...attempt,
          now: 1004,
          output: executeActivity(current.snapshot, "verify_snapshot"),
        })
      );
      expect(run.state).toBe("queued");
      expect(run.revision).toBe(5);
      expect(run.steps[0].status).toBe("completed");
      expect(run.attempts[0].outcome).toBe("succeeded");
      expect(run.evidence).toHaveLength(2);
      expect(await store.pendingOutbox()).toHaveLength(5);
      await pool.end();
      pool = createAppPool(syntheticUri(true)).promise();
      store = createSqlExecutionStore(pool);
      expect(await store.get(201, run.id)).toEqual(run);
      expect(await counts()).toEqual({
        execution_runs: 1,
        execution_steps: 3,
        execution_attempts: 1,
        execution_evidence: 2,
        execution_events: 5,
        execution_outbox: 5,
      });
    });

    it("when pool and repository are reopened should preserve snapshot projections and dispatch acknowledgements", async () => {
      await store.create(fixture());
      await store.transact(201, "synthetic-run", claim);
      await store.transact(201, "synthetic-run", run => {
        advance(run);
        run.attempts[0].outcome = "succeeded";
        run.attempts[0].finishedAt = 1002;
        run.steps[0].status = "completed";
        run.steps[0].outputDigest = digest;
        run.steps[0].completedAt = 1002;
        run.evidence.push({
          id: "checkpoint-one",
          kind: "checkpoint",
          digest,
          stepKey: "verify_snapshot",
          createdAt: 1002,
          summary: "Synthetic checkpoint.",
        });
        return run;
      });
      const expected = await store.get(201, "synthetic-run");
      const entries = await store.pendingOutbox();
      expect(entries.map(entry => entry.eventSequence).sort()).toEqual([
        1, 2, 3,
      ]);
      await store.markDispatched(entries[0].id);
      await store.markDispatched(entries[0].id);
      await pool.end();
      pool = createAppPool(syntheticUri(true)).promise();
      store = createSqlExecutionStore(pool);
      expect(await store.get(201, "synthetic-run")).toEqual(expected);
      expect(await store.pendingOutbox()).toHaveLength(2);
      const [attempts] = await admin!.query<RowDataPacket[]>(
        "SELECT outcome,finished_at FROM execution_attempts"
      );
      expect(attempts[0]).toMatchObject({
        outcome: "succeeded",
        finished_at: 1002,
      });
      expect((await counts()).execution_evidence).toBe(2);
    });

    it("when case-sensitive request keys differ should not collapse their admission", async () => {
      await store.create(fixture());
      const second = fixture("second-run");
      second.requestKey = "Request-synthetic-run";
      await store.create(second);
      expect(await store.list(201)).toHaveLength(2);
    });
  }
);
