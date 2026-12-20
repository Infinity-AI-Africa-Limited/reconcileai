import { describe, expect, it } from "vitest";
import {
  checkRecoveryEvidence, checkRuntimeEvidence, OBSERVATION_RECEIPT_FIELDS, RECOVERY_EVIDENCE_MAX_AGE_DAYS,
  RECOVERY_RECEIPT_FIELDS, RUNTIME_RECEIPT_FIELDS, SHOPIFY_RUNTIME_SCENARIOS,
  type RecoveryEvidence, type RuntimeEvidence, type ShopifyGateCandidate,
} from "./shopifyGateEvidence";

const now = new Date("2026-12-10T21:00:00.000Z");
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const at = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();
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
    readRevocationWindowAcceptedSeconds: 60, readRevocationWindowAcceptanceReceipt: "PRV-REVOCATION-WINDOW-001",
    // One operator and one approval for the whole rehearsal: sharing across observations is allowed.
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
/** A drill recorded `ageMs` before the check: export, restore an hour later, copy kept a year. */
function drillAged(ageMs: number): RecoveryEvidence {
  return { ...recovery(), exportCompletedAt: at(-ageMs), restoreCompletedAt: at(-ageMs + HOUR_MS), portableCopyExpiresAt: at(365 * DAY_MS) };
}
function snapshotRecovery(): RecoveryEvidence {
  return { ...recovery(), consistency: "INDEPENDENTLY_VALIDATED_SNAPSHOT", freezeRequired: false, freezeVerified: false, snapshotValidated: true };
}
const ready = { status: "EVIDENCE_READY_FOR_PRIVATE_VERIFICATION", errors: [], checkedAt: now.toISOString(), submissionAuthorized: false, productionActionAuthorized: false };

describe("when screening final-candidate Shopify runtime evidence", () => {
  it("should accept only complete consistent evidence for further private verification without authorizing submission", () => {
    expect(checkRuntimeEvidence(runtime(), candidate, now)).toEqual(ready);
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
  it.each(["2026-12-09T20:00:00.000Z", "2026-12-09T20:59:59.999Z", "2026-12-10T21:00:01.000Z"])("should refuse a stale or future observation at %s", (date) => {
    const r = runtime(); r.observations[0].observedAt = date;
    expect(checkRuntimeEvidence(r, candidate, now).errors).toEqual(["OBSERVATION_NOT_CURRENT:managed_install"]);
  });
  it("should accept an observation exactly 24 hours old", () => {
    const r = runtime(); r.observations[0].observedAt = at(-DAY_MS);
    expect(checkRuntimeEvidence(r, candidate, now)).toEqual(ready);
  });
  it("should reject credentials, private URLs, extra scopes and unexpected fields without echoing inputs", () => {
    const r = { ...runtime(), databaseUrl: "SYNTHETIC_RESTRICTED_VALUE" };
    expect(checkRuntimeEvidence(r, candidate, now)).toEqual({ status: "INVALID", errors: ["INVALID_RUNTIME_INPUT"], checkedAt: now.toISOString(), submissionAuthorized: false, productionActionAuthorized: false });
    expect(checkRuntimeEvidence({ ...runtime(), candidate: { ...candidate, scopes: ["read_orders", "write_orders"] } }, candidate, now).status).toBe("INVALID");
    const unsafe = runtime(); unsafe.observations[0].operatorReceipt = "https://private.invalid/SYNTHETIC";
    expect(checkRuntimeEvidence(unsafe, candidate, now).status).toBe("INVALID");
  });
  it("should reject an unexpected field in the recorded candidate, the expected candidate or an observation", () => {
    const inRecorded = { ...runtime(), candidate: { ...candidate, note: "SYNTHETIC" } };
    expect(checkRuntimeEvidence(inRecorded, candidate, now).errors).toEqual(["INVALID_RUNTIME_INPUT"]);
    const inExpected = { ...candidate, note: "SYNTHETIC" } as ShopifyGateCandidate;
    expect(checkRuntimeEvidence(runtime(), inExpected, now).errors).toEqual(["INVALID_RUNTIME_INPUT"]);
    const inObservation = runtime();
    inObservation.observations[0] = { ...inObservation.observations[0], note: "SYNTHETIC" } as RuntimeEvidence["observations"][number];
    expect(checkRuntimeEvidence(inObservation, candidate, now).errors).toEqual(["INVALID_RUNTIME_INPUT"]);
  });
  it("should require a receipt for the owner's acceptance of the read-revocation window", () => {
    const r: Partial<RuntimeEvidence> = runtime(); delete r.readRevocationWindowAcceptanceReceipt;
    expect(checkRuntimeEvidence(r, candidate, now).status).toBe("INVALID");
  });
  it("should refuse one receipt as both the operator and the approval of an observation", () => {
    const r = runtime(); r.observations[3].approvalReceipt = r.observations[3].operatorReceipt;
    expect(checkRuntimeEvidence(r, candidate, now).errors).toEqual(["RECEIPT_REUSED:current_staff_authorization:operatorReceipt=approvalReceipt"]);
  });
  it("should refuse one receipt for both the store isolation and the window acceptance", () => {
    const r = runtime(); r.readRevocationWindowAcceptanceReceipt = r.twoStoreIsolationReceipt;
    expect(checkRuntimeEvidence(r, candidate, now).errors).toEqual(["RECEIPT_REUSED:twoStoreIsolationReceipt=readRevocationWindowAcceptanceReceipt"]);
  });
  it("should read every receipt field from the schemas", () => {
    expect(RUNTIME_RECEIPT_FIELDS).toEqual(["twoStoreIsolationReceipt", "readRevocationWindowAcceptanceReceipt"]);
    expect(OBSERVATION_RECEIPT_FIELDS).toEqual(["operatorReceipt", "approvalReceipt"]);
  });
});

describe("when the time to judge against is unreadable", () => {
  it.each([new Date("not-a-date"), "2026-12-10T21:00:00.000Z" as unknown as Date])("should refuse runtime evidence rather than pass every time check (%s)", (when) => {
    expect(checkRuntimeEvidence(runtime(), candidate, when)).toEqual({ status: "INVALID", errors: ["INVALID_RUNTIME_INPUT"], checkedAt: null, submissionAuthorized: false, productionActionAuthorized: false });
  });
  it.each([new Date("not-a-date"), "2026-12-10T21:00:00.000Z" as unknown as Date])("should refuse recovery evidence rather than pass every time check (%s)", (when) => {
    // A year-old drill and a restore dated 2030: either would pass if comparisons with NaN were allowed through.
    expect(checkRecoveryEvidence(drillAged(365 * DAY_MS), when).status).toBe("INVALID");
    expect(checkRecoveryEvidence({ ...recovery(), restoreCompletedAt: "2030-01-01T00:00:00.000Z", portableCopyExpiresAt: "2031-01-01T00:00:00.000Z" }, when))
      .toEqual({ status: "INVALID", errors: ["INVALID_RECOVERY_INPUT"], checkedAt: null, submissionAuthorized: false, productionActionAuthorized: false });
  });
});

describe("when screening portable backup and isolated restore evidence", () => {
  it("should require distinct accepted backup and restore evidence without authorizing production", () => {
    expect(checkRecoveryEvidence(recovery(), now)).toEqual(ready);
  });
  it("should name the time it judged against even when it refuses the record", () => {
    expect(checkRecoveryEvidence({ quoteReceived: true }, now).checkedAt).toBe(now.toISOString());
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
    const r = snapshotRecovery(); r.snapshotValidated = false;
    expect(checkRecoveryEvidence(r, now).errors).toContain("SNAPSHOT_NOT_INDEPENDENTLY_VALIDATED");
    r.snapshotValidated = true;
    expect(checkRecoveryEvidence(r, now).status).toBe("EVIDENCE_READY_FOR_PRIVATE_VERIFICATION");
  });
  it.each([
    ["a freeze record that says no freeze was required", { freezeRequired: false }],
    ["a freeze record that also claims a validated snapshot", { snapshotValidated: true }],
  ] as const)("should refuse %s", (_, flags) => {
    expect(checkRecoveryEvidence({ ...recovery(), ...flags }, now).errors).toEqual(["WRITER_FREEZE_NOT_VERIFIED"]);
  });
  it.each([
    ["a snapshot record that says a freeze was required", { freezeRequired: true }],
    ["a snapshot record that claims a verified freeze", { freezeVerified: true }],
  ] as const)("should refuse %s", (_, flags) => {
    expect(checkRecoveryEvidence({ ...snapshotRecovery(), ...flags }, now).errors).toEqual(["SNAPSHOT_NOT_INDEPENDENTLY_VALIDATED"]);
  });
  it.each(["portableCopyEncrypted", "schemaVerified", "countsVerified", "tenantBoundariesVerified", "invariantsVerified"] as const)("should reject false %s", (field) => {
    expect(checkRecoveryEvidence({ ...recovery(), [field]: false }, now).status).toBe("INVALID");
  });
  it("should reject an unexpected field in the record", () => {
    expect(checkRecoveryEvidence({ ...recovery(), rowSample: "SYNTHETIC" }, now).errors).toEqual(["INVALID_RECOVERY_INPUT"]);
  });
  it("should reject an expired copy or a restore preceding its export", () => {
    const r = recovery(); r.portableCopyExpiresAt = now.toISOString(); r.restoreCompletedAt = "2026-12-10T17:00:00.000Z";
    expect(checkRecoveryEvidence(r, now).errors).toEqual(expect.arrayContaining(["RECOVERY_TIME_ORDER_INVALID", "PORTABLE_COPY_EXPIRED"]));
  });
  it("should refuse a restore that has not happened yet", () => {
    const r = recovery(); r.restoreCompletedAt = at(1000);
    expect(checkRecoveryEvidence(r, now).errors).toEqual(["RECOVERY_TIME_ORDER_INVALID"]);
  });
  it("should reject a quotation instead of actual recovery evidence", () => {
    expect(checkRecoveryEvidence({ quoteReceived: true, providerBackupExists: true }, now).status).toBe("INVALID");
  });
});

describe("when a backup-and-restore drill is older than the owner's limit", () => {
  it("should hold the limit at 30 days", () => {
    expect(RECOVERY_EVIDENCE_MAX_AGE_DAYS).toBe(30);
  });
  it("should accept a drill whose export finished exactly 30 days ago", () => {
    expect(checkRecoveryEvidence(drillAged(30 * DAY_MS), now)).toEqual(ready);
  });
  it("should refuse a drill whose export finished one millisecond earlier", () => {
    expect(checkRecoveryEvidence(drillAged(30 * DAY_MS + 1), now).errors).toEqual(["RECOVERY_EVIDENCE_STALE"]);
  });
  it("should refuse an old drill even when its copy is declared to last for years", () => {
    const r: RecoveryEvidence = { ...recovery(), exportCompletedAt: "2026-01-10T18:00:00.000Z", restoreCompletedAt: "2026-01-10T19:00:00.000Z", portableCopyExpiresAt: "2036-01-10T18:00:00.000Z" };
    expect(checkRecoveryEvidence(r, now).errors).toEqual(["RECOVERY_EVIDENCE_STALE"]);
  });
});

describe("when one receipt fills two fields of a recovery record", () => {
  const allReceipts = (): Record<string, unknown> => ({ ...recovery(), scope: "LIVE_TABLES_WITH_EXPLICIT_ARCHIVE_EXCLUSION", archiveExclusionAcceptanceReceipt: "PRV-SCOPE-001" });
  const pairs = RECOVERY_RECEIPT_FIELDS.flatMap((first, i) => RECOVERY_RECEIPT_FIELDS.slice(i + 1).map((second) => [first, second] as const));
  it("should read every receipt field from the schema", () => {
    expect(RECOVERY_RECEIPT_FIELDS).toEqual([
      "sourceIdentityReceipt", "executionApprovalReceipt", "operatorReceipt", "archiveExclusionAcceptanceReceipt",
      "consistencyEvidenceReceipt", "privateCustodyReceipt", "isolatedTargetIdentityReceipt", "noProductionRouteReceipt",
      "disposalOrApprovedRetentionReceipt", "ownerBackupAcceptanceReceipt", "ownerRestoreAcceptanceReceipt",
    ]);
    expect(checkRecoveryEvidence(allReceipts(), now)).toEqual(ready);
  });
  it.each(pairs)("should refuse %s reused as %s", (first, second) => {
    const r = allReceipts(); r[second] = r[first];
    expect(checkRecoveryEvidence(r, now)).toMatchObject({ status: "HELD", errors: [`RECEIPT_REUSED:${first}=${second}`] });
  });
  it("should name the reuses that separate duties most plainly", () => {
    const r = recovery(); r.isolatedTargetIdentityReceipt = r.sourceIdentityReceipt; r.ownerRestoreAcceptanceReceipt = r.ownerBackupAcceptanceReceipt; r.operatorReceipt = r.executionApprovalReceipt;
    expect(checkRecoveryEvidence(r, now).errors).toEqual([
      "RECEIPT_REUSED:executionApprovalReceipt=operatorReceipt",
      "RECEIPT_REUSED:sourceIdentityReceipt=isolatedTargetIdentityReceipt",
      "RECEIPT_REUSED:ownerBackupAcceptanceReceipt=ownerRestoreAcceptanceReceipt",
    ]);
  });
});
