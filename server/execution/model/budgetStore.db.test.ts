import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { lstat, readFile, realpath } from "node:fs/promises";
import type { Pool, PoolConnection, RowDataPacket } from "mysql2/promise";
import { createAppPool } from "../../dbSession";
import { classifyDatabaseTarget } from "../../dbTarget";
import { createSqlBudgetStore } from "./budgetStore";
import { createSqlExecutionStore } from "../store";
import { executeActivity } from "../activities";
import { admitRun, applyCommand, blockRun, claimRun, completeAttempt, dispatchAttempt,
  failAttempt, prepareAttempt, recoverExpiredRun } from "../core";
import type { ExecutionRun } from "../../../shared/durableExecution";
import { createAttemptBudgetReconciler } from "./attemptClosure";
import { createUnconfirmedMonitor, type OwnerAlert } from "./unconfirmed";
import {
  UNCONFIRMED_CLOSE_AFTER_MS,
  UNCONFIRMED_PAUSE_THRESHOLD,
  UNCONFIRMED_PAUSE_WINDOW_MS,
  zeroBudget,
  type BudgetStore,
  type BudgetVector,
  type ReserveBudget,
} from "./budget";

// No application configuration, bootstrap, provider or migration imports. Like
// store.db.test.ts, accept only the exact isolated socket or a provably local
// DATABASE_URL. Never connect to, create or drop the URL's named database.
const socketPath = process.env.EXECUTION_TEST_MYSQL_SOCKET;
const allowedSocket = "/tmp/rai-exec-mysql/mysql.sock";
const approvedSocket = socketPath === allowedSocket;
const databaseUrl = process.env.DATABASE_URL;
const loopbackUrl =
  !socketPath && databaseUrl && classifyDatabaseTarget(databaseUrl).local
    ? databaseUrl
    : null;
const database = "reconcileai_model_budget_synthetic";
const limits = (n = 100): BudgetVector => ({
  costMicros: n,
  inputTokens: n,
  outputTokens: n,
  calls: n,
});
const request = (
  invocationKey = "call-1",
  runId = "run-1",
  overrides: Partial<ReserveBudget> = {}
): ReserveBudget => ({
  organizationId: 201,
  periodId: "period-1",
  runId,
  invocationKey,
  requestDigest: "a".repeat(64),
  requested: { costMicros: 10, inputTokens: 10, outputTokens: 10, calls: 1 },
  now: 1000,
  ...overrides,
});
const key = {
  organizationId: 201,
  invocationKey: "call-1",
  dispatchDigest: "d".repeat(64),
  now: 1000,
};
const settlement = {
  ...key,
  actual: { costMicros: 7, inputTokens: 6, outputTokens: 5, calls: 1 },
  receiptDigest: "b".repeat(64),
  receipt: {
    schemaVersion: 1,
    disposition: "synthetic",
    nested: { b: 2, a: 1 },
  },
};
function syntheticUri(withDatabase: boolean): string {
  if (approvedSocket)
    return `mysql://root@localhost/${withDatabase ? database : ""}?socketPath=${encodeURIComponent(allowedSocket)}&connectionLimit=12&multipleStatements=false&supportBigNumbers=true&bigNumberStrings=true`;
  const url = new URL(loopbackUrl!);
  url.pathname = withDatabase ? `/${database}` : "/";
  // Discard URL options (including any socketPath); retain only local host,
  // credentials and port, with fixture-owned connection settings.
  url.search =
    "connectionLimit=12&multipleStatements=false&supportBigNumbers=true&bigNumberStrings=true";
  return url.toString();
}
const fixturePool = (withDatabase: boolean): Pool =>
  createAppPool(syntheticUri(withDatabase)).promise();

function gate(): { promise: Promise<void>; open(): void } {
  let open!: () => void;
  const promise = new Promise<void>(resolve => {
    open = resolve;
  });
  return { promise, open };
}
async function bounded<T>(promise: Promise<T>, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Synthetic SQL race timed out: ${label}`)),
          5000
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
/** Interleave real SQL sessions without modifying the store or using sleeps. */
function gatedPool(
  pool: Pool,
  hooks: {
    beforeExecute?(sql: string): void;
    transformSql?(sql: string): string;
    afterExecute?(sql: string): Promise<void>;
    beforeCommit?(): Promise<void>;
  }
): Pool {
  return new Proxy(pool, {
    get(target, field) {
      if (field === "getConnection")
        return async () => {
          const connection = await target.getConnection();
          await connection.query(
            "SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ"
          );
          await connection.query("SET SESSION innodb_lock_wait_timeout=5");
          return new Proxy(connection, {
            get(session, method) {
              if (method === "execute")
                return async (sql: string, values?: unknown[]) => {
                  hooks.beforeExecute?.(sql);
                  const result = await session.execute(
                    hooks.transformSql?.(sql) ?? sql,
                    values
                  );
                  await hooks.afterExecute?.(sql);
                  return result;
                };
              if (method === "commit")
                return async () => {
                  await hooks.beforeCommit?.();
                  return session.commit();
                };
              const value = Reflect.get(session, method);
              return typeof value === "function" ? value.bind(session) : value;
            },
          });
        };
      const value = Reflect.get(target, field);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// Refused/missing targets skip at collection, before any filesystem/connection I/O.
describe.skipIf(!approvedSocket && !loopbackUrl)(
  "SQL model budget store on explicitly isolated synthetic MySQL",
  () => {
    let adminPool: Pool | undefined;
    let admin: PoolConnection | undefined;
    let pool: Pool | undefined;
    let store: BudgetStore;
    let peerPool: Pool | undefined;
    let peer: BudgetStore;
    let authorized = false;
    beforeAll(async () => {
      if (approvedSocket) {
        const directory = await lstat("/tmp/rai-exec-mysql");
        const socket = await lstat(allowedSocket);
        if (
          directory.isSymbolicLink() ||
          (await realpath("/tmp/rai-exec-mysql")) !== "/tmp/rai-exec-mysql" ||
          (await realpath(allowedSocket)) !== allowedSocket ||
          !socket.isSocket() ||
          socket.isSymbolicLink()
        )
          throw new Error(
            "Synthetic MySQL socket must be a real socket in the approved non-symlink directory."
          );
      }
      adminPool = fixturePool(false);
      admin = await adminPool.getConnection();
      if (approvedSocket) {
        const [rows] = await admin.execute<
          (RowDataPacket & { disabled: number })[]
        >("SELECT @@skip_networking AS disabled");
        if (Number(rows[0]?.disabled) !== 1)
          throw new Error("Synthetic MySQL must have TCP networking disabled.");
      }
      authorized = true;
      // These fixed literals are the only database this suite may create or drop.
      await admin.query(
        "DROP DATABASE IF EXISTS `reconcileai_model_budget_synthetic`"
      );
      await admin.query(
        "CREATE DATABASE `reconcileai_model_budget_synthetic` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin"
      );
      await admin.changeUser({ database });
      const ddl = (
        await readFile(
          new URL(
            "../../../docs/execution/MODEL_BUDGET_SCHEMA_REVIEW.sql",
            import.meta.url
          ),
          "utf8"
        )
      ) + "\n" + await readFile(new URL("../../../docs/execution/SCHEMA_REVIEW.sql", import.meta.url), "utf8");
      const statements = ddl
        .split("\n")
        .filter(line => !line.trimStart().startsWith("--"))
        .join("\n")
        .split(";")
        .map(statement => statement.trim())
        .filter(Boolean);
      for (let pass = 0; pass < 2; pass++)
        for (const statement of statements) await admin.query(statement);
      pool = fixturePool(true);
      peerPool = fixturePool(true);
      store = createSqlBudgetStore(pool);
      peer = createSqlBudgetStore(peerPool);
    }, 30000);
    beforeEach(async () => {
      for (const table of [
        "model_budget_alert_claims",
        "model_budget_reservations",
        "model_budget_runs",
        "model_budget_tenants",
        "execution_outbox", "execution_events", "execution_evidence",
        "execution_attempts", "execution_steps", "execution_runs",
      ])
        await admin!.query(`DELETE FROM ${table}`);
      await store.provisionTenant({
        organizationId: 201,
        periodId: "period-1",
        startsAt: 1000,
        endsAt: 2000,
        limits: limits(),
      });
      await store.provisionRun({
        organizationId: 201,
        runId: "run-1",
        limits: limits(),
      });
    });
    afterEach(async () => {
      if (authorized) {
        await admin!.query(
          "DROP TRIGGER IF EXISTS synthetic_budget_reject_insert"
        );
        await admin!.query(
          "DROP TRIGGER IF EXISTS synthetic_budget_reject_update"
        );
      }
    });
    afterAll(async () => {
      await pool?.end();
      await peerPool?.end();
      try {
        if (authorized)
          await admin!.query(
            "DROP DATABASE IF EXISTS `reconcileai_model_budget_synthetic`"
          );
      } finally {
        admin?.release();
        await adminPool?.end();
      }
    });
    const competingStore = (index: number) => (index % 2 === 0 ? store : peer);

    const closureHold = { costMicros: 10, inputTokens: 10, outputTokens: 10, calls: 1 };
    const coreWorker = (run: ExecutionRun) => ({ workerId: run.leaseOwner!, fence: run.fence,
      attemptId: run.attempts.at(-1)!.id, now: run.updatedAt + 1 });
    const coreCommand = (run: ExecutionRun, command: "pause" | "cancel", now = run.updatedAt + 1) =>
      applyCommand(run, { command, requestKey: command, actorId: 3,
        expectedRevision: run.revision, expectedSnapshotDigest: run.snapshotDigest, now });
    async function coreReservation(dispatched = true) {
      const executions = createSqlExecutionStore(async () => pool!);
      let run = await executions.create(admitRun({ id: "core-closure-run", organizationId: 201,
        requestKey: "core-admission", actorId: 3, now: 1000, deadlineAt: 100000,
        snapshot: { schemaVersion: 1, kind: "completed_job", organizationId: 201, jobId: 7,
          sourceRevision: "rev-1", engineVersion: "synthetic/v1", currency: "NGN",
          sourceCount: 10, targetCount: 9, matchedCount: 8, exceptionCount: 2, exceptionIds: [41, 42] },
      }));
      const change = async (mutate: (run: ExecutionRun) => ExecutionRun) => {
        run = await executions.transact(201, run.id, mutate);
        return run;
      };
      await change(current => claimRun(current, { workerId: "worker-1", leaseMs: 1000,
        now: current.updatedAt + 1, expectedVersion: current.revision }));
      await change(current => prepareAttempt(current, { workerId: current.leaseOwner!, fence: current.fence,
        now: current.updatedAt + 1, attemptId: "attempt-1" }));
      if (dispatched) await change(current => dispatchAttempt(current, coreWorker(current)));
      await store.provisionTenant({ organizationId: 201, periodId: "core-period", startsAt: 1000,
        endsAt: 10000, limits: closureHold });
      await store.provisionRun({ organizationId: 201, runId: run.id, limits: closureHold });
      const reserve = (current: ExecutionRun) => store.reserve({ organizationId: 201,
        periodId: "core-period", runId: current.id, invocationKey: current.attempts.at(-1)!.invocationKey,
        requestDigest: "a".repeat(64), requested: closureHold, now: current.updatedAt });
      await reserve(run);
      return { executions, change, reserve, run: () => run,
        key: { organizationId: 201, invocationKey: run.attempts[0].invocationKey, dispatchDigest: "d".repeat(64), now: 1000 },
        reconcile: createAttemptBudgetReconciler(executions, store) };
    }

    it.each([false, true])("when actual core dispatched=%s recovers and prepares a new attempt should release the old SQL hold and admit the new key", async dispatched => {
      const f = await coreReservation(dispatched);
      const old = f.run();
      await f.change(run => recoverExpiredRun(run, { now: run.leaseUntil! }));
      await f.change(run => claimRun(run, { workerId: "worker-2", now: run.updatedAt + 1,
        leaseMs: 1000, expectedVersion: run.revision }));
      const next = await f.change(run => prepareAttempt(run, { workerId: run.leaseOwner!, fence: run.fence,
        attemptId: "attempt-2", now: run.updatedAt + 1 }));
      expect(next.revision).toBe(old.revision + 3);
      expect(next.fence).toBe(old.fence + 2);
      expect(next.attempts[0].finishedAt).not.toBeNull();
      expect(next.attempts[1].invocationKey).not.toBe(f.key.invocationKey);
      await expect(f.reserve(next)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
      // Simulate process loss between the core commit and release: all following
      // work reconstructs both stores from the durable SQL rows, not old objects.
      const resumed = createAttemptBudgetReconciler(createSqlExecutionStore(async () => peerPool!), peer);
      expect((await resumed(201, next.id)).released).toBe(1);
      await f.reserve(next);
      expect((await resumed(201, next.id)).released).toBe(0);
      expect((await peer.get(201, f.key.invocationKey))!.state).toBe("released");
      expect((await peer.get(201, next.attempts[1].invocationKey))!.state).toBe("reserved");
      expect((await peer.getRun(201, next.id))!.held).toEqual(closureHold);
      expect((await peer.getTenant(201, "core-period"))!.held).toEqual(closureHold);
      const dispatchedNext = await f.change(run => dispatchAttempt(run, coreWorker(run)));
      const newKey = { organizationId: 201, invocationKey: dispatchedNext.attempts[1].invocationKey,
        dispatchDigest: "e".repeat(64), now: 1000 };
      expect((await peer.dispatch(newKey)).dispatchGranted).toBe(true);
      await peer.settle({ ...newKey, actual: closureHold, receiptDigest: "b".repeat(64) });
      expect((await peer.getRun(201, next.id))!.held).toEqual(zeroBudget());
      expect((await peer.getTenant(201, "core-period"))!.held).toEqual(zeroBudget());
      expect((await peer.getRun(201, next.id))!.consumed).toEqual(closureHold);
    });

    const closures: [string, boolean, (run: ExecutionRun) => ExecutionRun][] = [
      ["complete", true, run => completeAttempt(run, { ...coreWorker(run), output: executeActivity(run.snapshot, run.attempts[0].stepKey) })],
      ["fail prepared", false, run => failAttempt(run, { ...coreWorker(run), errorCode: "ACTIVITY_FAILED" })],
      ["fail dispatched", true, run => failAttempt(run, { ...coreWorker(run), errorCode: "ACTIVITY_FAILED" })],
      ["recover prepared", false, run => recoverExpiredRun(run, { now: run.leaseUntil! })],
      ["recover dispatched", true, run => recoverExpiredRun(run, { now: run.leaseUntil! })],
      ["block prepared", false, run => blockRun(run, { now: run.updatedAt + 1, reasonCode: "ACCESS_REVOKED" })],
      ["block dispatched", true, run => blockRun(run, { now: run.updatedAt + 1, reasonCode: "CAPACITY_EXCEEDED" })],
      ["pause prepared while leased", false, run => coreCommand(run, "pause")],
      ["pause dispatched after lease", true, run => coreCommand(run, "pause", run.leaseUntil!)],
      ["cancel prepared", false, run => coreCommand(run, "cancel")],
      ["cancel dispatched", true, run => coreCommand(run, "cancel")],
    ];
    it.each(closures)("when actual core %s commits should release a reserved SQL hold exactly once", async (_name, dispatched, close) => {
      const f = await coreReservation(dispatched);
      const closed = await f.change(close);
      expect(closed.attempts[0].finishedAt).not.toBeNull();
      expect((await f.reconcile(201, closed.id)).released).toBe(1);
      expect((await f.reconcile(201, closed.id)).released).toBe(0);
      expect((await peer.getRun(201, closed.id))!.held).toEqual(zeroBudget());
      expect((await peer.getTenant(201, "core-period"))!.held).toEqual(zeroBudget());
      expect(await createSqlExecutionStore(peerPool!).get(201, closed.id)).toEqual(closed);
    });

    it("when release SQL fails after the authoritative core commit should roll back the hold and retry durable closure on another connection", async () => {
      const f = await coreReservation();
      const closed = await f.change(run => recoverExpiredRun(run, { now: run.leaseUntil! }));
      await admin!.query("CREATE TRIGGER synthetic_budget_reject_update BEFORE UPDATE ON model_budget_reservations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='synthetic release failure'");
      await expect(f.reconcile(201, closed.id)).rejects.toMatchObject({ code: "STORE_UNAVAILABLE" });
      expect((await peer.get(201, f.key.invocationKey))!.state).toBe("reserved");
      expect((await peer.getRun(201, closed.id))!.held).toEqual(closureHold);
      expect((await peer.getTenant(201, "core-period"))!.held).toEqual(closureHold);
      await admin!.query("DROP TRIGGER synthetic_budget_reject_update");
      const recovered = createAttemptBudgetReconciler(createSqlExecutionStore(peerPool!), peer);
      expect((await recovered(201, closed.id)).released).toBe(1);
      expect((await recovered(201, closed.id)).released).toBe(0);
      expect(await createSqlExecutionStore(peerPool!).get(201, closed.id)).toEqual(closed);
      expect((await peer.getRun(201, closed.id))!.held).toEqual(zeroBudget());
    });

    it("when release commits but acknowledgement is lost should rediscover closure and preserve zero counters on retry", async () => {
      const f = await coreReservation();
      const closed = await f.change(run => coreCommand(run, "cancel"));
      const ambiguousPool = new Proxy(pool!, {
        get(target, field) {
          if (field === "getConnection") return async () => {
            const connection = await target.getConnection();
            return new Proxy(connection, {
              get(session, method) {
                if (method === "commit") return async () => {
                  await session.commit();
                  throw new Error("synthetic lost commit acknowledgement");
                };
                const value = Reflect.get(session, method);
                return typeof value === "function" ? value.bind(session) : value;
              },
            });
          };
          const value = Reflect.get(target, field);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const uncertain = createAttemptBudgetReconciler(f.executions, createSqlBudgetStore(ambiguousPool));
      await expect(uncertain(201, closed.id)).rejects.toMatchObject({ code: "STORE_UNAVAILABLE" });
      expect((await peer.get(201, f.key.invocationKey))!.state).toBe("released");
      expect((await f.reconcile(201, closed.id)).released).toBe(0);
      expect((await peer.getRun(201, closed.id))!.held).toEqual(zeroBudget());
      expect((await peer.getTenant(201, "core-period"))!.held).toEqual(zeroBudget());
    });

    it.each(["dispatched", "unknown"] as const)("when a model hold is %s should retain its SQL counters after core cancellation", async state => {
      const f = await coreReservation();
      await store.dispatch(f.key);
      if (state === "unknown") await peer.markUnknown(f.key);
      const closed = await f.change(run => coreCommand(run, "cancel"));
      expect(await f.reconcile(201, closed.id)).toEqual({ closedAttempts: 1, released: 0, retained: 1 });
      expect((await peer.get(201, f.key.invocationKey))!.state).toBe(state);
      expect((await peer.getRun(201, closed.id))!.held).toEqual(closureHold);
      expect((await peer.getTenant(201, "core-period"))!.held).toEqual(closureHold);
    });

    it.each(["release", "dispatch"] as const)("when %s gets the SQL locks first should have one winner against the other operation after core closure", async winner => {
      const f = await coreReservation();
      const closed = await f.change(run => coreCommand(run, "cancel"));
      const winnerReady = gate();
      const commitWinner = gate();
      const loserAtLock = gate();
      const winnerStore = createSqlBudgetStore(gatedPool(pool!, {
        async beforeCommit() { winnerReady.open(); await bounded(commitWinner.promise, "winner commit"); },
      }));
      const loserStore = createSqlBudgetStore(gatedPool(peerPool!, {
        beforeExecute(sql) {
          if (sql.startsWith("SELECT * FROM model_budget_tenants") && sql.endsWith("FOR UPDATE")) loserAtLock.open();
        },
      }));
      const reconcileWinner = createAttemptBudgetReconciler(f.executions, winnerStore);
      const reconcileLoser = createAttemptBudgetReconciler(f.executions, loserStore);
      let loserFinished = false;
      let providerCalls = 0;
      const dispatch = async (budgetStore: BudgetStore) => {
        const result = await budgetStore.dispatch(f.key);
        if (result.dispatchGranted) providerCalls++;
        return result;
      };
      const pending: Promise<unknown>[] = [];
      try {
        const first: Promise<unknown> = winner === "release" ? reconcileWinner(201, closed.id) : dispatch(winnerStore);
        pending.push(first);
        void first.catch(() => undefined);
        await bounded(winnerReady.promise, "winner holds row locks before commit");
        const second = (winner === "release" ? dispatch(loserStore) : reconcileLoser(201, closed.id))
          .then(value => { loserFinished = true; return { value }; }, error => { loserFinished = true; return { error }; });
        pending.push(second);
        await bounded(loserAtLock.promise, "loser reaches ordered tenant lock");
        expect(loserFinished).toBe(false);
        commitWinner.open();
        await bounded(first, "winner durable commit");
        const outcome = await bounded(second, "loser sees current reservation");
        if (winner === "release") {
          expect(outcome).toMatchObject({ error: { code: "INVALID_STATE" } });
          expect(providerCalls).toBe(0);
          expect((await peer.getRun(201, closed.id))!.held).toEqual(zeroBudget());
          expect((await peer.getTenant(201, "core-period"))!.held).toEqual(zeroBudget());
        } else {
          expect(outcome).toMatchObject({ value: { released: 0, retained: 1 } });
          expect(providerCalls).toBe(1);
          expect((await peer.getRun(201, closed.id))!.held).toEqual(closureHold);
          expect((await peer.getTenant(201, "core-period"))!.held).toEqual(closureHold);
        }
        expect((await peer.get(201, f.key.invocationKey))!.state).toBe(winner === "release" ? "released" : "dispatched");
      } finally {
        commitWinner.open();
        await Promise.allSettled(pending);
      }
    });

    it("when the SQL candidate is applied twice should retain period-independent runs and nullable reservation dispatch digests", async () => {
      const [runColumns] = await admin!.query<RowDataPacket[]>(
        "SHOW COLUMNS FROM model_budget_runs"
      );
      const [reservationColumns] = await admin!.query<RowDataPacket[]>(
        "SHOW COLUMNS FROM model_budget_reservations"
      );
      expect(runColumns.map(column => column.Field)).not.toContain("period_id");
      expect(reservationColumns.map(column => column.Field)).toContain(
        "period_id"
      );
      expect(
        reservationColumns.find(column => column.Field === "dispatch_digest")
      ).toMatchObject({ Null: "YES", Default: null });
      for (const field of ["dispatched_at", "unconfirmed_at"])
        expect(
          reservationColumns.find(column => column.Field === field)
        ).toMatchObject({ Type: "bigint unsigned", Null: "YES", Default: null });
      const [alertColumns] = await admin!.query<RowDataPacket[]>(
        "SHOW COLUMNS FROM model_budget_alert_claims"
      );
      expect(alertColumns.map(column => column.Field)).toEqual([
        "alert_key",
        "claim_id",
        "expires_at",
      ]);
      await store.reserve(request());
      const [rows] = await admin!.execute<RowDataPacket[]>(
        "SELECT period_id,dispatch_digest FROM model_budget_reservations WHERE organization_id=? AND invocation_key=?",
        [201, "call-1"]
      );
      expect(rows[0]).toMatchObject({
        period_id: "period-1",
        dispatch_digest: null,
      });
    });

    it("when one lifetime run crosses tenant periods should preserve held and consumed caps and settle against each reservation original period", async () => {
      const runId = "lifetime-run";
      await store.provisionRun({
        organizationId: 201,
        runId,
        limits: limits(15),
      });
      await store.reserve(request("call-1", runId, { now: 1999 }));
      await store.provisionTenant({
        organizationId: 201,
        periodId: "period-2",
        startsAt: 2000,
        endsAt: 3000,
        limits: limits(),
      });
      // Reprovisioning the same lifetime run cannot reset its original hold.
      expect(
        (
          await peer.provisionRun({
            organizationId: 201,
            runId,
            limits: limits(15),
          })
        ).held
      ).toEqual(request().requested);
      const later = request("call-2", runId, {
        periodId: "period-2",
        now: 2000,
      });
      await expect(peer.reserve(later)).rejects.toMatchObject({
        code: "BUDGET_EXCEEDED",
      });
      await store.dispatch(key);
      await peer.settle(settlement);
      expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
        settlement.actual
      );
      expect((await store.getTenant(201, "period-2"))!.consumed).toEqual(
        zeroBudget()
      );
      await expect(peer.reserve(later)).rejects.toMatchObject({
        code: "BUDGET_EXCEEDED",
      });
      await peer.reserve({
        ...later,
        requested: {
          costMicros: 8,
          inputTokens: 9,
          outputTokens: 10,
          calls: 1,
        },
      });
      expect((await store.getRun(201, runId))!.held).toEqual({
        costMicros: 8,
        inputTokens: 9,
        outputTokens: 10,
        calls: 1,
      });
      expect((await store.getRun(201, runId))!.consumed).toEqual(
        settlement.actual
      );
      expect((await store.getTenant(201, "period-1"))!.held).toEqual(
        zeroBudget()
      );
      expect((await store.getTenant(201, "period-2"))!.held.costMicros).toBe(8);
      await expect(
        store.reserve(
          request("call-3", runId, {
            periodId: "period-2",
            now: 2001,
            requested: {
              costMicros: 1,
              inputTokens: 1,
              outputTokens: 1,
              calls: 1,
            },
          })
        )
      ).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    });

    it.each([
      ["the store run FOR UPDATE", true],
      ["a synthetic plain run read negative control", false],
    ] as const)(
      "when release has a locator snapshot and overlapping-period reserve uses %s should demonstrate lifetime run lock necessity",
      async (_name, keepRunLock) => {
        await store.reserve(request());
        await store.provisionTenant({
          organizationId: 201,
          periodId: "period-2",
          startsAt: 1000,
          endsAt: 2000,
          limits: limits(),
        });
        const locatorRead = gate();
        const resumeRelease = gate();
        const reserveReadyToCommit = gate();
        const commitReserve = gate();
        const releaseRunRead = gate();
        let locatorCount = 0;
        const releasing = createSqlBudgetStore(
          gatedPool(pool!, {
            beforeExecute(sql) {
              if (sql.startsWith("SELECT * FROM model_budget_runs"))
                releaseRunRead.open();
            },
            transformSql(sql) {
              // Negative control removes only A's run lock on its synthetic session,
              // never a production source edit or the tenant/reservation locks.
              return !keepRunLock &&
                sql.startsWith("SELECT * FROM model_budget_runs")
                ? sql.replace(/ FOR UPDATE$/, "")
                : sql;
            },
            async afterExecute(sql) {
              if (
                sql.startsWith("SELECT * FROM model_budget_reservations") &&
                !sql.includes("FOR UPDATE")
              ) {
                locatorCount++;
                locatorRead.open();
                await bounded(
                  resumeRelease.promise,
                  "resume release after locator snapshot"
                );
              }
            },
          })
        );
        const reserving = createSqlBudgetStore(
          gatedPool(peerPool!, {
            async beforeCommit() {
              reserveReadyToCommit.open();
              await bounded(
                commitReserve.promise,
                "allow competing reservation commit"
              );
            },
          })
        );
        const pending: Promise<unknown>[] = [];
        const requested = {
          costMicros: 70,
          inputTokens: 70,
          outputTokens: 70,
          calls: 1,
        };
        try {
          const released = releasing.release(key);
          pending.push(released);
          // Attach handlers immediately so a bounded orchestration failure cannot
          // leave an unhandled SQL promise rejection in the worker.
          void released.catch(() => undefined);
          await bounded(locatorRead.promise, "release locator read");
          const reserved = reserving.reserve(
            request("call-2", "run-1", { periodId: "period-2", requested })
          );
          pending.push(reserved);
          void reserved.catch(() => undefined);
          await bounded(
            reserveReadyToCommit.promise,
            "competing reserve holds run before commit"
          );
          resumeRelease.open();
          await bounded(
            releaseRunRead.promise,
            "release attempts current run read while reserve holds lock"
          );
          commitReserve.open();
          expect(
            (await bounded(reserved, "competing reserve committed")).state
          ).toBe("reserved");
          expect((await bounded(released, "release committed")).state).toBe(
            "released"
          );
          expect(locatorCount).toBe(1);
          // Without run FOR UPDATE, REPEATABLE READ uses A's locator snapshot:
          // run held=10 becomes zero and overwrites B's committed 70-unit hold.
          expect((await store.getRun(201, "run-1"))!.held).toEqual(
            keepRunLock ? requested : zeroBudget()
          );
          expect((await store.getTenant(201, "period-1"))!.held).toEqual(
            zeroBudget()
          );
          expect((await store.getTenant(201, "period-2"))!.held).toEqual(
            requested
          );
          expect((await store.get(201, "call-2"))!.state).toBe("reserved");
          const next = peer.reserve(
            request("call-3", "run-1", {
              periodId: "period-1",
              requested: {
                costMicros: 31,
                inputTokens: 31,
                outputTokens: 31,
                calls: 1,
              },
            })
          );
          if (keepRunLock)
            await expect(next).rejects.toMatchObject({
              code: "BUDGET_EXCEEDED",
            });
          else {
            // The unsafe control now admits 101 units across the two live holds,
            // proving this exact interleaving detects a removed run lock.
            expect((await next).state).toBe("reserved");
            expect(
              (await store.getTenant(201, "period-1"))!.held.costMicros +
                (await store.getTenant(201, "period-2"))!.held.costMicros
            ).toBe(101);
            expect((await store.getRun(201, "run-1"))!.limits.costMicros).toBe(
              100
            );
          }
        } finally {
          resumeRelease.open();
          commitReserve.open();
          await bounded(Promise.allSettled(pending), "race cleanup");
        }
      },
      20000
    );

    it("when markUnknown receives an undispatched reserved invocation should refuse without altering either hold", async () => {
      const original = await store.reserve(request());
      for (const candidate of [store, peer]) {
        await expect(candidate.markUnknown(key)).rejects.toMatchObject({
          code: "INVALID_STATE",
        });
        expect(await candidate.get(201, "call-1")).toEqual(original);
        expect((await candidate.getTenant(201, "period-1"))!.held).toEqual(
          request().requested
        );
        expect((await candidate.getRun(201, "run-1"))!.held).toEqual(
          request().requested
        );
      }
    });

    it("when either SQL store receives a switching requested Proxy should reject zero-call admission before any insert", async () => {
      for (const [index, candidate] of [store, peer].entries()) {
        const periodId = `zero-${index}`;
        const runId = `zero-run-${index}`;
        const invocationKey = `zero-call-${index}`;
        await candidate.provisionTenant({
          organizationId: 201,
          periodId,
          startsAt: 1000,
          endsAt: 2000,
          limits: zeroBudget(),
        });
        await candidate.provisionRun({
          organizationId: 201,
          runId,
          limits: zeroBudget(),
        });
        let reads = 0;
        const base = request(invocationKey, runId, {
          periodId,
          requested: { ...zeroBudget(), calls: 1 },
        });
        const proxy = new Proxy(base, {
          get(target, field, receiver) {
            if (field === "requested")
              return ++reads === 1 ? target.requested : zeroBudget();
            return Reflect.get(target, field, receiver);
          },
        });
        await expect(candidate.reserve(proxy)).rejects.toMatchObject({
          code: "BUDGET_EXCEEDED",
          message: "BUDGET_EXCEEDED",
        });
        expect(reads).toBe(0);
        expect(await candidate.get(201, invocationKey)).toBeNull();
        await expect(
          candidate.dispatch({ organizationId: 201, invocationKey, dispatchDigest: "d".repeat(64), now: 1000 })
        ).rejects.toMatchObject({ code: "RESERVATION_NOT_FOUND" });
        expect((await candidate.getTenant(201, periodId))!.held).toEqual(
          zeroBudget()
        );
        expect((await candidate.getRun(201, runId))!.held).toEqual(
          zeroBudget()
        );
      }
    });
    it("when either SQL store receives Proxies for every operation should use descriptor values including nested receipt arrays", async () => {
      let reads = 0;
      const proxy = <T extends object>(value: T): T =>
        new Proxy(value, {
          get() {
            reads++;
            throw new Error("private source read");
          },
        });
      for (const [index, candidate] of [store, peer].entries()) {
        const organizationId = 203 + index;
        const localKey = { organizationId, invocationKey: "call-1", now: 1000 };
        await candidate.provisionTenant(
          proxy({
            organizationId,
            periodId: "period-1",
            startsAt: 1000,
            endsAt: 2000,
            limits: proxy(limits()),
          })
        );
        await candidate.provisionRun(
          proxy({
            organizationId,
            runId: "run-1",
            limits: proxy(limits()),
          })
        );
        const admitted = await candidate.reserve(
          proxy(
            request("call-1", "run-1", {
              organizationId,
              requested: proxy(request().requested),
            })
          )
        );
        expect(admitted.requested).toEqual(request().requested);
        expect(admitted.requested.calls).toBe(1);
        expect(
          (await candidate.dispatch(proxy({ ...localKey, dispatchDigest: "d".repeat(64) }))).dispatchGranted
        ).toBe(true);
        expect(
          (await candidate.markUnknown(proxy({ ...localKey }))).reservation.state
        ).toBe("unknown");
        const settled = await candidate.settle(
          proxy({
            ...settlement,
            ...localKey,
            actual: proxy({ ...settlement.actual }),
            receipt: proxy({
              nested: proxy({ measured: 7 }),
              list: proxy([proxy({ safe: true })]),
            }),
          })
        );
        expect(settled.actual).toEqual(settlement.actual);
        expect(settled.receipt).toEqual({
          nested: { measured: 7 },
          list: [{ safe: true }],
        });
        await candidate.reserve(
          proxy(request("call-2", "run-1", { organizationId }))
        );
        expect(
          (
            await candidate.release(
              proxy({ organizationId, invocationKey: "call-2" })
            )
          ).state
        ).toBe("released");
        expect(
          (await candidate.getTenant(organizationId, "period-1"))!.consumed
        ).toEqual(settlement.actual);
        expect((await candidate.getRun(organizationId, "run-1"))!.held).toEqual(
          zeroBudget()
        );
      }
      expect(reads).toBe(0);
    });
    it("when caller-owned values mutate during SQL acquisition should preserve the captured identities bounds usage and receipt", async () => {
      for (const [index, candidate] of [store, peer].entries()) {
        const organizationId = 203 + index;
        const tenant = {
          organizationId,
          periodId: "period-1",
          startsAt: 1000,
          endsAt: 2000,
          limits: limits(),
        };
        const provisionTenant = candidate.provisionTenant(tenant);
        tenant.organizationId = 999;
        tenant.periodId = "changed";
        tenant.startsAt = 2000;
        tenant.endsAt = 1000;
        tenant.limits.calls = 0;
        expect((await provisionTenant).limits).toEqual(limits());
        const run = {
          organizationId,
          runId: "run-1",
          limits: limits(),
        };
        const provisionRun = candidate.provisionRun(run);
        run.organizationId = 999;
        run.runId = "changed";
        run.limits.calls = 0;
        expect((await provisionRun).limits).toEqual(limits());
        const admission = request("call-1", "run-1", { organizationId });
        const reserve = candidate.reserve(admission);
        admission.organizationId = 999;
        admission.periodId = "changed";
        admission.runId = "changed";
        admission.invocationKey = "changed";
        admission.requestDigest = "c".repeat(64);
        admission.now = 2000;
        admission.requested.calls = 0;
        expect((await reserve).requested).toEqual(request().requested);
        const localKey = { organizationId, invocationKey: "call-1", now: 1000 };
        const dispatchKey = { ...localKey, dispatchDigest: "d".repeat(64) };
        const dispatch = candidate.dispatch(dispatchKey);
        dispatchKey.organizationId = 999;
        dispatchKey.invocationKey = "changed";
        expect((await dispatch).dispatchGranted).toBe(true);
        const unknownKey = { ...localKey };
        const unknown = candidate.markUnknown(unknownKey);
        unknownKey.organizationId = 999;
        unknownKey.invocationKey = "changed";
        expect((await unknown).reservation.state).toBe("unknown");
        const measured = {
          ...settlement,
          ...localKey,
          actual: { ...settlement.actual },
          receipt: { nested: { measured: 7 }, list: [{ safe: true }] },
        };
        const settle = candidate.settle(measured);
        measured.organizationId = 999;
        measured.invocationKey = "changed";
        measured.receiptDigest = "c".repeat(64);
        measured.actual.costMicros = 0;
        measured.actual.calls = 0;
        measured.receipt.nested.measured = 0;
        measured.receipt.list[0].safe = false;
        expect(await settle).toMatchObject({
          actual: settlement.actual,
          receiptDigest: settlement.receiptDigest,
          receipt: { nested: { measured: 7 }, list: [{ safe: true }] },
        });
        await candidate.reserve(request("call-2", "run-1", { organizationId }));
        const releaseKey = { organizationId, invocationKey: "call-2" };
        const release = candidate.release(releaseKey);
        releaseKey.organizationId = 999;
        releaseKey.invocationKey = "changed";
        expect((await release).state).toBe("released");
        expect(
          (await candidate.getTenant(organizationId, "period-1"))!.consumed
        ).toEqual(settlement.actual);
        expect((await candidate.getRun(organizationId, "run-1"))!.held).toEqual(
          zeroBudget()
        );
        expect(await candidate.getTenant(999, "changed")).toBeNull();
      }
    });
    it("when either SQL store captures invalid requested or actual one-call bounds should reject without changing any rows", async () => {
      for (const candidate of [store, peer]) {
        const requested = new Proxy(
          { ...request().requested, calls: 0 },
          { get: () => 1 }
        );
        await expect(
          candidate.reserve(request("bad", "run-1", { requested }))
        ).rejects.toMatchObject({ code: "INVALID_BUDGET" });
        expect(await candidate.get(201, "bad")).toBeNull();
        expect((await candidate.getTenant(201, "period-1"))!.held).toEqual(
          zeroBudget()
        );
      }
      await store.reserve(request());
      await store.dispatch(key);
      for (const candidate of [store, peer]) {
        const actual = new Proxy(
          { ...settlement.actual, calls: 0 },
          { get: () => 1 }
        );
        await expect(
          candidate.settle({ ...settlement, actual })
        ).rejects.toMatchObject({ code: "INVALID_BUDGET" });
        expect((await candidate.get(201, "call-1"))!.state).toBe("dispatched");
        expect((await candidate.getTenant(201, "period-1"))!.held).toEqual(
          request().requested
        );
        expect((await candidate.getRun(201, "run-1"))!.consumed).toEqual(
          zeroBudget()
        );
      }
    });
    it("when independent connections race shared allowances should admit only one of two seventy-unit requests", async () => {
      await store.provisionRun({
        organizationId: 201,
        runId: "run-2",
        limits: limits(),
      });
      const requested = {
        costMicros: 70,
        inputTokens: 70,
        outputTokens: 70,
        calls: 1,
      };
      const results = await Promise.allSettled([
        store.reserve(request("call-1", "run-1", { requested })),
        peer.reserve(request("call-2", "run-2", { requested })),
      ]);
      expect(
        results.filter(result => result.status === "fulfilled")
      ).toHaveLength(1);
      expect(
        results.find(result => result.status === "rejected")
      ).toMatchObject({ reason: { code: "BUDGET_EXCEEDED" } });
      expect((await store.getTenant(201, "period-1"))!.held).toEqual(requested);
    });
    it("when many independent connections race every shared dimension should enforce consumed plus held limits", async () => {
      for (const dimension of [
        "costMicros",
        "inputTokens",
        "outputTokens",
        "calls",
      ] as const) {
        const periodId = `period-${dimension}`;
        await store.provisionTenant({
          organizationId: 201,
          periodId,
          startsAt: 1000,
          endsAt: 2000,
          limits: { ...limits(), [dimension]: dimension === "calls" ? 5 : 50 },
        });
        for (let index = 0; index < 20; index++)
          await store.provisionRun({
            organizationId: 201,
            runId: `${dimension}-${index}`,
            limits: limits(),
          });
        const results = await Promise.allSettled(
          Array.from({ length: 20 }, (_, index) =>
            competingStore(index).reserve(
              request(`${dimension}-call-${index}`, `${dimension}-${index}`, {
                periodId,
              })
            )
          )
        );
        expect(
          results.filter(result => result.status === "fulfilled")
        ).toHaveLength(5);
        expect(
          results
            .filter(result => result.status === "rejected")
            .every(
              result =>
                result.status === "rejected" &&
                result.reason.code === "BUDGET_EXCEEDED"
            )
        ).toBe(true);
        const tenant = (await peer.getTenant(201, periodId))!;
        expect(tenant.held[dimension]).toBe(tenant.limits[dimension]);
      }
    });
    it("when many independent connections race every run dimension should reject without changing the shared totals", async () => {
      for (const dimension of [
        "costMicros",
        "inputTokens",
        "outputTokens",
        "calls",
      ] as const) {
        const runId = `run-${dimension}`;
        await store.provisionRun({
          organizationId: 201,
          runId,
          limits: { ...limits(), [dimension]: dimension === "calls" ? 1 : 10 },
        });
        const results = await Promise.allSettled(
          Array.from({ length: 12 }, (_, index) =>
            competingStore(index).reserve(
              request(`${dimension}-call-${index}`, runId)
            )
          )
        );
        expect(
          results.filter(result => result.status === "fulfilled")
        ).toHaveLength(1);
        expect(
          results
            .filter(result => result.status === "rejected")
            .every(
              result =>
                result.status === "rejected" &&
                result.reason.code === "BUDGET_EXCEEDED"
            )
        ).toBe(true);
      }
      expect((await store.getTenant(201, "period-1"))!.held).toEqual({
        costMicros: 40,
        inputTokens: 40,
        outputTokens: 40,
        calls: 4,
      });
    });
    it("when an invocation is repeatedly reserved and dispatched should hold once and grant dispatch exactly once", async () => {
      const reservations = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          competingStore(index).reserve(request())
        )
      );
      expect(reservations.every(item => item.state === "reserved")).toBe(true);
      expect((await store.getTenant(201, "period-1"))!.held).toEqual(
        request().requested
      );
      const dispatches = await Promise.all(
        Array.from({ length: 20 }, (_, index) =>
          competingStore(index).dispatch(key)
        )
      );
      expect(dispatches.filter(item => item.dispatchGranted)).toHaveLength(1);
      expect((await peer.get(201, "call-1"))!.state).toBe("dispatched");
      await peer.markUnknown(key);
      await expect(store.release(key)).rejects.toMatchObject({
        code: "INVALID_STATE",
      });
      expect((await store.dispatch(key)).dispatchGranted).toBe(false);
      expect((await store.getTenant(201, "period-1"))!.held).toEqual(
        request().requested
      );
    });
    it("when request digest requested bounds run or period conflict should reject invocation identity reuse", async () => {
      await store.reserve(request());
      await store.provisionRun({
        organizationId: 201,
        runId: "run-2",
        limits: limits(),
      });
      await store.provisionTenant({
        organizationId: 201,
        periodId: "period-2",
        startsAt: 2000,
        endsAt: 3000,
        limits: limits(),
      });
      await store.provisionRun({
        organizationId: 201,
        runId: "run-3",
        limits: limits(),
      });
      for (const input of [
        request("call-1", "run-1", { requestDigest: "c".repeat(64) }),
        request("call-1", "run-1", {
          requested: { ...request().requested, inputTokens: 11 },
        }),
        request("call-1", "run-2"),
        request("call-1", "run-3", { periodId: "period-2", now: 2100 }),
      ])
        await expect(peer.reserve(input)).rejects.toMatchObject({
          code: "REQUEST_CONFLICT",
        });
      expect((await store.getRun(201, "run-2"))!.held).toEqual(zeroBudget());
      expect((await store.getTenant(201, "period-2"))!.held).toEqual(
        zeroBudget()
      );
    });
    it("when unknown usage settles concurrently should atomically persist one canonical receipt and reject contradictory settlement", async () => {
      await store.reserve(request());
      await store.dispatch(key);
      await store.markUnknown(key);
      const results = await Promise.all(
        Array.from({ length: 12 }, (_, index) =>
          competingStore(index).settle(settlement)
        )
      );
      expect(
        results.every(
          item =>
            item.state === "settled" &&
            item.receiptDigest === settlement.receiptDigest
        )
      ).toBe(true);
      expect(await peer.get(201, "call-1")).toMatchObject({
        state: "settled",
        actual: settlement.actual,
        receipt: settlement.receipt,
      });
      expect(
        await peer.settle({
          ...settlement,
          receipt: {
            nested: { a: 1, b: 2 },
            disposition: "synthetic",
            schemaVersion: 1,
          },
        })
      ).toEqual(results[0]);
      for (const change of [
        { actual: { ...settlement.actual, costMicros: 8 } },
        { receiptDigest: "c".repeat(64) },
        { receipt: { schemaVersion: 2 } },
      ])
        await expect(
          store.settle({ ...settlement, ...change })
        ).rejects.toMatchObject({ code: "SETTLEMENT_CONFLICT" });
      expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
        settlement.actual
      );
      expect((await store.getRun(201, "run-1"))!.held).toEqual(zeroBudget());
      expect((await store.dispatch(key)).dispatchGranted).toBe(false);
    });
    it("when settlement exceeds estimate and limit should retain observed overage and block all new reservations", async () => {
      await store.reserve(request());
      await store.dispatch(key);
      const actual = {
        costMicros: 101,
        inputTokens: 102,
        outputTokens: 103,
        calls: 1,
      };
      await store.settle({ ...settlement, actual });
      expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
        actual
      );
      expect((await store.getRun(201, "run-1"))!.consumed).toEqual(actual);
      await expect(peer.reserve(request("call-2"))).rejects.toMatchObject({
        code: "BUDGET_EXCEEDED",
      });
    });
    it("when settlement arithmetic overflows should preserve both full holds state and absent receipt", async () => {
      await store.reserve(request());
      await store.reserve(request("call-2"));
      await store.dispatch(key);
      const original = await store.get(201, "call-1");
      await expect(
        store.settle({
          ...settlement,
          actual: { ...settlement.actual, costMicros: Number.MAX_SAFE_INTEGER },
        })
      ).rejects.toMatchObject({ code: "BUDGET_OVERFLOW" });
      expect(await peer.get(201, "call-1")).toEqual(original);
      expect((await store.getTenant(201, "period-1"))!.held.costMicros).toBe(
        20
      );
      expect((await store.getRun(201, "run-1"))!.held.costMicros).toBe(20);
      expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
        zeroBudget()
      );
    });
    it("when reservation insertion fails should roll back both scope holds and leave no partial reservation", async () => {
      await admin!.query(
        "CREATE TRIGGER synthetic_budget_reject_insert BEFORE INSERT ON model_budget_reservations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic private failure'"
      );
      await expect(store.reserve(request())).rejects.toMatchObject({
        code: "STORE_UNAVAILABLE",
        message: "STORE_UNAVAILABLE",
      });
      expect(await peer.get(201, "call-1")).toBeNull();
      expect((await peer.getTenant(201, "period-1"))!.held).toEqual(
        zeroBudget()
      );
      expect((await peer.getRun(201, "run-1"))!.held).toEqual(zeroBudget());
      await admin!.query("DROP TRIGGER synthetic_budget_reject_insert");
      expect((await peer.reserve(request())).state).toBe("reserved");
    });
    it("when receipt persistence fails should roll back consumption hold removal and reservation transition", async () => {
      await store.reserve(request());
      await store.dispatch(key);
      const original = await store.get(201, "call-1");
      await admin!.query(
        "CREATE TRIGGER synthetic_budget_reject_update BEFORE UPDATE ON model_budget_reservations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic private receipt failure'"
      );
      await expect(store.settle(settlement)).rejects.toMatchObject({
        code: "STORE_UNAVAILABLE",
        message: "STORE_UNAVAILABLE",
      });
      expect(await peer.get(201, "call-1")).toEqual(original);
      for (const account of [
        await peer.getTenant(201, "period-1"),
        await peer.getRun(201, "run-1"),
      ]) {
        expect(account!.held).toEqual(request().requested);
        expect(account!.consumed).toEqual(zeroBudget());
      }
      await admin!.query("DROP TRIGGER synthetic_budget_reject_update");
      expect((await peer.settle(settlement)).state).toBe("settled");
    });
    it("when dispatch persistence fails should never grant permission and should remain reserved without automatic retry", async () => {
      await store.reserve(request());
      await admin!.query(
        "CREATE TRIGGER synthetic_budget_reject_update BEFORE UPDATE ON model_budget_reservations FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'synthetic dispatch failure'"
      );
      await expect(store.dispatch(key)).rejects.toMatchObject({
        code: "STORE_UNAVAILABLE",
      });
      expect((await peer.get(201, "call-1"))!.state).toBe("reserved");
      await admin!.query("DROP TRIGGER synthetic_budget_reject_update");
      expect((await peer.dispatch(key)).dispatchGranted).toBe(true);
      expect((await store.dispatch(key)).dispatchGranted).toBe(false);
    });
    it("when period boundaries pass should reject new admission and settle the original period after reopening", async () => {
      await expect(
        store.reserve(request("early", "run-1", { now: 999 }))
      ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
      await store.reserve(request("call-1", "run-1", { now: 1999 }));
      await expect(
        store.reserve(request("late", "run-1", { now: 2000 }))
      ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
      await store.provisionTenant({
        organizationId: 201,
        periodId: "period-2",
        startsAt: 2000,
        endsAt: 3000,
        limits: limits(),
      });
      await store.dispatch(key);
      await pool!.end();
      pool = fixturePool(true);
      store = createSqlBudgetStore(pool);
      await store.settle(settlement);
      expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
        settlement.actual
      );
      expect((await store.getTenant(201, "period-2"))!.consumed).toEqual(
        zeroBudget()
      );
    });
    it("when tenants share keys should scope reads and writes and preserve case-sensitive invocation identities", async () => {
      await store.reserve(request());
      await store.reserve(request("Call-1"));
      expect(await peer.get(202, "call-1")).toBeNull();
      expect(await peer.getTenant(202, "period-1")).toBeNull();
      expect(await peer.getRun(202, "run-1")).toBeNull();
      await expect(
        peer.dispatch({ ...key, organizationId: 202 })
      ).rejects.toMatchObject({ code: "RESERVATION_NOT_FOUND" });
      await store.provisionTenant({
        organizationId: 202,
        periodId: "period-1",
        startsAt: 1000,
        endsAt: 2000,
        limits: limits(),
      });
      await store.provisionRun({
        organizationId: 202,
        runId: "run-1",
        limits: limits(),
      });
      await peer.reserve(request("call-1", "run-1", { organizationId: 202 }));
      await peer.release({ ...key, organizationId: 202 });
      await peer.release({ ...key, organizationId: 202 });
      expect((await store.get(201, "call-1"))!.state).toBe("reserved");
      expect((await store.getTenant(202, "period-1"))!.held).toEqual(
        zeroBudget()
      );
      expect((await store.getTenant(201, "period-1"))!.held.calls).toBe(2);
    });
    it("when caller supplies totals state unsafe bounds or raw receipt shapes should reject or ignore without trusting them", async () => {
      const admitted = await store.reserve({
        ...request(),
        state: "settled",
        consumed: limits(999),
      } as ReserveBudget);
      expect(admitted.state).toBe("reserved");
      expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
        zeroBudget()
      );
      await expect(
        store.reserve(
          request("bad", "run-1", {
            requested: { ...request().requested, calls: 2 },
          })
        )
      ).rejects.toMatchObject({ code: "INVALID_BUDGET" });
      await expect(
        store.reserve(
          request("bad", "run-1", { now: Number.MAX_SAFE_INTEGER + 1 })
        )
      ).rejects.toMatchObject({ code: "INVALID_BUDGET" });
      await store.dispatch(key);
      await expect(
        store.settle({
          ...settlement,
          receipt: { raw: new Error("private provider message") },
        })
      ).rejects.toMatchObject({
        code: "INVALID_BUDGET",
        message: "INVALID_BUDGET",
      });
      expect((await store.get(201, "call-1"))!.receipt).toBeNull();
    });

    describe("calls whose cost no receipt confirmed", () => {
      const HOUR = UNCONFIRMED_PAUSE_WINDOW_MS;
      const DAY = UNCONFIRMED_CLOSE_AFTER_MS;
      const T0 = Date.UTC(2026, 11, 12, 9);
      const one = { costMicros: 10, inputTokens: 10, outputTokens: 10, calls: 1 };
      beforeEach(async () => {
        for (const organizationId of [201, 202]) {
          await store.provisionTenant({ organizationId, periodId: "long", startsAt: 0, endsAt: T0 + 30 * DAY, limits: limits(1000) });
          await store.provisionRun({ organizationId, runId: "long-run", limits: limits(1000) });
        }
      });
      async function open(
        budgets: BudgetStore,
        invocationKey: string,
        at: number,
        options: { organizationId?: number; unknown?: boolean } = {}
      ) {
        const key = { organizationId: options.organizationId ?? 201, invocationKey };
        await budgets.reserve({ ...key, periodId: "long", runId: "long-run", requestDigest: "a".repeat(64), requested: one, now: at });
        await budgets.dispatch({ ...key, dispatchDigest: "d".repeat(64), now: at });
        if (options.unknown) await budgets.markUnknown({ ...key, now: at });
        return key;
      }
      const nextReservation = (budgets: BudgetStore, at: number, organizationId = 201) =>
        budgets.reserve({ organizationId, invocationKey: `next-${at}-${organizationId}`, periodId: "long", runId: "long-run",
          requestDigest: "a".repeat(64), requested: one, now: at });
      function monitor(budgets: BudgetStore, now: () => number) {
        const notify = vi.fn(async (_alert: OwnerAlert) => undefined);
        return { ...createUnconfirmedMonitor({ store: budgets, notifyOwner: notify, log: () => undefined, now }), notify };
      }
      /** Release every waiter once `parties` have arrived. */
      function barrier(parties: number) {
        let arrived = 0;
        const all = gate();
        return async () => {
          if (++arrived === parties) all.open();
          await bounded(all.promise, "barrier");
        };
      }

      it("when a dispatched call has had no receipt for a day should close it once at the full amount and let a late receipt replace it once", async () => {
        const key = await open(store, "call-1", T0);
        expect(await store.listUnconfirmedDue(T0 + DAY - 1)).toEqual([]);
        expect(await peer.closeUnconfirmed({ ...key, now: T0 + DAY - 1 })).toMatchObject({ closed: false });
        expect(await store.listUnconfirmedDue(T0 + DAY)).toEqual([key]);
        expect(await peer.closeUnconfirmed({ ...key, now: T0 + DAY })).toMatchObject({ closed: true, becameUnconfirmed: true });
        const [rows] = await admin!.execute<RowDataPacket[]>(
          "SELECT state,dispatched_at,unconfirmed_at,actual_cost_micros,actual_calls,receipt_digest,receipt_json FROM model_budget_reservations WHERE organization_id=? AND invocation_key=?",
          [201, "call-1"]
        );
        expect(rows[0]).toMatchObject({
          state: "closed_unconfirmed",
          dispatched_at: String(T0),
          unconfirmed_at: String(T0 + DAY),
          actual_cost_micros: "10",
          actual_calls: "1",
          receipt_digest: null,
          receipt_json: null,
        });
        for (const account of [await store.getTenant(201, "long"), await store.getRun(201, "long-run")]) {
          expect(account!.held).toEqual(zeroBudget());
          expect(account!.consumed).toEqual(one);
        }
        const actual = { costMicros: 4, inputTokens: 5, outputTokens: 6, calls: 1 };
        await store.settle({ ...key, actual, receiptDigest: "b".repeat(64) });
        await peer.settle({ ...key, actual, receiptDigest: "b".repeat(64) });
        await expect(peer.settle({ ...key, actual, receiptDigest: "c".repeat(64) })).rejects.toMatchObject({ code: "SETTLEMENT_CONFLICT" });
        expect((await store.getTenant(201, "long"))!.consumed).toEqual(actual);
        expect((await store.getRun(201, "long-run"))!.consumed).toEqual(actual);
        expect(await store.closeUnconfirmed({ ...key, now: T0 + 3 * DAY })).toMatchObject({ closed: false });
      });

      it("when two monitors on separate pools close the same due calls at once should count each call once", async () => {
        const keys = [
          await open(store, "a", T0),
          await open(peer, "b", T0 + 1, { organizationId: 202, unknown: true }),
          await open(store, "c", T0 + 2),
        ];
        await open(store, "not-yet", T0 + DAY);
        const results = await Promise.all([
          monitor(store, () => T0 + DAY + 2).closeDue(),
          monitor(peer, () => T0 + DAY + 2).closeDue(),
        ]);
        expect(results.reduce((sum, result) => sum + result.closed, 0)).toBe(3);
        for (const { organizationId, invocationKey } of keys)
          expect((await store.get(organizationId, invocationKey))!.state).toBe("closed_unconfirmed");
        expect((await store.get(201, "not-yet"))!.state).toBe("dispatched");
        expect((await store.getTenant(201, "long"))!.consumed).toEqual({ ...one, costMicros: 20, inputTokens: 20, outputTokens: 20, calls: 2 });
        expect((await store.getTenant(201, "long"))!.held).toEqual(one);
        expect((await store.getTenant(202, "long"))!.consumed).toEqual(one);
      });

      it("when calls become unconfirmed through two pools should pause every tenant at the fifth in an hour and lift after it", async () => {
        for (let index = 0; index < UNCONFIRMED_PAUSE_THRESHOLD - 1; index++)
          await open(index % 2 === 0 ? store : peer, `call-${index}`, T0 + index, { organizationId: index % 2 === 0 ? 201 : 202, unknown: true });
        await expect(nextReservation(peer, T0 + 10)).resolves.toMatchObject({ state: "reserved" });
        await open(peer, "fifth", T0 + 20, { organizationId: 202, unknown: true });
        for (const [budgets, organizationId] of [[store, 201], [peer, 202]] as const)
          await expect(nextReservation(budgets, T0 + 30, organizationId)).rejects.toMatchObject({ code: "PAUSED_FOR_UNCONFIRMED_CALLS" });
        await expect(nextReservation(store, T0 + HOUR - 1)).rejects.toMatchObject({ code: "PAUSED_FOR_UNCONFIRMED_CALLS" });
        await expect(nextReservation(store, T0 + HOUR)).resolves.toMatchObject({ state: "reserved" });
        expect(await peer.countUnconfirmedSince(T0)).toBe(UNCONFIRMED_PAUSE_THRESHOLD);
      });

      it("when two monitors on separate pools both pass the takeover step should send the daily email once", async () => {
        await open(store, "call-1", T0, { unknown: true });
        await open(peer, "call-2", T0 + HOUR, { organizationId: 202, unknown: true });
        const arrive = barrier(2);
        const racing = (pool: Pool) => createSqlBudgetStore(gatedPool(pool, {
          async afterExecute(sql) {
            // Both have found no claim to take over before either inserts one.
            if (sql.startsWith("UPDATE model_budget_alert_claims SET claim_id")) await arrive();
          },
        }));
        const first = monitor(racing(pool!), () => T0 + DAY);
        const second = monitor(racing(peerPool!), () => T0 + DAY + 3000);
        const results = await Promise.all([first.sendDailySummary(), second.sendDailySummary()]);
        expect(results.map(result => result.sent).sort()).toEqual([false, true]);
        const sent = [...first.notify.mock.calls, ...second.notify.mock.calls];
        expect(sent).toEqual([[{
          kind: "daily_summary",
          day: "2026-12-12",
          holds: 2,
          maximumCostMicros: 20,
          tenants: [
            { organizationId: 201, holds: 1, maximumCostMicros: 10 },
            { organizationId: 202, holds: 1, maximumCostMicros: 10 },
          ],
          moreTenants: false,
        }]]);
        // Later runs that day find it sent; the claim is kept for two days.
        expect((await monitor(store, () => T0 + DAY + 6 * HOUR).sendDailySummary()).sent).toBe(false);
        const [claims] = await admin!.query<RowDataPacket[]>("SELECT alert_key FROM model_budget_alert_claims");
        expect(claims.map(row => row.alert_key)).toEqual(["daily:2026-12-12"]);
      });

      it("when two pools take over a lapsed alert claim at once should give it to one of them", async () => {
        const lapsed = await store.acquireAlert("pause:1", 1000, T0);
        expect(lapsed).not.toBeNull();
        const claims = await Promise.all([
          store.acquireAlert("pause:1", 60_000, T0 + 1000),
          peer.acquireAlert("pause:1", 60_000, T0 + 1000),
          store.acquireAlert("pause:1", 60_000, T0 + 1000),
          peer.acquireAlert("pause:1", 60_000, T0 + 1000),
        ]);
        expect(claims.filter(claim => claim !== null)).toHaveLength(1);
        // The lapsed holder can neither keep nor give back what it no longer holds.
        expect(await store.keepAlert(lapsed!, 60_000, T0 + 1000)).toBe(false);
        await peer.releaseAlert(lapsed!);
        expect(await peer.acquireAlert("pause:1", 60_000, T0 + 2000)).toBeNull();
      });

      it("when two pools top up one tenant at once should apply one raise and refuse the other rather than overwrite it", async () => {
        const raise = (budgets: BudgetStore, costMicros: number) => budgets.raiseTenantLimits({
          organizationId: 201, periodId: "long", expectedLimits: limits(1000), limits: { ...limits(1000), costMicros },
        });
        const results = await Promise.allSettled([raise(store, 2000), raise(peer, 3000)]);
        const fulfilled = results.filter(result => result.status === "fulfilled");
        expect(fulfilled).toHaveLength(1);
        expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { code: "REQUEST_CONFLICT" } });
        const won = (fulfilled[0] as PromiseFulfilledResult<{ account: { limits: BudgetVector }; raised: boolean }>).value;
        expect(won.raised).toBe(true);
        expect((await store.getTenant(201, "long"))!.limits).toEqual(won.account.limits);
      });

      it("when a row breaks the unconfirmed-call rules should be refused by the database itself", async () => {
        const base = {
          organization_id: 201, period_id: "long", run_id: "long-run", request_digest: "a".repeat(64),
          requested_cost_micros: 10, requested_input_tokens: 10, requested_output_tokens: 10, requested_calls: 1,
          dispatch_digest: "d".repeat(64), dispatched_at: T0, unconfirmed_at: null as number | null,
          actual_cost_micros: null as number | null, actual_input_tokens: null as number | null,
          actual_output_tokens: null as number | null, actual_calls: null as number | null,
        };
        const insert = (invocationKey: string, row: Record<string, unknown>) => {
          const columns = Object.keys(row);
          return admin!.execute(
            `INSERT INTO model_budget_reservations (invocation_key,${columns.join(",")}) VALUES (?,${columns.map(() => "?").join(",")})`,
            [invocationKey, ...Object.values(row)] as (string | number | null)[]
          );
        };
        const closedRow = { ...base, state: "closed_unconfirmed", unconfirmed_at: T0 + DAY,
          actual_cost_micros: 10, actual_input_tokens: 10, actual_output_tokens: 10, actual_calls: 1 };
        for (const [name, row] of [
          ["unknown without its time", { ...base, state: "unknown" }],
          ["closed without its time", { ...closedRow, unconfirmed_at: null }],
          ["dispatched with an unconfirmed time", { ...base, state: "dispatched", unconfirmed_at: T0 }],
          ["unconfirmed before dispatch", { ...base, state: "unknown", unconfirmed_at: T0 - 1 }],
          ["a dispatch time without provenance", { ...base, state: "dispatched", dispatch_digest: null }],
          ["closed below the maximum", { ...closedRow, actual_cost_micros: 9 }],
          ["closed with a receipt", { ...closedRow, receipt_digest: "b".repeat(64) }],
        ] as const)
          await expect(insert(`bad-${name.replace(/ /g, "-")}`, row), name).rejects.toMatchObject({ code: "ER_CHECK_CONSTRAINT_VIOLATED" });
        await insert("good-closed", closedRow);
        expect((await store.get(201, "good-closed"))!.state).toBe("closed_unconfirmed");
        await expect(
          admin!.execute("INSERT INTO model_budget_alert_claims (alert_key,claim_id,expires_at) VALUES (?,?,?)", ["daily:x", "not-a-digest", 1])
        ).rejects.toMatchObject({ code: "ER_CHECK_CONSTRAINT_VIOLATED" });
      });
    });
  }
);
