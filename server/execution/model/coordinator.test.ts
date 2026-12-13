import { describe, expect, it, vi } from "vitest";
import { canonicalDigest } from "../activities";
import { UNCONFIRMED_CLOSE_AFTER_MS, UNCONFIRMED_PAUSE_THRESHOLD } from "./budget";
import { createMemoryBudgetStore } from "./budgetStore";
import type { UnconfirmedHold } from "./unconfirmed";
import { createModelCoordinator } from "./coordinator";
import { modelRequestDigest } from "./validator";
import { MODEL_CONTRACT_VERSION, type CurrentModelContext, type ModelInput, type ModelOutput, type ModelPolicy, type ModelProvider, type ProviderReceipt } from "./contracts";

const limits = { costMicros: 1000, inputTokens: 1000, outputTokens: 1000, calls: 10 };
const budget = { periodId: "synthetic-period", maxInputTokens: 10, maxOutputTokens: 10 };
function input(invocationKey = "invocation-1", runId = "run-1"): ModelInput {
  const route = { provider: "synthetic", model: "fake-v1" };
  const prices = { inputMicroUsdPerMillionTokens: 2000000, outputMicroUsdPerMillionTokens: 3000000 };
  const policy: ModelPolicy = { schemaVersion: 1, tenantId: 201, allowedActivities: ["diagnose_exception", "draft_investigation"], route, pricingVersion: "synthetic-price-v1", prices, effectClass: "model_read_only", financialAuthority: "none" };
  const evidence = { schemaVersion: 1 as const, tenantId: 201, items: [{ id: "evidence-1", contentDigest: "a".repeat(64), facts: [{ id: "rows", kind: "count" as const, value: 2 }] }] };
  return { contractVersion: MODEL_CONTRACT_VERSION, tenantId: 201, runId, invocationKey, attempt: 1, fence: 1, revision: 1, activity: "diagnose_exception", activityVersion: "diagnose-v1", promptVersion: "prompt-v1", adapterVersion: "adapter-v1", policyDigest: canonicalDigest(policy), evidenceDigest: canonicalDigest(evidence), policy, evidence, route, pricingVersion: policy.pricingVersion, prices, deadlineAt: 100000, leaseOwner: "worker-1", leaseId: "lease-1", leaseUntil: 90000, effectClass: "model_read_only", financialAuthority: "none" };
}
function current(i: ModelInput): CurrentModelContext {
  return { tenantId: i.tenantId, runId: i.runId, invocationKey: i.invocationKey, attempt: i.attempt, fence: i.fence, revision: i.revision, leaseOwner: i.leaseOwner, leaseId: i.leaseId, leaseUntil: i.leaseUntil, deadlineAt: i.deadlineAt, inputDigest: canonicalDigest(i), evidenceDigest: i.evidenceDigest, policyDigest: i.policyDigest, now: 1000, cancelled: false, accessAllowed: true };
}
function output(i: ModelInput, text = "Possible evidence discrepancy."): ModelOutput {
  return { contractVersion: MODEL_CONTRACT_VERSION, schemaVersion: 1, tenantId: i.tenantId, summary: "Synthetic hypothesis only.", financialAuthority: "none", effectClass: "model_read_only", kind: "diagnosis", activity: "diagnose_exception", hypotheses: [{ label: "hypothesis", text, references: [{ id: "evidence-1", contentDigest: "a".repeat(64) }], numericClaims: [] }] };
}
function receipt(i: ModelInput, result: unknown = output(i)): ProviderReceipt {
  return { provider: i.route.provider, model: i.route.model, providerRequestId: "request-1", inputTokens: 4, outputTokens: 3, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, output: result };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function setup(provider: ModelProvider, override: Partial<Parameters<typeof createModelCoordinator>[0]> = {}, shared = limits) {
  const store = createMemoryBudgetStore();
  await store.provisionTenant({ organizationId: 201, periodId: budget.periodId, startsAt: 0, endsAt: 200000, limits: shared });
  await store.provisionRun({ organizationId: 201, runId: "run-1", limits });
  const coordinator = createModelCoordinator({ enabled: true, store, provider, current: async i => current(i), now: () => 1000, timeoutMs: 1000, unconfirmed: () => undefined, ...override });
  return { store, coordinator };
}
async function reserveOnly(store: ReturnType<typeof createMemoryBudgetStore>, i: ModelInput = input()) {
  return store.reserve({ organizationId: i.tenantId, periodId: budget.periodId, runId: i.runId, invocationKey: i.invocationKey,
    requestDigest: modelRequestDigest(i), requested: { costMicros: 50, inputTokens: 10, outputTokens: 10, calls: 1 }, now: 1000 });
}
// Deliberately mismatched authority, not a core-produced takeover or recovery input.
function changedAuthority(i: ModelInput = input()): ModelInput {
  return { ...i, revision: i.revision + 1, attempt: i.attempt + 1, fence: i.fence + 1, leaseOwner: "worker-2", leaseId: "lease-2", leaseUntil: 95000 };
}

describe("synthetic model coordinator", () => {
  it("when not explicitly enabled should reject before admission or provider dispatch", async () => {
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const { store, coordinator } = await setup({ invoke }, { enabled: false });
    await expect(coordinator.investigate(input(), budget)).rejects.toMatchObject({ code: "MODEL_DISABLED" });
    expect(await store.get(201, "invocation-1")).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("when a synthetic provider returns should persist dispatch before I/O and settle usage with the structured receipt", async () => {
    let bound: unknown;
    const provider: ModelProvider = { invoke: async (i, _signal, admitted) => {
      bound = admitted;
      expect(await store.get(i.tenantId, i.invocationKey)).toMatchObject({ state: "dispatched", requestDigest: modelRequestDigest(i), dispatchDigest: canonicalDigest(i) });
      expect(Object.isFrozen(i)).toBe(true);
      return receipt(i);
    } };
    const { store, coordinator } = await setup(provider);
    const result = await coordinator.investigate(input(), budget);
    expect(bound).toEqual({ maxInputTokens: 10, maxOutputTokens: 10, promptCaching: "off" });
    expect(result.reservation.state).toBe("settled");
    expect(result.reservation.actual).toEqual({ costMicros: 17, inputTokens: 4, outputTokens: 3, calls: 1 });
    expect(result.receipt?.disposition).toBe("accepted");
    expect(result.receipt?.financialAuthority).toBe("none");
    expect(result.reservation.receiptDigest).toBe(canonicalDigest(result.receipt));
    expect((await store.getTenant(201, budget.periodId))?.held.calls).toBe(0);
  });

  it("when the same invocation races should grant one dispatch and never call the provider again on replay", async () => {
    const gate = deferred<ProviderReceipt>();
    const entered = deferred<void>();
    const invoke = vi.fn(async () => { entered.resolve(); return gate.promise; });
    const { coordinator } = await setup({ invoke });
    const first = coordinator.investigate(input(), budget);
    await entered.promise;
    const rest = await Promise.all(Array.from({ length: 12 }, () => coordinator.investigate(input(), budget)));
    expect(rest.every(r => r.replayed && r.reservation.state === "dispatched")).toBe(true);
    gate.resolve(receipt(input()));
    await first;
    const replay = await coordinator.investigate(input(), budget);
    expect(replay.replayed).toBe(true);
    expect(replay.receipt?.disposition).toBe("accepted");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("when separate runs compete for shared capacity should admit only the request fitting the locked allowance", async () => {
    const gate = deferred<ProviderReceipt>();
    const entered = deferred<void>();
    const invoke = vi.fn(async (i: ModelInput) => { entered.resolve(); return gate.promise.then(() => receipt(i)); });
    const { store, coordinator } = await setup({ invoke }, {}, { ...limits, calls: 1 });
    await store.provisionRun({ organizationId: 201, runId: "run-2", limits });
    const first = coordinator.investigate(input(), budget);
    await entered.promise;
    await expect(coordinator.investigate(input("invocation-2", "run-2"), budget)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(invoke).toHaveBeenCalledTimes(1);
    gate.resolve(receipt(input()));
    await first;
  });

  it("when a provider times out should abort, retain its hold and require explicit receipt ingestion without retry", async () => {
    const late = deferred<ProviderReceipt>();
    let aborted = false;
    const invoke = vi.fn(async (_i: ModelInput, signal: AbortSignal) => {
      signal.addEventListener("abort", () => { aborted = true; });
      return late.promise;
    });
    const { store, coordinator } = await setup({ invoke }, { timeoutMs: 5 });
    const timed = await coordinator.investigate(input(), budget);
    expect(timed.reservation.state).toBe("unknown");
    expect(aborted).toBe(true);
    await expect(store.release({ organizationId: 201, invocationKey: "invocation-1" })).rejects.toMatchObject({ code: "INVALID_STATE" });
    await coordinator.investigate(input(), budget);
    expect(invoke).toHaveBeenCalledTimes(1);
    late.resolve(receipt(input()));
    await late.promise;
    expect((await store.get(201, "invocation-1"))?.state).toBe("unknown");
    const accounted = await coordinator.recordReceipt(input(), receipt(input()));
    expect(accounted.reservation.state).toBe("settled");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("when a caller cancels after dispatch should abort and keep the billable call unknown", async () => {
    const entered = deferred<void>();
    const late = deferred<ProviderReceipt>();
    const controller = new AbortController();
    const invoke = vi.fn(async (_i: ModelInput, signal: AbortSignal) => {
      entered.resolve();
      signal.addEventListener("abort", () => late.resolve(receipt(input())));
      return late.promise;
    });
    const { coordinator, store } = await setup({ invoke });
    const pending = coordinator.investigate(input(), budget, controller.signal);
    await entered.promise;
    controller.abort();
    const result = await pending;
    expect(result.reservation.state).toBe("unknown");
    expect((await store.getTenant(201, budget.periodId))?.held.calls).toBe(1);
    await coordinator.investigate(input(), budget);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("when admission options contain an accessor should reject without executing it", async () => {
    let getters = 0;
    const unsafe = { ...budget, get maxInputTokens() { getters++; return 10; } };
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const { coordinator } = await setup({ invoke });
    await expect(coordinator.investigate(input(), unsafe)).rejects.toMatchObject({ code: "INVALID_OPTIONS" });
    expect(getters).toBe(0);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("when a dispatch checkpoint survives but no provider call is known should preserve uncertainty after reconstruction", async () => {
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const { store, coordinator } = await setup({ invoke });
    const i = input();
    await store.reserve({ organizationId: 201, periodId: budget.periodId, runId: i.runId, invocationKey: i.invocationKey, requestDigest: modelRequestDigest(i), requested: { costMicros: 50, inputTokens: 10, outputTokens: 10, calls: 1 }, now: 1000 });
    await store.dispatch({ organizationId: 201, invocationKey: i.invocationKey, dispatchDigest: canonicalDigest(i), now: 1000 });
    const recovered = await coordinator.investigate(i, budget);
    expect(recovered.replayed).toBe(true);
    expect(recovered.reservation.state).toBe("dispatched");
    expect(invoke).not.toHaveBeenCalled();
    expect((await store.getTenant(201, budget.periodId))?.held.calls).toBe(1);
  });

  it.each(["fence", "cancel", "access", "lease", "policy"])("when %s changes during a provider call should account usage but reject result acceptance", async reason => {
    const gate = deferred<ProviderReceipt>();
    const entered = deferred<void>();
    let changed = false;
    const invoke = vi.fn(async () => { entered.resolve(); return gate.promise; });
    const { coordinator } = await setup({ invoke }, { now: () => changed && reason === "lease" ? input().leaseUntil : 1000, current: async i => {
      const c = current(i);
      if (changed) {
        if (reason === "fence") return { ...c, fence: 2 };
        if (reason === "cancel") return { ...c, cancelled: true };
        if (reason === "access") return { ...c, accessAllowed: false };
        if (reason === "lease") return { ...c, now: i.leaseUntil };
        return { ...c, policyDigest: "b".repeat(64) };
      }
      return c;
    } });
    const pending = coordinator.investigate(input(), budget);
    await entered.promise;
    changed = true;
    gate.resolve(receipt(input()));
    const result = await pending;
    expect(result.reservation.state).toBe("settled");
    expect(result.receipt?.disposition).toBe("stale");
    expect(result.reservation.actual?.costMicros).toBe(17);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("when output contains an executable field should reject output while still settling measured usage", async () => {
    const { coordinator } = await setup({ invoke: async i => receipt(i, { ...output(i), approve: true }) });
    const result = await coordinator.investigate(input(), budget);
    expect(result.receipt?.disposition).toBe("invalid");
    expect(result.receipt?.output).toBeNull();
    expect(result.reservation.actual?.calls).toBe(1);
  });

  it("when usage is missing should retain the hold and return only a static unknown outcome", async () => {
    const { coordinator } = await setup({ invoke: async i => ({ ...receipt(i), inputTokens: undefined } as unknown as ProviderReceipt) });
    const result = await coordinator.investigate(input(), budget);
    expect(result.reservation.state).toBe("unknown");
    expect(result.receipt).toBeNull();
  });

  it("when provider throws restricted-looking text should expose neither the exception nor its raw contents", async () => {
    const { coordinator } = await setup({ invoke: async () => { throw new Error("synthetic-restricted-marker"); } });
    const result = await coordinator.investigate(input(), budget);
    expect(JSON.stringify(result)).not.toContain("synthetic-restricted-marker");
    expect(result.reservation.state).toBe("unknown");
  });

  it("when known receipt processing loses current authority should still charge usage and mark the result stale", async () => {
    let reads = 0;
    const { coordinator } = await setup({ invoke: async i => receipt(i) }, { current: async i => { if (++reads > 1) throw new Error("synthetic-read-failure"); return current(i); } });
    const result = await coordinator.investigate(input(), budget);
    expect(result.reservation.state).toBe("settled");
    expect(result.receipt?.disposition).toBe("stale");
    expect(result.receipt?.errorCode).toBe("INVALID_CURRENT");
  });

  it("when measured usage exceeds its admitted estimate should preserve overage and block later admission", async () => {
    const { store, coordinator } = await setup({ invoke: async i => ({ ...receipt(i), inputTokens: 400, outputTokens: 400 }) }, {}, { ...limits, costMicros: 100 });
    const result = await coordinator.investigate(input(), budget);
    expect(result.reservation.actual?.costMicros).toBe(2000);
    expect((await store.getTenant(201, budget.periodId))?.consumed.costMicros).toBe(2000);
    await expect(coordinator.investigate(input("invocation-2"), budget)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("when a duplicate receipt arrives after cancellation should preserve the original disposition and charge exactly once", async () => {
    let cancelled = false;
    const { store, coordinator } = await setup({ invoke: async i => receipt(i) }, { current: async i => ({ ...current(i), cancelled }) });
    await coordinator.investigate(input(), budget);
    cancelled = true;
    const replay = await coordinator.recordReceipt(input(), receipt(input()));
    expect(replay.replayed).toBe(true);
    expect(replay.receipt?.disposition).toBe("accepted");
    expect((await store.getTenant(201, budget.periodId))?.consumed.calls).toBe(1);
    await expect(coordinator.recordReceipt(input(), receipt(input(), output(input(), "Different text.")))).rejects.toMatchObject({ code: "SETTLEMENT_CONFLICT" });
  });

  it("when access is revoked before dispatch should retain the recoverable hold without invoking the provider", async () => {
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const { coordinator, store } = await setup({ invoke }, { current: async i => ({ ...current(i), accessAllowed: false }) });
    await expect(coordinator.investigate(input(), budget)).rejects.toMatchObject({ code: "NOT_CURRENT" });
    expect(invoke).not.toHaveBeenCalled();
    expect((await store.get(201, "invocation-1"))?.state).toBe("reserved");
    expect((await store.getTenant(201, budget.periodId))?.held.calls).toBe(1);
  });

  it("when a crash leaves a reserve-before-dispatch checkpoint should recover the same logical hold and call once", async () => {
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const { store, coordinator } = await setup({ invoke });
    const original = await reserveOnly(store);
    expect(original).toMatchObject({ state: "reserved", dispatchDigest: null });
    const recovered = await coordinator.investigate(input(), budget);
    expect(recovered.reservation).toMatchObject({ state: "settled", requestDigest: original.requestDigest, dispatchDigest: canonicalDigest(input()) });
    expect(recovered.replayed).toBe(false);
    await coordinator.recoverReserved(input(), budget);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect((await store.getTenant(201, budget.periodId))?.consumed.calls).toBe(1);
  });

  it("when concurrent same-attempt checkpoint retries target one reserved hold should dispatch and charge once", async () => {
    const original = input();
    const entered = deferred<void>();
    const gate = deferred<ProviderReceipt>();
    const invoke = vi.fn(async () => { entered.resolve(); return gate.promise; });
    const { store, coordinator } = await setup({ invoke });
    await reserveOnly(store, original);
    const first = coordinator.recoverReserved(original, budget);
    await entered.promise;
    const repeats = await Promise.all(Array.from({ length: 12 }, () => coordinator.recoverReserved(original, budget)));
    expect(repeats.every(result => result.replayed && result.reservation.state === "dispatched")).toBe(true);
    gate.resolve(receipt(original));
    expect((await first).receipt?.inputDigest).toBe(canonicalDigest(original));
    expect((await store.getRun(201, original.runId))?.consumed.calls).toBe(1);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("when a pre-dispatch authority read times out should retain the same attempt's reservation for a checkpoint retry", async () => {
    const original = input();
    const late = deferred<CurrentModelContext>();
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    let timedOut = false;
    const { store, coordinator } = await setup({ invoke }, { timeoutMs: 5, current: async () => timedOut ? current(original) : late.promise });
    const release = vi.spyOn(store, "release");
    await expect(coordinator.investigate(original, budget)).rejects.toMatchObject({ code: "NOT_CURRENT" });
    timedOut = true;
    late.resolve(current(original));
    expect((await store.get(201, original.invocationKey))?.state).toBe("reserved");
    expect(release).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect((await coordinator.recoverReserved(original, budget)).receipt?.disposition).toBe("accepted");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("when authority is unavailable before dispatch should not release the recoverable reservation", async () => {
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const { store, coordinator } = await setup({ invoke }, { current: async () => { throw new Error("synthetic-read-failure"); } });
    const release = vi.spyOn(store, "release");
    await expect(coordinator.investigate(input(), budget)).rejects.toMatchObject({ code: "NOT_CURRENT" });
    expect((await store.get(201, "invocation-1"))?.state).toBe("reserved");
    expect(release).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("when explicit recovery has no reservation should reject without creating admission or calling authority or provider", async () => {
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const read = vi.fn(async (i: ModelInput) => current(i));
    const { store, coordinator } = await setup({ invoke }, { current: read });
    const reserve = vi.spyOn(store, "reserve");
    await expect(coordinator.recoverReserved(input(), budget)).rejects.toMatchObject({ code: "RESERVATION_NOT_FOUND" });
    expect(reserve).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(["lease", "deadline"])("when a reserved hold reaches its %s boundary should not recover or age-release it", async boundary => {
    const i = input();
    const invoke = vi.fn(async (value: ModelInput) => receipt(value));
    const { store, coordinator } = await setup({ invoke }, { now: () => boundary === "lease" ? i.leaseUntil : i.deadlineAt });
    await reserveOnly(store, i);
    const dispatch = vi.spyOn(store, "dispatch");
    const release = vi.spyOn(store, "release");
    await expect(coordinator.recoverReserved(i, budget)).rejects.toMatchObject({ code: "NOT_CURRENT" });
    expect((await store.get(201, i.invocationKey))?.state).toBe("reserved");
    expect((await store.getTenant(201, budget.periodId))?.held.calls).toBe(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(["dispatched", "unknown"] as const)("when a %s hold loses authority should replay its original identity without redispatch or age release", async state => {
    const original = input();
    const next = changedAuthority(original);
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const read = vi.fn(async () => current(next));
    const { store, coordinator } = await setup({ invoke }, { current: read, now: () => 300000 });
    await reserveOnly(store, original);
    await store.dispatch({ organizationId: 201, invocationKey: original.invocationKey, dispatchDigest: canonicalDigest(original), now: 1000 });
    if (state === "unknown") await store.markUnknown({ organizationId: 201, invocationKey: original.invocationKey, now: 1000 });
    const dispatch = vi.spyOn(store, "dispatch");
    const release = vi.spyOn(store, "release");
    const replay = await coordinator.recoverReserved(original, budget);
    expect(replay).toMatchObject({ replayed: true, receipt: null, reservation: { state, dispatchDigest: canonicalDigest(original) } });
    expect((await coordinator.investigate(original, budget)).replayed).toBe(true);
    expect((await store.getTenant(201, budget.periodId))?.held.calls).toBe(1);
    expect(read).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it.each(["dispatched", "unknown"] as const)("when a %s receipt is relabeled with a recovered lease should reject substitution and settle only original dispatch provenance", async state => {
    const original = input();
    const next = changedAuthority(original);
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const { store, coordinator } = await setup({ invoke }, { current: async () => current(next) });
    await reserveOnly(store, original);
    await store.dispatch({ organizationId: 201, invocationKey: original.invocationKey, dispatchDigest: canonicalDigest(original), now: 1000 });
    if (state === "unknown") await store.markUnknown({ organizationId: 201, invocationKey: original.invocationKey, now: 1000 });
    await expect(coordinator.recordReceipt(next, receipt(next))).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
    expect((await store.getTenant(201, budget.periodId))?.held.calls).toBe(1);
    const settled = await coordinator.recordReceipt(original, receipt(original));
    expect(settled.receipt).toMatchObject({ disposition: "stale", errorCode: "INVOCATION_CHANGED", inputDigest: canonicalDigest(original), leaseOwner: original.leaseOwner });
    expect(settled.reservation.dispatchDigest).toBe(canonicalDigest(original));
    await expect(coordinator.recordReceipt(next, receipt(next))).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
    expect((await store.getTenant(201, budget.periodId))?.consumed.calls).toBe(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("when dispatch has no provenance should refuse before creating an unreceiptable dispatched state", async () => {
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const { store, coordinator } = await setup({ invoke });
    await reserveOnly(store);
    await expect(store.dispatch({ organizationId: 201, invocationKey: "invocation-1" } as Parameters<typeof store.dispatch>[0]))
      .rejects.toMatchObject({ code: "INVALID_BUDGET" });
    await expect(coordinator.recordReceipt(input(), receipt(input()))).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect((await store.get(201, "invocation-1"))?.state).toBe("reserved");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("when a stale receipt is replayed under restored current authority should preserve its original stale disposition", async () => {
    let authoritative = changedAuthority();
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const { store, coordinator } = await setup({ invoke }, { current: async () => current(authoritative) });
    await reserveOnly(store);
    await store.dispatch({ organizationId: 201, invocationKey: "invocation-1", dispatchDigest: canonicalDigest(input()), now: 1000 });
    const first = await coordinator.recordReceipt(input(), receipt(input()));
    authoritative = input();
    const replay = await coordinator.recordReceipt(input(), receipt(input()));
    expect(replay.replayed).toBe(true);
    expect(replay.receipt).toEqual(first.receipt);
    expect(replay.receipt?.disposition).toBe("stale");
    expect((await store.getTenant(201, budget.periodId))?.consumed.calls).toBe(1);
  });

  it.each([
    { revision: 2 }, { promptVersion: "prompt-v2" }, { adapterVersion: "adapter-v2" },
    { activityVersion: "diagnose-v2" }, { activity: "draft_investigation" as const }, { deadlineAt: 100001 },
  ])("when semantic identity changes %j should conflict without dispatching or releasing the existing hold", async change => {
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const { store, coordinator } = await setup({ invoke });
    await reserveOnly(store);
    const changed = { ...input(), ...change };
    await expect(coordinator.investigate(changed, budget)).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
    await expect(coordinator.recoverReserved(changed, budget)).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
    expect((await store.get(201, "invocation-1"))?.state).toBe("reserved");
    expect((await store.getTenant(201, budget.periodId))?.held.calls).toBe(1);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("when evidence, policy, route or price identity changes should require a new invocation rather than reuse a hold", async () => {
    const invoke = vi.fn(async (i: ModelInput) => receipt(i));
    const { store, coordinator } = await setup({ invoke });
    const original = input();
    await reserveOnly(store, original);
    const changedEvidence = { ...original.evidence, items: [{ ...original.evidence.items[0], contentDigest: "b".repeat(64) }] };
    const policies: ModelPolicy[] = [
      { ...original.policy, allowedActivities: ["diagnose_exception"] },
      { ...original.policy, route: { provider: "synthetic-2", model: "fake-v2" } },
      { ...original.policy, pricingVersion: "synthetic-price-v2" },
      { ...original.policy, prices: { ...original.prices, inputMicroUsdPerMillionTokens: 2000001 } },
    ];
    const changedInputs: ModelInput[] = [
      { ...original, evidence: changedEvidence, evidenceDigest: canonicalDigest(changedEvidence) },
      ...policies.map(policy => ({ ...original, policy, policyDigest: canonicalDigest(policy), route: policy.route, prices: policy.prices, pricingVersion: policy.pricingVersion })),
    ];
    for (const changed of changedInputs) {
      await expect(coordinator.investigate(changed, budget)).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
      await expect(coordinator.recoverReserved(changed, budget)).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
    }
    expect((await store.get(201, "invocation-1"))?.state).toBe("reserved");
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("calls whose cost no receipt confirmed, through the coordinator", () => {
  const never = (): ModelProvider => ({ invoke: () => new Promise<ProviderReceipt>(() => undefined) });
  /** A coordinator whose hook records each hold and the state the store held at that moment. */
  async function watched(provider: ModelProvider, override: Partial<Parameters<typeof createModelCoordinator>[0]> = {}) {
    const seen: { hold: UnconfirmedHold; recorded: string | undefined }[] = [];
    const made = await setup(provider, {
      unconfirmed: async hold => {
        seen.push({ hold, recorded: (await made.store.get(201, hold.invocationKey))?.state });
      },
      ...override,
    });
    return { ...made, seen };
  }

  describe("when a call times out after dispatch", () => {
    it("should tell the hook once, after the unknown state is recorded", async () => {
      const { store, coordinator, seen } = await watched(never(), { timeoutMs: 5 });
      expect((await coordinator.investigate(input(), budget)).reservation.state).toBe("unknown");
      const held = (await store.get(201, "invocation-1"))!;
      expect(seen).toEqual([{
        hold: { organizationId: 201, runId: "run-1", invocationKey: "invocation-1", requested: held.requested, unconfirmedAt: 1000, cause: "unknown_outcome" },
        recorded: "unknown",
      }]);
      // A replay, or an unusable late receipt, finds it already unconfirmed.
      await coordinator.investigate(input(), budget);
      await expect(coordinator.recordReceipt(input(), { ...receipt(input()), inputTokens: undefined } as unknown as ProviderReceipt))
        .rejects.toMatchObject({ code: "RECEIPT_UNKNOWN" });
      expect(seen).toHaveLength(1);
    });
  });
  describe("when the hook fails", () => {
    it("should keep the call unconfirmed and return normally", async () => {
      const { store, coordinator } = await setup(never(), { timeoutMs: 5, unconfirmed: async () => { throw new Error("logger down"); } });
      expect((await coordinator.investigate(input(), budget)).reservation.state).toBe("unknown");
      expect((await store.get(201, "invocation-1"))!.state).toBe("unknown");
    });
  });
  describe("when the provider reports prompt-cache tokens", () => {
    it("should refuse the receipt, keep the call unconfirmed and tell the hook", async () => {
      const { coordinator, seen } = await watched({ invoke: async i => ({ ...receipt(i), cacheCreationInputTokens: 8 }) });
      const result = await coordinator.investigate(input(), budget);
      expect(result.reservation.state).toBe("unknown");
      expect(result.receipt).toBeNull();
      expect(seen.map(entry => entry.hold.cause)).toEqual(["unknown_outcome"]);
    });
  });
  describe("when a receipt arrives for a call already closed at its maximum", () => {
    it("should replace the maximum with the measured cost once", async () => {
      const late = deferred<ProviderReceipt>();
      const { store, coordinator } = await setup({ invoke: async () => late.promise }, { timeoutMs: 5 });
      await coordinator.investigate(input(), budget);
      const key = { organizationId: 201, invocationKey: "invocation-1" };
      expect((await store.closeUnconfirmed({ ...key, now: 1000 + UNCONFIRMED_CLOSE_AFTER_MS })).closed).toBe(true);
      expect((await store.getTenant(201, budget.periodId))!.consumed.costMicros).toBe(50);
      const settled = await coordinator.recordReceipt(input(), receipt(input()));
      expect(settled.reservation).toMatchObject({ state: "settled", actual: { costMicros: 17, inputTokens: 4, outputTokens: 3, calls: 1 } });
      expect((await store.getTenant(201, budget.periodId))!.consumed).toEqual(settled.reservation.actual);
      expect((await coordinator.recordReceipt(input(), receipt(input()))).replayed).toBe(true);
      expect((await store.getTenant(201, budget.periodId))!.consumed).toEqual(settled.reservation.actual);
      late.resolve(receipt(input()));
    });
  });
  describe("when the platform is paused", () => {
    it("should refuse a new investigation with the pause code and never call the provider", async () => {
      const invoke = vi.fn(async (i: ModelInput) => receipt(i));
      const { store, coordinator } = await setup({ invoke });
      for (let index = 0; index < UNCONFIRMED_PAUSE_THRESHOLD; index++) {
        const key = { organizationId: 201, invocationKey: `stuck-${index}` };
        await store.reserve({ ...key, periodId: budget.periodId, runId: "run-1", requestDigest: "a".repeat(64),
          requested: { costMicros: 50, inputTokens: 10, outputTokens: 10, calls: 1 }, now: 1000 });
        await store.dispatch({ ...key, dispatchDigest: "d".repeat(64), now: 1000 });
        await store.markUnknown({ ...key, now: 1000 });
      }
      await expect(coordinator.investigate(input(), budget)).rejects.toMatchObject({ code: "PAUSED_FOR_UNCONFIRMED_CALLS" });
      expect(invoke).not.toHaveBeenCalled();
    });
  });
  describe("when constructed without the hook", () => {
    it("should refuse, so no deployment can forget to report unconfirmed calls", () => {
      const dependencies = { enabled: true, store: createMemoryBudgetStore(), provider: never(), current: async (i: ModelInput) => current(i), now: () => 1000, timeoutMs: 1000 };
      expect(() => createModelCoordinator(dependencies as unknown as Parameters<typeof createModelCoordinator>[0]))
        .toThrow(expect.objectContaining({ code: "INVALID_OPTIONS" }));
    });
  });
});
