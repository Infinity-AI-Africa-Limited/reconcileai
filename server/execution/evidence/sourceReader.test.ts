import { type Column, type SQL, type Table } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { describe, expect, it, vi } from "vitest";
import { transactions, uploadBatches } from "../../../drizzle/schema";
import { canonicalDigest } from "../activities";
import { EvidenceError } from "./contracts";
import { createDrizzleEvidenceSourceReader } from "./sourceReader";
import { TENANT, admission, expectedRow, sourceRow } from "./fixtures.testkit";

type Fields = Record<string, Column>;
interface Read { table: Table; fields: Fields; predicate?: { sql: string; params: unknown[] }; orders: string[]; limit?: number }
interface Step { table: Table; rows: readonly object[] }
const dialect = new MySqlDialect();
class ScriptedDb {
  readonly reads: Read[] = [];
  readonly steps: Step[] = [];
  readonly outcomes: string[] = [];
  options: unknown;
  select(fields: Fields) {
    return { from: (table: Table) => {
      const step = this.steps.shift(); if (!step || table !== step.table) throw new Error("Unexpected table read");
      const read: Read = { table, fields, orders: [] }; this.reads.push(read);
      const query = {
        where: (predicate: SQL) => { const { sql, params } = dialect.sqlToQuery(predicate); read.predicate = { sql, params }; return query; },
        orderBy: (...orders: SQL[]) => { read.orders = orders.map(o => dialect.sqlToQuery(o).sql); return query; },
        limit: async (limit: number) => { read.limit = limit; return step.rows.slice(0, limit); },
      };
      return query;
    } };
  }
  async transaction<T>(work: (tx: ScriptedDb) => Promise<T>, options: unknown): Promise<T> {
    this.options = options; this.outcomes.push("begin");
    try { const result = await work(this); this.outcomes.push("commit"); return result; }
    catch (error) { this.outcomes.push("rollback"); throw error; }
  }
}
function databaseRows() {
  return [sourceRow(101), sourceRow(108)].map(row => ({ ...row,
    transactionAt: new Date(row.transactionAt), valueAt: row.valueAt === null ? null : new Date(row.valueAt), createdAt: new Date(row.createdAt) }));
}
function fixture() {
  const db = new ScriptedDb();
  db.steps.push({ table: uploadBatches, rows: [{ tenantId: TENANT, batchId: 907, channelId: 12 }] }, { table: transactions, rows: databaseRows() });
  // Only this narrow scripted selector is injectable. It cannot create a connection or execute SQL.
  const getDb = vi.fn(async () => db as unknown as MySql2Database);
  const reader = createDrizzleEvidenceSourceReader(getDb);
  return { db, getDb, reader };
}

describe("when a lazy Drizzle evidence reader is constructed", () => {
  it("should leave the injected database untouched until an admitted read", () => {
    const f = fixture(); expect(f.getDb).not.toHaveBeenCalled(); expect(f.db.reads).toEqual([]);
  });
  it("should reject an unavailable database without any fallback", async () => {
    await expect(createDrizzleEvidenceSourceReader(async () => null).read(admission())).rejects.toThrowError(new EvidenceError("UNAVAILABLE"));
  });
  it("should validate explicit membership before invoking getDb", async () => {
    const f = fixture();
    await expect(f.reader.read({ ...admission(), batches: [] })).rejects.toThrow();
    expect(f.getDb).not.toHaveBeenCalled();
  });
});

describe("when scoped source rows are captured through Drizzle", () => {
  it("should bind organizationId plus batchId plus row IDs and project only minimized fields", async () => {
    const f = fixture(); const rows = await f.reader.read(admission());
    expect(rows).toEqual([sourceRow(101), sourceRow(108)]);
    expect(f.db.options).toEqual({ isolationLevel: "repeatable read" });
    expect(f.db.outcomes).toEqual(["begin", "commit"]);
    const [batch, row] = f.db.reads;
    expect(batch.predicate).toEqual({ sql: "(`upload_batches`.`organizationId` = ? and `upload_batches`.`id` = ?)", params: [TENANT, 907] });
    expect(batch.fields).toEqual({ tenantId: uploadBatches.organizationId, batchId: uploadBatches.id, channelId: uploadBatches.channelId });
    expect(row.predicate).toEqual({ sql: "(`transactions`.`organizationId` = ? and `transactions`.`batchId` = ? and `transactions`.`id` in (?, ?))", params: [TENANT, 907, 101, 108] });
    expect(row.orders).toEqual(["`transactions`.`id` asc"]); expect(row.limit).toBe(3);
    expect(row.fields).toEqual({ tenantId: transactions.organizationId, batchId: transactions.batchId, id: transactions.id,
      channelId: transactions.channelId, amount: transactions.amount, currency: transactions.currency,
      transactionAt: transactions.transactionDate, valueAt: transactions.valueDate, createdAt: transactions.createdAt, debitCredit: transactions.debitCredit });
    expect(f.db.steps).toEqual([]);
  });

  it.each([
    { label: "missing", rows: [] },
    { label: "other tenant", rows: [{ tenantId: 72, batchId: 907, channelId: 12 }] },
    { label: "wrong batch", rows: [{ tenantId: TENANT, batchId: 908, channelId: 12 }] },
    { label: "wrong channel", rows: [{ tenantId: TENANT, batchId: 907, channelId: 13 }] },
    { label: "duplicate", rows: [{ tenantId: TENANT, batchId: 907, channelId: 12 }, { tenantId: TENANT, batchId: 907, channelId: 12 }] },
  ])("should reject $label batch ownership before reading transaction rows", async ({ rows }) => {
    const f = fixture(); f.db.steps[0].rows = rows;
    await expect(f.reader.read(admission())).rejects.toThrowError(new EvidenceError("SOURCE_MEMBERSHIP"));
    expect(f.db.reads).toHaveLength(1); expect(f.db.outcomes).toEqual(["begin", "rollback"]);
  });

  it.each(["cross-tenant", "wrong-batch", "wrong-row", "missing", "extra", "duplicate"])("should reject %s transaction membership", async change => {
    const f = fixture(); const rows = databaseRows();
    if (change === "cross-tenant") rows[0].tenantId = 72;
    if (change === "wrong-batch") rows[0].batchId = 908;
    if (change === "wrong-row") rows[0].id = 109;
    if (change === "missing") rows.pop();
    if (change === "extra") rows.push({ ...rows[0], id: 109 });
    if (change === "duplicate") rows[1] = rows[0];
    f.db.steps[1].rows = rows;
    await expect(f.reader.read(admission())).rejects.toThrowError(new EvidenceError("SOURCE_MEMBERSHIP"));
    expect(f.db.outcomes).toEqual(["begin", "rollback"]);
  });

  it("should reject mutation before capture while ignoring mutable match/resolution/status fields", async () => {
    const f = fixture(); const rows = databaseRows(); rows[0].amount = "123.46"; f.db.steps[1].rows = rows;
    await expect(f.reader.read(admission())).rejects.toThrowError(new EvidenceError("SOURCE_CHANGED"));
    const stable = fixture();
    stable.db.steps[1].rows = databaseRows().map(row => ({ ...row, status: "manually_matched", matchId: 1, resolution: "synthetic prose" }));
    expect(await stable.reader.read(admission())).toEqual([sourceRow(101), sourceRow(108)]);
  });

  it("should bind each explicitly admitted batch independently within one snapshot", async () => {
    const f = fixture();
    f.db.steps[1].rows = [databaseRows()[0]];
    f.db.steps.push({ table: uploadBatches, rows: [{ tenantId: TENANT, batchId: 908, channelId: 12 }] }, { table: transactions, rows: [{ ...databaseRows()[1], batchId: 908 }] });
    const manifest = { ...admission(), materialDigest: canonicalDigest([expectedRow(101), expectedRow(108, 908)]),
      batches: [{ batchId: 908, channelId: 12, rowIds: [108] }, { batchId: 907, channelId: 12, rowIds: [101] }] };
    expect(await f.reader.read(manifest)).toEqual([sourceRow(101), sourceRow(108, 908)]);
    expect(f.db.reads[3].predicate?.params).toEqual([TENANT, 908, 108]);
    expect(f.db.outcomes).toEqual(["begin", "commit"]);
  });
});
