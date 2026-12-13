import { createHash } from "node:crypto";
import { z } from "zod";
import {
  SHOPIFY_PRIVACY_HOLDINGS,
  SHOPIFY_PRIVACY_HOLDING_IDS,
} from "./shopifyPrivacyHoldings";

/** Offline only: no database, environment, network, deletion or parent mutation. */
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.iso.datetime({ precision: 3 });
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const topic = z.enum([
  "customers/data_request",
  "customers/redact",
  "shop/redact",
]);
const scope = z
  .object({
    organizationId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    storeId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    requestId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    installationDigest: digest,
    topic,
  })
  .strict();
const holdingId = z.enum(SHOPIFY_PRIVACY_HOLDING_IDS as [string, ...string[]]);
const disposition = z.enum([
  "delete",
  "disclose",
  "accepted_lawful_hold",
  "absent",
  "not_applicable",
  "manual_review",
]);
const role = z.enum([
  "engineering_owner",
  "privacy_owner",
  "privacy_legal_owner",
  "security_owner",
  "recovery_owner",
]);
const hold = z
  .object({
    legalDecisionEvidence: digest,
    purposeEvidence: digest,
    restrictionsEvidence: digest,
    accountableRole: role,
    acceptedAt: instant,
    reviewAt: instant,
    retainUntil: instant.nullable(),
  })
  .strict();

export const shopifyPrivacyPlanSchema = z
  .object({
    version: z.literal(1),
    sourceRevision: z.string().regex(/^[a-f0-9]{40}$/),
    scope,
    receivedAt: instant,
    selectorMode: z.enum([
      "exact_orders",
      "email_only",
      "customer_only",
      "shop",
    ]),
    selectorCoverageEvidence: digest,
    parentExpectedStatus: z.enum([
      "processing",
      "awaiting_delivery",
      "manual_review",
      "blocked_dependency",
      "completed",
    ]),
    holdings: z
      .array(
        z
          .object({
            id: holdingId,
            disposition,
            recordsFound: count,
            coveredFacets: z.array(z.string()).max(20),
            inventoryEvidence: digest,
            decisionEvidence: digest,
            hold: hold.nullable(),
          })
          .strict()
      )
      .max(32),
  })
  .strict();

export type ShopifyPrivacyPlan = z.infer<typeof shopifyPrivacyPlanSchema>;
export const shopifyPrivacyExecutionSchema = z
  .object({
    version: z.literal(1),
    planDigest: digest,
    scope,
    asOf: instant,
    scopeAuthorityEvidence: digest,
    fences: z
      .object({
        evidence: digest,
        leaseOwnedAtCommit: z.boolean(),
        parentCompareAndSet: z.boolean(),
        storeFenceOwned: z.boolean(),
        tenantLifecycleCompatible: z.boolean(),
        installationUnchanged: z.boolean(),
        exportsAndUploadsSettled: z.boolean(),
        otherTenantsAndStoresUnchanged: z.boolean(),
      })
      .strict(),
    receipts: z
      .array(
        z
          .object({
            holding: holdingId,
            scope,
            planDigest: digest,
            operationKey: digest,
            status: z.enum(["executed", "pending", "manual_review", "failed"]),
            recordsFound: count,
            deleted: count,
            retained: count,
            disclosed: count,
            remainingUnaccounted: count,
            executionEvidence: digest,
            facets: z
              .array(z.object({ name: z.string(), evidence: digest }).strict())
              .max(20),
          })
          .strict()
      )
      .max(64),
    delivery: z
      .object({
        status: z.enum(["delivered", "available", "generated", "unconfirmed"]),
        verifiedStoreOwnerEvidence: digest,
        deliveryEvidence: digest,
        artifactDigest: digest,
        deliveredArtifactDigest: digest,
        bytesExpected: count,
        bytesDelivered: count,
        deliveredAt: instant,
      })
      .strict()
      .nullable(),
    finalTransition: z
      .object({
        scope,
        evidence: digest,
        expectedParentStatus: z.string(),
        parentStatus: z.string(),
        childStatus: z.string(),
        decision: z.enum([
          "fulfilled_access",
          "fulfilled_erasure",
          "accepted_lawful_hold",
          "manual_review",
        ]),
        at: instant,
      })
      .strict(),
  })
  .strict();
export type ShopifyPrivacyExecution = z.infer<
  typeof shopifyPrivacyExecutionSchema
>;

const evidenceKind = z.enum([
  "inventory",
  "disposition",
  "postcondition",
  "execution",
  "legal_decision",
  "purpose",
  "restrictions",
  "scope_exclusion",
  "selector_coverage",
  "scope_authority",
  "fences",
  "store_owner",
  "delivery",
  "parent_transition",
]);
export const shopifyPrivacyEvidenceSchema = z
  .array(
    z
      .object({
        digest,
        kind: evidenceKind,
        scope,
        sourceRevision: z.string().regex(/^[a-f0-9]{40}$/),
        planDigest: digest,
        holding: holdingId.nullable(),
        facet: z.string().nullable(),
        acceptedByRole: role,
        acceptedAt: instant,
      })
      .strict()
  )
  .max(512);
export type ShopifyPrivacyEvidence = z.infer<
  typeof shopifyPrivacyEvidenceSchema
>;

/** Stable JSON, independent of object insertion order. No caller input is echoed in errors. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
function hash(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}
function normalizedPlan(plan: ShopifyPrivacyPlan): ShopifyPrivacyPlan {
  return {
    ...plan,
    holdings: plan.holdings
      .map(h => ({ ...h, coveredFacets: [...h.coveredFacets].sort() }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}
export function shopifyPrivacyPlanDigest(raw: unknown): string {
  return hash(normalizedPlan(shopifyPrivacyPlanSchema.parse(raw)));
}
export function shopifyPrivacyOperationKey(
  planDigest: string,
  holding: string
): string {
  return hash({
    domain: "reconcileai.shopify.offline.disposition.v1",
    planDigest,
    holding,
  });
}
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const sameSet = (actual: string[], required: readonly string[]) =>
  actual.length === required.length &&
  new Set(actual).size === actual.length &&
  same([...actual].sort(), [...required].sort());

export type ShopifyPrivacyValidation = {
  accepted: boolean;
  decision:
    | "incomplete"
    | "fulfilled_access"
    | "fulfilled_erasure"
    | "accepted_lawful_hold";
  /** A lawful-hold disposition is never deletion complete or fulfillment complete. */
  fulfillmentComplete: boolean;
  deletionComplete: boolean;
  errors: string[];
  receiptDigest: string | null;
};

/**
 * Checks consistency of already accepted evidence; cannot authenticate its human
 * acceptance or observe real data. References must be screened SHA-256 digests,
 * never evidence bodies, selectors, legal text, URLs or storage keys.
 * Supply review time explicitly so identical input always yields identical output.
 * This result authorizes no execution and changes no current request's status.
 */
export function validateShopifyPrivacyDisposition(input: {
  plan: unknown;
  execution: unknown;
  evidence: unknown;
}): ShopifyPrivacyValidation {
  const p = shopifyPrivacyPlanSchema.safeParse(input.plan);
  const x = shopifyPrivacyExecutionSchema.safeParse(input.execution);
  const e = shopifyPrivacyEvidenceSchema.safeParse(input.evidence);
  const errors = new Set<string>();
  const fail = (code: string) => {
    errors.add(code);
  };
  const result = (
    decision: ShopifyPrivacyValidation["decision"],
    receiptDigest: string | null
  ): ShopifyPrivacyValidation => ({
    accepted: errors.size === 0,
    decision: errors.size ? "incomplete" : decision,
    fulfillmentComplete:
      errors.size === 0 &&
      (decision === "fulfilled_access" || decision === "fulfilled_erasure"),
    deletionComplete: errors.size === 0 && decision === "fulfilled_erasure",
    errors: [...errors].sort(),
    receiptDigest: errors.size ? null : receiptDigest,
  });
  if (!p.success) fail("plan_schema_invalid");
  if (!x.success) fail("execution_schema_invalid");
  if (!e.success) fail("evidence_schema_invalid");
  if (!p.success || !x.success || !e.success) return result("incomplete", null);
  const plan = normalizedPlan(p.data);
  const run = x.data;
  const planDigest = shopifyPrivacyPlanDigest(plan);
  const asOf = Date.parse(run.asOf);
  const receivedAt = Date.parse(plan.receivedAt);
  if (receivedAt > asOf) fail("request_time_invalid");
  if (run.planDigest !== planDigest) fail("plan_digest_mismatch");
  if (!same(plan.scope, run.scope)) fail("execution_scope_mismatch");
  const access = plan.scope.topic === "customers/data_request";
  if ((plan.scope.topic === "shop/redact") !== (plan.selectorMode === "shop"))
    fail("selector_mode_mismatch");
  const expectedParent = access ? "awaiting_delivery" : "processing";
  if (plan.parentExpectedStatus !== expectedParent) fail("parent_not_ready");
  if (
    !sameSet(
      plan.holdings.map(h => h.id),
      SHOPIFY_PRIVACY_HOLDING_IDS
    )
  )
    fail("holding_coverage_incomplete");

  const evidence = new Map<string, ShopifyPrivacyEvidence[number]>();
  for (const entry of e.data) {
    const previous = evidence.get(entry.digest);
    if (previous && !same(previous, entry)) fail("evidence_digest_conflict");
    evidence.set(entry.digest, entry);
  }
  function requireEvidence(
    ref: string,
    kind: z.infer<typeof evidenceKind>,
    holding: string | null = null,
    facet: string | null = null,
    legal = false
  ): void {
    const entry = evidence.get(ref);
    if (
      !entry ||
      entry.kind !== kind ||
      entry.holding !== holding ||
      entry.facet !== facet
    ) {
      fail("accepted_evidence_missing_or_wrong_kind");
      return;
    }
    if (!same(entry.scope, plan.scope)) fail("evidence_scope_mismatch");
    if (entry.sourceRevision !== plan.sourceRevision)
      fail("evidence_revision_mismatch");
    if (entry.planDigest !== planDigest) fail("evidence_plan_mismatch");
    if (
      Date.parse(entry.acceptedAt) < receivedAt ||
      Date.parse(entry.acceptedAt) > asOf
    )
      fail("evidence_time_invalid");
    if (legal && entry.acceptedByRole !== "privacy_legal_owner")
      fail("legal_acceptance_missing");
  }
  requireEvidence(plan.selectorCoverageEvidence, "selector_coverage");
  requireEvidence(run.scopeAuthorityEvidence, "scope_authority");
  requireEvidence(run.fences.evidence, "fences");
  for (const [key, value] of Object.entries(run.fences)) {
    if (key !== "evidence" && value !== true) fail("execution_fence_unproven");
  }
  const receipts = new Map<
    string,
    ShopifyPrivacyExecution["receipts"][number]
  >();
  for (const receipt of run.receipts) {
    const normalized = {
      ...receipt,
      facets: [...receipt.facets].sort((a, b) => a.name.localeCompare(b.name)),
    };
    const previous = receipts.get(receipt.holding);
    if (previous && !same(previous, normalized))
      fail("receipt_replay_conflict");
    receipts.set(receipt.holding, normalized);
  }
  if (!sameSet([...receipts.keys()], SHOPIFY_PRIVACY_HOLDING_IDS))
    fail("execution_coverage_incomplete");
  let held = false;
  for (const entry of plan.holdings) {
    const id = entry.id as keyof typeof SHOPIFY_PRIVACY_HOLDINGS;
    const facets = SHOPIFY_PRIVACY_HOLDINGS[id].facets;
    if (!sameSet(entry.coveredFacets, facets))
      fail("holding_facets_incomplete");
    requireEvidence(entry.inventoryEvidence, "inventory", id);
    requireEvidence(
      entry.decisionEvidence,
      entry.disposition === "not_applicable"
        ? "scope_exclusion"
        : "disposition",
      id
    );
    if (entry.disposition === "manual_review")
      fail("manual_review_not_fulfilled");
    if (
      access &&
      (entry.disposition === "accepted_lawful_hold" ||
        (entry.disposition === "delete" && id !== "privacy_selectors"))
    )
      fail("access_disposition_invalid");
    if (
      access &&
      entry.disposition === "disclose" &&
      ![
        "order_refund_projection",
        "settlement_projection",
        "transient_merchant_input",
        "reconciliation_derivatives",
        "reports_caches_downloads",
      ].includes(id)
    )
      fail("operational_holding_not_disclosable");
    if (
      id === "privacy_selectors" &&
      !["delete", "absent", "accepted_lawful_hold"].includes(entry.disposition)
    )
      fail("selector_disposal_unproven");
    if (!access && entry.disposition === "disclose")
      fail("redaction_disposition_invalid");
    if (
      ["absent", "not_applicable"].includes(entry.disposition) &&
      entry.recordsFound !== 0
    )
      fail("absence_or_exclusion_has_records");
    if (entry.disposition === "accepted_lawful_hold") {
      held = true;
      if (!entry.hold || entry.recordsFound === 0)
        fail("lawful_hold_incomplete");
      else {
        requireEvidence(
          entry.hold.legalDecisionEvidence,
          "legal_decision",
          id,
          null,
          true
        );
        requireEvidence(entry.hold.purposeEvidence, "purpose", id);
        requireEvidence(entry.hold.restrictionsEvidence, "restrictions", id);
        const accepted = Date.parse(entry.hold.acceptedAt);
        if (
          accepted < receivedAt ||
          accepted > asOf ||
          Date.parse(entry.hold.reviewAt) <= asOf ||
          (entry.hold.retainUntil !== null &&
            (Date.parse(entry.hold.retainUntil) <= asOf ||
              Date.parse(entry.hold.reviewAt) >
                Date.parse(entry.hold.retainUntil)))
        )
          fail("lawful_hold_time_invalid");
        if (
          evidence.get(entry.hold.legalDecisionEvidence)?.acceptedAt !==
          entry.hold.acceptedAt
        )
          fail("lawful_hold_acceptance_mismatch");
      }
    } else if (entry.hold !== null) fail("unexpected_lawful_hold");
    const receipt = receipts.get(id);
    if (!receipt) continue;
    if (!same(receipt.scope, plan.scope)) fail("receipt_scope_mismatch");
    if (receipt.planDigest !== planDigest) fail("receipt_plan_mismatch");
    if (receipt.operationKey !== shopifyPrivacyOperationKey(planDigest, id))
      fail("receipt_operation_mismatch");
    if (receipt.status !== "executed") fail("receipt_not_executed");
    if (
      receipt.recordsFound !== entry.recordsFound ||
      receipt.remainingUnaccounted !== 0
    )
      fail("receipt_inventory_unaccounted");
    const expectedDeleted =
      entry.disposition === "delete" ? entry.recordsFound : 0;
    const expectedRetained = ["disclose", "accepted_lawful_hold"].includes(
      entry.disposition
    )
      ? entry.recordsFound
      : 0;
    const expectedDisclosed =
      entry.disposition === "disclose" ? entry.recordsFound : 0;
    if (
      receipt.deleted !== expectedDeleted ||
      receipt.retained !== expectedRetained ||
      receipt.disclosed !== expectedDisclosed
    )
      fail("receipt_disposition_mismatch");
    requireEvidence(receipt.executionEvidence, "execution", id);
    if (
      !sameSet(
        receipt.facets.map(f => f.name),
        facets
      )
    )
      fail("receipt_facets_incomplete");
    for (const facet of receipt.facets)
      requireEvidence(facet.evidence, "postcondition", id, facet.name);
  }
  if (access) {
    const delivery = run.delivery;
    if (!delivery) fail("delivery_missing");
    else {
      requireEvidence(delivery.verifiedStoreOwnerEvidence, "store_owner");
      requireEvidence(delivery.deliveryEvidence, "delivery");
      if (
        delivery.status !== "delivered" ||
        delivery.bytesExpected === 0 ||
        delivery.bytesDelivered !== delivery.bytesExpected ||
        delivery.artifactDigest !== delivery.deliveredArtifactDigest
      )
        fail("delivery_unproven");
      const deliveredAt = Date.parse(delivery.deliveredAt);
      if (
        deliveredAt < receivedAt ||
        deliveredAt > asOf ||
        deliveredAt > Date.parse(run.finalTransition.at)
      )
        fail("delivery_time_invalid");
    }
  } else if (run.delivery !== null) fail("unexpected_delivery");
  const decision = access
    ? "fulfilled_access"
    : held
      ? "accepted_lawful_hold"
      : "fulfilled_erasure";
  const transition = run.finalTransition;
  requireEvidence(transition.evidence, "parent_transition");
  if (!same(transition.scope, plan.scope)) fail("parent_scope_mismatch");
  if (
    transition.expectedParentStatus !== expectedParent ||
    transition.parentStatus !==
      (held ? "blocked_legal_retention" : "completed") ||
    transition.childStatus !==
      (held ? "blocked_legal_retention" : "completed") ||
    transition.decision !== decision
  )
    fail("final_decision_mismatch");
  if (
    Date.parse(transition.at) < receivedAt ||
    Date.parse(transition.at) > asOf
  )
    fail("transition_time_invalid");
  // A late fulfilled request remains valid evidence of late fulfillment; no deadline extension is invented here.
  return result(
    decision,
    hash({
      domain: "reconcileai.shopify.offline.receipt.v1",
      planDigest,
      execution: {
        ...run,
        receipts: [...receipts.values()].sort((a, b) =>
          a.holding.localeCompare(b.holding)
        ),
      },
      evidence: [...evidence.values()].sort((a, b) =>
        a.digest.localeCompare(b.digest)
      ),
    })
  );
}
