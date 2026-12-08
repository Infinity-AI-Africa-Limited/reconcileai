/** Real MySQL proof: separate audit chains must not deadlock on shared gaps. */
import { asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditChainLocks, auditLogs, type AuditLog } from "../drizzle/schema";
import { createAuditLog, getDb, lockAuditChain } from "./db";
import { classifyDatabaseTarget } from "./dbTarget";
import { verifyChain } from "./auditChain";

const url = process.env.DATABASE_URL;
const local = Boolean(url) && classifyDatabaseTarget(url).local;
type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function verifySigned(rows: AuditLog[]) {
  return verifyChain(rows.map(row => {
    if (row.sequenceNumber === null) throw new Error("Synthetic audit entry is unsigned");
    return { ...row, sequenceNumber: row.sequenceNumber };
  }));
}

describe.runIf(local)("when audit writers contend for InnoDB index gaps", () => {
  const firstOrg = 1_200_000_000 + Math.floor(Math.random() * 100_000_000) * 2;
  const orgs = [firstOrg, firstOrg + 1];
  let db: Db;
  let ownsRows = false;
  beforeAll(async () => {
    const found = await getDb();
    if (!found) throw new Error("Local synthetic database unavailable");
    db = found;
    expect(await db.select().from(auditLogs).where(inArray(auditLogs.organizationId, orgs))).toEqual([]);
    expect(await db.select().from(auditChainLocks).where(inArray(auditChainLocks.chainKey, orgs))).toEqual([]);
    ownsRows = true;
  });
  afterAll(async () => {
    if (!db || !ownsRows) return;
    await db.delete(auditLogs).where(inArray(auditLogs.organizationId, orgs));
    await db.delete(auditChainLocks).where(inArray(auditChainLocks.chainKey, orgs));
    // Key 0 is shared with other suites; never remove their gate.
  });

  it("should block a different tenant at the index gate before either reads the head", async () => {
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
    const second = db.transaction(async tx => {
      await lockAuditChain(tx, orgs[1]);
      secondReachedHead = true;
      await createAuditLog({ organizationId: orgs[1], action: "synthetic_append", entityType: "test" }, tx);
    });
    try {
      // Observe a real database lock wait, not a sleep-based assumption. On the
      // old writer the second tenant passes its separate lock and fails this.
      const deadline = Date.now() + 2_000;
      let waiting = false;
      while (!waiting && !secondReachedHead && Date.now() < deadline) {
        const [rows] = await db.execute(sql`SELECT 1 FROM performance_schema.data_lock_waits w
          JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
          WHERE l.OBJECT_NAME = 'audit_chain_locks' AND l.LOCK_DATA = '0' LIMIT 1`);
        waiting = Array.isArray(rows) && rows.length > 0;
        if (!waiting) await new Promise(done => setTimeout(done, 10));
      }
      expect(secondReachedHead).toBe(false);
      expect(waiting).toBe(true);
    } finally {
      release.resolve();
      await Promise.all([first, second]);
    }
    for (const org of orgs) {
      const rows = await db.select().from(auditLogs).where(eq(auditLogs.organizationId, org)).orderBy(asc(auditLogs.sequenceNumber));
      expect(rows).toHaveLength(1);
      expect(rows[0].sequenceNumber).toBe(1);
      expect(verifySigned(rows).valid).toBe(true);
    }
  });

  it("should serialize three waiters on an existing chain without forks or lock-upgrade deadlocks", async () => {
    await Promise.all(Array.from({ length: 3 }, (_, n) => createAuditLog({ organizationId: orgs[0], action: `synthetic_waiter_${n}`, entityType: "test" })));
    const rows = await db.select().from(auditLogs).where(eq(auditLogs.organizationId, orgs[0])).orderBy(asc(auditLogs.sequenceNumber));
    expect(rows.map(row => row.sequenceNumber)).toEqual([1, 2, 3, 4]);
    expect(verifySigned(rows).valid).toBe(true);
  });

  it("should roll back an audit append with its caller and release the gate", async () => {
    await expect(db.transaction(async tx => {
      await createAuditLog({ organizationId: orgs[1], action: "synthetic_rolled_back", entityType: "test" }, tx);
      throw new Error("synthetic_refusal");
    })).rejects.toThrow("synthetic_refusal");
    await createAuditLog({ organizationId: orgs[1], action: "synthetic_after_rollback", entityType: "test" });
    const rows = await db.select().from(auditLogs).where(eq(auditLogs.organizationId, orgs[1])).orderBy(asc(auditLogs.sequenceNumber));
    expect(rows.map(row => row.action)).toEqual(["synthetic_append", "synthetic_after_rollback"]);
    expect(rows.map(row => row.sequenceNumber)).toEqual([1, 2]);
    expect(verifySigned(rows).valid).toBe(true);
  });
});
