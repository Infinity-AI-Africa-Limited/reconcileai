import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { EXECUTION_VERSION } from "../../shared/durableExecution";
import { protectedProcedure, router } from "../_core/trpc";
import type { TrpcContext } from "../_core/context";
import { ExecutionService, ExecutionServiceError } from "../execution/service";
import { getExecutionService } from "../execution/runtime";
import { getClientInfo, logAudit } from "./shared";

const runId = z.string().regex(/^[A-Za-z0-9._-]{1,160}$/);
const requestKey = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/);
function scope(ctx: TrpcContext) {
  const actor = ctx.actor ?? ctx.user;
  if (!actor || !actor.organizationId || ctx.user?.organizationId !== actor.organizationId) throw new TRPCError({ code: "FORBIDDEN", message: "Use your own enrolled tenant account for durable investigations." });
  return { actorId: actor.id, organizationId: actor.organizationId };
}
async function safe<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (error) {
    if (error instanceof TRPCError) throw error;
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (["REVISION_CONFLICT", "REQUEST_CONFLICT", "REQUEST_KEY_CONFLICT", "SNAPSHOT_CHANGED", "SOURCE_CHANGED"].includes(code)) throw new TRPCError({ code: "CONFLICT", message: "The investigation or source changed. Refresh before trying again." });
    if (["INVALID_STATE", "DEADLINE_EXCEEDED", "RETRY_EXHAUSTED", "CAPACITY_EXCEEDED", "VERSION_MISMATCH", "INVALID_SNAPSHOT", "SOURCE_INELIGIBLE", "SOURCE_TOO_LARGE", "DISABLED"].includes(code)) throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This investigation cannot perform that action in its current state or scope." });
    if (code === "FORBIDDEN") throw new TRPCError({ code: "FORBIDDEN", message: "An active, explicitly enrolled operator is required." });
    if (["NOT_FOUND", "RUN_NOT_FOUND"].includes(code)) throw new TRPCError({ code: "NOT_FOUND", message: "Investigation not found." });
    throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Durable investigations are unavailable. No success has been confirmed." });
  }
}
/** One action per change a person makes. The run's tenant and job are named, so it lands in that tenant's Audit Trail. */
const AUDIT_ACTIONS = {
  create: "start_job_review",
  pause: "pause_job_review",
  resume: "resume_job_review",
  cancel: "cancel_job_review",
  acknowledge: "acknowledge_job_review",
} as const;
export type ExecutionAuditWriter = typeof logAudit;
export function createExecutionRouter(resolveService: () => ExecutionService | null = getExecutionService, audit: ExecutionAuditWriter = logAudit) {
  const service = () => {
    const value = resolveService();
    if (!value) throw new ExecutionServiceError("DISABLED");
    return value;
  };
  return router({
    access: protectedProcedure.query(({ ctx }) => safe(async () => {
      const own = scope(ctx);
      const value = resolveService();
      if (!value) return { enabled: false, canOperate: false, reason: "Durable investigations are not activated.", workflowVersion: EXECUTION_VERSION };
      return value.access(own.actorId, own.organizationId);
    })),
    list: protectedProcedure.input(z.object({ limit: z.number().int().min(1).max(100).default(50) }).strict()).query(({ ctx, input }) => safe(async () => {
      const own = scope(ctx); return service().list(own.actorId, own.organizationId, input.limit);
    })),
    get: protectedProcedure.input(z.object({ runId }).strict()).query(({ ctx, input }) => safe(async () => {
      const own = scope(ctx); return service().get(own.actorId, own.organizationId, input.runId);
    })),
    create: protectedProcedure.input(z.object({ jobId: z.number().int().positive(), requestKey }).strict()).mutation(({ ctx, input }) => safe(async () => {
      const own = scope(ctx);
      const { ip, ua } = getClientInfo(ctx);
      return service().create(own.actorId, own.organizationId, input.jobId, input.requestKey, run =>
        audit(own.actorId, AUDIT_ACTIONS.create, "reconciliation_job", run.snapshot.jobId, { runId: run.id, revision: run.revision }, ip, ua, run.organizationId));
    })),
    command: protectedProcedure.input(z.object({ runId, command: z.enum(["pause", "resume", "cancel", "acknowledge"]), requestKey, expectedRevision: z.number().int().positive(), expectedSnapshotDigest: z.string().regex(/^[a-f0-9]{64}$/), reason: z.string().max(240).regex(/^[^\u0000-\u001f]*$/).optional() }).strict()).mutation(({ ctx, input }) => safe(async () => {
      const own = scope(ctx);
      const { ip, ua } = getClientInfo(ctx);
      return service().command(own.actorId, own.organizationId, input, run =>
        audit(own.actorId, AUDIT_ACTIONS[input.command], "reconciliation_job", run.snapshot.jobId, { runId: run.id, revision: run.revision, ...(input.reason ? { reason: input.reason } : {}) }, ip, ua, run.organizationId));
    })),
  });
}
export const executionRouter = createExecutionRouter();
