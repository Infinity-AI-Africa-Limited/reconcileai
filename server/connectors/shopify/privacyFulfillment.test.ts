import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { syntheticDigest, syntheticLawfulHold, syntheticPrivacyAcceptance } from "../../../tools/shopifyPrivacyDisposition.fixtures";
import { SHOPIFY_PRIVACY_HOLDING_IDS, SHOPIFY_PRIVACY_HOLDINGS, type ShopifyPrivacyHolding } from "../../../tools/shopifyPrivacyHoldings";
import { shopifyPrivacyPlanDigest, type ShopifyPrivacyPlan } from "../../../tools/shopifyPrivacyDisposition";
import {
  executeShopifyPrivacyFulfillment,
  isValidPrivacyHoldingReceipt,
  privacyFulfillmentOperationKey,
  SHOPIFY_PRIVACY_FULFILLMENT_PRODUCTION_ENABLED,
  type PrivacyFulfillmentCheckpoint,
  type PrivacyFulfillmentClaim,
  type PrivacyFulfillmentDeps,
  type PrivacyFulfillmentOperation,
  type PrivacyHoldingReceipt,
  type PrivacyDeliveryReceipt,
} from "./privacyFulfillment";
import { createPrivacyFulfillmentRepository, type PrivacyFulfillmentJournal, type PrivacyFulfillmentJournalStore } from "./privacyFulfillmentJournal";

/** Local synthetic durable state ONLY. No SQL, cloud object storage or email. */
type Disk = {
  journal: PrivacyFulfillmentJournal;
  external: Record<string, PrivacyHoldingReceipt | PrivacyDeliveryReceipt>;
  effects: string[];
};
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function harness(plan = syntheticPrivacyAcceptance().plan) {
  const dir = mkdtempSync(path.join(tmpdir(), "synthetic-shopify-fulfillment-"));
  dirs.push(dir);
  const file = path.join(dir, "synthetic-state.json");
  let clock = Date.parse("2026-12-08T12:00:00.000Z");
  let lease = 0;
  const state: Disk = {
    journal: {
      admittedScope: structuredClone(plan.scope), currentInstallationDigest: plan.scope.installationDigest,
      tenantLifecycleCompatible: true, exportsAndUploadsSettled: true, otherTenantsAndStoresUnchanged: true,
      storeFenceRequestId: null, parentStatus: plan.parentExpectedStatus, childStatus: "received", completedAt: null,
      binding: null, lease: null, generation: 0, attempts: 0, nextAttemptAt: null, failureCode: null, decision: null, checkpoints: {},
    }, external: {}, effects: [],
  };
  const write = (s: Disk) => { writeFileSync(`${file}.tmp`, JSON.stringify(s)); renameSync(`${file}.tmp`, file); };
  write(state);
  const read = (): Disk => JSON.parse(readFileSync(file, "utf8")) as Disk;
  const update = (change: (s: Disk) => void) => { const s = read(); change(s); write(s); };
  // A synchronous, atomic transaction with rollback on throw. The file is
  // re-read every operation, so restarting the repository uses committed state.
  const store: PrivacyFulfillmentJournalStore = { transaction: async (_scope, change) => {
    const s = read(); const result = change(s.journal); write(s); return result;
  } };
  const repository = () => createPrivacyFulfillmentRepository({ store, now: () => new Date(clock), leaseId: () => `synthetic-lease-${++lease}` });
  let beforeEffect: ((id: string, op: PrivacyFulfillmentOperation) => Promise<void>) | null = null;
  let afterEffect: ((id: string) => Promise<void>) | null = null;
  const deps: PrivacyFulfillmentDeps = {
    repository: repository(), now: () => new Date(clock), authorizePlan: async () => true,
    adapters: Object.fromEntries(SHOPIFY_PRIVACY_HOLDING_IDS.map(id => [id, {
      revision: syntheticDigest(`adapter:${id}`), facets: SHOPIFY_PRIVACY_HOLDINGS[id].facets, fencedIdempotentReceipts: true as const,
      execute: async (op: PrivacyFulfillmentOperation & { holding: ShopifyPrivacyPlan["holdings"][number] }) => {
        if (beforeEffect) await beforeEffect(id, op);
        await op.assertCurrent(); // synthetic provider's actual effect boundary
        const previous = read().external[op.operationKey];
        if (previous) return previous as PrivacyHoldingReceipt;
        const h = op.holding;
        const receipt: PrivacyHoldingReceipt = {
          holding: id, scope: op.claim.scope, planDigest: op.claim.planDigest, operationKey: op.operationKey, status: "executed",
          recordsFound: h.recordsFound, deleted: h.disposition === "delete" ? h.recordsFound : 0,
          retained: ["disclose", "accepted_lawful_hold"].includes(h.disposition) ? h.recordsFound : 0,
          disclosed: h.disposition === "disclose" ? h.recordsFound : 0, remainingUnaccounted: 0,
          executionEvidence: syntheticDigest(`effect:${id}`), facets: h.coveredFacets.map(name => ({ name, evidence: syntheticDigest(`facet:${id}:${name}`) })),
        };
        // Effect + receipt atomically durable in the synthetic external system.
        update(s => { s.effects.push(id); s.external[op.operationKey] = receipt; });
        if (afterEffect) await afterEffect(id);
        return receipt;
      },
    }])) as PrivacyFulfillmentDeps["adapters"],
    delivery: {
      revision: syntheticDigest("owner-delivery"), fencedIdempotentReceipts: true,
      verifyOwner: async op => { await op.assertCurrent(); return { verifiedStoreOwnerEvidence: syntheticDigest("verified-actual-store-owner") }; },
      deliver: async op => {
        if (beforeEffect) await beforeEffect("delivery", op);
        await op.assertCurrent();
        const previous = read().external[op.operationKey];
        if (previous) return previous as PrivacyDeliveryReceipt;
        const receipt: PrivacyDeliveryReceipt = {
          status: "delivered", verifiedStoreOwnerEvidence: op.verifiedStoreOwnerEvidence,
          deliveryEvidence: syntheticDigest("full-bytes-on-owner-only-channel"), artifactDigest: syntheticDigest("artifact"),
          deliveredArtifactDigest: syntheticDigest("artifact"), bytesExpected: 123, bytesDelivered: 123, deliveredAt: new Date(clock).toISOString(),
        };
        update(s => { s.effects.push("delivery"); s.external[op.operationKey] = receipt; });
        if (afterEffect) await afterEffect("delivery");
        return receipt;
      },
    },
  };
  return { plan, deps, read, update, restart: () => { deps.repository = repository(); }, advance: (ms = 600_000) => { clock += ms; },
    before: (fn: typeof beforeEffect) => { beforeEffect = fn; }, after: (fn: typeof afterEffect) => { afterEffect = fn; },
    run: (uninstalledAt: string | null = null) => executeShopifyPrivacyFulfillment(plan, { uninstalledAt }, deps),
  };
}

describe("resumable fulfillment using actual coordinator and journal domain logic", () => {
  it("executes all sixteen scoped holding adapters and commits parent/child atomically", async () => {
    const h = harness();
    expect(await h.run()).toMatchObject({ status: "settled", decision: "fulfilled_erasure", fulfillmentComplete: true, deletionComplete: true });
    const s = h.read();
    expect(s.effects).toHaveLength(16);
    expect(s.effects.at(-1)).toBe("privacy_selectors");
    expect(s.journal).toMatchObject({ parentStatus: "completed", childStatus: "completed", lease: null, storeFenceRequestId: null, decision: "fulfilled_erasure" });
    for (const c of Object.values(s.journal.checkpoints)) expect(c).toMatchObject({ scope: h.plan.scope, planDigest: shopifyPrivacyPlanDigest(h.plan), state: "settled" });
    expect(await h.run()).toMatchObject({ status: "not_claimable", fulfillmentComplete: false });
    expect(h.read().effects).toEqual(s.effects);
  });

  it("persists partial progress, recovers an ambiguous external effect receipt after restart, and never double executes", async () => {
    const h = harness(); let crash = true;
    h.after(async id => { if (id === "settlement_projection" && crash) { crash = false; throw new Error("private-provider-text"); } });
    expect(await h.run()).toMatchObject({ status: "retry_required", code: "adapter_retry_required", fulfillmentComplete: false });
    let s = h.read();
    expect(s.effects).toEqual(["order_refund_projection", "settlement_projection"]);
    expect(Object.values(s.journal.checkpoints).map(c => c.state)).toEqual(["settled", "intent"]);
    expect(s.journal.parentStatus).toBe("processing");
    expect(JSON.stringify(s)).not.toContain("private-provider-text");
    h.restart();
    expect(await h.run()).toMatchObject({ status: "not_claimable" }); // DB backoff, not queue retries
    h.advance();
    expect(await h.run()).toMatchObject({ decision: "fulfilled_erasure", status: "settled" });
    s = h.read();
    expect(s.effects).toHaveLength(16);
    expect(new Set(s.effects).size).toBe(16);
    expect(s.journal.attempts).toBe(2);
  });

  it("requires secure full-byte actual store-owner delivery BEFORE selector disposal", async () => {
    const h = harness(syntheticPrivacyAcceptance("customers/data_request").plan);
    expect(await h.run()).toMatchObject({ decision: "fulfilled_access", deletionComplete: false, fulfillmentComplete: true });
    const s = h.read();
    expect(s.effects.slice(-2)).toEqual(["delivery", "privacy_selectors"]);
    expect(Object.values(s.journal.checkpoints)).toHaveLength(17);
  });

  it("resumes a full-byte delivery crash from its durable receipt, without resending or premature selector deletion", async () => {
    const h = harness(syntheticPrivacyAcceptance("customers/data_request").plan); let crash = true;
    h.after(async id => { if (id === "delivery" && crash) { crash = false; throw new Error("ambiguous owner response"); } });
    expect(await h.run()).toMatchObject({ status: "retry_required" });
    expect(h.read().effects).not.toContain("privacy_selectors");
    expect(h.read().journal.parentStatus).toBe("awaiting_delivery");
    h.restart(); h.advance();
    expect(await h.run()).toMatchObject({ status: "settled", decision: "fulfilled_access" });
    expect(h.read().effects.filter(id => id === "delivery")).toHaveLength(1);
  });

  it.each(["available", "generated", "unconfirmed", "truncated", "wrong_digest", "wrong_owner"])("refuses %s delivery without completing or deleting selectors", async mode => {
    const h = harness(syntheticPrivacyAcceptance("customers/data_request").plan);
    const deliver = h.deps.delivery!.deliver;
    h.deps.delivery!.deliver = async op => {
      const r = await deliver(op);
      if (mode === "truncated") r.bytesDelivered -= 1;
      else if (mode === "wrong_digest") r.deliveredArtifactDigest = syntheticDigest("different-artifact");
      else if (mode === "wrong_owner") r.verifiedStoreOwnerEvidence = syntheticDigest("claiming-admin-is-not-owner");
      else r.status = mode as "available" | "generated" | "unconfirmed";
      return r;
    };
    expect(await h.run()).toMatchObject({ status: "retry_required", fulfillmentComplete: false });
    expect(h.read().effects).not.toContain("privacy_selectors");
    expect(h.read().journal.completedAt).toBeNull();
  });

  it.each(["email_only", "customer_only"] as const)("parks %s without empty result or any external effects", async mode => {
    const h = harness(); h.plan.selectorMode = mode;
    expect(await h.run()).toMatchObject({ status: "manual_review", code: "selector_coverage_manual_review", decision: null });
    expect(h.read().effects).toEqual([]);
    expect(h.read().journal).toMatchObject({ parentStatus: "manual_review", childStatus: "manual_review", completedAt: null, lease: null, storeFenceRequestId: null });
  });

  it.each(["storage_copies", "recovery_copies", "service_logs", "reconciliation_derivatives"] as const)("blocks unbound %s before any effect; no fabricated absence", async id => {
    const h = harness(); delete h.deps.adapters[id];
    expect(await h.run()).toMatchObject({ status: "manual_review", code: "holding_adapter_coverage_required" });
    expect(h.read().effects).toEqual([]);
  });

  it("blocks incomplete facets, duplicate holdings, mismatched topic/selector and unavailable owner delivery", async () => {
    for (const change of [
      (h: ReturnType<typeof harness>) => { h.plan.holdings[0].coveredFacets.pop(); },
      (h: ReturnType<typeof harness>) => { h.plan.holdings[1].id = h.plan.holdings[0].id; },
      (h: ReturnType<typeof harness>) => { h.plan.selectorMode = "shop"; },
      (h: ReturnType<typeof harness>) => { h.deps.adapters.storage_copies!.facets = ["current_objects"]; },
      (h: ReturnType<typeof harness>) => { h.deps.delivery = undefined; },
    ]) {
      const h = harness(syntheticPrivacyAcceptance("customers/data_request").plan); change(h);
      expect((await h.run()).status).toBe("manual_review"); expect(h.read().effects).toEqual([]);
    }
  });

  it("requires authenticated approval of this exact plan and adapter binding", async () => {
    const h = harness(); h.deps.authorizePlan = async input => {
      expect(input.planDigest).toBe(shopifyPrivacyPlanDigest(h.plan));
      expect(input.bindingDigest).toMatch(/^[a-f0-9]{64}$/); return false;
    };
    expect(await h.run()).toMatchObject({ status: "manual_review", code: "approved_plan_binding_required" });
    expect(h.read().effects).toEqual([]);
  });

  it("never lets changed plan or adapter revision reuse a bound partially executed job", async () => {
    for (const changePlan of [true, false]) {
      const h = harness(); h.after(async () => { throw new Error("crash"); });
      await h.run(); h.advance();
      if (changePlan) h.plan.holdings[0].recordsFound += 1;
      else h.deps.adapters.order_refund_projection!.revision = syntheticDigest("different-reviewed-adapter");
      expect(await h.run()).toMatchObject({ status: "not_claimable" });
      expect(h.read().effects).toHaveLength(1);
    }
  });

  it.each(["installation", "parent", "lease", "generation", "fence", "lifecycle", "uploads", "other_scope"])("refuses stale %s at the adapter effect boundary", async mutation => {
    const h = harness(); h.before(async () => h.update(s => {
      if (mutation === "installation") s.journal.currentInstallationDigest = syntheticDigest("reinstallation");
      if (mutation === "parent") s.journal.parentStatus = "completed";
      if (mutation === "lease") s.journal.lease!.id = "new-worker";
      if (mutation === "generation") s.journal.lease!.generation += 1;
      if (mutation === "fence") s.journal.storeFenceRequestId = 999;
      if (mutation === "lifecycle") s.journal.tenantLifecycleCompatible = false;
      if (mutation === "uploads") s.journal.exportsAndUploadsSettled = false;
      if (mutation === "other_scope") s.journal.otherTenantsAndStoresUnchanged = false;
    }));
    expect(await h.run()).toMatchObject({ status: "refused", code: "scope_or_lease_lost", fulfillmentComplete: false });
    expect(h.read().effects).toEqual([]);
    expect(Object.values(h.read().journal.checkpoints)[0].state).toBe("intent");
    if (mutation === "parent") expect(h.read().journal.parentStatus).toBe("completed"); // no regression
  });

  it("refuses a late adapter response after lease takeover; durable external receipt remains recoverable", async () => {
    const h = harness(); h.after(async () => h.update(s => { s.journal.lease!.id = "other-worker"; }));
    expect(await h.run()).toMatchObject({ status: "refused", code: "scope_or_lease_lost" });
    expect(h.read().effects).toHaveLength(1);
    expect(Object.values(h.read().journal.checkpoints)[0].state).toBe("intent");
    expect(h.read().journal.lease!.id).toBe("other-worker");
    h.after(null); h.advance();
    expect(await h.run()).toMatchObject({ status: "settled" });
    expect(h.read().effects).toHaveLength(16);
  });

  it("refuses expired lease before effects and allows a later generation to recover", async () => {
    const h = harness(); let expire = true;
    h.before(async () => { if (expire) { expire = false; h.advance(300_001); } });
    expect(await h.run()).toMatchObject({ status: "refused", code: "scope_or_lease_lost" });
    expect(h.read().effects).toHaveLength(0);
    expect(await h.run()).toMatchObject({ status: "settled" });
    expect(h.read().journal.generation).toBe(2);
  });

  it("does not claim a parked parent, wrong tenant/store/request/topic/installation or another store fence", async () => {
    for (const change of [
      (j: PrivacyFulfillmentJournal) => { j.parentStatus = "manual_review"; },
      (j: PrivacyFulfillmentJournal) => { j.admittedScope.organizationId += 1; },
      (j: PrivacyFulfillmentJournal) => { j.admittedScope.storeId += 1; },
      (j: PrivacyFulfillmentJournal) => { j.admittedScope.requestId += 1; },
      (j: PrivacyFulfillmentJournal) => { j.admittedScope.topic = "shop/redact"; },
      (j: PrivacyFulfillmentJournal) => { j.currentInstallationDigest = syntheticDigest("other-installation"); },
      (j: PrivacyFulfillmentJournal) => { j.storeFenceRequestId = 999; },
    ]) {
      const h = harness(); h.update(s => change(s.journal));
      expect(await h.run()).toMatchObject({ status: "not_claimable" }); expect(h.read().effects).toEqual([]);
    }
  });

  it("a duplicate worker cannot acquire the live lease or duplicate external effects", async () => {
    const h = harness(); let checked = false;
    h.before(async () => { if (!checked) { checked = true; expect(await h.run()).toMatchObject({ status: "not_claimable" }); } });
    expect(await h.run()).toMatchObject({ status: "settled" }); expect(h.read().effects).toHaveLength(16);
  });

  it("rejects tampered settled checkpoints rather than skipping the wrong operation", async () => {
    const h = harness(); let crash = true;
    h.before(async id => { if (id === "settlement_projection" && crash) { crash = false; throw new Error("crash before effect"); } });
    await h.run(); h.advance();
    h.update(s => { Object.values(s.journal.checkpoints)[0].scope.storeId += 1; });
    expect(await h.run()).toMatchObject({ status: "retry_required" }); expect(h.read().effects).toHaveLength(1);
  });

  it("rejects wrong-scope, missing-facet and unaccounted adapter receipts before settlement", async () => {
    for (const mutation of ["scope", "facets", "counts"] as const) {
      const h = harness(); const adapter = h.deps.adapters.order_refund_projection!; const execute = adapter.execute;
      adapter.execute = async op => { const r = await execute(op);
        if (mutation === "scope") r.scope = { ...r.scope, storeId: 999 };
        if (mutation === "facets") r.facets.pop();
        if (mutation === "counts") r.remainingUnaccounted = 1;
        return r;
      };
      expect(await h.run()).toMatchObject({ status: "retry_required", fulfillmentComplete: false });
      expect(Object.values(h.read().journal.checkpoints)[0].state).toBe("intent");
    }
  });

  it("never represents an approved lawful retention outcome as fulfilled or erased", async () => {
    const fixture = syntheticLawfulHold("storage_copies" as ShopifyPrivacyHolding);
    fixture.plan.holdings.find(h => h.hold)!.hold!.retainUntil = "2026-12-20T00:00:00.000Z";
    const h = harness(fixture.plan);
    expect(await h.run()).toMatchObject({ status: "settled", decision: "accepted_lawful_hold", fulfillmentComplete: false, deletionComplete: false });
    expect(h.read().journal).toMatchObject({ parentStatus: "blocked_legal_retention", childStatus: "blocked_legal_retention", completedAt: null });
    expect(h.read().effects).toHaveLength(16); // retention restriction/postcondition adapters really ran
  });

  it.each(["missing_end", "expired_end", "expired_review", "unapproved"])("refuses %s lawful retention", async mode => {
    const fixture = syntheticLawfulHold("storage_copies");
    const hold = fixture.plan.holdings.find(h => h.hold)!.hold!;
    if (mode === "expired_end") hold.retainUntil = "2026-12-08T11:00:00.000Z";
    if (mode === "expired_review") { hold.retainUntil = "2026-12-20T00:00:00.000Z"; hold.reviewAt = "2026-12-08T11:00:00.000Z"; }
    if (mode === "unapproved") hold.retainUntil = "2026-12-20T00:00:00.000Z";
    const h = harness(fixture.plan); if (mode === "unapproved") h.deps.authorizePlan = async () => false;
    expect(await h.run()).toMatchObject({ status: "manual_review", fulfillmentComplete: false, deletionComplete: false });
    expect(h.read().effects).toEqual([]);
  });

  it("reports late execution truthfully without moving uninstall deadline to receipt + 30 days", async () => {
    const h = harness(syntheticPrivacyAcceptance("shop/redact").plan);
    expect(await h.run("2026-11-01T00:00:00.000Z")).toMatchObject({ status: "settled", deadline: { status: "overdue", dueAt: "2026-12-01T00:00:00.000Z" } });
    const legacy = harness(syntheticPrivacyAcceptance("shop/redact").plan);
    expect(await legacy.run()).toMatchObject({ deadline: { status: "unknown_uninstall", dueAt: null } });
  });

  it("resumes a crash before final CAS using settled checkpoints without repeating external work", async () => {
    const h = harness();
    const finish = h.deps.repository.finish;
    h.deps.repository.finish = async () => { throw new Error("crash before final commit"); };
    expect(await h.run()).toMatchObject({ status: "retry_required" });
    expect(h.read().journal.completedAt).toBeNull();
    expect(h.read().effects).toHaveLength(16);
    h.deps.repository.finish = finish; h.restart(); h.advance();
    expect(await h.run()).toMatchObject({ status: "settled" });
    expect(h.read().effects).toHaveLength(16);
  });

  it.each(["coverage", "receipt", "decision", "parent"])("rechecks %s inside final transactional CAS", async mode => {
    const h = harness(); const finish = h.deps.repository.finish;
    h.deps.repository.finish = async (claim, input) => {
      if (mode === "coverage") input.operationKeys.pop();
      if (mode === "decision") { input.decision = "accepted_lawful_hold"; input.parentStatus = "blocked_legal_retention"; }
      if (mode === "receipt") h.update(s => { const r = Object.values(s.journal.checkpoints)[0].receipt!;
        if ("remainingUnaccounted" in r) r.remainingUnaccounted = 1;
      });
      if (mode === "parent") h.update(s => { s.journal.parentStatus = "completed"; });
      await finish(claim, input);
    };
    expect((await h.run()).fulfillmentComplete).toBe(false);
    expect(h.read().journal.completedAt).toBeNull();
    expect(h.read().journal.decision).toBeNull();
  });

  it("requires a fresh legal decision when a hold expires at the final commit boundary", async () => {
    const fixture = syntheticLawfulHold("storage_copies");
    const hold = fixture.plan.holdings.find(h => h.hold)!.hold!;
    hold.reviewAt = "2026-12-08T12:01:00.000Z"; hold.retainUntil = "2026-12-20T00:00:00.000Z";
    const h = harness(fixture.plan); const finish = h.deps.repository.finish;
    h.deps.repository.finish = async (claim, input) => { h.advance(60_001); await finish(claim, input); };
    expect(await h.run()).toMatchObject({ status: "retry_required", fulfillmentComplete: false });
    expect(h.read().journal.completedAt).toBeNull();
  });

  it("caps failed attempts durably and never treats exhaustion as completion", async () => {
    const h = harness(); h.before(async () => { throw new Error("synthetic adapter down"); });
    for (let i = 0; i < 6; i += 1) { expect((await h.run()).fulfillmentComplete).toBe(false); h.advance(); h.restart(); }
    expect(h.read().journal).toMatchObject({ attempts: 6, parentStatus: "failed_terminal", childStatus: "failed_terminal", lease: null, completedAt: null });
    expect(await h.run()).toMatchObject({ status: "not_claimable" });
    expect(h.read().effects).toEqual([]);
  });

  it("should terminalize six expired crashed claims without losing checkpoints or claiming completion", async () => {
    const h = harness();
    const input = { scope: h.plan.scope, planDigest: shopifyPrivacyPlanDigest(h.plan),
      bindingDigest: syntheticDigest("crash-binding"), expectedParentStatus: "processing" as const };
    for (let i = 0; i < 6; i += 1) {
      const claim = await h.deps.repository.claim(input);
      expect(claim).not.toBeNull();
      if (i === 0) await h.deps.repository.intent(claim!, { ...input, operationKey: syntheticDigest("crash-operation"),
        adapterRevision: syntheticDigest("adapter"), state: "intent", receipt: null });
      h.advance(); h.restart(); // process loss: deliberately never call retry
    }
    const checkpoints = h.read().journal.checkpoints;
    expect(await h.deps.repository.claim(input)).toBeNull();
    expect(h.read().journal).toMatchObject({ attempts: 6, parentStatus: "failed_terminal", childStatus: "failed_terminal",
      failureCode: "attempts_exhausted_after_lease_expiry", generation: 7, lease: null, storeFenceRequestId: null, completedAt: null, nextAttemptAt: null });
    expect(h.read().journal.checkpoints).toEqual(checkpoints);
    expect(h.read().effects).toEqual([]);
    expect(await h.deps.repository.claim(input)).toBeNull(); // terminal replay is inert
  });

  it.each(["live_lease", "other_fence", "wrong_binding", "wrong_installation"])("should not recover exhausted claims with %s", async mode => {
    const h = harness();
    const input = { scope: h.plan.scope, planDigest: shopifyPrivacyPlanDigest(h.plan),
      bindingDigest: syntheticDigest("crash-binding"), expectedParentStatus: "processing" as const };
    await h.deps.repository.claim(input);
    h.update(s => { s.journal.attempts = 6; if (mode === "other_fence") s.journal.storeFenceRequestId = input.scope.requestId + 1;
      if (mode === "wrong_installation") s.journal.currentInstallationDigest = syntheticDigest("other-installation"); });
    if (mode !== "live_lease") h.advance();
    const before = h.read();
    expect(await h.deps.repository.claim(mode === "wrong_binding" ? { ...input, bindingDigest: syntheticDigest("other-binding") } : input)).toBeNull();
    expect(h.read()).toEqual(before);
  });

  it("rejects a conflicting durable replay receipt without overwriting the settled checkpoint", async () => {
    const h = harness(); const settle = h.deps.repository.settle;
    h.deps.repository.settle = async (claim, checkpoint) => {
      await settle(claim, checkpoint);
      const altered = structuredClone(checkpoint);
      if (altered.receipt && "deleted" in altered.receipt) altered.receipt.deleted += 1;
      await expect(settle(claim, altered)).rejects.toThrow("checkpoint_conflict");
    };
    expect(await h.run()).toMatchObject({ status: "settled" });
    expect(h.read().effects).toHaveLength(16);
  });

  it("is explicitly not enabled in production and provides no default adapters", async () => {
    expect(SHOPIFY_PRIVACY_FULFILLMENT_PRODUCTION_ENABLED).toBe(false);
    const h = harness(); h.deps.adapters = {};
    expect(await h.run()).toMatchObject({ status: "manual_review", fulfillmentComplete: false });
  });
});

describe("when a plan would let a request be marked done when it is not", () => {
  it("should park an access request whose plan keeps records under a lawful hold, rather than finish it", async () => {
    // A hold keeps records back; an access request must disclose them, so
    // finishing would tell the merchant it was answered while records were withheld.
    const plan = syntheticPrivacyAcceptance("customers/data_request").plan;
    const hold = syntheticLawfulHold("storage_copies").plan.holdings.find(h => h.hold)!.hold!;
    hold.retainUntil = "2026-12-20T00:00:00.000Z"; // otherwise a valid, current hold
    const held = plan.holdings.find(h => h.id === "settlement_projection")!;
    held.disposition = "accepted_lawful_hold";
    held.hold = hold;
    const h = harness(plan);
    expect(await h.run()).toMatchObject({ status: "manual_review", code: "access_disposition_invalid", fulfillmentComplete: false });
    expect(h.read().effects).toEqual([]);
    expect(h.read().journal).toMatchObject({ parentStatus: "manual_review", completedAt: null, decision: null });
  });

  it.each(["absent", "not_applicable"] as const)("should park a holding marked %s that found records, rather than erase nothing", async disposition => {
    const plan = syntheticPrivacyAcceptance().plan;
    const holding = plan.holdings.find(h => h.id === "service_logs")!;
    holding.disposition = disposition; // still 2 records found
    const h = harness(plan);
    expect(await h.run()).toMatchObject({ status: "manual_review", code: "absence_has_records", deletionComplete: false });
    expect(h.read().effects).toEqual([]);
    expect(h.read().journal).toMatchObject({ parentStatus: "manual_review", completedAt: null, decision: null });
  });

  it("should park a request whose deadline cannot be worked out, before any effect", async () => {
    // An uninstall time after the shop/redact arrived cannot be this request's.
    const h = harness(syntheticPrivacyAcceptance("shop/redact").plan);
    expect(await h.run("2026-12-02T00:00:00.000Z")).toMatchObject({ status: "manual_review", code: "deadline_time_invalid", deadline: { status: "invalid_time" } });
    expect(h.read().effects).toEqual([]);
    expect(h.read().journal).toMatchObject({ parentStatus: "manual_review", completedAt: null });
  });
});

describe("when a holding receipt is checked", () => {
  const plan = syntheticPrivacyAcceptance().plan;
  const claim: PrivacyFulfillmentClaim = {
    scope: plan.scope, planDigest: shopifyPrivacyPlanDigest(plan), bindingDigest: syntheticDigest("binding"),
    leaseId: "synthetic-lease", generation: 1, expectedParentStatus: "processing",
  };
  const absent = { ...plan.holdings.find(h => h.id === "service_logs")!, disposition: "absent" as const, recordsFound: 0 };
  const key = privacyFulfillmentOperationKey(claim, absent.id);
  const receipt = (recordsFound: number): PrivacyHoldingReceipt => ({
    holding: absent.id, scope: plan.scope, planDigest: claim.planDigest, operationKey: key, status: "executed",
    recordsFound, deleted: 0, retained: 0, disclosed: 0, remainingUnaccounted: 0,
    executionEvidence: syntheticDigest("effect"), facets: absent.coveredFacets.map(name => ({ name, evidence: syntheticDigest(`facet:${name}`) })),
  });

  it("should accept an absent holding that found nothing", () => {
    expect(isValidPrivacyHoldingReceipt(receipt(0), claim, absent, key)).toBe(true);
  });

  it("should refuse a receipt whose records were neither deleted nor retained, though it reports none unaccounted", () => {
    expect(isValidPrivacyHoldingReceipt(receipt(5), claim, { ...absent, recordsFound: 5 }, key)).toBe(false);
  });
});

describe("when the journal is asked to act out of order", () => {
  function claimInput(h: ReturnType<typeof harness>) {
    return { scope: h.plan.scope, planDigest: shopifyPrivacyPlanDigest(h.plan), bindingDigest: syntheticDigest("binding"), expectedParentStatus: "processing" as const };
  }
  function intentFor(claim: PrivacyFulfillmentClaim, adapter = "adapter"): PrivacyFulfillmentCheckpoint {
    return { scope: claim.scope, planDigest: claim.planDigest, bindingDigest: claim.bindingDigest, operationKey: syntheticDigest("operation"),
      adapterRevision: syntheticDigest(adapter), state: "intent", receipt: null };
  }

  it.each(["completed", "blocked_legal_retention", "manual_review", "failed_terminal"])("should not claim a %s request, even when its parent reads processing", async childStatus => {
    // Only the child's own status stops a finished fulfilment from running again
    // if other code ever moves the parent back to processing.
    const h = harness();
    h.update(s => { s.journal.childStatus = childStatus; });
    const before = h.read();
    expect(await h.deps.repository.claim(claimInput(h))).toBeNull();
    expect(h.read()).toEqual(before);
  });

  it("should refuse a second, different intent for one operation and keep the first", async () => {
    const h = harness();
    const claim = (await h.deps.repository.claim(claimInput(h)))!;
    const first = intentFor(claim);
    await h.deps.repository.intent(claim, first);
    await h.deps.repository.intent(claim, structuredClone(first)); // the same intent again is harmless
    await expect(h.deps.repository.intent(claim, intentFor(claim, "different-adapter"))).rejects.toThrow("checkpoint_conflict");
    expect(h.read().journal.checkpoints[first.operationKey]).toEqual(first);
  });

  it("should refuse to settle an operation that never recorded an intent", async () => {
    // Write-ahead: an effect with no recorded intent could not be recovered after a crash.
    const h = harness();
    const claim = (await h.deps.repository.claim(claimInput(h)))!;
    const settled: PrivacyFulfillmentCheckpoint = { ...intentFor(claim), state: "settled",
      receipt: { status: "delivered", verifiedStoreOwnerEvidence: syntheticDigest("owner"), deliveryEvidence: syntheticDigest("delivery"),
        artifactDigest: syntheticDigest("artifact"), deliveredArtifactDigest: syntheticDigest("artifact"), bytesExpected: 1, bytesDelivered: 1,
        deliveredAt: "2026-12-08T12:00:00.000Z" } };
    await expect(h.deps.repository.settle(claim, settled)).rejects.toThrow("checkpoint_conflict");
    expect(h.read().journal.checkpoints).toEqual({});
  });
});
