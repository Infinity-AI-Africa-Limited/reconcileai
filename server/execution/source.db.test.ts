/**
 * The review snapshot against a REAL MySQL: CI's database only, gated like the
 * other *.db.test.ts files because the local .env names production and this
 * suite writes rows. No router import, so nothing boots.
 *
 * What it proves (#261): people working a job's exceptions, through the
 * platform's own update and close paths, leave a review's evidence current.
 * The snapshot used to digest each exception's status and resolution time, so
 * the first exception anyone resolved made every review of that job stale:
 * resume and acknowledge were refused, and the worker blocked the run. The
 * review pack reports the job's numbers and which exceptions it found, never
 * how the work on them is going, so only a change to those may stale it.
 */
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditChainLocks, auditLogs, exceptions, organizations, reconciliationJobs, users } from "../../drizzle/schema";
import { getDb, updateException } from "../db";
import { classifyDatabaseTarget } from "../dbTarget";
import { closeExceptionOutsideWorkflow } from "../exceptionWorkflow";
import { canonicalDigest } from "./core";
import { createApplicationExecutionSource, ExecutionSourceError } from "./source";

const url = process.env.DATABASE_URL;
const localDatabase = Boolean(url) && classifyDatabaseTarget(url).local;

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

describe.runIf(localDatabase)("when people work a reviewed job's exceptions on a real database", () => {
  const organizationId = 910_000_000 + Math.floor(Math.random() * 1_000_000);
  const source = createApplicationExecutionSource();
  const insertedId = (result: unknown) => Number((result as { insertId?: number }).insertId);
  let db: Db;
  let userId = 0;
  let jobId = 0;
  const exceptionIds: number[] = [];

  /** What a run pins at admission and re-checks before resume, acknowledge and each step. */
  const evidence = async () => canonicalDigest(await source.snapshot(organizationId, jobId));
  const statuses = async () =>
    (await db.select({ status: exceptions.status }).from(exceptions).where(inArray(exceptions.id, exceptionIds)).orderBy(exceptions.id))
      .map(row => row.status);

  beforeAll(async () => {
    const found = await getDb();
    if (!found) throw new Error("DATABASE_URL is local, but no database connection was made");
    db = found;
    await db.insert(organizations).values({ id: organizationId, name: `Review proof ${organizationId}`, code: `RVPROOF_${organizationId}`, isDemo: true });
    const [user] = await db.insert(users).values({ openId: `rv-${organizationId}`, name: "Operator", role: "operations", organizationId, loginMethod: "email" });
    userId = insertedId(user);
    const [job] = await db.insert(reconciliationJobs).values({
      organizationId, userId, name: "Review proof", sourceChannelId: 1, targetChannelId: 2,
      dateFrom: new Date("2026-11-01T00:00:00Z"), dateTo: new Date("2026-11-02T00:00:00Z"),
      status: "completed", completedAt: new Date("2026-11-02T01:00:00Z"), engineConfig: { version: "rules/v1" },
      totalSourceTxns: 5, totalTargetTxns: 4, matchedCount: 3, exceptionCount: 2,
    });
    jobId = insertedId(job);
    for (const category of ["amount_mismatch", "missing_counterparty"] as const) {
      // No transaction row owns these; they name an id none can have.
      const [row] = await db.insert(exceptions).values({ organizationId, jobId, transactionId: organizationId, category, severity: "high", status: "open" });
      exceptionIds.push(insertedId(row));
    }
  });

  afterAll(async () => {
    if (!db) return;
    for (const step of [
      () => db.delete(exceptions).where(eq(exceptions.organizationId, organizationId)),
      () => db.delete(reconciliationJobs).where(eq(reconciliationJobs.organizationId, organizationId)),
      () => db.delete(auditLogs).where(eq(auditLogs.organizationId, organizationId)),
      () => db.delete(auditChainLocks).where(eq(auditChainLocks.chainKey, organizationId)),
      () => db.delete(users).where(eq(users.organizationId, organizationId)),
      () => db.delete(organizations).where(eq(organizations.id, organizationId)),
    ]) {
      try {
        await step();
      } catch (error) {
        console.error("[execution source.db.test] cleanup step failed:", error);
      }
    }
  });

  it("should keep the evidence current while exceptions are assigned, escalated, resolved, dismissed and reopened", async () => {
    const [first, second] = exceptionIds;
    const pinned = await evidence();

    expect(await updateException(first, organizationId, { assignedTo: userId, assignedAt: new Date(), assignedBy: userId, status: "in_review" })).toBe(1);
    expect(await evidence()).toBe(pinned);
    await closeExceptionOutsideWorkflow({ organizationId, exceptionId: first, status: "resolved", resolutionNotes: "Matched by hand.", actorId: userId });
    expect(await evidence()).toBe(pinned);
    expect(await updateException(second, organizationId, { status: "escalated" })).toBe(1);
    expect(await evidence()).toBe(pinned);
    await closeExceptionOutsideWorkflow({ organizationId, exceptionId: second, status: "dismissed", resolutionNotes: "Duplicate.", actorId: userId });
    expect(await evidence()).toBe(pinned);
    expect(await statuses()).toEqual(["resolved", "dismissed"]);

    // Reopened, as exceptions.reopen does it.
    expect(await updateException(first, organizationId, { status: "open", resolvedBy: null, resolvedAt: null, resolutionNotes: null })).toBe(1);
    expect(await evidence()).toBe(pinned);
    expect(await statuses()).toEqual(["open", "dismissed"]);
  });

  it("should report the evidence as changed when what the job found changes", async () => {
    const pinned = await evidence();

    await db.update(exceptions).set({ severity: "critical" }).where(eq(exceptions.id, exceptionIds[0]));
    expect(await evidence()).not.toBe(pinned);
    await db.update(exceptions).set({ severity: "high" }).where(eq(exceptions.id, exceptionIds[0]));
    expect(await evidence()).toBe(pinned);

    // An exception the job never reported: the population no longer matches its count.
    const [extra] = await db.insert(exceptions).values({ organizationId, jobId, transactionId: organizationId, category: "unmatched", severity: "low", status: "open" });
    const refused = await source.snapshot(organizationId, jobId).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(ExecutionSourceError);
    expect((refused as ExecutionSourceError).code).toBe("SOURCE_INELIGIBLE");
    await db.delete(exceptions).where(eq(exceptions.id, insertedId(extra)));
    expect(await evidence()).toBe(pinned);
  });
});
