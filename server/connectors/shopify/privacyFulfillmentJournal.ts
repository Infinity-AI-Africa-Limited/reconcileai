import { SHOPIFY_PRIVACY_HOLDING_IDS } from "../../../tools/shopifyPrivacyHoldings";
import { shopifyPrivacyPlanDigest, type ShopifyPrivacyPlan } from "../../../tools/shopifyPrivacyDisposition";
import type { PrivacyFulfillmentCheckpoint, PrivacyFulfillmentClaim, PrivacyFulfillmentRepository } from "./privacyFulfillment";
import { isValidPrivacyDeliveryReceipt, isValidPrivacyHoldingReceipt, privacyFulfillmentOperationKey } from "./privacyFulfillment";

type Scope = ShopifyPrivacyPlan["scope"];
export interface PrivacyFulfillmentJournal {
  /** Populated from admitted request / job rows, NOT from a submitted plan. */
  admittedScope: Scope;
  currentInstallationDigest: string;
  tenantLifecycleCompatible: boolean;
  exportsAndUploadsSettled: boolean;
  otherTenantsAndStoresUnchanged: boolean;
  storeFenceRequestId: number | null;
  parentStatus: string;
  childStatus: string;
  completedAt: string | null;
  binding: { planDigest: string; bindingDigest: string } | null;
  lease: { id: string; generation: number; expiresAt: string } | null;
  generation: number;
  attempts: number;
  nextAttemptAt: string | null;
  failureCode: string | null;
  decision: string | null;
  checkpoints: Record<string, PrivacyFulfillmentCheckpoint>;
}

/** Required durable transactional primitive. Must lock organisation THEN store,
 * read authoritative lifecycle/installation/lease/parent rows in the transaction,
 * commit journal AND matching parent/child/fence/outbox state atomically. Must
 * roll back on throw. A process-local mutex is not a production implementation.
 * Source ships domain logic only, no production SQL/store binding. */
export interface PrivacyFulfillmentJournalStore {
  transaction<T>(scope: Scope, change: (journal: PrivacyFulfillmentJournal) => T): Promise<T>;
}
const equalScope = (a: Scope, b: Scope) => a.organizationId === b.organizationId && a.storeId === b.storeId &&
  a.requestId === b.requestId && a.topic === b.topic && a.installationDigest === b.installationDigest;
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
};

/** Real state machine over an explicitly injected durable transactional store. */
export function createPrivacyFulfillmentRepository(deps: {
  store: PrivacyFulfillmentJournalStore;
  now: () => Date;
  leaseId: () => string;
}): PrivacyFulfillmentRepository {
  const compatible = (j: PrivacyFulfillmentJournal, scope: Scope) => equalScope(j.admittedScope, scope) &&
    j.currentInstallationDigest === scope.installationDigest && j.tenantLifecycleCompatible &&
    j.exportsAndUploadsSettled && j.otherTenantsAndStoresUnchanged;
  const assert = (j: PrivacyFulfillmentJournal, claim: PrivacyFulfillmentClaim) => {
    if (!compatible(j, claim.scope) || j.storeFenceRequestId !== claim.scope.requestId ||
        j.parentStatus !== claim.expectedParentStatus || j.childStatus !== "processing" ||
        j.binding?.planDigest !== claim.planDigest || j.binding.bindingDigest !== claim.bindingDigest ||
        j.lease?.id !== claim.leaseId || j.lease.generation !== claim.generation ||
        Date.parse(j.lease.expiresAt) <= deps.now().getTime()) throw new Error("privacy_fence_lost");
  };
  const release = (j: PrivacyFulfillmentJournal, claim: PrivacyFulfillmentClaim) => {
    j.lease = null;
    if (j.storeFenceRequestId === claim.scope.requestId) j.storeFenceRequestId = null;
  };
  const checkCheckpoint = (claim: PrivacyFulfillmentClaim, c: PrivacyFulfillmentCheckpoint) => {
    if (!equalScope(claim.scope, c.scope) || c.planDigest !== claim.planDigest || c.bindingDigest !== claim.bindingDigest ||
        !/^[a-f0-9]{64}$/.test(c.operationKey) || !/^[a-f0-9]{64}$/.test(c.adapterRevision)) throw new Error("checkpoint_scope_invalid");
  };
  return {
    claim: input => deps.store.transaction(input.scope, j => {
      const now = deps.now().getTime();
      if (!compatible(j, input.scope) || j.parentStatus !== input.expectedParentStatus ||
          !["received", "processing", "failed_retryable", "awaiting_delivery"].includes(j.childStatus) ||
          (j.nextAttemptAt !== null && Date.parse(j.nextAttemptAt) > now) ||
          (j.lease && Date.parse(j.lease.expiresAt) > now) ||
          (j.storeFenceRequestId !== null && j.storeFenceRequestId !== input.scope.requestId) ||
          (j.binding !== null && (j.binding.planDigest !== input.planDigest || j.binding.bindingDigest !== input.bindingDigest))) return null;
      // A sixth worker may die without calling retry. Recover its expired claim
      // under the same authoritative scope/binding/fence checks, never as success.
      if (j.attempts >= 6) {
        j.parentStatus = j.childStatus = "failed_terminal";
        j.failureCode = "attempts_exhausted_after_lease_expiry";
        j.completedAt = null;
        j.nextAttemptAt = null;
        j.generation += 1;
        j.lease = null;
        if (j.storeFenceRequestId === input.scope.requestId) j.storeFenceRequestId = null;
        return null;
      }
      j.binding = { planDigest: input.planDigest, bindingDigest: input.bindingDigest };
      j.attempts += 1;
      j.generation += 1;
      j.lease = { id: deps.leaseId(), generation: j.generation, expiresAt: new Date(now + 5 * 60_000).toISOString() };
      j.storeFenceRequestId = input.scope.requestId;
      j.childStatus = "processing";
      j.nextAttemptAt = null;
      j.failureCode = null;
      return { ...input, leaseId: j.lease.id, generation: j.generation };
    }),
    assertCurrent: claim => deps.store.transaction(claim.scope, j => { assert(j, claim); }),
    read: (claim, key) => deps.store.transaction(claim.scope, j => { assert(j, claim); return structuredClone(j.checkpoints[key] ?? null); }),
    intent: (claim, c) => deps.store.transaction(claim.scope, j => {
      assert(j, claim); checkCheckpoint(claim, c);
      if (c.state !== "intent" || c.receipt !== null) throw new Error("checkpoint_intent_invalid");
      const previous = j.checkpoints[c.operationKey];
      if (previous && canonical(previous) !== canonical(c)) throw new Error("checkpoint_conflict");
      j.checkpoints[c.operationKey] = structuredClone(c);
    }),
    settle: (claim, c) => deps.store.transaction(claim.scope, j => {
      assert(j, claim); checkCheckpoint(claim, c);
      const previous = j.checkpoints[c.operationKey];
      if (c.state !== "settled" || c.receipt === null || !previous ||
          previous.adapterRevision !== c.adapterRevision || (previous.state === "settled" && canonical(previous) !== canonical(c))) throw new Error("checkpoint_conflict");
      j.checkpoints[c.operationKey] = structuredClone(c);
    }),
    park: (claim, code) => deps.store.transaction(claim.scope, j => {
      assert(j, claim);
      j.parentStatus = j.childStatus = "manual_review";
      j.failureCode = code;
      j.completedAt = null;
      release(j, claim);
    }),
    retry: (claim, code) => deps.store.transaction(claim.scope, j => {
      assert(j, claim);
      const terminal = j.attempts >= 6;
      j.childStatus = terminal ? "failed_terminal" : "failed_retryable";
      if (terminal) j.parentStatus = "failed_terminal";
      j.failureCode = code;
      j.completedAt = null;
      j.nextAttemptAt = terminal ? null : new Date(deps.now().getTime() + Math.min(30_000 * 2 ** (j.attempts - 1), 600_000)).toISOString();
      release(j, claim);
    }),
    finish: (claim, input) => deps.store.transaction(claim.scope, j => {
      assert(j, claim);
      const access = claim.scope.topic === "customers/data_request";
      if (shopifyPrivacyPlanDigest(input.plan) !== claim.planDigest || !equalScope(input.plan.scope, claim.scope)) throw new Error("plan_binding_invalid");
      if (new Set(input.operationKeys).size !== input.operationKeys.length || input.operationKeys.length !== 16 + Number(access)) throw new Error("checkpoint_coverage_incomplete");
      const checkpoints = input.operationKeys.map(key => j.checkpoints[key]);
      if (checkpoints.some(c => !c || c.state !== "settled" || !c.receipt)) throw new Error("checkpoint_pending");
      for (const c of checkpoints) checkCheckpoint(claim, c);
      const holdings = checkpoints.flatMap(c => c.receipt && "holding" in c.receipt ? [c.receipt.holding] : []);
      if (holdings.length !== 16 || new Set(holdings).size !== 16 || !SHOPIFY_PRIVACY_HOLDING_IDS.every(id => holdings.includes(id))) throw new Error("checkpoint_coverage_incomplete");
      for (const id of SHOPIFY_PRIVACY_HOLDING_IDS) {
        const key = privacyFulfillmentOperationKey(claim, id);
        const holding = input.plan.holdings.find(h => h.id === id);
        if (!holding || !input.operationKeys.includes(key) || !isValidPrivacyHoldingReceipt(j.checkpoints[key]?.receipt, claim, holding, key)) throw new Error("checkpoint_receipt_invalid");
        if (holding.disposition === "accepted_lawful_hold" && (!holding.hold || holding.hold.retainUntil === null ||
            Date.parse(holding.hold.reviewAt) <= deps.now().getTime() || Date.parse(holding.hold.retainUntil) <= deps.now().getTime())) throw new Error("lawful_hold_expired");
      }
      const delivery = checkpoints.find(c => c.receipt && "bytesDelivered" in c.receipt)?.receipt;
      if (access && (!input.operationKeys.includes(privacyFulfillmentOperationKey(claim, "verified_owner_delivery")) ||
          !isValidPrivacyDeliveryReceipt(delivery, input.plan, deps.now()))) throw new Error("delivery_not_confirmed");
      const decision = access ? "fulfilled_access" : input.plan.holdings.some(h => h.disposition === "accepted_lawful_hold") ? "accepted_lawful_hold" : "fulfilled_erasure";
      if (input.decision !== decision || input.parentStatus !== (decision === "accepted_lawful_hold" ? "blocked_legal_retention" : "completed")) throw new Error("decision_invalid");
      j.decision = input.decision;
      j.parentStatus = j.childStatus = input.parentStatus;
      j.completedAt = input.decision === "accepted_lawful_hold" ? null : deps.now().toISOString();
      j.failureCode = null;
      release(j, claim);
    }),
  };
}
