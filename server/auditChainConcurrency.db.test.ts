/**
 * Real MySQL proof that audit writers serialise without deadlocking.
 *
 * Two deadlocks, each set up deterministically rather than raced for:
 *
 * - two tenants' writers locking ONE index gap, then each inserting into it;
 * - writers queued on a chain's lock row, each holding a shared lock and each
 *   asking to make it exclusive.
 *
 * Both are InnoDB behaviour, so this is the MySQL side: CI and every on-premise
 * deployment. Production runs TiDB, which locks no gaps and takes no shared
 * locks (see lockAuditChain), so neither can form there.
 *
 * Every test makes its own rows, in a block of organisation ids no other suite
 * uses, and observes real lock waits in performance_schema instead of sleeping.
 */
import { asc, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditChainLocks, auditLogs, type AuditLog } from "../drizzle/schema";
import { createAuditLog, getDb, lockAuditChain, type DbTransaction } from "./db";
import { loggableError } from "./dbErrors";
import { classifyDatabaseTarget } from "./dbTarget";
import { verifyChain } from "./auditChain";

const url = process.env.DATABASE_URL;
const local = Boolean(url) && classifyDatabaseTarget(url).local;
type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function verifySigned(rows: AuditLog[]) {
  return verifyChain(rows.map(row => {
    if (row.sequenceNumber === null) throw new Error("Synthetic audit entry is unsigned");
    return { ...row, sequenceNumber: row.sequenceNumber };
  }));
}

/** "committed", or the driver's code for why the transaction failed. */
async function outcome(work: Promise<unknown>): Promise<string> {
  try {
    await work;
    return "committed";
  } catch (error) {
    return loggableError(error).errorCode ?? String(error);
  }
}

// One block of sixteen ids per run, clear of the ranges other suites draw from.
const base = 1_500_000_000 + Math.floor(Math.random() * 25_000_000) * 16;
const id = (offset: number) => base + offset;
const ALL_ORGS = Array.from({ length: 16 }, (_, n) => id(n));
// Longer than untilWaiting's ten-second deadline. A wait that never comes then
// fails inside its own test, after its finally has released every lock, instead
// of being cut off by the default five-second timeout while it still holds them.
const LOCK_TEST_TIMEOUT_MS = 30_000;

describe.runIf(local)("when audit writers contend on real MySQL", () => {
  let db: Db;
  let ownsRows = false;

  beforeAll(async () => {
    const found = await getDb();
    if (!found) throw new Error("Local synthetic database unavailable");
    db = found;
    expect(await db.select().from(auditLogs).where(inArray(auditLogs.organizationId, ALL_ORGS))).toEqual([]);
    expect(await db.select().from(auditChainLocks).where(inArray(auditChainLocks.chainKey, ALL_ORGS))).toEqual([]);
    ownsRows = true;
  });

  afterAll(async () => {
    if (!db || !ownsRows) return;
    await db.delete(auditLogs).where(inArray(auditLogs.organizationId, ALL_ORGS));
    await db.delete(auditChainLocks).where(inArray(auditChainLocks.chainKey, ALL_ORGS));
    // Key 0 is shared with other suites; never remove their gate.
  });

  const chainOf = (org: number) =>
    db.select().from(auditLogs).where(eq(auditLogs.organizationId, org)).orderBy(asc(auditLogs.sequenceNumber));

  /** The connection a transaction runs on, so its lock waits can be found exactly. */
  async function connectionId(tx: DbTransaction): Promise<number> {
    const [rows] = (await tx.execute(sql`SELECT CONNECTION_ID() AS id`)) as unknown as [Array<{ id: unknown }>];
    return Number(rows[0].id);
  }

  interface LockWait { table: string; key: string | null }

  /** What THIS connection's blocked lock request is on (table and key), or null while it waits on nothing. */
  async function waitingOn(connection: number): Promise<LockWait | null> {
    const [rows] = (await db.execute(sql`
      SELECT l.OBJECT_NAME AS objectName, l.LOCK_DATA AS lockData
      FROM performance_schema.data_lock_waits w
      JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
      JOIN performance_schema.threads t ON t.THREAD_ID = w.REQUESTING_THREAD_ID
      WHERE t.PROCESSLIST_ID = ${connection}
      LIMIT 1`)) as unknown as [Array<{ objectName: string; lockData: string | null }>];
    return rows[0] ? { table: rows[0].objectName, key: rows[0].lockData } : null;
  }

  async function untilWaiting(connection: number, onTable?: string): Promise<LockWait> {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const on = await waitingOn(connection);
      if (on && (!onTable || on.table === onTable)) return on;
      if (Date.now() > deadline) throw new Error(`connection ${connection} never waited${onTable ? ` on ${onTable}` : ""}`);
      await new Promise(done => setTimeout(done, 10));
    }
  }

  /** An audit append in a transaction of its own, reporting its connection first. */
  function appendInOwnTransaction(organizationId: number, action: string) {
    const connection = deferred<number>();
    const done = db.transaction(async tx => {
      connection.resolve(await connectionId(tx));
      await createAuditLog({ organizationId, action, entityType: "test" }, tx);
    });
    // Settled by outcome() later; never left unhandled meanwhile. A transaction
    // that fails before reporting its connection must not leave a test waiting.
    done.catch(error => connection.reject(error));
    connection.promise.catch(() => undefined);
    return { connection: connection.promise, done };
  }

  /** A transaction that runs `lock`, then holds what it locked until released. */
  async function holdLocks(lock: (tx: DbTransaction) => Promise<unknown>) {
    const held = deferred();
    const release = deferred();
    const holding = db.transaction(async tx => {
      await lock(tx);
      held.resolve();
      await release.promise;
    });
    await held.promise;
    return { release: () => { release.resolve(); return holding; } };
  }

  /**
   * Release the holder and settle every writer started, whatever happened. A
   * check that fails midway must not leave locks or writers behind to block
   * the next test or the cleanup.
   */
  async function releaseAndSettle(holder: { release: () => Promise<unknown> }, writers: Array<{ done: Promise<unknown> }>) {
    const held = await outcome(holder.release());
    return { held, writers: await Promise.all(writers.map(writer => outcome(writer.done))) };
  }

  it("should keep two tenants' writers from deadlocking on one index gap", async () => {
    // Two tenants with an entry each bound a gap no other rows fall into. Three
    // tenants with no entries yet sit inside it.
    const [below, holder, first, second, above] = [id(8), id(9), id(10), id(11), id(12)];
    await createAuditLog({ organizationId: below, action: "synthetic_bound", entityType: "test" });
    await createAuditLog({ organizationId: above, action: "synthetic_bound", entityType: "test" });

    // A third transaction holds the gap with the head read every writer makes,
    // as a writer between its head read and its insert would.
    const gap = await holdLocks(tx => tx.select({ seq: auditLogs.sequenceNumber }).from(auditLogs)
      .where(eq(auditLogs.organizationId, holder)).orderBy(desc(auditLogs.sequenceNumber)).limit(1).for("update"));

    const writers: Array<ReturnType<typeof appendInOwnTransaction>> = [];
    let settled: Awaited<ReturnType<typeof releaseAndSettle>>;
    try {
      writers.push(appendInOwnTransaction(first, "synthetic_gap_append"));
      // A has read its own head, locking the gap too, and is inserting into it.
      await untilWaiting(await writers[0].connection, "audit_logs");
      writers.push(appendInOwnTransaction(second, "synthetic_gap_append"));
      // The old writer let B read its head and lock the gap as well. It then
      // waited to insert, as A was. Now B waits at the gate (key 0, which A
      // holds) before any read.
      expect(await untilWaiting(await writers[1].connection)).toEqual({ table: "audit_chain_locks", key: "0" });
    } finally {
      settled = await releaseAndSettle(gap, writers);
    }

    expect(settled).toEqual({ held: "committed", writers: ["committed", "committed"] });
    for (const org of [first, second]) {
      const rows = await chainOf(org);
      expect(rows.map(row => row.sequenceNumber)).toEqual([1]);
      expect(verifySigned(rows).valid).toBe(true);
    }
  }, LOCK_TEST_TIMEOUT_MS);

  it("should hand a held chain lock to queued writers one at a time, not deadlock them", async () => {
    const org = id(14);
    await createAuditLog({ organizationId: org, action: "synthetic_first", entityType: "test" });

    // Hold the gate and the chain's own row: whichever a writer takes first,
    // both writers queue on it.
    const chain = await holdLocks(tx => tx.select({ chainKey: auditChainLocks.chainKey }).from(auditChainLocks)
      .where(inArray(auditChainLocks.chainKey, [0, org])).for("update"));

    const writers: Array<ReturnType<typeof appendInOwnTransaction>> = [];
    let settled: Awaited<ReturnType<typeof releaseAndSettle>>;
    try {
      writers.push(appendInOwnTransaction(org, "synthetic_queued"));
      await untilWaiting(await writers[0].connection, "audit_chain_locks");
      writers.push(appendInOwnTransaction(org, "synthetic_queued"));
      await untilWaiting(await writers[1].connection, "audit_chain_locks");
      // INSERT IGNORE queued them for a SHARED lock, granted to both at once.
      // Each then asked for it exclusively, waiting on the other.
    } finally {
      settled = await releaseAndSettle(chain, writers);
    }

    expect(settled).toEqual({ held: "committed", writers: ["committed", "committed"] });
    const rows = await chainOf(org);
    expect(rows.map(row => row.sequenceNumber)).toEqual([1, 2, 3]);
    expect(verifySigned(rows).valid).toBe(true);
  }, LOCK_TEST_TIMEOUT_MS);

  it("should block a different tenant at the index gate before either reads the head", async () => {
    const orgs = [id(0), id(1)];
    const held = deferred();
    const release = deferred();
    const first = db.transaction(async tx => {
      await lockAuditChain(tx, orgs[0]);
      held.resolve();
      await release.promise;
      await createAuditLog({ organizationId: orgs[0], action: "synthetic_append", entityType: "test" }, tx);
    });
    await held.promise;
    let secondReachedHead = false;
    const secondConnection = deferred<number>();
    const second = db.transaction(async tx => {
      secondConnection.resolve(await connectionId(tx));
      await lockAuditChain(tx, orgs[1]);
      secondReachedHead = true;
      await createAuditLog({ organizationId: orgs[1], action: "synthetic_append", entityType: "test" }, tx);
    });
    second.catch(error => secondConnection.reject(error));
    secondConnection.promise.catch(() => undefined);
    let settled: string[];
    try {
      // Observe THIS writer's own lock wait, on the gate's row (key 0), not a
      // sleep or any session's wait. On the old writer the second tenant
      // passes its separate lock and never waits here.
      const wait = await untilWaiting(await secondConnection.promise, "audit_chain_locks");
      expect(wait).toEqual({ table: "audit_chain_locks", key: "0" });
      expect(secondReachedHead).toBe(false);
    } finally {
      release.resolve();
      settled = await Promise.all([outcome(first), outcome(second)]);
    }
    expect(settled).toEqual(["committed", "committed"]);
    for (const org of orgs) {
      const rows = await chainOf(org);
      expect(rows.map(row => row.sequenceNumber)).toEqual([1]);
      expect(verifySigned(rows).valid).toBe(true);
    }
  }, LOCK_TEST_TIMEOUT_MS);

  it("should serialize three writers on an existing chain without forks", async () => {
    const org = id(2);
    await createAuditLog({ organizationId: org, action: "synthetic_first", entityType: "test" });
    // Every writer settles before anything is asserted, so a failed one cannot
    // leave the others running into the next test.
    const writers = Array.from({ length: 3 }, (_, n) => createAuditLog({ organizationId: org, action: `synthetic_waiter_${n}`, entityType: "test" }));
    expect(await Promise.all(writers.map(outcome))).toEqual(["committed", "committed", "committed"]);
    const rows = await chainOf(org);
    expect(rows.map(row => row.sequenceNumber)).toEqual([1, 2, 3, 4]);
    expect(verifySigned(rows).valid).toBe(true);
  });

  it("should roll back an audit append with its caller and release the gate", async () => {
    const org = id(3);
    await expect(db.transaction(async tx => {
      await createAuditLog({ organizationId: org, action: "synthetic_rolled_back", entityType: "test" }, tx);
      throw new Error("synthetic_refusal");
    })).rejects.toThrow("synthetic_refusal");
    await createAuditLog({ organizationId: org, action: "synthetic_after_rollback", entityType: "test" });
    const rows = await chainOf(org);
    expect(rows.map(row => row.action)).toEqual(["synthetic_after_rollback"]);
    expect(rows.map(row => row.sequenceNumber)).toEqual([1]);
    expect(verifySigned(rows).valid).toBe(true);
  });
});
