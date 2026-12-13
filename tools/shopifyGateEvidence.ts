import { z } from "zod";

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const sha1 = z.string().regex(/^[a-f0-9]{40}$/);
const receiptRef = z.string().regex(/^PRV-[A-Z0-9-]{4,80}$/);
const instant = z.string().datetime({ offset: false });

const HOUR_MS = 60 * 60_000;
/** Runtime observations older than this are not current. Our own proposed rule, not a Shopify requirement. */
export const RUNTIME_OBSERVATION_MAX_AGE_MS = 24 * HOUR_MS;
/**
 * Owner decision (13 December 2026): a backup-and-restore drill counts for
 * Release 1 only if its export finished within the last 30 days. It is counted
 * from the export, the drill's earlier half, so the restore falls inside it too.
 */
export const RECOVERY_EVIDENCE_MAX_AGE_DAYS = 30;
const RECOVERY_EVIDENCE_MAX_AGE_MS = RECOVERY_EVIDENCE_MAX_AGE_DAYS * 24 * HOUR_MS;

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
  // The app's name in test mode (owner decision, 13 December 2026). The
  // production name is a later owner decision, and a deliberate change here.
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
  // The read-reuse window the owner must accept, and the receipt of that acceptance.
  readRevocationWindowAcceptedSeconds: z.literal(60),
  readRevocationWindowAcceptanceReceipt: receiptRef,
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

/** A record's receipt fields, read from its schema so that a new receipt field is covered without a list to update. */
function receiptFields(shape: Record<string, z.ZodType>): readonly string[] {
  return Object.keys(shape).filter((key) => {
    const field = shape[key];
    return field === receiptRef || (field instanceof z.ZodOptional && field.unwrap() === receiptRef);
  });
}
export const RUNTIME_RECEIPT_FIELDS = receiptFields(runtimeEvidenceSchema.shape);
export const OBSERVATION_RECEIPT_FIELDS = receiptFields(observationSchema.shape);
export const RECOVERY_RECEIPT_FIELDS = receiptFields(recoveryEvidenceSchema.shape);

/**
 * Every receipt in one record must name a different item. One reference in two
 * fields (an approver who is also the operator, one acceptance standing for
 * two) is the only sign of missing separation that a structural check can see.
 */
function reusedReceipts(record: object, fields: readonly string[], where: string): string[] {
  const values = record as Record<string, unknown>;
  const firstField = new Map<string, string>();
  const errors: string[] = [];
  for (const field of fields) {
    const value = values[field];
    if (typeof value !== "string") continue; // An optional receipt left out.
    const earlier = firstField.get(value);
    if (earlier) errors.push(`RECEIPT_REUSED:${where}${earlier}=${field}`);
    else firstField.set(value, field);
  }
  return errors;
}

export interface GateEvidenceResult {
  status: "INVALID" | "HELD" | "EVIDENCE_READY_FOR_PRIVATE_VERIFICATION";
  errors: string[];
  /** The UTC time the evidence was judged against, or null when that time was unreadable. */
  checkedAt: string | null;
  submissionAuthorized: false;
  productionActionAuthorized: false;
}

function readableTime(now: Date): number | null {
  if (!(now instanceof Date)) return null;
  const time = now.getTime();
  return Number.isFinite(time) ? time : null;
}

function result(errors: string[], time: number | null, invalid = false): GateEvidenceResult {
  return {
    status: invalid ? "INVALID" : errors.length ? "HELD" : "EVIDENCE_READY_FOR_PRIVATE_VERIFICATION",
    errors,
    checkedAt: time === null ? null : new Date(time).toISOString(),
    submissionAuthorized: false,
    productionActionAuthorized: false,
  };
}

/** Structural consistency only. Opaque receipts require separate trusted private verification. */
export function checkRuntimeEvidence(raw: unknown, expected: ShopifyGateCandidate, now: Date): GateEvidenceResult {
  const time = readableTime(now);
  const parsed = runtimeEvidenceSchema.safeParse(raw);
  const candidate = candidateSchema.safeParse(expected);
  if (!parsed.success || !candidate.success || time === null) return result(["INVALID_RUNTIME_INPUT"], time, true);
  const evidence = parsed.data;
  const bound = candidate.data;
  const errors: string[] = [];
  if (JSON.stringify(evidence.candidate) !== JSON.stringify(bound)) errors.push("CANDIDATE_MISMATCH");
  if (evidence.deployedSourceSha !== bound.sourceSha || evidence.deployedSourceTree !== bound.sourceTree) errors.push("DEPLOYED_SOURCE_MISMATCH");
  if (evidence.activeBuildDigest !== bound.buildDigest) errors.push("BUILD_MISMATCH");
  if (evidence.activeConfigurationDigest !== bound.configurationDigest) errors.push("CONFIGURATION_MISMATCH");
  if (evidence.activeNoticeDigest !== bound.noticeDigest || evidence.activeTermsDigest !== bound.termsDigest || evidence.activeDpaDigest !== bound.dpaDigest) errors.push("PUBLISHED_DOCUMENT_MISMATCH");
  errors.push(...reusedReceipts(evidence, RUNTIME_RECEIPT_FIELDS, ""));
  const seen = new Set<string>();
  for (const observation of evidence.observations) {
    if (seen.has(observation.scenario)) errors.push("DUPLICATE_SCENARIO");
    seen.add(observation.scenario);
    if (observation.status !== "PASS") errors.push(`SCENARIO_${observation.status}:${observation.scenario}`);
    if (observation.evidenceKind !== "AUTHORIZED_RUNTIME") errors.push(`SYNTHETIC_NOT_RUNTIME:${observation.scenario}`);
    errors.push(...reusedReceipts(observation, OBSERVATION_RECEIPT_FIELDS, `${observation.scenario}:`));
    const age = time - Date.parse(observation.observedAt);
    if (age < 0 || age > RUNTIME_OBSERVATION_MAX_AGE_MS) errors.push(`OBSERVATION_NOT_CURRENT:${observation.scenario}`);
  }
  if (seen.size !== SHOPIFY_RUNTIME_SCENARIOS.length) errors.push("INCOMPLETE_SCENARIOS");
  return result(errors, time);
}

/** No database or object content is accepted by this screened evidence contract. */
export function checkRecoveryEvidence(raw: unknown, now: Date): GateEvidenceResult {
  const time = readableTime(now);
  const parsed = recoveryEvidenceSchema.safeParse(raw);
  if (!parsed.success || time === null) return result(["INVALID_RECOVERY_INPUT"], time, true);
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
  if (exported > time || restored > time || restored < exported) errors.push("RECOVERY_TIME_ORDER_INVALID");
  if (time - exported > RECOVERY_EVIDENCE_MAX_AGE_MS) errors.push("RECOVERY_EVIDENCE_STALE");
  if (expires <= time || expires <= restored) errors.push("PORTABLE_COPY_EXPIRED");
  errors.push(...reusedReceipts(evidence, RECOVERY_RECEIPT_FIELDS, ""));
  return result(errors, time);
}
