/** Synthetic acceptance examples only. Never evidence for a real request. */
import { createHash } from "node:crypto";
import {
  shopifyPrivacyOperationKey,
  shopifyPrivacyPlanDigest,
  type ShopifyPrivacyEvidence,
  type ShopifyPrivacyExecution,
  type ShopifyPrivacyPlan,
} from "./shopifyPrivacyDisposition";
import {
  SHOPIFY_PRIVACY_HOLDINGS,
  SHOPIFY_PRIVACY_HOLDING_IDS,
  type ShopifyPrivacyHolding,
} from "./shopifyPrivacyHoldings";

export const syntheticDigest = (label: string): string =>
  createHash("sha256").update(`SYNTHETIC-NOT-LIVE:${label}`).digest("hex");
export type SyntheticAcceptance = {
  plan: ShopifyPrivacyPlan;
  execution: ShopifyPrivacyExecution;
  evidence: ShopifyPrivacyEvidence;
};

export function syntheticPrivacyAcceptance(
  topic: ShopifyPrivacyPlan["scope"]["topic"] = "customers/redact",
  treatment: "delete" | "disclose" | "absent" | "not_applicable" = topic ===
  "customers/data_request"
    ? "disclose"
    : "delete"
): SyntheticAcceptance {
  const scope: ShopifyPrivacyPlan["scope"] = {
    organizationId: 91001,
    storeId: 92001,
    requestId: 93001,
    installationDigest: syntheticDigest("installation-one"),
    topic,
  };
  const sourceRevision = "fc21c6e24de408f8150802a07b896dd9f35e3d7a";
  const acceptedAt = "2026-12-08T10:00:00.000Z";
  const evidence: ShopifyPrivacyEvidence = [];
  function proof(
    kind: ShopifyPrivacyEvidence[number]["kind"],
    holding: string | null = null,
    facet: string | null = null
  ): string {
    const digest = syntheticDigest(`${kind}:${holding}:${facet}`);
    evidence.push({
      digest,
      kind,
      scope: { ...scope },
      sourceRevision,
      planDigest: syntheticDigest("unbound"),
      holding,
      facet,
      acceptedByRole: "privacy_owner",
      acceptedAt,
    });
    return digest;
  }
  const empty = treatment === "absent" || treatment === "not_applicable";
  const plan: ShopifyPrivacyPlan = {
    version: 1,
    sourceRevision,
    scope,
    receivedAt: "2026-12-01T00:00:00.000Z",
    selectorMode: topic === "shop/redact" ? "shop" : "exact_orders",
    selectorCoverageEvidence: proof("selector_coverage"),
    parentExpectedStatus:
      topic === "customers/data_request" ? "awaiting_delivery" : "processing",
    holdings: SHOPIFY_PRIVACY_HOLDING_IDS.map(id => ({
      id,
      disposition:
        treatment === "not_applicable" && id === "privacy_selectors"
          ? "absent"
          : treatment,
      recordsFound: empty ? 0 : 2,
      coveredFacets: [...SHOPIFY_PRIVACY_HOLDINGS[id].facets],
      inventoryEvidence: proof("inventory", id),
      decisionEvidence: proof(
        treatment === "not_applicable" && id !== "privacy_selectors"
          ? "scope_exclusion"
          : "disposition",
        id
      ),
      hold: null,
    })),
  };
  if (topic === "customers/data_request" && treatment === "disclose") {
    for (const h of plan.holdings) {
      if (h.id === "privacy_selectors") h.disposition = "delete";
      else if (
        ![
          "order_refund_projection",
          "settlement_projection",
          "transient_merchant_input",
          "reconciliation_derivatives",
          "reports_caches_downloads",
        ].includes(h.id)
      ) {
        h.disposition = "absent";
        h.recordsFound = 0;
      }
    }
  }
  const planDigest = shopifyPrivacyPlanDigest(plan);
  const execution: ShopifyPrivacyExecution = {
    version: 1,
    planDigest,
    scope: { ...scope },
    asOf: "2026-12-08T12:00:00.000Z",
    scopeAuthorityEvidence: proof("scope_authority"),
    fences: {
      evidence: proof("fences"),
      leaseOwnedAtCommit: true,
      parentCompareAndSet: true,
      storeFenceOwned: true,
      tenantLifecycleCompatible: true,
      installationUnchanged: true,
      exportsAndUploadsSettled: true,
      otherTenantsAndStoresUnchanged: true,
    },
    receipts: plan.holdings.map(h => ({
      holding: h.id,
      scope: { ...scope },
      planDigest,
      operationKey: shopifyPrivacyOperationKey(planDigest, h.id),
      status: "executed",
      recordsFound: h.recordsFound,
      deleted: h.disposition === "delete" ? h.recordsFound : 0,
      retained: h.disposition === "disclose" ? h.recordsFound : 0,
      disclosed: h.disposition === "disclose" ? h.recordsFound : 0,
      remainingUnaccounted: 0,
      executionEvidence: proof("execution", h.id),
      facets: h.coveredFacets.map(name => ({
        name,
        evidence: proof("postcondition", h.id, name),
      })),
    })),
    delivery:
      topic === "customers/data_request"
        ? {
            status: "delivered",
            verifiedStoreOwnerEvidence: proof("store_owner"),
            deliveryEvidence: proof("delivery"),
            artifactDigest: syntheticDigest("export-bytes"),
            deliveredArtifactDigest: syntheticDigest("export-bytes"),
            bytesExpected: 512,
            bytesDelivered: 512,
            deliveredAt: "2026-12-08T10:30:00.000Z",
          }
        : null,
    finalTransition: {
      scope: { ...scope },
      evidence: proof("parent_transition"),
      expectedParentStatus: plan.parentExpectedStatus,
      parentStatus: "completed",
      childStatus: "completed",
      decision:
        topic === "customers/data_request"
          ? "fulfilled_access"
          : "fulfilled_erasure",
      at: "2026-12-08T11:00:00.000Z",
    },
  };
  for (const entry of evidence) entry.planDigest = planDigest;
  return { plan, execution, evidence };
}

/** Explicit rebinding lets negative tests exercise semantics rather than only digest tampering. */
export function rebindSyntheticPlan(fixture: SyntheticAcceptance): void {
  const digest = shopifyPrivacyPlanDigest(fixture.plan);
  fixture.execution.planDigest = digest;
  for (const entry of fixture.evidence) entry.planDigest = digest;
  for (const receipt of fixture.execution.receipts) {
    receipt.planDigest = digest;
    receipt.operationKey = shopifyPrivacyOperationKey(digest, receipt.holding);
  }
}

export function syntheticLawfulHold(
  id: ShopifyPrivacyHolding
): SyntheticAcceptance {
  const fixture = syntheticPrivacyAcceptance();
  const h = fixture.plan.holdings.find(h => h.id === id)!;
  function proof(kind: "legal_decision" | "purpose" | "restrictions"): string {
    const digest = syntheticDigest(`hold:${id}:${kind}`);
    fixture.evidence.push({
      digest,
      kind,
      scope: { ...fixture.plan.scope },
      sourceRevision: fixture.plan.sourceRevision,
      planDigest: fixture.execution.planDigest,
      holding: id,
      facet: null,
      acceptedByRole: "privacy_legal_owner",
      acceptedAt: "2026-12-08T10:00:00.000Z",
    });
    return digest;
  }
  h.disposition = "accepted_lawful_hold";
  h.hold = {
    legalDecisionEvidence: proof("legal_decision"),
    purposeEvidence: proof("purpose"),
    restrictionsEvidence: proof("restrictions"),
    accountableRole: "privacy_owner",
    acceptedAt: "2026-12-08T10:00:00.000Z",
    reviewAt: "2026-12-15T00:00:00.000Z",
    retainUntil: null,
  };
  const receipt = fixture.execution.receipts.find(r => r.holding === id)!;
  receipt.deleted = 0;
  receipt.retained = h.recordsFound;
  fixture.execution.finalTransition.parentStatus = "blocked_legal_retention";
  fixture.execution.finalTransition.childStatus = "blocked_legal_retention";
  fixture.execution.finalTransition.decision = "accepted_lawful_hold";
  rebindSyntheticPlan(fixture);
  return fixture;
}
