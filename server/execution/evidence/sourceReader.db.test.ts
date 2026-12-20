/** Optional real SQL proof. Never starts MySQL or imports server/db/environment files.
 * Only fixed reconcileai_retained_evidence_synthetic is created, populated, or dropped.
 * The parent runs this suite on its prepared loopback synthetic MySQL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Pool, PoolConnection } from "mysql2/promise";
import { drizzle } from "drizzle-orm/mysql2";
import { createAppPool } from "../../dbSession";
import { classifyDatabaseTarget } from "../../dbTarget";
import { EvidenceError } from "./contracts";
import { createDrizzleEvidenceSourceReader } from "./sourceReader";
import { TENANT, admission, sourceRow } from "./fixtures.testkit";

const database = "reconcileai_retained_evidence_synthetic";
/** Discard URL database/options. Only literal loopback TCP; no socket/SSL/host overrides. */
function syntheticUri(source: string | undefined): string | null {
  if (!source || !classifyDatabaseTarget(source).local) return null;
  try {
    const url = new URL(source);
    if (url.protocol !== "mysql:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)) return null;
    if (url.hostname === "localhost") url.hostname = "127.0.0.1";
    url.pathname = `/${database}`;
    url.search = "?connectionLimit=2&multipleStatements=false&connectTimeout=3000&decimalNumbers=false";
    url.hash = "";
    return url.toString();
  } catch { return null; }
}
const uri = syntheticUri(process.env.DATABASE_URL);

describe("when the retained SQL fixture target is guarded", () => {
  it.each([undefined, "mysql://root@remote.invalid/prod", "mysql://root@127.0.0.1.evil.invalid/prod", "mysql://root@0.0.0.0/prod", "postgres://root@127.0.0.1/prod"])("should refuse %s without a connection", value => {
    expect(syntheticUri(value)).toBeNull();
  });
  it("should replace a caller database and discard connection-option redirection", () => {
    const result = new URL(syntheticUri("mysql://synthetic@127.0.0.1:13307/unrelated?socketPath=/tmp/unapproved&decimalNumbers=true")!);
    expect(result.pathname).toBe(`/${database}`);
    expect(result.searchParams.has("socketPath")).toBe(false);
    expect(result.searchParams.get("decimalNumbers")).toBe("false");
  });
});

describe.runIf(Boolean(uri))("when retained evidence reads real loopback synthetic SQL", () => {
  let adminPool: Pool | undefined;
  let admin: PoolConnection | undefined;
  let pool: Pool | undefined;
  let created = false;
  const queries: { sql: string; params: unknown[] }[] = [];
  let reader: ReturnType<typeof createDrizzleEvidenceSourceReader>;
  beforeAll(async () => {
    if (!uri) throw new Error("Loopback synthetic target required");
    const adminUri = new URL(uri); adminUri.pathname = "/";
    adminPool = createAppPool(adminUri.toString()).promise();
    admin = await adminPool.getConnection();
    // Never attach to or drop an existing database. A stale fixture needs explicit parent cleanup.
    await admin.query("CREATE DATABASE `reconcileai_retained_evidence_synthetic` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin");
    created = true;
    await admin.changeUser({ database });
    // COM_CHANGE_USER resets session state; restore the fixture's UTC timestamp contract.
    await admin.query("SET time_zone = '+00:00'");
    await admin.query(`CREATE TABLE upload_batches (
      id INT PRIMARY KEY, organizationId INT NULL, channelId INT NOT NULL
    )`);
    await admin.query(`CREATE TABLE transactions (
      id INT PRIMARY KEY, organizationId INT NULL, batchId INT NOT NULL, channelId INT NOT NULL,
      amount DECIMAL(18,2) NOT NULL, currency VARCHAR(3) NOT NULL,
      transactionDate TIMESTAMP(3) NOT NULL, valueDate TIMESTAMP(3) NULL, createdAt TIMESTAMP(3) NOT NULL,
      debitCredit ENUM('debit','credit') NOT NULL,
      status VARCHAR(32) NOT NULL, matchId INT NULL, rawData JSON NULL, description TEXT NULL,
      INDEX scoped_rows (organizationId, batchId, id)
    )`);
    pool = createAppPool(uri).promise();
    const db = drizzle(pool, { logger: { logQuery(sql, params) { queries.push({ sql, params }); } } });
    reader = createDrizzleEvidenceSourceReader(async () => db);
  }, 15000);
  beforeEach(async () => {
    await admin!.query("DELETE FROM transactions"); await admin!.query("DELETE FROM upload_batches");
    await admin!.execute("INSERT INTO upload_batches (id, organizationId, channelId) VALUES (907, ?, 12), (908, ?, 12), (909, 72, 12)", [TENANT, TENANT]);
    for (const row of [sourceRow(101), sourceRow(108), { ...sourceRow(109), tenantId: 72, batchId: 909 }]) {
      await admin!.execute(`INSERT INTO transactions
        (id, organizationId, batchId, channelId, amount, currency, transactionDate, valueDate, createdAt, debitCredit, status, rawData, description)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unmatched', ?, ?)`,
      [row.id, row.tenantId, row.batchId, row.channelId, row.amount, row.currency, new Date(row.transactionAt), row.valueAt === null ? null : new Date(row.valueAt), new Date(row.createdAt), row.debitCredit,
        JSON.stringify({ customerName: "synthetic withheld" }), "synthetic private prose"]);
    }
    queries.length = 0;
  });
  afterAll(async () => {
    await pool?.end();
    try { if (created) await admin!.query("DROP DATABASE `reconcileai_retained_evidence_synthetic`"); }
    finally { admin?.release(); await adminPool?.end(); }
  });

  it("should read exact string amounts and UTC times with minimized SELECT projection", async () => {
    expect(await reader.read(admission())).toEqual([sourceRow(101), sourceRow(108)]);
    const selects = queries.filter(query => /^select\b/i.test(query.sql));
    const control = queries.filter(query => !/^select\b/i.test(query.sql)).map(query => query.sql.toLowerCase());
    expect(control).toEqual(["set transaction isolation level repeatable read", "begin", "commit"]);
    expect(selects).toHaveLength(2);
    expect(selects[0].sql).toBe("select `organizationId`, `id`, `channelId` from `upload_batches` where (`upload_batches`.`organizationId` = ? and `upload_batches`.`id` = ?) limit ?");
    expect(selects[0].params).toEqual([TENANT, 907, 2]);
    expect(selects[1].sql).toBe("select `organizationId`, `batchId`, `id`, `channelId`, `amount`, `currency`, `transactionDate`, `valueDate`, `createdAt`, `debitCredit` from `transactions` where (`transactions`.`organizationId` = ? and `transactions`.`batchId` = ? and `transactions`.`id` in (?, ?)) order by `transactions`.`id` asc limit ?");
    expect(selects[1].params).toEqual([TENANT, 907, 101, 108, 3]);
    expect(selects[1].sql).not.toMatch(/rawData|description|status|matchId/);
  });

  it("should refuse an admitted foreign tenant batch", async () => {
    await admin!.execute("UPDATE upload_batches SET organizationId = 72 WHERE id = 907");
    await expect(reader.read(admission())).rejects.toThrowError(new EvidenceError("SOURCE_MEMBERSHIP"));
    expect(queries.filter(query => /^select\b/i.test(query.sql))).toHaveLength(1);
    expect(queries.filter(query => !/^select\b/i.test(query.sql)).map(query => query.sql.toLowerCase()))
      .toEqual(["set transaction isolation level repeatable read", "begin", "rollback"]);
  });

  it("should refuse foreign rows even if a same-tenant batch claims their IDs", async () => {
    await expect(reader.read({ ...admission(), batches: [{ batchId: 907, channelId: 12, rowIds: [101, 109] }] })).rejects.toThrowError(new EvidenceError("SOURCE_MEMBERSHIP"));
  });

  it("should refuse wrong-batch rows and missing membership", async () => {
    await admin!.execute("UPDATE transactions SET batchId = 908 WHERE id = 108");
    await expect(reader.read(admission())).rejects.toThrowError(new EvidenceError("SOURCE_MEMBERSHIP"));
    await admin!.execute("DELETE FROM transactions WHERE id = 108");
    await expect(reader.read(admission())).rejects.toThrowError(new EvidenceError("SOURCE_MEMBERSHIP"));
  });

  it("should reject unadmitted replacement IDs and duplicate manifests", async () => {
    await expect(reader.read({ ...admission(), batches: [{ batchId: 907, channelId: 12, rowIds: [101, 110] }] })).rejects.toThrowError(new EvidenceError("SOURCE_MEMBERSHIP"));
    await expect(reader.read({ ...admission(), batches: [{ batchId: 907, channelId: 12, rowIds: [101, 101] }] })).rejects.toThrowError(new EvidenceError("INVALID_MANIFEST"));
  });

  it("should reject material amount drift before capture", async () => {
    await admin!.execute("UPDATE transactions SET amount = '123.46' WHERE id = 101");
    await expect(reader.read(admission())).rejects.toThrowError(new EvidenceError("SOURCE_CHANGED"));
  });

  it("should leave evidence stable when matching status and private prose change", async () => {
    const before = await reader.read(admission());
    await admin!.execute("UPDATE transactions SET status = 'manually_matched', matchId = 123, description = 'synthetic changed prose', rawData = ? WHERE id IN (101,108)", [JSON.stringify({ customerName: "synthetic changed" })]);
    expect(await reader.read(admission())).toEqual(before);
  });

  it("should read only explicit admitted rows rather than whole batch membership", async () => {
    await admin!.execute("UPDATE transactions SET organizationId = ?, batchId = 907 WHERE id = 109", [TENANT]);
    expect(await reader.read(admission())).toEqual([sourceRow(101), sourceRow(108)]);
    await expect(reader.read({ ...admission(), batches: [{ batchId: 907, channelId: 12, rowIds: [101, 108, 109] }] })).rejects.toThrowError(new EvidenceError("SOURCE_CHANGED"));
  });
});
