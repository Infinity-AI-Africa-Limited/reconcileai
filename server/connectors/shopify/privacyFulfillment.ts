import { createHash } from "node:crypto";
import {
  shopifyPrivacyPlanDigest,
  shopifyPrivacyPlanSchema,
  shopifyPrivacyExecutionSchema,
  type ShopifyPrivacyExecution,
  type ShopifyPrivacyPlan,
} from "../../../tools/shopifyPrivacyDisposition";
import {
  SHOPIFY_PRIVACY_HOLDINGS,
  SHOPIFY_PRIVACY_HOLDING_IDS,
  type ShopifyPrivacyHolding,
} from "../../../tools/shopifyPrivacyHoldings";
import { assessShopifyPrivacyDeadline } from "./privacyDeadlineContract";

/** Intentionally NOT bound to privacyQueue or any default database/storage/mail. */
export const SHOPIFY_PRIVACY_FULFILLMENT_PRODUCTION_ENABLED = false;
type Scope = ShopifyPrivacyPlan["scope"];
type HoldingPlan = ShopifyPrivacyPlan["holdings"][number];
export type PrivacyHoldingReceipt = ShopifyPrivacyExecution["receipts"][number];
export type PrivacyDeliveryReceipt = NonNullable<ShopifyPrivacyExecution["delivery"]>;
export type PrivacyFulfillmentDecision = "fulfilled_access" | "fulfilled_erasure" | "accepted_lawful_hold";
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sameScope = (a: Scope, b: Scope) => a.organizationId === b.organizationId && a.storeId === b.storeId &&
  a.requestId === b.requestId && a.installationDigest === b.installationDigest && a.topic === b.topic;
const sameSet = (a: readonly string[], b: readonly string[]) => a.length === b.length && new Set(a).size === a.length &&
  [...a].sort().join("\0") === [...b].sort().join("\0");

export function privacyFulfillmentOperationKey(claim: Pick<PrivacyFulfillmentClaim, "scope" | "planDigest" | "bindingDigest">, id: string): string {
  return hash({ domain: "reconcileai.shopify.fulfillment.operation.v1", scope: claim.scope, planDigest: claim.planDigest, bindingDigest: claim.bindingDigest, id });
}

export interface PrivacyFulfillmentClaim {
  scope: Scope;
  planDigest: string;
  bindingDigest: string;
  leaseId: string;
  /** Monotonic worker generation: external effects must fence on this too. */
  generation: number;
  expectedParentStatus: "processing" | "awaiting_delivery";
}
export interface PrivacyFulfillmentOperation {
  claim: PrivacyFulfillmentClaim;
  operationKey: string;
  /** Check immediately at the effect boundary; a preflight check alone is insufficient. */
  assertCurrent: () => Promise<void>;
}
export type PrivacyFulfillmentCheckpoint = {
  scope: Scope;
  planDigest: string;
  bindingDigest: string;
  operationKey: string;
  adapterRevision: string;
  state: "intent" | "settled";
  receipt: PrivacyHoldingReceipt | PrivacyDeliveryReceipt | null;
};

/**
 * Durable authority adapter, never an in-process correctness lock. Claim reads
 * the admitted parent/child scope; it does not trust caller scope as authority.
 * All methods CAS exact tenant/store/request/topic/installation/plan/binding,
 * live lease+generation and parent state under organisation THEN store locks.
 * Store fence, compatible lifecycle, unchanged installation, settled exports /
 * uploads and no other tenant/store changes are required at EVERY write.
 * `settle` is insert-once; conflicting replay is refused, not overwritten.
 * `finish` atomically verifies all 16 checkpoints, delivery for access, and CASes
 * parent+child together. Holds use blocked_legal_retention, completedAt NULL.
 * Park/retry/finish release only this claim's fence; retry re-arms exact outbox.
 * No implementation for production exists yet; current child enums cannot hold.
 */
export interface PrivacyFulfillmentRepository {
  claim(input: { scope: Scope; planDigest: string; bindingDigest: string; expectedParentStatus: PrivacyFulfillmentClaim["expectedParentStatus"] }): Promise<PrivacyFulfillmentClaim | null>;
  assertCurrent(claim: PrivacyFulfillmentClaim): Promise<void>;
  read(claim: PrivacyFulfillmentClaim, operationKey: string): Promise<PrivacyFulfillmentCheckpoint | null>;
  intent(claim: PrivacyFulfillmentClaim, checkpoint: PrivacyFulfillmentCheckpoint): Promise<void>;
  settle(claim: PrivacyFulfillmentClaim, checkpoint: PrivacyFulfillmentCheckpoint): Promise<void>;
  park(claim: PrivacyFulfillmentClaim, code: string): Promise<void>;
  retry(claim: PrivacyFulfillmentClaim, code: "adapter_retry_required"): Promise<void>;
  finish(claim: PrivacyFulfillmentClaim, input: { plan: ShopifyPrivacyPlan; decision: PrivacyFulfillmentDecision; parentStatus: "completed" | "blocked_legal_retention"; operationKeys: string[] }): Promise<void>;
}

/**
 * A reviewed adapter must enforce scope+installation+generation at its OWN effect
 * boundary and durably commit an idempotency receipt with the effect. On an
 * intent without checkpoint it recovers that receipt using the SAME key. Do not
 * emulate this with delete-then-insert or current-key-only storage helpers.
 * `absent`/`not_applicable` are live postcondition checks, never synthetic zeros.
 * On access, `disclose` prepares protected output only: NO external egress here.
 * The single verified-owner delivery adapter owns all egress. Selectors are
 * disposed only after its full-byte receipt has been durably checkpointed.
 */
export interface PrivacyHoldingAdapter {
  revision: string; // screened SHA-256 of the reviewed adapter binding
  facets: readonly string[];
  fencedIdempotentReceipts: true;
  execute(input: PrivacyFulfillmentOperation & { plan: ShopifyPrivacyPlan; holding: HoldingPlan }): Promise<PrivacyHoldingReceipt>;
}
export interface PrivacyOwnerDeliveryAdapter {
  revision: string;
  fencedIdempotentReceipts: true;
  /** Must authenticate actual Shopify store OWNER, not the app's claiming admin. */
  verifyOwner(input: PrivacyFulfillmentOperation): Promise<{ verifiedStoreOwnerEvidence: string }>;
  /** Secure owner-only transport; receipt only AFTER integrity-checked full bytes. */
  deliver(input: PrivacyFulfillmentOperation & { plan: ShopifyPrivacyPlan; receipts: PrivacyHoldingReceipt[]; verifiedStoreOwnerEvidence: string }): Promise<PrivacyDeliveryReceipt>;
}
export interface PrivacyFulfillmentDeps {
  repository: PrivacyFulfillmentRepository;
  adapters: Partial<Record<ShopifyPrivacyHolding, PrivacyHoldingAdapter>>;
  delivery?: PrivacyOwnerDeliveryAdapter;
  /** Authenticate approved inventory, exclusions, selector coverage, specific legal
   * decisions and this EXACT source/plan/adapter binding in private authority. A
   * self-consistent offline acceptance pack is NOT approval. No default exists. */
  authorizePlan(input: { plan: ShopifyPrivacyPlan; planDigest: string; bindingDigest: string }): Promise<boolean>;
  now: () => Date;
}
export type PrivacyFulfillmentResult = {
  status: "settled" | "manual_review" | "retry_required" | "not_claimable" | "refused";
  code: string;
  decision: PrivacyFulfillmentDecision | null;
  fulfillmentComplete: boolean;
  deletionComplete: boolean;
  deadline: ReturnType<typeof assessShopifyPrivacyDeadline>;
};

function invalidPlan(plan: ShopifyPrivacyPlan, now: Date): string | null {
  const access = plan.scope.topic === "customers/data_request";
  if ((plan.scope.topic === "shop/redact") !== (plan.selectorMode === "shop")) return "topic_selector_mismatch";
  // No customer/email index or new protected-data scopes are invented here.
  if (plan.selectorMode === "email_only" || plan.selectorMode === "customer_only") return "selector_coverage_manual_review";
  if (plan.parentExpectedStatus !== (access ? "awaiting_delivery" : "processing")) return "parent_not_ready";
  if (!sameSet(plan.holdings.map(h => h.id), SHOPIFY_PRIVACY_HOLDING_IDS)) return "holding_coverage_incomplete";
  for (const h of plan.holdings) {
    const id = h.id as ShopifyPrivacyHolding;
    if (!sameSet(h.coveredFacets, SHOPIFY_PRIVACY_HOLDINGS[id].facets)) return "holding_facets_incomplete";
    if (h.disposition === "manual_review") return "holding_manual_review";
    if (h.disposition === "accepted_lawful_hold") {
      if (access) return "access_disposition_invalid";
      const hold = h.hold;
      if (!hold || h.recordsFound === 0 || hold.retainUntil === null ||
          Date.parse(hold.acceptedAt) < Date.parse(plan.receivedAt) || Date.parse(hold.acceptedAt) > now.getTime() ||
          Date.parse(hold.reviewAt) <= now.getTime() || Date.parse(hold.retainUntil) <= now.getTime() ||
          Date.parse(hold.reviewAt) > Date.parse(hold.retainUntil)) return "lawful_hold_owner_end_date_required";
    } else if (h.hold !== null) return "unexpected_lawful_hold";
    if (["absent", "not_applicable"].includes(h.disposition) && h.recordsFound !== 0) return "absence_has_records";
    if (id === "privacy_selectors" && !["delete", "absent", "accepted_lawful_hold"].includes(h.disposition)) return "selector_disposal_required";
    if (!access && h.disposition === "disclose") return "redaction_disposition_invalid";
    if (access && h.disposition === "delete" && id !== "privacy_selectors") return "access_disposition_invalid";
    if (access && h.disposition === "disclose" && !["order_refund_projection", "settlement_projection", "transient_merchant_input", "reconciliation_derivatives", "reports_caches_downloads"].includes(id)) return "operational_holding_not_disclosable";
  }
  return null;
}
/**
 * A holding receipt that matches this claim and plan, and accounts for every
 * record it found: each one deleted or retained (a disclosed record is also
 * retained). The adapter's own `remainingUnaccounted` is not enough on its
 * own: a receipt reporting records found, none deleted or retained and nothing
 * unaccounted would otherwise pass for any holding the plan calls absent.
 */
export function isValidPrivacyHoldingReceipt(raw: unknown, claim: PrivacyFulfillmentClaim, h: HoldingPlan, key: string): raw is PrivacyHoldingReceipt {
  const parsed = shopifyPrivacyExecutionSchema.shape.receipts.element.safeParse(raw);
  if (!parsed.success) return false;
  const r = parsed.data;
  return sameScope(r.scope, claim.scope) && r.planDigest === claim.planDigest && r.operationKey === key && r.holding === h.id &&
    r.status === "executed" && r.recordsFound === h.recordsFound && r.remainingUnaccounted === 0 &&
    r.deleted + r.retained === r.recordsFound &&
    r.deleted === (h.disposition === "delete" ? h.recordsFound : 0) &&
    r.retained === (["disclose", "accepted_lawful_hold"].includes(h.disposition) ? h.recordsFound : 0) &&
    r.disclosed === (h.disposition === "disclose" ? h.recordsFound : 0) &&
    sameSet(r.facets.map(f => f.name), h.coveredFacets);
}
export function isValidPrivacyDeliveryReceipt(raw: unknown, plan: ShopifyPrivacyPlan, now: Date): raw is PrivacyDeliveryReceipt {
  const parsed = shopifyPrivacyExecutionSchema.shape.delivery.unwrap().safeParse(raw);
  if (!parsed.success) return false;
  const d = parsed.data;
  return d.status === "delivered" && d.bytesExpected > 0 && d.bytesExpected === d.bytesDelivered &&
    d.artifactDigest === d.deliveredArtifactDigest && Date.parse(d.deliveredAt) >= Date.parse(plan.receivedAt) &&
    Date.parse(d.deliveredAt) <= now.getTime();
}

/** One bounded attempt (16 holdings + one delivery), resumable after any boundary. */
export async function executeShopifyPrivacyFulfillment(
  rawPlan: unknown,
  options: { uninstalledAt: string | null },
  deps: PrivacyFulfillmentDeps,
): Promise<PrivacyFulfillmentResult> {
  const parsed = shopifyPrivacyPlanSchema.safeParse(rawPlan);
  const now = deps.now();
  const unknownDeadline = { status: "invalid_time" as const, dueAt: null };
  const deadlineAt = () => parsed.success ? assessShopifyPrivacyDeadline({ topic: parsed.data.scope.topic,
    receivedAt: parsed.data.receivedAt, uninstalledAt: options.uninstalledAt }, deps.now().toISOString()) : unknownDeadline;
  const deadline = deadlineAt();
  const result = (status: PrivacyFulfillmentResult["status"], code: string, decision: PrivacyFulfillmentDecision | null = null): PrivacyFulfillmentResult => ({
    status, code, decision,
    fulfillmentComplete: status === "settled" && decision !== "accepted_lawful_hold",
    deletionComplete: status === "settled" && decision === "fulfilled_erasure", deadline: deadlineAt(),
  });
  if (!parsed.success) return result("refused", "plan_schema_invalid");
  const plan = parsed.data;
  const planDigest = shopifyPrivacyPlanDigest(plan);
  const access = plan.scope.topic === "customers/data_request";
  const bindingDigest = hash({ domain: "reconcileai.shopify.fulfillment.binding.v1", planDigest,
    adapters: SHOPIFY_PRIVACY_HOLDING_IDS.map(id => [id, deps.adapters[id]?.revision ?? null]),
    delivery: access ? deps.delivery?.revision ?? null : null });
  const invalid = invalidPlan(plan, now);
  if (plan.parentExpectedStatus !== "processing" && plan.parentExpectedStatus !== "awaiting_delivery") return result("refused", "parent_not_ready");
  // Invalid coverage/selectors can be parked, but never execute even one effect.
  const claim = await deps.repository.claim({ scope: plan.scope, planDigest, bindingDigest, expectedParentStatus: plan.parentExpectedStatus });
  if (!claim) return result("not_claimable", "scope_or_lease_not_claimable");
  const current = () => deps.repository.assertCurrent(claim);
  const park = async (code: string) => { await current(); await deps.repository.park(claim, code); return result("manual_review", code); };
  try {
    if (!sameScope(claim.scope, plan.scope) || claim.planDigest !== planDigest || claim.bindingDigest !== bindingDigest ||
        claim.expectedParentStatus !== plan.parentExpectedStatus || !Number.isSafeInteger(claim.generation) || claim.generation <= 0) return result("refused", "claim_binding_invalid");
    await current();
    if (invalid) return await park(invalid);
    if (deadline.status === "invalid_time") return await park("deadline_time_invalid");
    if (!await deps.authorizePlan({ plan, planDigest, bindingDigest })) return await park("approved_plan_binding_required");
    for (const id of SHOPIFY_PRIVACY_HOLDING_IDS) {
      const a = deps.adapters[id];
      if (!a || !/^[a-f0-9]{64}$/.test(a.revision) || a.fencedIdempotentReceipts !== true ||
          !sameSet(a.facets, SHOPIFY_PRIVACY_HOLDINGS[id].facets)) return await park("holding_adapter_coverage_required");
    }
    if (access && (!deps.delivery || !/^[a-f0-9]{64}$/.test(deps.delivery.revision) || deps.delivery.fencedIdempotentReceipts !== true)) return await park("verified_owner_delivery_adapter_required");
    const keys: string[] = [];
    const receipts: PrivacyHoldingReceipt[] = [];
    // Selector disposal is LAST, after secure verified owner delivery for access.
    const ordered: ShopifyPrivacyHolding[] = SHOPIFY_PRIVACY_HOLDING_IDS.filter(id => id !== "privacy_selectors");
    ordered.push("privacy_selectors");
    const keyFor = (id: string) => privacyFulfillmentOperationKey(claim, id);
    const run = async (id: string, revision: string, effect: (op: PrivacyFulfillmentOperation) => Promise<PrivacyHoldingReceipt | PrivacyDeliveryReceipt>, validate: (r: unknown) => boolean) => {
      const operationKey = keyFor(id);
      await current();
      const checkpoint = await deps.repository.read(claim, operationKey);
      if (checkpoint && (!sameScope(checkpoint.scope, claim.scope) || checkpoint.planDigest !== planDigest || checkpoint.bindingDigest !== bindingDigest ||
          checkpoint.operationKey !== operationKey || checkpoint.adapterRevision !== revision)) throw new Error("checkpoint_conflict");
      const base: PrivacyFulfillmentCheckpoint = { scope: claim.scope, planDigest, bindingDigest, operationKey, adapterRevision: revision, state: "intent", receipt: null };
      let receipt = checkpoint?.state === "settled" ? checkpoint.receipt : null;
      if (checkpoint?.state !== "settled") {
        if (!checkpoint) await deps.repository.intent(claim, base); // write-ahead before external work
        await current();
        receipt = await effect({ claim, operationKey, assertCurrent: current });
        await current(); // a stale worker cannot persist a late response
        if (!validate(receipt)) throw new Error("adapter_receipt_invalid");
        await deps.repository.settle(claim, { ...base, state: "settled", receipt });
      }
      if (!validate(receipt)) throw new Error("checkpoint_receipt_invalid");
      keys.push(operationKey);
      return receipt!;
    };
    for (const id of ordered) {
      if (id === "privacy_selectors" && access) {
        const d = deps.delivery!;
        await run("verified_owner_delivery", d.revision, async op => {
          await op.assertCurrent();
          const owner = await d.verifyOwner(op);
          if (!/^[a-f0-9]{64}$/.test(owner.verifiedStoreOwnerEvidence)) throw new Error("owner_verification_invalid");
          await op.assertCurrent();
          const receipt = await d.deliver({ ...op, plan, receipts, ...owner });
          if (receipt.verifiedStoreOwnerEvidence !== owner.verifiedStoreOwnerEvidence) throw new Error("delivery_owner_mismatch");
          return receipt;
        }, r => isValidPrivacyDeliveryReceipt(r, plan, deps.now()));
      }
      const holding = plan.holdings.find(h => h.id === id)!;
      const a = deps.adapters[id]!;
      receipts.push(await run(id, a.revision, op => a.execute({ ...op, plan, holding }),
        r => isValidPrivacyHoldingReceipt(r, claim, holding, keyFor(id))) as PrivacyHoldingReceipt);
    }
    await current();
    const decision: PrivacyFulfillmentDecision = access ? "fulfilled_access" : plan.holdings.some(h => h.disposition === "accepted_lawful_hold") ? "accepted_lawful_hold" : "fulfilled_erasure";
    // Holds can expire during slow work. They need re-approval, not completion.
    const lateInvalid = invalidPlan(plan, deps.now());
    if (lateInvalid) return await park(lateInvalid);
    await deps.repository.finish(claim, { plan, decision, parentStatus: decision === "accepted_lawful_hold" ? "blocked_legal_retention" : "completed", operationKeys: keys });
    return result("settled", "scoped_execution_settled", decision);
  } catch {
    // No provider text, selectors, URLs or arbitrary error cause is returned/logged.
    try { await current(); await deps.repository.retry(claim, "adapter_retry_required"); }
    catch { return result("refused", "scope_or_lease_lost"); }
    return result("retry_required", "adapter_retry_required");
  }
}
