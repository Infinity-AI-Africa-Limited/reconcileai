import { and, asc, eq } from "drizzle-orm";
import { organizations, users, reconciliationJobs, exceptions } from "../../drizzle/schema";
import type { CompletedJobSnapshot } from "../../shared/durableExecution";
import type { ExecutionActor } from "./access";
import { canonicalDigest } from "./core";

export interface ExecutionSource {
  actor(id: number): Promise<ExecutionActor | null>;
  snapshot(organizationId: number, jobId: number): Promise<CompletedJobSnapshot>;
}
export class ExecutionSourceError extends Error {
  constructor(public readonly code: "SOURCE_UNAVAILABLE" | "SOURCE_INELIGIBLE" | "SOURCE_TOO_LARGE") { super(code); }
}
/** Lazy adapter: importing this file neither opens a connection nor reads data. */
export function createApplicationExecutionSource(): ExecutionSource {
  return {
    async actor(id) {
      const { getDb } = await import("../db");
      const db = await getDb();
      if (!db) throw new ExecutionSourceError("SOURCE_UNAVAILABLE");
      const [row] = await db.select({ id: users.id, organizationId: users.organizationId, role: users.role, isActive: users.isActive, isGuest: users.isGuest, isReadOnly: users.isReadOnly, orgActive: organizations.isActive, orgDeletionState: organizations.deletionState })
        .from(users).innerJoin(organizations, eq(users.organizationId, organizations.id)).where(eq(users.id, id)).limit(1);
      if (!row) return null;
      return { id: row.id, organizationId: row.organizationId, role: row.role, isGuest: row.isGuest, isReadOnly: row.isReadOnly, isActive: row.isActive && row.orgActive && row.orgDeletionState === "active" };
    },
    async snapshot(organizationId, jobId) {
      const { getDb } = await import("../db");
      const db = await getDb();
      if (!db) throw new ExecutionSourceError("SOURCE_UNAVAILABLE");
      // Result metadata only: no transaction bodies, names, amounts or provider payloads.
      return db.transaction(async tx => {
        const [job] = await tx.select({ status: reconciliationJobs.status, completedAt: reconciliationJobs.completedAt, abandonedAt: reconciliationJobs.abandonedAt, engineConfig: reconciliationJobs.engineConfig, currency: reconciliationJobs.currency, totalSourceTxns: reconciliationJobs.totalSourceTxns, totalTargetTxns: reconciliationJobs.totalTargetTxns, matchedCount: reconciliationJobs.matchedCount, exceptionCount: reconciliationJobs.exceptionCount }).from(reconciliationJobs).where(and(eq(reconciliationJobs.id, jobId), eq(reconciliationJobs.organizationId, organizationId))).limit(1);
        if (!job || job.status !== "completed" || !job.completedAt || job.abandonedAt) throw new ExecutionSourceError("SOURCE_INELIGIBLE");
        // What the job found, not how the work on it is going. Status, owner and
        // resolution change as people work the exceptions; the review pack reports
        // none of them, so they must not make a run's evidence stale (#261).
        const rows = await tx.select({ id: exceptions.id, category: exceptions.category, severity: exceptions.severity, currency: exceptions.currency })
          .from(exceptions).where(and(eq(exceptions.organizationId, organizationId), eq(exceptions.jobId, jobId))).orderBy(asc(exceptions.id)).limit(501);
        if (rows.length > 500) throw new ExecutionSourceError("SOURCE_TOO_LARGE");
        if (rows.length !== job.exceptionCount) throw new ExecutionSourceError("SOURCE_INELIGIBLE");
        const engineVersion = canonicalDigest(job.engineConfig ?? { legacyConfiguration: "unrecorded" });
        const counts = { sourceCount: job.totalSourceTxns, targetCount: job.totalTargetTxns, matchedCount: job.matchedCount, exceptionCount: job.exceptionCount };
        const sourceRevision = canonicalDigest({ completedAt: job.completedAt.toISOString(), engineVersion, currency: job.currency, ...counts, exceptions: rows.map(r => ({ id: r.id, category: r.category, severity: r.severity, currency: r.currency })) });
        return { schemaVersion: 1, kind: "completed_job", organizationId, jobId, sourceRevision, engineVersion, currency: job.currency, ...counts, exceptionIds: rows.map(r => r.id) };
      });
    },
  };
}
