import { randomBytes } from "node:crypto";
import { executionAccess, type ExecutionEnrollment } from "../access";
import type { ExecutionSource } from "../source";
import { canonicalDigest } from "../activities";
import { MODEL_LIMITS, type AuthorizedEvidenceManifest, type NumericFact } from "../model/contracts";
import { validateEvidence } from "../model/validator";
import {
  EVIDENCE_LIMITS, EvidenceError, type AdmittedEvidenceManifest, type ArtifactMetadata, type EvidenceAdmissionReader,
  type EvidenceSourceReader, type PrivateImmutableArtifactStore, type RetainedArtifact,
  type RetainedEvidenceCheckpoint,
} from "./contracts";
import {
  artifactBytes, bytesDigest, checkTime, decodeArtifact, fail, immutable,
  positive, validateCheckpoint, validateManifest, validateMetadata, validateRows,
} from "./validation";

export interface RetainedEvidenceDependencies {
  /** Uses the existing current actor gateway; no alternate role/tenant authorization system. */
  readonly source: Pick<ExecutionSource, "actor">;
  readonly enrollment: () => ExecutionEnrollment;
  readonly admissions: EvidenceAdmissionReader;
  readonly rows: EvidenceSourceReader;
  readonly artifacts: PrivateImmutableArtifactStore;
  /** Reviewed source adapter contract; no legacy or unknown-version fallback. */
  readonly sourceContractVersion: string;
  readonly now: () => number;
  readonly opaqueId?: () => string;
}
/** Review primitive only. Captures evidence, never matching, model calls or financial decisions. */
export class RetainedEvidenceReader {
  constructor(private readonly deps: RetainedEvidenceDependencies) {}
  private async authorized(actorId: number, tenantId: number, capture = false): Promise<void> {
    if (!positive(actorId) || !positive(tenantId)) fail("ACCESS_REVOKED");
    const actor = await this.deps.source.actor(actorId);
    const access = executionAccess(actor, this.deps.enrollment(), tenantId);
    if (!actor || actor.id !== actorId || !access.enabled || (capture && !access.canOperate)) fail("ACCESS_REVOKED");
  }
  private async admission(tenantId: number, admissionId: string): Promise<AdmittedEvidenceManifest> {
    // Reject malformed keys before asking the injected authoritative admission store.
    if (typeof admissionId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(admissionId)) fail("INVALID_MANIFEST");
    const m = validateManifest(await this.deps.admissions.admitted(tenantId, admissionId), tenantId);
    if (m.admissionId !== admissionId) fail("INVALID_MANIFEST");
    if (!this.deps.sourceContractVersion || m.sourceContractVersion !== this.deps.sourceContractVersion) fail("VERSION_MISMATCH");
    checkTime(this.deps.now(), m.capturedAt, m.expiresAt);
    return m;
  }
  private async artifact(metadata: ArtifactMetadata, manifest: AdmittedEvidenceManifest): Promise<RetainedArtifact> {
    const read = await this.deps.artifacts.readVersion(metadata);
    if (!read) fail("ARTIFACT_MISSING");
    const keys = Reflect.ownKeys(read);
    if (Object.getPrototypeOf(read) !== Object.prototype || keys.length !== 2 || !keys.includes("metadata") || !keys.includes("bytes")) fail("ARTIFACT_INTEGRITY");
    const md = Object.getOwnPropertyDescriptor(read, "metadata");
    const bd = Object.getOwnPropertyDescriptor(read, "bytes");
    if (!md || !bd || !md.enumerable || !bd.enumerable || !("value" in md) || !("value" in bd)) fail("ARTIFACT_INTEGRITY");
    const actual = validateMetadata(md.value, manifest.tenantId);
    if (!(bd.value instanceof Uint8Array) || bd.value.byteLength > EVIDENCE_LIMITS.artifactBytes) fail("ARTIFACT_INTEGRITY");
    const bytes = Buffer.from(bd.value);
    if (canonicalDigest(actual) !== canonicalDigest(metadata)
      || bytes.byteLength !== metadata.byteLength || bytesDigest(bytes) !== metadata.contentDigest
      || metadata.expiresAt !== manifest.expiresAt || metadata.retentionClass !== manifest.retentionClass) fail("ARTIFACT_INTEGRITY");
    return decodeArtifact(bytes, manifest);
  }
  private async unchanged(manifest: AdmittedEvidenceManifest): Promise<void> {
    if (canonicalDigest(await this.admission(manifest.tenantId, manifest.admissionId)) !== canonicalDigest(manifest)) fail("INVALID_MANIFEST");
  }
  async capture(actorId: number, tenantId: number, admissionId: string): Promise<RetainedEvidenceCheckpoint> {
    try {
      await this.authorized(actorId, tenantId, true);
      const manifest = await this.admission(tenantId, admissionId);
      const rows = validateRows(await this.deps.rows.read(manifest), manifest);
      const artifact: RetainedArtifact = immutable({ schemaVersion: 1, manifest, rows });
      const bytes = artifactBytes(artifact);
      await this.unchanged(manifest);
      await this.authorized(actorId, tenantId, true);
      const opaque = this.deps.opaqueId?.() ?? randomBytes(16).toString("hex");
      // Validate the exact tenant-prefixed locator before storage is touched.
      const proposed = validateMetadata({ tenantId, locator: `org/${tenantId}/execution-evidence/${opaque}`, version: "pending",
        contentDigest: bytesDigest(bytes), byteLength: bytes.byteLength, retentionClass: manifest.retentionClass, expiresAt: manifest.expiresAt }, tenantId);
      const { version: _version, ...write } = proposed;
      const stored = validateMetadata(await this.deps.artifacts.putImmutable({ ...write, bytes }), tenantId);
      if (canonicalDigest({ ...stored, version: "pending" }) !== canonicalDigest(proposed)) fail("ARTIFACT_INTEGRITY");
      // Check the private version can really be read and verified before issuing metadata.
      await this.authorized(actorId, tenantId, true);
      checkTime(this.deps.now(), manifest.capturedAt, manifest.expiresAt);
      await this.artifact(stored, manifest);
      await this.unchanged(manifest);
      await this.authorized(actorId, tenantId, true);
      checkTime(this.deps.now(), manifest.capturedAt, manifest.expiresAt);
      return immutable({ schemaVersion: 1, tenantId, admissionId, admissionDigest: canonicalDigest(manifest), artifact: stored });
    } catch (error) { if (error instanceof EvidenceError) throw error; fail("UNAVAILABLE"); }
  }
  async replay(actorId: number, tenantId: number, input: unknown): Promise<RetainedArtifact> {
    try {
      await this.authorized(actorId, tenantId);
      const checkpoint = validateCheckpoint(input, tenantId);
      const manifest = await this.admission(tenantId, checkpoint.admissionId);
      if (canonicalDigest(manifest) !== checkpoint.admissionDigest) fail("INVALID_CHECKPOINT");
      const artifact = await this.artifact(checkpoint.artifact, manifest);
      // No transaction-row reads on replay. Source mutation/deletion cannot replace original facts.
      await this.unchanged(manifest);
      await this.authorized(actorId, tenantId);
      checkTime(this.deps.now(), manifest.capturedAt, manifest.expiresAt);
      return artifact;
    } catch (error) { if (error instanceof EvidenceError) throw error; fail("UNAVAILABLE"); }
  }
  async replayForModel(actorId: number, tenantId: number, checkpoint: unknown, selectedRowIds: readonly number[]): Promise<AuthorizedEvidenceManifest> {
    // Explicit selection, never silent truncation or automatic matching/aggregation.
    try { canonicalDigest(selectedRowIds); } catch { fail("MODEL_LIMIT"); }
    if (!Array.isArray(selectedRowIds) || !selectedRowIds.length || selectedRowIds.length > MODEL_LIMITS.evidenceItems
      || !selectedRowIds.every(positive) || new Set(selectedRowIds).size !== selectedRowIds.length) fail("MODEL_LIMIT");
    const selected = new Set(selectedRowIds);
    const artifact = await this.replay(actorId, tenantId, checkpoint);
    const rows = artifact.rows.filter(row => selected.has(row.id));
    if (rows.length !== selected.size) fail("SOURCE_MEMBERSHIP");
    return validateEvidence({ schemaVersion: 1, tenantId, items: rows.map(row => {
      const facts: NumericFact[] = [
        { id: "amount", kind: "minor_units", value: row.amountMinor, currency: row.currency },
        { id: "transaction_at_ms", kind: "count", value: row.transactionAt },
        { id: "created_at_ms", kind: "count", value: row.createdAt },
        { id: "batch_id", kind: "count", value: row.batchId },
        { id: "channel_id", kind: "count", value: row.channelId },
      ];
      if (row.valueAt !== null) facts.push({ id: "value_at_ms", kind: "count", value: row.valueAt });
      return { id: `transaction:${row.batchId}:${row.id}`, contentDigest: canonicalDigest(row), facts };
    }) }, tenantId);
  }
}
