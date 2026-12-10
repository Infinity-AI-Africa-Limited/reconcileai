import { describe, expect, it } from "vitest";
import { checkRecoveryEvidence, checkRuntimeEvidence, SHOPIFY_RUNTIME_SCENARIOS, type RecoveryEvidence, type RuntimeEvidence, type ShopifyGateCandidate } from "./shopifyGateEvidence";

const now = new Date("2026-12-10T21:00:00.000Z");
const digest = "a".repeat(64);
const candidate: ShopifyGateCandidate = {
  sourceSha: "a".repeat(40), sourceTree: "b".repeat(40), buildDigest: digest,
  configurationDigest: digest, noticeDigest: digest, termsDigest: digest, dpaDigest: digest,
  app: "ReconcileAI Dev Store", embedded: true, scopes: ["read_orders"],
  caseActions: "view_only", billing: false, fundsMovement: false,
};
function runtime(): RuntimeEvidence {
  return {
    schema: "reconcileai.shopify.runtime-gates/v1", candidate: structuredClone(candidate),
    deployedSourceSha: candidate.sourceSha, deployedSourceTree: candidate.sourceTree,
    activeBuildDigest: digest, activeConfigurationDigest: digest, activeNoticeDigest: digest,
    activeTermsDigest: digest, activeDpaDigest: digest, twoStoreIsolationReceipt: "PRV-ISOLATION-001",
    readRevocationWindowAcceptedSeconds: 60,
    observations: SHOPIFY_RUNTIME_SCENARIOS.map((scenario) => ({
      scenario, status: "PASS", evidenceKind: "AUTHORIZED_RUNTIME", observedAt: now.toISOString(),
      operatorReceipt: "PRV-OPERATOR-001", approvalReceipt: "PRV-APPROVAL-001", artifactDigest: digest,
    })),
  };
}
function recovery(): RecoveryEvidence {
  return {
    schema: "reconcileai.portable-recovery/v1", evidenceKind: "AUTHORIZED_PRIVATE_OPERATOR",
    sourceIdentityReceipt: "PRV-SOURCE-001", executionApprovalReceipt: "PRV-APPROVAL-001", operatorReceipt: "PRV-OPERATOR-001",
    scope: "FULL_PROJECT", consistency: "VERIFIED_WRITER_FREEZE", consistencyEvidenceReceipt: "PRV-DRAIN-001",
    freezeRequired: true, freezeVerified: true, snapshotValidated: false, exportExitCode: 0,
    exportCompletedAt: "2026-12-10T18:00:00.000Z", portableCopyDigest: digest, portableCopyEncrypted: true,
    portableCopyExpiresAt: "2027-01-10T18:00:00.000Z", privateCustodyReceipt: "PRV-CUSTODY-001",
    isolatedTargetIdentityReceipt: "PRV-TARGET-001", noProductionRouteReceipt: "PRV-ISOLATION-001",
    restoreCompletedAt: "2026-12-10T19:00:00.000Z", restoreExitCode: 0, schemaVerified: true,
    countsVerified: true, tenantBoundariesVerified: true, invariantsVerified: true,
    disposalOrApprovedRetentionReceipt: "PRV-DISPOSAL-001", ownerBackupAcceptanceReceipt: "PRV-BACKUP-001",
    ownerRestoreAcceptanceReceipt: "PRV-RESTORE-001",
  };
}

describe("when screening final-candidate Shopify runtime evidence", () => {
  it("should accept only complete consistent evidence for further private verification without authorizing submission", () => {
    expect(checkRuntimeEvidence(runtime(), candidate, now)).toEqual({ status: "EVIDENCE_READY_FOR_PRIVATE_VERIFICATION", errors: [], submissionAuthorized: false, productionActionAuthorized: false });
  });
  it.each(["deployedSourceSha", "deployedSourceTree", "activeBuildDigest", "activeConfigurationDigest", "activeNoticeDigest", "activeTermsDigest", "activeDpaDigest"] as const)("should refuse a mismatched %s", (field) => {
    const r = runtime(); r[field] = "c".repeat(field.includes("Sha") || field.includes("Tree") ? 40 : 64);
    expect(checkRuntimeEvidence(r, candidate, now).status).toBe("HELD");
  });
  it("should refuse old candidate receipts even when their deployment matches", () => {
    const r = runtime(); r.candidate.sourceSha = "d".repeat(40);
    expect(checkRuntimeEvidence(r, candidate, now).errors).toContain("CANDIDATE_MISMATCH");
  });
  it("should refuse a synthetic passing observation", () => {
    const r = runtime(); r.observations[0].evidenceKind = "SYNTHETIC";
    expect(checkRuntimeEvidence(r, candidate, now).status).toBe("HELD");
  });
  it.each(["NOT_RUN", "FAIL", "BLOCKED"] as const)("should keep a %s scenario held", (status) => {
    const r = runtime(); r.observations[0].status = status;
    expect(checkRuntimeEvidence(r, candidate, now).status).toBe("HELD");
  });
  it("should refuse duplicate or missing scenarios", () => {
    const r = runtime(); r.observations[1] = r.observations[0];
    expect(checkRuntimeEvidence(r, candidate, now).errors).toEqual(expect.arrayContaining(["DUPLICATE_SCENARIO", "INCOMPLETE_SCENARIOS"]));
  });
  it.each(["2026-12-09T20:00:00.000Z", "2026-12-10T21:00:01.000Z"])("should refuse a stale or future observation at %s", (date) => {
    const r = runtime(); r.observations[0].observedAt = date;
    expect(checkRuntimeEvidence(r, candidate, now).status).toBe("HELD");
  });
  it("should reject credentials, private URLs, extra scopes and unexpected fields without echoing inputs", () => {
    const r = { ...runtime(), databaseUrl: "SYNTHETIC_RESTRICTED_VALUE" };
    expect(checkRuntimeEvidence(r, candidate, now)).toEqual({ status: "INVALID", errors: ["INVALID_RUNTIME_INPUT"], submissionAuthorized: false, productionActionAuthorized: false });
    expect(checkRuntimeEvidence({ ...runtime(), candidate: { ...candidate, scopes: ["read_orders", "write_orders"] } }, candidate, now).status).toBe("INVALID");
    const unsafe = runtime(); unsafe.observations[0].operatorReceipt = "https://private.invalid/SYNTHETIC";
    expect(checkRuntimeEvidence(unsafe, candidate, now).status).toBe("INVALID");
  });
});

describe("when screening portable backup and isolated restore evidence", () => {
  it("should require distinct accepted backup and restore evidence without authorizing production", () => {
    expect(checkRecoveryEvidence(recovery(), now)).toEqual({ status: "EVIDENCE_READY_FOR_PRIVATE_VERIFICATION", errors: [], submissionAuthorized: false, productionActionAuthorized: false });
  });
  it("should refuse a synthetic recovery receipt as production proof", () => {
    const r = recovery(); r.evidenceKind = "SYNTHETIC";
    expect(checkRecoveryEvidence(r, now).errors).toContain("SYNTHETIC_NOT_PRODUCTION_RECOVERY");
  });
  it("should require explicit acceptance for archive exclusions", () => {
    const r = recovery(); r.scope = "LIVE_TABLES_WITH_EXPLICIT_ARCHIVE_EXCLUSION";
    expect(checkRecoveryEvidence(r, now).errors).toContain("ARCHIVE_SCOPE_NOT_ACCEPTED");
    r.archiveExclusionAcceptanceReceipt = "PRV-SCOPE-001";
    expect(checkRecoveryEvidence(r, now).status).toBe("EVIDENCE_READY_FOR_PRIVATE_VERIFICATION");
  });
  it("should refuse an unverified writer freeze", () => {
    const r = recovery(); r.freezeVerified = false;
    expect(checkRecoveryEvidence(r, now).errors).toContain("WRITER_FREEZE_NOT_VERIFIED");
  });
  it("should mark freeze not applicable only after independent snapshot validation", () => {
    const r = recovery(); r.consistency = "INDEPENDENTLY_VALIDATED_SNAPSHOT"; r.freezeRequired = false; r.freezeVerified = false;
    expect(checkRecoveryEvidence(r, now).errors).toContain("SNAPSHOT_NOT_INDEPENDENTLY_VALIDATED");
    r.snapshotValidated = true;
    expect(checkRecoveryEvidence(r, now).status).toBe("EVIDENCE_READY_FOR_PRIVATE_VERIFICATION");
  });
  it.each(["portableCopyEncrypted", "schemaVerified", "countsVerified", "tenantBoundariesVerified", "invariantsVerified"] as const)("should reject false %s", (field) => {
    expect(checkRecoveryEvidence({ ...recovery(), [field]: false }, now).status).toBe("INVALID");
  });
  it("should reject an expired copy or a restore preceding its export", () => {
    const r = recovery(); r.portableCopyExpiresAt = now.toISOString(); r.restoreCompletedAt = "2026-12-10T17:00:00.000Z";
    expect(checkRecoveryEvidence(r, now).errors).toEqual(expect.arrayContaining(["RECOVERY_TIME_ORDER_INVALID", "PORTABLE_COPY_EXPIRED"]));
  });
  it("should reject reuse of source identity or one combined acceptance receipt", () => {
    const r = recovery(); r.isolatedTargetIdentityReceipt = r.sourceIdentityReceipt; r.ownerRestoreAcceptanceReceipt = r.ownerBackupAcceptanceReceipt;
    expect(checkRecoveryEvidence(r, now).errors).toEqual(expect.arrayContaining(["TARGET_NOT_DISTINCT", "SEPARATE_ACCEPTANCE_REQUIRED"]));
  });
  it("should reject a quotation instead of actual recovery evidence", () => {
    expect(checkRecoveryEvidence({ quoteReceived: true, providerBackupExists: true }, now).status).toBe("INVALID");
  });
});
