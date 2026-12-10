import { type Column, type SQL, type Table } from "drizzle-orm";
import { MySqlDialect } from "drizzle-orm/mysql-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { exceptions, organizations, reconciliationJobs, users } from "../../drizzle/schema";
import { canonicalDigest } from "./core";
import { createApplicationExecutionSource, ExecutionSourceError } from "./source";

type JobRow = Pick<typeof reconciliationJobs.$inferSelect,
  "status" | "completedAt" | "abandonedAt" | "engineConfig" | "currency" |
  "totalSourceTxns" | "totalTargetTxns" | "matchedCount" | "exceptionCount">;
type ExceptionRow = Pick<typeof exceptions.$inferSelect,
  "id" | "category" | "severity" | "currency">;
type ActorRow = Pick<typeof users.$inferSelect,
  "id" | "organizationId" | "role" | "isActive" | "isGuest" | "isReadOnly"> & {
    orgActive: typeof organizations.$inferSelect.isActive;
    orgDeletionState: typeof organizations.$inferSelect.deletionState;
  };
type ScriptedRow = JobRow | ExceptionRow | ActorRow;
type Fields = Record<string, Column>;
type Scope = "direct" | "transaction";
interface CompiledSql { sql: string; params: unknown[] }
interface Read {
  scope: Scope;
  table: Table;
  fields: Fields;
  joins: Array<{ table: Table; on: CompiledSql }>;
  where: CompiledSql | null;
  orderBy: CompiledSql[];
  limit: number | null;
}
interface Step { scope: Scope; table: Table; rows: readonly ScriptedRow[] }
interface Selector { select(fields?: Fields): { from(table: Table): ScriptedQuery } }

const dbMock = vi.hoisted(() => ({
  imported: vi.fn(),
  getDb: vi.fn<() => Promise<ScriptedDatabase | null>>(),
}));

// Do not import the original ../db: even its module initialization is outside
// this unit test's authority. The production adapter reaches this lazily.
vi.mock("../db", () => {
  dbMock.imported();
  return { getDb: dbMock.getDb };
});

const dialect = new MySqlDialect();
function compile(expression: SQL | undefined): CompiledSql {
  if (!expression) throw new Error("Expected an explicit SQL predicate");
  const { sql, params } = dialect.sqlToQuery(expression);
  return { sql, params };
}

class ScriptedQuery {
  constructor(private readonly read: Read, private readonly rows: readonly ScriptedRow[]) {}
  innerJoin(table: Table, on: SQL | undefined) {
    this.read.joins.push({ table, on: compile(on) });
    return this;
  }
  where(predicate: SQL | undefined) {
    this.read.where = compile(predicate);
    return this;
  }
  orderBy(...expressions: SQL[]) {
    this.read.orderBy = expressions.map(compile);
    return this;
  }
  async limit(count: number) {
    this.read.limit = count;
    // Honor the actual query limit. A regression to LIMIT 500 must not pass
    // because an unrealistic fake returned all 501 sentinel rows anyway.
    return this.rows.slice(0, count);
  }
}

/** Only the permitted select/transaction API exists; unexpected reads fail. */
class ScriptedDatabase implements Selector {
  readonly steps: Step[] = [];
  readonly reads: Read[] = [];
  readonly transactions: Array<"begin" | "commit" | "rollback"> = [];

  select(fields?: Fields) { return this.selectIn("direct", fields); }

  private selectIn(scope: Scope, fields?: Fields) {
    if (!fields) throw new Error("Unprojected select is forbidden");
    return {
      from: (table: Table) => {
        const step = this.steps.shift();
        if (!step) throw new Error("Unexpected database read");
        expect(scope).toBe(step.scope);
        expect(table).toBe(step.table);
        const read: Read = { scope, table, fields, joins: [], where: null, orderBy: [], limit: null };
        this.reads.push(read);
        return new ScriptedQuery(read, step.rows);
      },
    };
  }

  async transaction<T>(work: (tx: Selector) => Promise<T>): Promise<T> {
    this.transactions.push("begin");
    try {
      const result = await work({ select: fields => this.selectIn("transaction", fields) });
      this.transactions.push("commit");
      return result;
    } catch (error) {
      this.transactions.push("rollback");
      throw error;
    }
  }
}

const TENANT = 41;
const JOB = 907;
const USER = 23;
const jobFields = {
  status: reconciliationJobs.status,
  completedAt: reconciliationJobs.completedAt,
  abandonedAt: reconciliationJobs.abandonedAt,
  engineConfig: reconciliationJobs.engineConfig,
  currency: reconciliationJobs.currency,
  totalSourceTxns: reconciliationJobs.totalSourceTxns,
  totalTargetTxns: reconciliationJobs.totalTargetTxns,
  matchedCount: reconciliationJobs.matchedCount,
  exceptionCount: reconciliationJobs.exceptionCount,
};
const exceptionFields = {
  id: exceptions.id,
  category: exceptions.category,
  severity: exceptions.severity,
  currency: exceptions.currency,
};
const actorFields = {
  id: users.id,
  organizationId: users.organizationId,
  role: users.role,
  isActive: users.isActive,
  isGuest: users.isGuest,
  isReadOnly: users.isReadOnly,
  orgActive: organizations.isActive,
  orgDeletionState: organizations.deletionState,
};

function job(change: Partial<JobRow> = {}): JobRow {
  return {
    status: "completed", completedAt: new Date("2026-11-01T12:00:00.000Z"), abandonedAt: null,
    engineConfig: { version: "rules/v1", tolerance: 0.01 }, currency: "NGN",
    totalSourceTxns: 19, totalTargetTxns: 17, matchedCount: 15, exceptionCount: 2,
    ...change,
  };
}
function exception(id: number, change: Partial<ExceptionRow> = {}): ExceptionRow {
  return { id, category: "amount_mismatch", severity: "high", currency: "NGN", ...change };
}
function actor(change: Partial<ActorRow> = {}): ActorRow {
  return { id: USER, organizationId: TENANT, role: "operations", isActive: true, isGuest: false, isReadOnly: false, orgActive: true, orgDeletionState: "active", ...change };
}
function queueSnapshot(db: ScriptedDatabase, metadata: JobRow = job(), rows: ExceptionRow[] = [exception(101), exception(108)]) {
  db.steps.push(
    { scope: "transaction", table: reconciliationJobs, rows: [metadata] },
    { scope: "transaction", table: exceptions, rows },
  );
}
function queueActor(db: ScriptedDatabase, row: ActorRow | null) {
  db.steps.push({ scope: "direct", table: users, rows: row ? [row] : [] });
}
function expectFields(actual: Fields, expected: Fields) {
  expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
  for (const [name, column] of Object.entries(expected)) expect(actual[name]).toBe(column);
}
async function expectSourceError(result: Promise<unknown>, code: ExecutionSourceError["code"]) {
  await expect(result).rejects.toBeInstanceOf(ExecutionSourceError);
  await expect(result).rejects.toMatchObject({ code, message: code });
}
function expectActorQuery(read: Read, id: number) {
  expect(read.scope).toBe("direct");
  expect(read.table).toBe(users);
  expectFields(read.fields, actorFields);
  expect(read.where).toEqual({ sql: "`users`.`id` = ?", params: [id] });
  expect(read.joins).toHaveLength(1);
  expect(read.joins[0].table).toBe(organizations);
  expect(read.joins[0].on).toEqual({ sql: "`users`.`organizationId` = `organizations`.`id`", params: [] });
  expect(read.limit).toBe(1);
}

let db: ScriptedDatabase;
beforeEach(() => {
  db = new ScriptedDatabase();
  dbMock.getDb.mockReset().mockResolvedValue(db);
});

describe("when the execution source is imported and constructed", () => {
  it("should leave the database module and getDb untouched until a read is requested", () => {
    // The static source import above must not have invoked this mock factory.
    expect(dbMock.imported).not.toHaveBeenCalled();
    createApplicationExecutionSource();
    createApplicationExecutionSource();
    expect(dbMock.imported).not.toHaveBeenCalled();
    expect(dbMock.getDb).not.toHaveBeenCalled();
    expect(db.reads).toEqual([]);
    expect(db.transactions).toEqual([]);
  });
});

describe("when the lazy database adapter is unavailable", () => {
  it.each(["actor", "snapshot"] as const)("should reject the %s read with SOURCE_UNAVAILABLE", async operation => {
    dbMock.getDb.mockResolvedValue(null);
    const source = createApplicationExecutionSource();
    const result = operation === "actor" ? source.actor(USER) : source.snapshot(TENANT, JOB);
    await expectSourceError(result, "SOURCE_UNAVAILABLE");
    expect(dbMock.getDb).toHaveBeenCalledTimes(1);
    expect(db.reads).toEqual([]);
    expect(db.transactions).toEqual([]);
  });
});

describe("when a completed job snapshot is requested", () => {
  it.each([{ organizationId: TENANT, jobId: JOB }, { organizationId: 72, jobId: 1803 }])(
    "should bind both tenant and job predicates and select only explicit metadata for $organizationId/$jobId",
    async ({ organizationId, jobId }) => {
      queueSnapshot(db);
      const snapshot = await createApplicationExecutionSource().snapshot(organizationId, jobId);
      expect(db.steps).toEqual([]);
      expect(db.transactions).toEqual(["begin", "commit"]);
      expect(dbMock.getDb).toHaveBeenCalledTimes(1);
      expect(db.reads).toHaveLength(2);
      const [jobRead, exceptionRead] = db.reads;
      expect(jobRead.scope).toBe("transaction");
      expect(jobRead.table).toBe(reconciliationJobs);
      expectFields(jobRead.fields, jobFields);
      expect(jobRead.where).toEqual({
        sql: "(`reconciliation_jobs`.`id` = ? and `reconciliation_jobs`.`organizationId` = ?)",
        params: [jobId, organizationId],
      });
      expect(jobRead.limit).toBe(1);
      expect(jobRead.joins).toEqual([]);
      expect(exceptionRead.scope).toBe("transaction");
      expect(exceptionRead.table).toBe(exceptions);
      expectFields(exceptionRead.fields, exceptionFields);
      expect(exceptionRead.where).toEqual({
        sql: "(`exceptions`.`organizationId` = ? and `exceptions`.`jobId` = ?)",
        params: [organizationId, jobId],
      });
      expect(exceptionRead.orderBy).toEqual([{ sql: "`exceptions`.`id` asc", params: [] }]);
      expect(exceptionRead.limit).toBe(501);
      expect(exceptionRead.joins).toEqual([]);
      const engineVersion = canonicalDigest({ version: "rules/v1", tolerance: 0.01 });
      expect(snapshot).toEqual({
        schemaVersion: 1, kind: "completed_job", organizationId, jobId,
        sourceRevision: canonicalDigest({
          completedAt: "2026-11-01T12:00:00.000Z", engineVersion, currency: "NGN",
          sourceCount: 19, targetCount: 17, matchedCount: 15, exceptionCount: 2,
          exceptions: [exception(101), exception(108)],
        }),
        engineVersion, currency: "NGN", sourceCount: 19, targetCount: 17,
        matchedCount: 15, exceptionCount: 2, exceptionIds: [101, 108],
      });
    },
  );
});

const ineligibleJobs: Array<{ reason: string; change: Partial<JobRow> }> = [
  { reason: "pending", change: { status: "pending" } },
  { reason: "running", change: { status: "running" } },
  { reason: "failed", change: { status: "failed" } },
  { reason: "cancelled", change: { status: "cancelled" } },
  { reason: "completed without a completion timestamp", change: { completedAt: null } },
  { reason: "completed but abandoned", change: { abandonedAt: new Date("2026-11-01T13:00:00.000Z") } },
];
describe("when a job is not an eligible completed source", () => {
  it.each(ineligibleJobs)("should reject $reason without reading exceptions", async ({ change }) => {
    db.steps.push({ scope: "transaction", table: reconciliationJobs, rows: [job(change)] });
    await expectSourceError(createApplicationExecutionSource().snapshot(TENANT, JOB), "SOURCE_INELIGIBLE");
    expect(db.reads).toHaveLength(1);
    expect(db.steps).toEqual([]);
    expect(db.transactions).toEqual(["begin", "rollback"]);
  });

  it("should reject a missing job without reading exceptions", async () => {
    db.steps.push({ scope: "transaction", table: reconciliationJobs, rows: [] });
    await expectSourceError(createApplicationExecutionSource().snapshot(TENANT, JOB), "SOURCE_INELIGIBLE");
    expect(db.reads).toHaveLength(1);
    expect(db.steps).toEqual([]);
    expect(db.transactions).toEqual(["begin", "rollback"]);
  });
});

describe("when the exception population reaches the snapshot bound", () => {
  it.each([0, 1, 500])("should retain all %i exception IDs without truncation", async count => {
    const rows = Array.from({ length: count }, (_, index) => exception(index + 1));
    const before = structuredClone(rows);
    queueSnapshot(db, job({ exceptionCount: count }), rows);
    const result = await createApplicationExecutionSource().snapshot(TENANT, JOB);
    expect(result.exceptionCount).toBe(count);
    expect(result.exceptionIds).toEqual(rows.map(row => row.id));
    expect(db.reads[1].limit).toBe(501);
    expect(rows).toEqual(before);
    expect(db.steps).toEqual([]);
    expect(db.transactions).toEqual(["begin", "commit"]);
  });

  it.each([501, 750])("should reject %i exceptions instead of returning a truncated snapshot", async count => {
    const rows = Array.from({ length: count }, (_, index) => exception(index + 1));
    queueSnapshot(db, job({ exceptionCount: count }), rows);
    await expectSourceError(createApplicationExecutionSource().snapshot(TENANT, JOB), "SOURCE_TOO_LARGE");
    expect(db.reads[1].limit).toBe(501);
    expect(rows).toHaveLength(count);
    expect(db.steps).toEqual([]);
    expect(db.transactions).toEqual(["begin", "rollback"]);
  });

  it("should reject the 501st row even if the recorded count falsely claims 500", async () => {
    queueSnapshot(db, job({ exceptionCount: 500 }), Array.from({ length: 501 }, (_, index) => exception(index + 1)));
    await expectSourceError(createApplicationExecutionSource().snapshot(TENANT, JOB), "SOURCE_TOO_LARGE");
    expect(db.reads[1].limit).toBe(501);
    expect(db.transactions).toEqual(["begin", "rollback"]);
  });

  it.each([0, 1, 3])("should reject a recorded count of %i when two exceptions are loaded", async exceptionCount => {
    queueSnapshot(db, job({ exceptionCount }));
    await expectSourceError(createApplicationExecutionSource().snapshot(TENANT, JOB), "SOURCE_INELIGIBLE");
    expect(db.steps).toEqual([]);
    expect(db.transactions).toEqual(["begin", "rollback"]);
  });

  it("should reject a positive recorded count when no exception rows remain", async () => {
    queueSnapshot(db, job({ exceptionCount: 1 }), []);
    await expectSourceError(createApplicationExecutionSource().snapshot(TENANT, JOB), "SOURCE_INELIGIBLE");
    expect(db.transactions).toEqual(["begin", "rollback"]);
  });
});

// What the job found. Work on an exception (its status, owner, resolution) is
// not read at all; the field list above pins that, and source.db.test.ts proves
// it end to end through the platform's own update and close paths.
const exceptionChanges: Array<{ reason: string; change: Partial<ExceptionRow> }> = [
  { reason: "category is reclassified", change: { category: "duplicate_transaction" } },
  { reason: "severity is reclassified", change: { severity: "critical" } },
  { reason: "currency changes", change: { currency: "USD" } },
];
describe("when source revisions are derived from current metadata", () => {
  it("should produce identical revisions for equivalent fresh rows, dates and engine key orders", async () => {
    queueSnapshot(db);
    queueSnapshot(db, job({ engineConfig: { tolerance: 0.01, version: "rules/v1" } }), structuredClone([exception(101), exception(108)]));
    const source = createApplicationExecutionSource();
    const first = await source.snapshot(TENANT, JOB);
    const second = await source.snapshot(TENANT, JOB);
    expect(first.sourceRevision).toMatch(/^[a-f0-9]{64}$/);
    expect(first.engineVersion).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toEqual(first);
    expect(dbMock.getDb).toHaveBeenCalledTimes(2);
    expect(db.steps).toEqual([]);
    expect(db.transactions).toEqual(["begin", "commit", "begin", "commit"]);
  });

  it.each(exceptionChanges)("should change the source revision when an exception's $reason", async ({ change }) => {
    queueSnapshot(db);
    queueSnapshot(db, job(), [exception(101, change), exception(108)]);
    queueSnapshot(db);
    const source = createApplicationExecutionSource();
    const before = await source.snapshot(TENANT, JOB);
    const after = await source.snapshot(TENANT, JOB);
    const restored = await source.snapshot(TENANT, JOB);
    expect(after.sourceRevision).not.toBe(before.sourceRevision);
    expect(after.engineVersion).toBe(before.engineVersion);
    expect(after.exceptionIds).toEqual(before.exceptionIds);
    expect(restored).toEqual(before);
    expect(dbMock.getDb).toHaveBeenCalledTimes(3);
    expect(db.steps).toEqual([]);
  });

  it("should change the source revision when a different exception takes a row's place", async () => {
    queueSnapshot(db);
    queueSnapshot(db, job(), [exception(101), exception(109)]);
    const source = createApplicationExecutionSource();
    const before = await source.snapshot(TENANT, JOB);
    const after = await source.snapshot(TENANT, JOB);
    expect(after.sourceRevision).not.toBe(before.sourceRevision);
    expect(after.exceptionIds).toEqual([101, 109]);
  });

  it("should ignore any column the driver returns beyond the four it was asked for", async () => {
    queueSnapshot(db);
    // A row as a wider select would return it. Only the named fields count.
    const worked = { ...exception(101), status: "resolved", resolvedAt: new Date("2026-11-02T08:00:00.000Z"), assignedTo: USER } as ExceptionRow;
    queueSnapshot(db, job(), [worked, exception(108)]);
    const source = createApplicationExecutionSource();
    const before = await source.snapshot(TENANT, JOB);
    const after = await source.snapshot(TENANT, JOB);
    expect(after).toEqual(before);
  });

  it.each([
    { version: "rules/v2", tolerance: 0.01 },
    { version: "rules/v1", tolerance: 0.02 },
  ])("should change engineVersion and sourceRevision when engine configuration changes to %j", async engineConfig => {
    queueSnapshot(db);
    queueSnapshot(db, job({ engineConfig }));
    const source = createApplicationExecutionSource();
    const before = await source.snapshot(TENANT, JOB);
    const after = await source.snapshot(TENANT, JOB);
    expect(after.engineVersion).toBe(canonicalDigest(engineConfig));
    expect(after.engineVersion).not.toBe(before.engineVersion);
    expect(after.sourceRevision).not.toBe(before.sourceRevision);
    expect(after.exceptionIds).toEqual(before.exceptionIds);
    expect(db.steps).toEqual([]);
  });

  it("should use the deterministic legacy marker only for unrecorded engine configuration", async () => {
    queueSnapshot(db, job({ engineConfig: null }));
    queueSnapshot(db, job({ engineConfig: null }));
    queueSnapshot(db, job({ engineConfig: {} }));
    const source = createApplicationExecutionSource();
    const first = await source.snapshot(TENANT, JOB);
    const repeat = await source.snapshot(TENANT, JOB);
    const recorded = await source.snapshot(TENANT, JOB);
    expect(first.engineVersion).toBe(canonicalDigest({ legacyConfiguration: "unrecorded" }));
    expect(repeat).toEqual(first);
    expect(recorded.engineVersion).toBe(canonicalDigest({}));
    expect(recorded.engineVersion).not.toBe(first.engineVersion);
    expect(recorded.sourceRevision).not.toBe(first.sourceRevision);
    expect(db.steps).toEqual([]);
  });
});

const actorChanges: Array<{ reason: string; change: Partial<ActorRow> }> = [
  { reason: "own tenant membership changes", change: { organizationId: 72 } },
  { reason: "current role is downgraded", change: { role: "user" } },
  { reason: "account becomes inactive", change: { isActive: false } },
  { reason: "account becomes a guest", change: { isGuest: true } },
  { reason: "account becomes read-only", change: { isReadOnly: true } },
  { reason: "own organization becomes inactive", change: { orgActive: false } },
  { reason: "own organization enters terminal redaction", change: { orgDeletionState: "redacting" } },
];
describe("when current execution actors are loaded", () => {
  it.each(actorChanges)("should reload the own-tenant account when $reason", async ({ change }) => {
    queueActor(db, actor());
    const current = actor(change);
    queueActor(db, current);
    const source = createApplicationExecutionSource();
    const before = await source.actor(USER);
    const after = await source.actor(USER);
    expect(before).toEqual({ id: USER, organizationId: TENANT, role: "operations", isActive: true, isGuest: false, isReadOnly: false });
    expect(after).toEqual({
      id: current.id, organizationId: current.organizationId, role: current.role,
      isGuest: current.isGuest, isReadOnly: current.isReadOnly,
      isActive: current.isActive && current.orgActive && current.orgDeletionState === "active",
    });
    expect(after).not.toEqual(before);
    expect(dbMock.getDb).toHaveBeenCalledTimes(2);
    expect(db.reads).toHaveLength(2);
    for (const read of db.reads) expectActorQuery(read, USER);
    expect(db.steps).toEqual([]);
    expect(db.transactions).toEqual([]);
  });

  it("should reject a redacting tenant as active even when its user and organization active flags remain true", async () => {
    queueActor(db, actor({ isActive: true, orgActive: true, orgDeletionState: "redacting" }));
    const loaded = await createApplicationExecutionSource().actor(USER);
    expect(loaded).toEqual({
      id: USER, organizationId: TENANT, role: "operations",
      isActive: false, isGuest: false, isReadOnly: false,
    });
    expect(loaded).not.toHaveProperty("orgActive");
    expect(loaded).not.toHaveProperty("orgDeletionState");
    expectActorQuery(db.reads[0], USER);
    expect(db.steps).toEqual([]);
  });

  it.each([
    { isActive: true, orgActive: true, expected: true },
    { isActive: false, orgActive: true, expected: false },
    { isActive: true, orgActive: false, expected: false },
    { isActive: false, orgActive: false, expected: false },
  ])("should require both user active=$isActive and own organization active=$orgActive", async ({ isActive, orgActive, expected }) => {
    queueActor(db, actor({ isActive, orgActive }));
    const loaded = await createApplicationExecutionSource().actor(USER);
    expect(loaded).toMatchObject({ id: USER, organizationId: TENANT, isActive: expected });
    expectActorQuery(db.reads[0], USER);
    expect(db.steps).toEqual([]);
  });

  it("should bind the requested user ID rather than reuse a previous actor's account", async () => {
    queueActor(db, actor());
    queueActor(db, actor({ id: 89, organizationId: 72, role: "compliance", isReadOnly: true }));
    const source = createApplicationExecutionSource();
    await source.actor(USER);
    expect(await source.actor(89)).toMatchObject({ id: 89, organizationId: 72, role: "compliance", isReadOnly: true });
    expectActorQuery(db.reads[0], USER);
    expectActorQuery(db.reads[1], 89);
    expect(db.steps).toEqual([]);
  });

  it("should return null when the user or its own-organization join no longer exists", async () => {
    queueActor(db, actor());
    queueActor(db, null);
    const source = createApplicationExecutionSource();
    expect(await source.actor(USER)).not.toBeNull();
    expect(await source.actor(USER)).toBeNull();
    expect(dbMock.getDb).toHaveBeenCalledTimes(2);
    expectActorQuery(db.reads[1], USER);
    expect(db.steps).toEqual([]);
  });
});
