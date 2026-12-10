import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  shopifyPrivacyPlanDigest,
  validateShopifyPrivacyDisposition as validate,
} from "./shopifyPrivacyDisposition";
import {
  syntheticPrivacyAcceptance as make,
  syntheticLawfulHold,
  rebindSyntheticPlan as rebind,
  syntheticDigest,
  type SyntheticAcceptance,
} from "./shopifyPrivacyDisposition.fixtures";
import {
  SHOPIFY_PRIVACY_HOLDINGS,
  SHOPIFY_PRIVACY_HOLDING_IDS,
} from "./shopifyPrivacyHoldings";
import { runPrivacyReceiptCli } from "./validateShopifyPrivacyReceipt";

function rejected(f: SyntheticAcceptance, code: string): void {
  const result = validate(f);
  expect(result.accepted).toBe(false);
  expect(result.decision).toBe("incomplete");
  expect(result.fulfillmentComplete).toBe(false);
  expect(result.deletionComplete).toBe(false);
  expect(result.receiptDigest).toBeNull();
  expect(result.errors).toContain(code);
}

describe("when the offline holding contract is checked against the source", () => {
  it("should name all sixteen independent holdings; private contracts are not source inputs", () => {
    expect(SHOPIFY_PRIVACY_HOLDING_IDS).toEqual([
      "order_refund_projection",
      "settlement_projection",
      "transient_merchant_input",
      "reconciliation_derivatives",
      "store_metadata_attribution",
      "encrypted_credentials",
      "operational_state",
      "privacy_selectors",
      "privacy_artifacts",
      "privacy_work_queues",
      "suppression_tombstones",
      "ledgers_and_receipts",
      "service_logs",
      "reports_caches_downloads",
      "storage_copies",
      "recovery_copies",
    ]);
    for (const h of Object.values(SHOPIFY_PRIVACY_HOLDINGS)) {
      expect(h.facets.length).toBeGreaterThan(0);
      for (const source of h.sources)
        expect(existsSync(path.resolve(source))).toBe(true);
    }
  });
  it("should retain source gaps: customer suppression/manual review is not an erasure executor", () => {
    const source = readFileSync(
      "server/connectors/shopify/customerRedaction.ts",
      "utf8"
    );
    expect(source).toContain('failureCode: "privacy_scope_review_required"');
    expect(source).toContain("transactionsDeleted: 0");
    expect(source).toContain("selectorDestroyedAt: null");
    expect(source).not.toContain(".delete(transactions)");
  });
  it("should not mistake current-object S3 deletion for all-version custody evidence", () => {
    const source = readFileSync("server/storage.ts", "utf8");
    expect(source).toContain("ListObjectsV2Command");
    expect(source).toContain(
      "new DeleteObjectCommand({ Bucket: bucket, Key: key })"
    );
    expect(SHOPIFY_PRIVACY_HOLDINGS.storage_copies.facets).toContain(
      "object_versions"
    );
    expect(SHOPIFY_PRIVACY_HOLDINGS.recovery_copies.facets).toContain(
      "deletion_reapplication_before_reuse"
    );
  });
});

describe.each(SHOPIFY_PRIVACY_HOLDING_IDS)("when holding %s is validated", id => {
  it("should accept fully accounted deletion only with postconditions for every facet", () => {
    const f = make();
    for (const h of f.plan.holdings)
      if (h.id !== id) {
        h.disposition = "absent";
        h.recordsFound = 0;
        const r = f.execution.receipts.find(r => r.holding === h.id)!;
        r.recordsFound = 0;
        r.deleted = 0;
      }
    rebind(f);
    expect(validate(f)).toMatchObject({
      accepted: true,
      decision: "fulfilled_erasure",
      deletionComplete: true,
      fulfillmentComplete: true,
    });
  });
  it("should accept a specific lawful hold but never label it deletion or fulfillment complete", () => {
    expect(validate(syntheticLawfulHold(id))).toMatchObject({
      accepted: true,
      decision: "accepted_lawful_hold",
      deletionComplete: false,
      fulfillmentComplete: false,
    });
  });
  it("should accept evidence-backed absence", () =>
    expect(validate(make("customers/redact", "absent")).accepted).toBe(true));
  it("should accept evidence-backed scope exclusion", () =>
    expect(validate(make("customers/redact", "not_applicable")).accepted).toBe(
      true
    ));
  it("should reject a missing holding even if every existing receipt says success", () => {
    const f = make();
    f.plan.holdings = f.plan.holdings.filter(h => h.id !== id);
    rebind(f);
    rejected(f, "holding_coverage_incomplete");
  });
  it("should reject missing execution coverage", () => {
    const f = make();
    f.execution.receipts = f.execution.receipts.filter(r => r.holding !== id);
    rejected(f, "execution_coverage_incomplete");
  });
  it("should reject a manual-review disposition", () => {
    const f = make();
    f.plan.holdings.find(h => h.id === id)!.disposition = "manual_review";
    rebind(f);
    rejected(f, "manual_review_not_fulfilled");
  });
  it("should reject counts left behind by suppression or partial deletion", () => {
    const f = make();
    f.execution.receipts.find(r => r.holding === id)!.remainingUnaccounted = 1;
    rejected(f, "receipt_inventory_unaccounted");
  });
  it("should reject a plan with incomplete derivative/copy facets", () => {
    const f = make();
    f.plan.holdings.find(h => h.id === id)!.coveredFacets.pop();
    rebind(f);
    rejected(f, "holding_facets_incomplete");
  });
  it("should reject missing post-deletion/custody facet evidence", () => {
    const f = make();
    f.execution.receipts.find(r => r.holding === id)!.facets.pop();
    rejected(f, "receipt_facets_incomplete");
  });
  it("should reject invented retention without specific legal acceptance", () => {
    const f = syntheticLawfulHold(id);
    f.plan.holdings.find(h => h.id === id)!.hold = null;
    rebind(f);
    rejected(f, "lawful_hold_incomplete");
  });
  it("should reject an expired or unreviewed legal hold", () => {
    const f = syntheticLawfulHold(id);
    f.plan.holdings.find(h => h.id === id)!.hold!.reviewAt = f.execution.asOf;
    rebind(f);
    rejected(f, "lawful_hold_time_invalid");
  });
  it("should require the legal owner's accepted decision, not engineering approval", () => {
    const f = syntheticLawfulHold(id);
    f.evidence.find(e => e.kind === "legal_decision")!.acceptedByRole =
      "engineering_owner";
    rejected(f, "legal_acceptance_missing");
  });
  it("should reject missing restrictions or purpose evidence", () => {
    const f = syntheticLawfulHold(id);
    f.evidence = f.evidence.filter(e => e.kind !== "restrictions");
    rejected(f, "accepted_evidence_missing_or_wrong_kind");
  });
  it("should reject a successful status without execution evidence", () => {
    const f = make();
    f.evidence = f.evidence.filter(
      e => !(e.kind === "execution" && e.holding === id)
    );
    rejected(f, "accepted_evidence_missing_or_wrong_kind");
  });
  it("should reject absence asserted over known records", () => {
    const f = make();
    f.plan.holdings.find(h => h.id === id)!.disposition = "absent";
    rebind(f);
    rejected(f, "absence_or_exclusion_has_records");
  });
  it("should reject a duplicate holding that hides the count of an omitted one", () => {
    const f = make();
    f.plan.holdings.push(
      structuredClone(f.plan.holdings.find(h => h.id === id)!)
    );
    rebind(f);
    rejected(f, "holding_coverage_incomplete");
  });
  it("should reject invented deleted counts on a retained holding", () => {
    const f = syntheticLawfulHold(id);
    f.execution.receipts.find(r => r.holding === id)!.deleted = 1;
    rejected(f, "receipt_disposition_mismatch");
  });
});

describe("when a receipt crosses a request, parent, store, tenant, installation or lease boundary", () => {
  it.each(["customers/redact", "shop/redact"] as const)(
    "should accept exact scoped %s receipts",
    topic => {
      expect(validate(make(topic)).accepted).toBe(true);
    }
  );
  it.each(["organizationId", "storeId", "requestId"] as const)(
    "should reject a foreign receipt %s",
    field => {
      const f = make();
      f.execution.receipts[0].scope[field] += 1;
      rejected(f, "receipt_scope_mismatch");
    }
  );
  it("should reject a delayed callback against a new installation", () => {
    const f = make();
    f.execution.scope.installationDigest = syntheticDigest("new-installation");
    rejected(f, "execution_scope_mismatch");
  });
  it("should reject a receipt for another topic even if IDs collide", () => {
    const f = make();
    f.execution.receipts[0].scope.topic = "shop/redact";
    rejected(f, "receipt_scope_mismatch");
  });
  it.each([
    "leaseOwnedAtCommit",
    "parentCompareAndSet",
    "storeFenceOwned",
    "tenantLifecycleCompatible",
    "installationUnchanged",
    "exportsAndUploadsSettled",
    "otherTenantsAndStoresUnchanged",
  ] as const)("should require %s", field => {
    const f = make();
    f.execution.fences[field] = false;
    rejected(f, "execution_fence_unproven");
  });
  it.each(["manual_review", "blocked_dependency", "completed"] as const)(
    "should reject a parent parked or resolved as %s",
    status => {
      const f = make();
      f.plan.parentExpectedStatus = status;
      rebind(f);
      rejected(f, "parent_not_ready");
    }
  );
  it.each(["parentStatus", "childStatus", "expectedParentStatus"] as const)(
    "should reject a missing atomic final %s",
    key => {
      const f = make();
      f.execution.finalTransition[key] = "manual_review";
      rejected(f, "final_decision_mismatch");
    }
  );
  it("should reject a transition scoped to another parent", () => {
    const f = make();
    f.execution.finalTransition.scope.requestId++;
    rejected(f, "parent_scope_mismatch");
  });
  it("should keep a legal hold distinct even when the caller claims fulfilled erasure", () => {
    const f = syntheticLawfulHold("recovery_copies");
    f.execution.finalTransition.decision = "fulfilled_erasure";
    rejected(f, "final_decision_mismatch");
  });
  it.each(["pending", "manual_review", "failed"] as const)(
    "should reject %s execution",
    status => {
      const f = make();
      f.execution.receipts[0].status = status;
      rejected(f, "receipt_not_executed");
    }
  );
  it("should reject shop selector mode for a customer request", () => {
    const f = make();
    f.plan.selectorMode = "shop";
    rebind(f);
    rejected(f, "selector_mode_mismatch");
  });
});

describe("when the store owner is given direct access, including unresolved selectors", () => {
  it("should accept evidence-backed delivered access but never mark deletion complete", () => {
    expect(validate(make("customers/data_request"))).toMatchObject({
      accepted: true,
      decision: "fulfilled_access",
      fulfillmentComplete: true,
      deletionComplete: false,
    });
  });
  it("should require a delivered zero-record attestation even for no data", () => {
    expect(validate(make("customers/data_request", "absent")).accepted).toBe(
      true
    );
    const f = make("customers/data_request", "absent");
    f.execution.delivery = null;
    rejected(f, "delivery_missing");
  });
  it.each(["email_only", "customer_only"] as const)(
    "should accept %s only with accepted selector coverage",
    mode => {
      const f = make("customers/data_request");
      f.plan.selectorMode = mode;
      rebind(f);
      expect(validate(f).accepted).toBe(true);
      f.evidence = f.evidence.filter(e => e.kind !== "selector_coverage");
      rejected(f, "accepted_evidence_missing_or_wrong_kind");
    }
  );
  it.each(["available", "generated", "unconfirmed"] as const)(
    "should reject an artifact merely %s",
    status => {
      const f = make("customers/data_request");
      f.execution.delivery!.status = status;
      rejected(f, "delivery_unproven");
    }
  );
  it("should reject administrator acknowledgment without verified store-owner evidence", () => {
    const f = make("customers/data_request");
    f.evidence = f.evidence.filter(e => e.kind !== "store_owner");
    rejected(f, "accepted_evidence_missing_or_wrong_kind");
  });
  it("should reject a partial transfer and incorrect bytes", () => {
    const f = make("customers/data_request");
    f.execution.delivery!.bytesDelivered--;
    rejected(f, "delivery_unproven");
    f.execution.delivery!.bytesDelivered++;
    f.execution.delivery!.deliveredArtifactDigest =
      syntheticDigest("wrong-bytes");
    rejected(f, "delivery_unproven");
  });
  it("should reject a final transition preceding direct delivery", () => {
    const f = make("customers/data_request");
    f.execution.delivery!.deliveredAt = f.execution.asOf;
    rejected(f, "delivery_time_invalid");
  });
  it("should not treat erasure as an access response", () => {
    const f = make("customers/data_request", "delete");
    rejected(f, "access_disposition_invalid");
  });
  it("should not treat disclosure as redaction", () =>
    rejected(
      make("customers/redact", "disclose"),
      "redaction_disposition_invalid"
    ));
});

describe("when accepted evidence is replayed or reordered", () => {
  it("should not mutate its input, and should give the identical result on replay", () => {
    const f = make();
    const original = structuredClone(f);
    const first = validate(f);
    expect(validate(f)).toEqual(first);
    expect(f).toEqual(original);
  });
  it("should collapse identical at-least-once receipt replay without counting twice", () => {
    const f = make();
    const first = validate(f);
    f.execution.receipts.push(structuredClone(f.execution.receipts[0]));
    f.evidence.push(structuredClone(f.evidence[0]));
    expect(validate(f)).toEqual(first);
  });
  it("should normalize the order of plan entries, facets, receipts and accepted evidence", () => {
    const f = make();
    const first = validate(f);
    f.plan.holdings.reverse();
    f.plan.holdings.forEach(h => h.coveredFacets.reverse());
    f.execution.receipts.reverse();
    f.execution.receipts.forEach(r => r.facets.reverse());
    f.evidence.reverse();
    expect(validate(f)).toEqual(first);
  });
  it("should reject conflicting receipts instead of letting the last writer win", () => {
    const f = make();
    const conflict = structuredClone(f.execution.receipts[0]);
    conflict.deleted++;
    f.execution.receipts.push(conflict);
    rejected(f, "receipt_replay_conflict");
  });
  it("should reject a reused evidence digest with a different acceptance", () => {
    const f = make();
    const conflict = structuredClone(f.evidence[0]);
    conflict.acceptedByRole = "engineering_owner";
    f.evidence.push(conflict);
    rejected(f, "evidence_digest_conflict");
  });
  it("should reject plan tampering and receipt keys from another plan", () => {
    const f = make();
    f.plan.sourceRevision = "a".repeat(40);
    rejected(f, "plan_digest_mismatch");
    const g = make();
    g.execution.receipts[0].operationKey = syntheticDigest("different-plan");
    rejected(g, "receipt_operation_mismatch");
  });
  it("should bind even opaque proof references to the exact candidate revision", () => {
    const f = make();
    f.evidence[0].sourceRevision = "b".repeat(40);
    rejected(f, "evidence_revision_mismatch");
  });
  it("should reject wrong-tenant evidence even if all status flags are green", () => {
    const f = make();
    f.evidence[0].scope.organizationId++;
    rejected(f, "evidence_scope_mismatch");
  });
  it("should reject evidence from the future or from before request admission", () => {
    const f = make();
    f.evidence[0].acceptedAt = "2027-01-01T00:00:00.000Z";
    rejected(f, "evidence_time_invalid");
    f.evidence[0].acceptedAt = "2026-01-01T00:00:00.000Z";
    rejected(f, "evidence_time_invalid");
  });
  it("should reject a legal hold after expiry, and a review later than the retention end", () => {
    const f = syntheticLawfulHold("recovery_copies");
    const hold = f.plan.holdings.find(h => h.hold)!.hold!;
    hold.retainUntil = "2026-12-08T11:00:00.000Z";
    rebind(f);
    rejected(f, "lawful_hold_time_invalid");
    hold.retainUntil = "2026-12-09T11:00:00.000Z";
    rebind(f);
    rejected(f, "lawful_hold_time_invalid");
  });
  it("should fail closed on unknown, missing, identifying and malformed payloads without echoing them", () => {
    for (const raw of [
      null,
      {},
      { ...make().plan, email: "synthetic-sensitive@example.invalid" },
      { ...make().plan, version: 2 },
    ]) {
      const f = make();
      const result = validate({ ...f, plan: raw });
      expect(result.errors).toEqual(["plan_schema_invalid"]);
      expect(JSON.stringify(result)).not.toContain("synthetic-sensitive");
    }
    const f = make();
    f.execution.receipts[0].recordsFound = Number.MAX_SAFE_INTEGER + 1;
    rejected(f, "execution_schema_invalid");
  });
  it("should reject unknown holdings instead of allowing arbitrary labels", () => {
    const f = make();
    f.plan.holdings[0].id = "unknown_holding";
    rejected(f, "plan_schema_invalid");
  });
  it("should change the plan digest when the scope or a disposition changes", () => {
    const f = make();
    const digest = shopifyPrivacyPlanDigest(f.plan);
    f.plan.scope.storeId++;
    expect(shopifyPrivacyPlanDigest(f.plan)).not.toBe(digest);
    f.plan.scope.storeId--;
    f.plan.holdings[0].recordsFound++;
    expect(shopifyPrivacyPlanDigest(f.plan)).not.toBe(digest);
  });
  it("should reject accepted evidence bound to an older disposition plan", () => {
    const f = make();
    f.evidence[0].planDigest = syntheticDigest("old-plan");
    rejected(f, "evidence_plan_mismatch");
  });
  it("should reject disclosure of credentials or selector material", () => {
    const f = make("customers/data_request");
    f.plan.holdings.find(h => h.id === "encrypted_credentials")!.disposition =
      "disclose";
    rebind(f);
    rejected(f, "operational_holding_not_disclosable");
    const g = make("customers/data_request");
    g.plan.holdings.find(h => h.id === "privacy_selectors")!.disposition =
      "disclose";
    rebind(g);
    rejected(g, "selector_disposal_unproven");
  });
});

describe("when the local receipt CLI runs", () => {
  it("should exit zero only for accepted evidence, and print only a digest and a bounded result", () => {
    const lines: string[] = [];
    expect(
      runPrivacyReceiptCli(["synthetic.json"], {
        read: () => JSON.stringify(make()),
        print: line => lines.push(line),
      })
    ).toBe(0);
    expect(JSON.parse(lines[0])).toMatchObject({
      accepted: true,
      decision: "fulfilled_erasure",
    });
    expect(lines[0]).not.toContain("91001");
  });
  it("should exit nonzero for manual review", () => {
    const f = make();
    f.execution.receipts[0].status = "manual_review";
    expect(
      runPrivacyReceiptCli(["synthetic.json"], {
        read: () => JSON.stringify(f),
        print: () => undefined,
      })
    ).toBe(1);
  });
  it.each([{ args: [] }, { args: ["-h"] }, { args: ["one", "two"] }])(
    "should reject invalid argument shape $args",
    ({ args }) => {
      expect(
        runPrivacyReceiptCli(args, {
          read: () => {
            throw new Error("must not read");
          },
          print: () => undefined,
        })
      ).toBe(2);
    }
  );
  it.each([
    "invalid JSON",
    JSON.stringify({ ...make(), rawSelector: "private" }),
    "x".repeat(2 * 1024 * 1024 + 1),
  ])("should screen malformed, unknown-field and oversized packs", text => {
    const lines: string[] = [];
    expect(
      runPrivacyReceiptCli(["private/path.json"], {
        read: () => text,
        print: line => lines.push(line),
      })
    ).toBe(2);
    expect(lines[0]).not.toContain("private");
  });
  it("should never echo private filesystem errors", () => {
    const lines: string[] = [];
    expect(
      runPrivacyReceiptCli(["private/path.json"], {
        read: () => {
          throw new Error("SECRET URL");
        },
        print: line => lines.push(line),
      })
    ).toBe(2);
    expect(lines.join(" ")).not.toContain("SECRET");
  });
});
