import { describe, expect, it, vi } from "vitest";
import { canonicalDigest } from "../activities";
import { createMemoryBudgetStore, createSqlBudgetStore } from "./budgetStore";
import { createModelCoordinator } from "./coordinator";
import { MODEL_CONTRACT_VERSION, type CurrentModelContext, type ModelInput, type ModelOutput, type ModelProvider, type ProviderReceipt } from "./contracts";
import { modelRequestDigest } from "./validator";
import type { ReserveBudget } from "./budget";
import type { Pool } from "mysql2/promise";

// Permanent regressions from independent review. No database or provider I/O occurs.
const budget = { periodId: "period-1", maxInputTokens: 10, maxOutputTokens: 10 };
const limits = { costMicros: 10000, inputTokens: 1000, outputTokens: 1000, calls: 10 };
function input(): ModelInput {
  const route = { provider: "synthetic", model: "fake-v1" };
  const prices = { inputMicroUsdPerMillionTokens: 2000000, outputMicroUsdPerMillionTokens: 3000000 };
  const policy = { schemaVersion: 1 as const, tenantId: 201, allowedActivities: ["diagnose_exception" as const], route, pricingVersion: "price-1", prices, effectClass: "model_read_only" as const, financialAuthority: "none" as const };
  const evidence = { schemaVersion: 1 as const, tenantId: 201, items: [{ id: "evidence-1", contentDigest: "a".repeat(64), facts: [] }] };
  return { contractVersion: MODEL_CONTRACT_VERSION, tenantId: 201, runId: "run-1", invocationKey: "invoke-1", attempt: 1, fence: 1, revision: 1, activity: "diagnose_exception", activityVersion: "activity-1", promptVersion: "prompt-1", adapterVersion: "adapter-1", policyDigest: canonicalDigest(policy), evidenceDigest: canonicalDigest(evidence), policy, evidence, route, pricingVersion: "price-1", prices, deadlineAt: 100000, leaseOwner: "worker-1", leaseId: "lease-1", leaseUntil: 90000, effectClass: "model_read_only", financialAuthority: "none" };
}
function current(i: ModelInput): CurrentModelContext {
  return { tenantId: i.tenantId, runId: i.runId, invocationKey: i.invocationKey, attempt: i.attempt, fence: i.fence, revision: i.revision, leaseOwner: i.leaseOwner, leaseId: i.leaseId, leaseUntil: i.leaseUntil, deadlineAt: i.deadlineAt, inputDigest: canonicalDigest(i), evidenceDigest: i.evidenceDigest, policyDigest: i.policyDigest, now: 1000, cancelled: false, accessAllowed: true };
}
function output(i = input()): ModelOutput {
  return { contractVersion: MODEL_CONTRACT_VERSION, schemaVersion: 1, tenantId: i.tenantId, summary: "Synthetic only.", financialAuthority: "none", effectClass: "model_read_only", kind: "diagnosis", activity: "diagnose_exception", hypotheses: [{ label: "hypothesis", text: "Possible discrepancy.", references: [{ id: "evidence-1", contentDigest: "a".repeat(64) }], numericClaims: [] }] };
}
function receipt(i = input()): ProviderReceipt {
  return { provider: i.route.provider, model: i.route.model, providerRequestId: "request-1", inputTokens: 4, outputTokens: 3, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, output: output(i) };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function setup(provider: ModelProvider, context: (i: ModelInput) => Promise<CurrentModelContext> = async i => current(i), timeoutMs = 1000) {
  const store = createMemoryBudgetStore();
  await store.provisionTenant({ organizationId: 201, periodId: budget.periodId, startsAt: 0, endsAt: 200000, limits });
  await store.provisionRun({ organizationId: 201, runId: "run-1", limits });
  const coordinator = createModelCoordinator({ enabled: true, store, provider, current: context, now: () => 1000, timeoutMs, unconfirmed: () => undefined });
  return { store, coordinator };
}
async function dispatch(store: ReturnType<typeof createMemoryBudgetStore>) {
  const i = input();
  await store.reserve({ organizationId: 201, periodId: budget.periodId, runId: "run-1", invocationKey: "invoke-1", requestDigest: modelRequestDigest(i), requested: { costMicros: 50, inputTokens: 10, outputTokens: 10, calls: 1 }, now: 1000 });
  await store.dispatch({ organizationId: 201, invocationKey: "invoke-1", dispatchDigest: canonicalDigest(i), now: 1000 });
}

describe("independent read-only review regressions", () => {
  it("when a proxy changes property reads should validate a descriptor snapshot and reject zero-budget dispatch", async () => {
    const store = createMemoryBudgetStore();
    const zero = { costMicros: 0, inputTokens: 0, outputTokens: 0, calls: 0 };
    await store.provisionTenant({ organizationId: 201, periodId: "period-1", startsAt: 0, endsAt: 2000, limits: zero });
    await store.provisionRun({ organizationId: 201, runId: "run-1", limits: zero });
    const base: ReserveBudget = { organizationId: 201, periodId: "period-1", runId: "run-1", invocationKey: "call-1", requestDigest: "a".repeat(64), requested: { ...zero, calls: 1 }, now: 1000 };
    let reads = 0;
    const proxy = new Proxy(base, { get(target, key, receiver) { if (key === "requested") return ++reads === 1 ? target.requested : zero; return Reflect.get(target, key, receiver); } });
    await expect(store.reserve(proxy)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(await store.get(201, "call-1")).toBeNull();
    expect((await store.getTenant(201, "period-1"))?.held.calls).toBe(0);
  });

  it("when usage mutates during the authority read should settle the original captured usage", async () => {
    const entered = deferred<void>();
    const gate = deferred<CurrentModelContext>();
    const { store, coordinator } = await setup({ invoke: async i => receipt(i) }, async () => { entered.resolve(); return gate.promise; });
    await dispatch(store);
    const original = { ...receipt(), inputTokens: 400, outputTokens: 400 };
    const pending = coordinator.recordReceipt(input(), original);
    await entered.promise;
    original.inputTokens = 0;
    original.outputTokens = 0;
    gate.resolve(current(input()));
    const result = await pending;
    expect(result.reservation.actual).toEqual({ costMicros: 2000, inputTokens: 400, outputTokens: 400, calls: 1 });
  });

  it("when cancelled during completion authority read should account known usage without accepting the result", async () => {
    const entered = deferred<void>();
    const gate = deferred<CurrentModelContext>();
    let reads = 0;
    const controller = new AbortController();
    const { coordinator, store } = await setup({ invoke: async i => receipt(i) }, async i => { if (++reads === 1) return current(i); entered.resolve(); return gate.promise; });
    const pending = coordinator.investigate(input(), budget, controller.signal);
    await entered.promise;
    controller.abort();
    gate.resolve(current(input()));
    const result = await pending;
    expect(result.receipt?.disposition).not.toBe("accepted");
  });

  it("when identical receipt ingestion races across changed current observations should remain idempotent", async () => {
    const entered = [deferred<void>(), deferred<void>()];
    const gates = [deferred<CurrentModelContext>(), deferred<CurrentModelContext>()];
    let reads = 0;
    const { store, coordinator } = await setup({ invoke: async i => receipt(i) }, async () => { const index = reads++; entered[index].resolve(); return gates[index].promise; });
    await dispatch(store);
    const first = coordinator.recordReceipt(input(), receipt());
    const second = coordinator.recordReceipt(input(), receipt());
    await Promise.all(entered.map(item => item.promise));
    gates[0].resolve(current(input()));
    await first;
    gates[1].resolve({ ...current(input()), cancelled: true });
    const result = await Promise.allSettled([second]);
    expect(result[0].status).toBe("fulfilled");
    expect((await store.getTenant(201, "period-1"))?.consumed.calls).toBe(1);
  });

  it("when completion authority never responds should finish at timeout without detached acceptance", async () => {
    vi.useFakeTimers();
    try {
      const entered = deferred<void>();
      const gate = deferred<CurrentModelContext>();
      let reads = 0;
      let finished = false;
      const { coordinator } = await setup({ invoke: async i => receipt(i) }, async i => { if (++reads === 1) return current(i); entered.resolve(); return gate.promise; }, 5);
      const pending = coordinator.investigate(input(), budget).finally(() => { finished = true; });
      await entered.promise;
      await vi.advanceTimersByTimeAsync(10);
      const finishedAtTimeout = finished;
      // Release the isolated gate for clean test teardown, even on a failing assertion.
      gate.resolve(current(input()));
      const result = await pending;
      expect(finishedAtTimeout).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("when rollback fails should destroy the connection rather than return it to the pool", async () => {
    // This is an injected mock only: no SQL fixture, driver connection, or I/O.
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      execute: vi.fn(async () => { throw new Error("synthetic-query-failed"); }),
      rollback: vi.fn(async () => { throw new Error("synthetic-rollback-failed"); }),
      release: vi.fn(),
      destroy: vi.fn(),
    };
    const store = createSqlBudgetStore({ getConnection: async () => connection } as unknown as Pool);
    await expect(store.provisionTenant({ organizationId: 201, periodId: "period-1", startsAt: 0, endsAt: 2000, limits })).rejects.toMatchObject({ code: "STORE_UNAVAILABLE" });
    expect(connection.release).not.toHaveBeenCalled();
    expect(connection.destroy).toHaveBeenCalledOnce();
  });
});
