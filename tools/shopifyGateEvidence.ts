import { z } from "zod";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const sha1 = z.string().regex(/^[a-f0-9]{40}$/);
const receiptRef = z.string().regex(/^PRV-[A-Z0-9-]{4,80}$/);
const instant = z.string().datetime({ offset: false });

export const SHOPIFY_RUNTIME_SCENARIOS = [
  "managed_install", "token_rotation_recovery", "session_identity",
  "current_staff_authorization", "staff_read_revocation_window",
  "staff_write_live_check", "staff_throttle_and_denial", "multi_instance_sessions",
  "store_a_exact_journey", "store_b_isolation", "duplicate_retry", "errors_recovery",
  "privacy_hmac", "privacy_completion", "privacy_owner_delivery",
  "privacy_partial_failure_restart", "uninstall_revocation", "reinstall_fences",
  "retention_runtime", "public_routes", "final_media",
] as const;

const candidateSchema = z.object({
  sourceSha: sha1,
  sourceTree: sha1,
  buildDigest: sha256,
  configurationDigest: sha256,
  noticeDigest: sha256,
  termsDigest: sha256,
  dpaDigest: sha256,
  app: z.literal("ReconcileAI Dev Store"),
  embedded: z.literal(true),
  scopes: z.tuple([z.literal("read_orders")]),
  caseActions: z.literal("view_only"),
  billing: z.literal(false),
  fundsMovement: z.literal(false),
}).strict();

const observationSchema = z.object({
  scenario: z.enum(SHOPIFY_RUNTIME_SCENARIOS),
  status: z.enum(["NOT_RUN", "PASS", "FAIL", "BLOCKED"]),
  evidenceKind: z.enum(["SYNTHETIC", "AUTHORIZED_RUNTIME"]),
  observedAt: instant,
  operatorReceipt: receiptRef,
  approvalReceipt: receiptRef,
  artifactDigest: sha256,
}).strict();

export const runtimeEvidenceSchema = z.object({
  schema: z.literal("reconcileai.shopify.runtime-gates/v1"),
  candidate: candidateSchema,
  deployedSourceSha: sha1,
  deployedSourceTree: sha1,
  activeBuildDigest: sha256,
  activeConfigurationDigest: sha256,
  activeNoticeDigest: sha256,
  activeTermsDigest: sha256,
  activeDpaDigest: sha256,
  twoStoreIsolationReceipt: receiptRef,
  readRevocationWindowAcceptedSeconds: z.literal(60),
  observations: z.array(observationSchema).max(SHOPIFY_RUNTIME_SCENARIOS.length),
}).strict();

export const recoveryEvidenceSchema = z.object({
  schema: z.literal("reconcileai.portable-recovery/v1"),
  evidenceKind: z.enum(["SYNTHETIC", "AUTHORIZED_PRIVATE_OPERATOR"]),
  sourceIdentityReceipt: receiptRef,
  executionApprovalReceipt: receiptRef,
  operatorReceipt: receiptRef,
  scope: z.enum(["FULL_PROJECT", "LIVE_TABLES_WITH_EXPLICIT_ARCHIVE_EXCLUSION"]),
  archiveExclusionAcceptanceReceipt: receiptRef.optional(),
  consistency: z.enum(["VERIFIED_WRITER_FREEZE", "INDEPENDENTLY_VALIDATED_SNAPSHOT"]),
  consistencyEvidenceReceipt: receiptRef,
  freezeRequired: z.boolean(),
  freezeVerified: z.boolean(),
  snapshotValidated: z.boolean(),
  exportExitCode: z.literal(0),
  exportCompletedAt: instant,
  portableCopyDigest: sha256,
  portableCopyEncrypted: z.literal(true),
  portableCopyExpiresAt: instant,
  privateCustodyReceipt: receiptRef,
  isolatedTargetIdentityReceipt: receiptRef,
  noProductionRouteReceipt: receiptRef,
  restoreCompletedAt: instant,
  restoreExitCode: z.literal(0),
  schemaVerified: z.literal(true),
  countsVerified: z.literal(true),
  tenantBoundariesVerified: z.literal(true),
  invariantsVerified: z.literal(true),
  disposalOrApprovedRetentionReceipt: receiptRef,
  ownerBackupAcceptanceReceipt: receiptRef,
  ownerRestoreAcceptanceReceipt: receiptRef,
}).strict();

export type ShopifyGateCandidate = z.infer<typeof candidateSchema>;
export type RuntimeEvidence = z.infer<typeof runtimeEvidenceSchema>;
export type RecoveryEvidence = z.infer<typeof recoveryEvidenceSchema>;

export interface GateEvidenceResult {
  status: "INVALID" | "HELD" | "EVIDENCE_READY_FOR_PRIVATE_VERIFICATION";
  errors: string[];
  submissionAuthorized: false;
  productionActionAuthorized: false;
}

function result(errors: string[], invalid = false): GateEvidenceResult {
  return {
    status: invalid ? "INVALID" : errors.length ? "HELD" : "EVIDENCE_READY_FOR_PRIVATE_VERIFICATION",
    errors,
    submissionAuthorized: false,
    productionActionAuthorized: false,
  };
}

/** Structural consistency only. Opaque receipts require separate trusted private verification. */
export function checkRuntimeEvidence(raw: unknown, expected: ShopifyGateCandidate, now: Date): GateEvidenceResult {
  const parsed = runtimeEvidenceSchema.safeParse(raw);
  const candidate = candidateSchema.safeParse(expected);
  if (!parsed.success || !candidate.success || !Number.isFinite(now.getTime())) return result(["INVALID_RUNTIME_INPUT"], true);
  const evidence = parsed.data;
  const errors: string[] = [];
  if (JSON.stringify(evidence.candidate) !== JSON.stringify(candidate.data)) errors.push("CANDIDATE_MISMATCH");
  if (evidence.deployedSourceSha !== expected.sourceSha || evidence.deployedSourceTree !== expected.sourceTree) errors.push("DEPLOYED_SOURCE_MISMATCH");
  if (evidence.activeBuildDigest !== expected.buildDigest) errors.push("BUILD_MISMATCH");
  if (evidence.activeConfigurationDigest !== expected.configurationDigest) errors.push("CONFIGURATION_MISMATCH");
  if (evidence.activeNoticeDigest !== expected.noticeDigest || evidence.activeTermsDigest !== expected.termsDigest || evidence.activeDpaDigest !== expected.dpaDigest) errors.push("PUBLISHED_DOCUMENT_MISMATCH");
  const seen = new Set<string>();
  for (const observation of evidence.observations) {
    if (seen.has(observation.scenario)) errors.push("DUPLICATE_SCENARIO");
    seen.add(observation.scenario);
    if (observation.status !== "PASS") errors.push(`SCENARIO_${observation.status}:${observation.scenario}`);
    if (observation.evidenceKind !== "AUTHORIZED_RUNTIME") errors.push(`SYNTHETIC_NOT_RUNTIME:${observation.scenario}`);
    const age = now.getTime() - Date.parse(observation.observedAt);
    if (age < 0 || age > 24 * 60 * 60_000) errors.push(`OBSERVATION_NOT_CURRENT:${observation.scenario}`);
  }
  if (seen.size !== SHOPIFY_RUNTIME_SCENARIOS.length) errors.push("INCOMPLETE_SCENARIOS");
  return result(errors);
}

/** No database or object content is accepted by this screened evidence contract. */
export function checkRecoveryEvidence(raw: unknown, now: Date): GateEvidenceResult {
  const parsed = recoveryEvidenceSchema.safeParse(raw);
  if (!parsed.success || !Number.isFinite(now.getTime())) return result(["INVALID_RECOVERY_INPUT"], true);
  const evidence = parsed.data;
  const errors: string[] = [];
  if (evidence.evidenceKind !== "AUTHORIZED_PRIVATE_OPERATOR") errors.push("SYNTHETIC_NOT_PRODUCTION_RECOVERY");
  if (evidence.scope === "LIVE_TABLES_WITH_EXPLICIT_ARCHIVE_EXCLUSION" && !evidence.archiveExclusionAcceptanceReceipt) errors.push("ARCHIVE_SCOPE_NOT_ACCEPTED");
  if (evidence.consistency === "VERIFIED_WRITER_FREEZE") {
    if (!evidence.freezeRequired || !evidence.freezeVerified || evidence.snapshotValidated) errors.push("WRITER_FREEZE_NOT_VERIFIED");
  } else if (evidence.freezeRequired || evidence.freezeVerified || !evidence.snapshotValidated) errors.push("SNAPSHOT_NOT_INDEPENDENTLY_VALIDATED");
  const exported = Date.parse(evidence.exportCompletedAt);
  const restored = Date.parse(evidence.restoreCompletedAt);
  const expires = Date.parse(evidence.portableCopyExpiresAt);
  if (exported > now.getTime() || restored > now.getTime() || restored < exported) errors.push("RECOVERY_TIME_ORDER_INVALID");
  if (expires <= now.getTime() || expires <= restored) errors.push("PORTABLE_COPY_EXPIRED");
  if (evidence.sourceIdentityReceipt === evidence.isolatedTargetIdentityReceipt) errors.push("TARGET_NOT_DISTINCT");
  if (evidence.ownerBackupAcceptanceReceipt === evidence.ownerRestoreAcceptanceReceipt) errors.push("SEPARATE_ACCEPTANCE_REQUIRED");
  return result(errors);
}
