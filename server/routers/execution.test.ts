import { afterEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import type { User } from "../../drizzle/schema";
import {
  EXECUTION_VERSION,
  type CompletedJobSnapshot,
  type ExecutionRun,
} from "../../shared/durableExecution";
import type { TrpcContext } from "../_core/context";
import type { ExecutionActor, ExecutionEnrollment } from "../execution/access";
import { ExecutionService } from "../execution/service";
import type { ExecutionSource } from "../execution/source";
import { MemoryExecutionStore } from "../execution/store";
import { createExecutionRouter } from "./execution";

// No mocked procedure builder, application source, database, environment or startup.
const ORG = 11;
const OWNER = 15;
const JOB = 7;
function user(patch: Partial<User> = {}): User {
  return {
    id: OWNER,
    openId: "synthetic-operator",
    name: "Synthetic operator",
    email: null,
    loginMethod: null,
    role: "operations",
    organizationId: ORG,
    isGuest: false,
    isReadOnly: false,
    isActive: true,
    createdAt: new Date(1_000),
    updatedAt: new Date(1_000),
    lastSignedIn: new Date(1_000),
    ...patch,
  };
}
function context(patch: Partial<TrpcContext> = {}): TrpcContext {
  const signedIn = user();
  return {
    req: { headers: {} } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
    user: signedIn,
    actor: signedIn,
    viewingAs: null,
    ...patch,
  };
}
function fixture() {
  const state = {
    actor: user() as ExecutionActor | null,
    snapshot: {
      schemaVersion: 1,
      kind: "completed_job",
      organizationId: ORG,
      jobId: JOB,
      sourceRevision: "synthetic-revision-1",
      engineVersion: "synthetic-engine/v1",
      currency: "NGN",
      sourceCount: 10,
      targetCount: 9,
      matchedCount: 8,
      exceptionCount: 2,
      exceptionIds: [71, 72],
    } as CompletedJobSnapshot,
    enrollment: {
      enabled: true,
      tenants: new Set([ORG]),
      operators: new Set([`${ORG}:${OWNER}`]),
    } as ExecutionEnrollment,
  };
  const store = new MemoryExecutionStore();
  const source = {
    actor: vi.fn<ExecutionSource["actor"]>(async id =>
      state.actor?.id === id ? structuredClone(state.actor) : null
    ),
    snapshot: vi.fn<ExecutionSource["snapshot"]>(
      async (organizationId, jobId) => {
        if (organizationId !== ORG || jobId !== JOB)
          throw new Error("synthetic source not found");
        return structuredClone(state.snapshot);
      }
    ),
  };
  let sequence = 0;
  const service = new ExecutionService({
    store,
    source,
    enrollment: () => state.enrollment,
    now: () => 1_000,
    id: () => `synthetic-${++sequence}`,
  });
  const resolveService = vi.fn(() => service);
  const execution = createExecutionRouter(resolveService);
  const caller = (ctx = context()) => execution.createCaller(ctx);
  const command = (run: ExecutionRun) => ({
    runId: run.id,
    command: "pause" as const,
    requestKey: "pause-1",
    expectedRevision: run.revision,
    expectedSnapshotDigest: run.snapshotDigest,
  });
  return { state, store, source, service, resolveService, caller, command };
}
async function refusalOf(
  operation: () => Promise<unknown>
): Promise<TRPCError> {
  try {
    await operation();
  } catch (error) {
    expect(error).toBeInstanceOf(TRPCError);
    return error as TRPCError;
  }
  throw new Error("Expected procedure to refuse the request");
}
afterEach(() => vi.restoreAllMocks());

describe("execution router using the real protectedProcedure", () => {
  it("when authenticated as the enrolled original actor should admit, list, view and control only its own run", async () => {
    const f = fixture();
    const caller = f.caller();
    await expect(caller.access()).resolves.toMatchObject({
      enabled: true,
      canOperate: true,
      workflowVersion: EXECUTION_VERSION,
    });
    const run = await caller.create({ jobId: JOB, requestKey: "admission-1" });
    expect(run).toMatchObject({
      organizationId: ORG,
      ownerUserId: OWNER,
      state: "queued",
    });
    await expect(caller.list({})).resolves.toMatchObject([
      { id: run.id, jobId: JOB },
    ]);
    await expect(caller.get({ runId: run.id })).resolves.toMatchObject({
      run,
      evidenceCurrent: true,
      canOperate: true,
    });
    await expect(caller.command(f.command(run))).resolves.toMatchObject({
      state: "paused",
    });
    expect(f.source.actor.mock.calls.every(([id]) => id === OWNER)).toBe(true);
    expect(f.source.snapshot).toHaveBeenCalledWith(ORG, JOB);
  });

  it("when no session exists should reject queries and mutations before service resolution", async () => {
    const f = fixture();
    const caller = f.caller(context({ user: null, actor: null }));
    await expect(caller.access()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await expect(
      caller.create({ jobId: JOB, requestKey: "admission-1" })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(f.resolveService).not.toHaveBeenCalled();
    expect(f.source.actor).not.toHaveBeenCalled();
    expect(await f.store.list(ORG)).toEqual([]);
  });

  it.each(["list", "get", "create", "command"] as const)(
    "when %s input adds organizationId should reject the extra tenant field strictly before service access",
    async procedure => {
      const f = fixture();
      const caller = f.caller();
      let operation: () => Promise<unknown>;
      if (procedure === "list") {
        const input = { limit: 10, organizationId: 22 };
        operation = () => caller.list(input);
      } else if (procedure === "get") {
        const input = { runId: "absent", organizationId: 22 };
        operation = () => caller.get(input);
      } else if (procedure === "create") {
        const input = {
          jobId: JOB,
          requestKey: "admission-1",
          organizationId: 22,
        };
        operation = () => caller.create(input);
      } else {
        const input = {
          runId: "absent",
          command: "pause" as const,
          requestKey: "pause-1",
          expectedRevision: 1,
          expectedSnapshotDigest: "a".repeat(64),
          organizationId: 22,
        };
        operation = () => caller.command(input);
      }
      await expect(operation()).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(f.resolveService).not.toHaveBeenCalled();
      expect(f.source.actor).not.toHaveBeenCalled();
      expect(f.source.snapshot).not.toHaveBeenCalled();
      expect(await f.store.list(ORG)).toEqual([]);
    }
  );

  it("when actorId is supplied in create input should reject client-controlled identity rather than strip it", async () => {
    const f = fixture();
    const input = { jobId: JOB, requestKey: "admission-1", actorId: 99 };
    await expect(f.caller().create(input)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(f.resolveService).not.toHaveBeenCalled();
    expect(f.source.actor).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "original staff account with no tenant",
      actor: user({ id: 99, role: "super_admin", organizationId: null }),
      viewed: user({ id: 99, role: "super_admin", organizationId: ORG }),
    },
    {
      name: "original account from another tenant",
      actor: user({ id: 99, role: "super_admin", organizationId: 22 }),
      viewed: user({ id: 99, role: "super_admin", organizationId: ORG }),
    },
    {
      name: "rewritten viewed tenant",
      actor: user(),
      viewed: user({ organizationId: 22 }),
    },
  ])(
    "when the context contains $name should reject portal spoofing before service or source access",
    async ({ actor, viewed }) => {
      const f = fixture();
      const caller = f.caller(
        context({ actor, user: viewed, viewingAs: viewed.organizationId })
      );
      for (const operation of [
        () => caller.access(),
        () => caller.list({}),
        () => caller.get({ runId: "absent" }),
        () => caller.create({ jobId: JOB, requestKey: "admission-1" }),
      ])
        await expect(operation()).rejects.toMatchObject({
          code: "FORBIDDEN",
          message:
            "Use your own enrolled tenant account for durable investigations.",
        });
      expect(f.resolveService).not.toHaveBeenCalled();
      expect(f.source.actor).not.toHaveBeenCalled();
      expect(f.source.snapshot).not.toHaveBeenCalled();
      expect(await f.store.list(ORG)).toEqual([]);
    }
  );

  it("when same-tenant ctx.user impersonates an enrolled writer should authorize the original actor id instead", async () => {
    const f = fixture();
    const original = user({ id: 99, role: "user" });
    f.state.actor = original;
    const caller = f.caller(context({ actor: original, user: user() }));
    await expect(caller.access()).resolves.toMatchObject({
      enabled: true,
      canOperate: false,
    });
    await expect(
      caller.create({ jobId: JOB, requestKey: "admission-1" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(f.source.actor.mock.calls.map(([id]) => id)).toEqual([99, 99]);
    expect(f.source.snapshot).not.toHaveBeenCalled();
    expect(await f.store.list(ORG)).toEqual([]);
  });

  it("when session role claims admin but the source actor is a super admin should grant no implicit writer authority", async () => {
    const f = fixture();
    f.state.actor!.role = "super_admin";
    const caller = f.caller(
      context({ actor: user({ role: "admin" }), user: user({ role: "admin" }) })
    );
    await expect(caller.access()).resolves.toMatchObject({
      enabled: true,
      canOperate: false,
    });
    await expect(
      caller.create({ jobId: JOB, requestKey: "admission-1" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(f.source.snapshot).not.toHaveBeenCalled();
  });

  it("when service composition is disabled should return the exact safe default access object", async () => {
    const resolve = vi.fn(() => null);
    const caller = createExecutionRouter(resolve).createCaller(context());
    await expect(caller.access()).resolves.toEqual({
      enabled: false,
      canOperate: false,
      reason: "Durable investigations are not activated.",
      workflowVersion: EXECUTION_VERSION,
    });
    await expect(
      caller.create({ jobId: JOB, requestKey: "admission-1" })
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  it("when an injected service is disabled should return default access before source lookup", async () => {
    const f = fixture();
    f.state.enrollment.enabled = false;
    await expect(f.caller().access()).resolves.toEqual({
      enabled: false,
      canOperate: false,
      reason: "Durable investigations are not activated.",
      workflowVersion: EXECUTION_VERSION,
    });
    await expect(f.caller().list({})).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    expect(f.source.actor).not.toHaveBeenCalled();
    expect(f.source.snapshot).not.toHaveBeenCalled();
  });

  it("when read-only session flags reach real middleware should allow queries but reject both mutations before service resolution", async () => {
    const f = fixture();
    const normal = await f
      .caller()
      .create({ jobId: JOB, requestKey: "admission-1" });
    const readOnly = user({ isReadOnly: true });
    const caller = f.caller(context({ user: readOnly, actor: readOnly }));
    // Keep the source actor enrolled and writable: only the real base middleware can make this refusal.
    await expect(caller.list({})).resolves.toHaveLength(1);
    f.resolveService.mockClear();
    f.source.actor.mockClear();
    f.source.snapshot.mockClear();
    const outbox = await f.store.pendingOutbox();
    for (const operation of [
      () => caller.create({ jobId: JOB, requestKey: "denied" }),
      () => caller.command(f.command(normal)),
    ])
      await expect(operation()).rejects.toMatchObject({
        code: "FORBIDDEN",
        message:
          "This is a read-only review session. Viewing is permitted; changes are not.",
      });
    expect(f.resolveService).not.toHaveBeenCalled();
    expect(f.source.actor).not.toHaveBeenCalled();
    expect(f.source.snapshot).not.toHaveBeenCalled();
    expect(await f.store.get(ORG, normal.id)).toEqual(normal);
    expect(await f.store.pendingOutbox()).toEqual(outbox);
  });

  it("when only the fresh source account is read-only should reject writes despite a stale writable session", async () => {
    const f = fixture();
    f.state.actor!.isReadOnly = true;
    await expect(
      f.caller().create({ jobId: JOB, requestKey: "denied" })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(f.source.snapshot).not.toHaveBeenCalled();
    expect(await f.store.list(ORG)).toEqual([]);
  });
});

describe("execution router conflict and failure redaction", () => {
  it.each(["source", "store"] as const)(
    "when the %s throws synthetic SQL text should return a static unavailable error with no query, parameters or original cause",
    async component => {
      const f = fixture();
      const sql = Object.assign(
        new Error(
          "Failed query: SELECT synthetic_private_column FROM synthetic_table WHERE id=?\nparams: synthetic-private-value"
        ),
        {
          code: "ER_SYNTHETIC_FAILURE",
          sql: "SELECT synthetic_private_column",
          parameters: ["synthetic-private-value"],
        }
      );
      if (component === "source") f.source.snapshot.mockRejectedValue(sql);
      else vi.spyOn(f.store, "create").mockRejectedValue(sql);
      const error = await refusalOf(() =>
        f.caller().create({ jobId: JOB, requestKey: "admission-1" })
      );
      expect(error).toMatchObject({
        code: "SERVICE_UNAVAILABLE",
        message:
          "Durable investigations are unavailable. No success has been confirmed.",
      });
      expect(error.cause).toBeUndefined();
      for (const text of [
        String(error),
        error.stack ?? "",
        JSON.stringify(error),
      ]) {
        expect(text).not.toContain("synthetic_private_column");
        expect(text).not.toContain("synthetic-private-value");
        expect(text).not.toContain("Failed query");
      }
      expect(await f.store.list(ORG)).toEqual([]);
    }
  );

  it("when the command revision is stale should map the real core conflict to safe CONFLICT", async () => {
    const f = fixture();
    const caller = f.caller();
    const run = await caller.create({ jobId: JOB, requestKey: "admission-1" });
    const paused = await caller.command(f.command(run));
    const outbox = await f.store.pendingOutbox();
    const error = await refusalOf(() =>
      caller.command({
        ...f.command(run),
        command: "cancel",
        requestKey: "stale-cancel",
      })
    );
    expect(error).toMatchObject({
      code: "CONFLICT",
      message:
        "The investigation or source changed. Refresh before trying again.",
    });
    expect(await f.store.get(ORG, run.id)).toEqual(paused);
    expect(await f.store.pendingOutbox()).toEqual(outbox);
  });

  it("when an admission key has changed source input should map the actual memory-store conflict to safe CONFLICT", async () => {
    const f = fixture();
    const caller = f.caller();
    const run = await caller.create({ jobId: JOB, requestKey: "admission-1" });
    const outbox = await f.store.pendingOutbox();
    f.state.snapshot.sourceRevision = "synthetic-revision-2";
    const error = await refusalOf(() =>
      caller.create({ jobId: JOB, requestKey: "admission-1" })
    );
    expect(await f.store.get(ORG, run.id)).toEqual(run);
    expect(await f.store.pendingOutbox()).toEqual(outbox);
    expect(error).toMatchObject({
      code: "CONFLICT",
      message:
        "The investigation or source changed. Refresh before trying again.",
    });
  });
});
