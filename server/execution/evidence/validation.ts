import { createHash } from "node:crypto";
import { canonicalDigest } from "../activities";
import {
  EVIDENCE_CURRENCIES, EVIDENCE_LIMITS, EvidenceError, RETAINED_SCHEMA_VERSION, RETENTION_CLASS,
  type AdmittedEvidenceManifest, type ArtifactMetadata, type EvidenceErrorCode,
  type RetainedArtifact, type RetainedEvidenceCheckpoint, type RetainedRow,
} from "./contracts";

export function fail(code: EvidenceErrorCode): never { throw new EvidenceError(code); }
export const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;
export const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && !Object.is(value, -0);
export const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/.test(value);
export function exact(value: unknown, keys: readonly string[], code: EvidenceErrorCode): Record<string, unknown> {
  // Descriptor validation precedes reads, including nested objects and arrays.
  try { canonicalDigest(value); } catch { fail(code); }
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== keys.length
    || Object.keys(value).sort().join("\0") !== [...keys].sort().join("\0")) fail(code);
  return value as Record<string, unknown>;
}
export function immutable<T>(value: T): T {
  const copy = structuredClone(value);
  function freeze(v: unknown): void {
    if (v && typeof v === "object") { for (const child of Object.values(v)) freeze(child); Object.freeze(v); }
  }
  freeze(copy);
  return copy;
}
export function checkTime(now: number, capturedAt: number, expiresAt: number): void {
  if (!positive(now) || !positive(capturedAt) || !positive(expiresAt) || capturedAt > now || expiresAt <= capturedAt) fail("INVALID_MANIFEST");
  if (now >= expiresAt) fail("RETENTION_EXPIRED");
}
export function validateManifest(value: unknown, tenantId: number): AdmittedEvidenceManifest {
  const m = exact(value, ["schemaVersion", "admissionId", "tenantId", "sourceSchemaVersion", "sourceContractVersion", "capturedAt", "policyDigest", "materialDigest", "retentionClass", "expiresAt", "batches"], "INVALID_MANIFEST");
  if (m.schemaVersion !== 1 || !positive(tenantId) || m.tenantId !== tenantId || !identifier(m.admissionId)
    || !identifier(m.sourceContractVersion) || !digest(m.policyDigest) || !digest(m.materialDigest)
    || m.retentionClass !== RETENTION_CLASS || !positive(m.capturedAt) || !positive(m.expiresAt) || m.expiresAt <= m.capturedAt) fail("INVALID_MANIFEST");
  if (m.sourceSchemaVersion !== RETAINED_SCHEMA_VERSION) fail("VERSION_MISMATCH");
  if (!Array.isArray(m.batches) || !m.batches.length || m.batches.length > EVIDENCE_LIMITS.batches) fail("INVALID_MANIFEST");
  const batchIds = new Set<number>();
  const rowIds = new Set<number>();
  const batches = m.batches.map(value => {
    const b = exact(value, ["batchId", "channelId", "rowIds"], "INVALID_MANIFEST");
    if (!positive(b.batchId) || !positive(b.channelId) || batchIds.has(b.batchId) || !Array.isArray(b.rowIds) || !b.rowIds.length) fail("INVALID_MANIFEST");
    batchIds.add(b.batchId);
    const ids = b.rowIds.map(id => {
      if (!positive(id) || rowIds.has(id)) fail("INVALID_MANIFEST");
      rowIds.add(id);
      return id;
    }).sort((a, b) => a - b);
    return { batchId: b.batchId, channelId: b.channelId, rowIds: ids };
  }).sort((a, b) => a.batchId - b.batchId);
  if (rowIds.size > EVIDENCE_LIMITS.rows) fail("INVALID_MANIFEST");
  return immutable({ ...m, batches } as unknown as AdmittedEvidenceManifest);
}
/** Table contract is DECIMAL(18,2): no float parsing, rounding, exponent or currency inference. */
export function decimalToMinor(value: unknown): number {
  if (typeof value !== "string" || value.length > 20 || !/^-?(0|[1-9]\d{0,15})(\.\d{1,2})?$/.test(value)) fail("INVALID_ROW");
  const negative = value.startsWith("-");
  const [whole, fraction = ""] = (negative ? value.slice(1) : value).split(".");
  const magnitude = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (magnitude > BigInt(Number.MAX_SAFE_INTEGER)) fail("DECIMAL_OVERFLOW");
  return Number(negative ? -magnitude : magnitude);
}
const rowKeys = ["tenantId", "batchId", "id", "channelId", "currency", "transactionAt", "valueAt", "createdAt", "debitCredit"];
export function validateRows(value: unknown, manifest: AdmittedEvidenceManifest, retained = false): readonly RetainedRow[] {
  try { canonicalDigest(value); } catch { fail("INVALID_ROW"); }
  if (!Array.isArray(value) || value.length > EVIDENCE_LIMITS.rows) fail("SOURCE_MEMBERSHIP");
  const membership = new Map(manifest.batches.flatMap(b => b.rowIds.map(id => [id, b] as const)));
  const seen = new Set<number>();
  const rows = value.map(value => {
    const r = exact(value, [...rowKeys, retained ? "amountMinor" : "amount"], "INVALID_ROW");
    if (!positive(r.id) || !positive(r.batchId) || !positive(r.channelId) || r.tenantId !== manifest.tenantId) fail("SOURCE_MEMBERSHIP");
    const batch = membership.get(r.id);
    if (!batch || batch.batchId !== r.batchId || batch.channelId !== r.channelId || seen.has(r.id)) fail("SOURCE_MEMBERSHIP");
    seen.add(r.id);
    if (!positive(r.transactionAt) || !positive(r.createdAt) || (r.valueAt !== null && !positive(r.valueAt))
      || !EVIDENCE_CURRENCIES.includes(r.currency as typeof EVIDENCE_CURRENCIES[number])
      || !["debit", "credit"].includes(r.debitCredit as string)) fail("INVALID_ROW");
    const amountMinor = retained ? r.amountMinor : decimalToMinor(r.amount);
    if (!integer(amountMinor)) fail("INVALID_ROW");
    return { tenantId: manifest.tenantId, batchId: r.batchId, id: r.id, channelId: r.channelId,
      amountMinor, currency: r.currency, transactionAt: r.transactionAt, valueAt: r.valueAt,
      createdAt: r.createdAt, debitCredit: r.debitCredit } as RetainedRow;
  }).sort((a, b) => a.batchId - b.batchId || a.id - b.id);
  if (seen.size !== membership.size) fail("SOURCE_MEMBERSHIP");
  if (canonicalDigest(rows) !== manifest.materialDigest) fail(retained ? "ARTIFACT_INTEGRITY" : "SOURCE_CHANGED");
  return immutable(rows);
}
export function validateMetadata(value: unknown, tenantId: number): ArtifactMetadata {
  const a = exact(value, ["tenantId", "locator", "version", "contentDigest", "byteLength", "retentionClass", "expiresAt"], "ARTIFACT_INTEGRITY");
  if (!positive(tenantId) || a.tenantId !== tenantId || typeof a.locator !== "string"
    || !new RegExp(`^org/${tenantId}/execution-evidence/[a-f0-9]{32}$`).test(a.locator)
    || !identifier(a.version) || !digest(a.contentDigest) || !positive(a.byteLength) || a.byteLength > EVIDENCE_LIMITS.artifactBytes
    || a.retentionClass !== RETENTION_CLASS || !positive(a.expiresAt)) fail("ARTIFACT_INTEGRITY");
  return immutable(a as unknown as ArtifactMetadata);
}
export function validateCheckpoint(value: unknown, tenantId: number): RetainedEvidenceCheckpoint {
  const c = exact(value, ["schemaVersion", "tenantId", "admissionId", "admissionDigest", "artifact"], "INVALID_CHECKPOINT");
  if (c.schemaVersion !== 1 || !positive(tenantId) || c.tenantId !== tenantId || !identifier(c.admissionId) || !digest(c.admissionDigest)) fail("INVALID_CHECKPOINT");
  return immutable({ ...c, artifact: validateMetadata(c.artifact, tenantId) } as unknown as RetainedEvidenceCheckpoint);
}
/** Deterministic UTF-8 representation; limited to the canonical JSON subset. */
export function artifactBytes(value: RetainedArtifact): Uint8Array {
  canonicalDigest(value);
  function sorted(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(sorted);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, child]) => [k, sorted(child)]));
    return v;
  }
  const bytes = Buffer.from(JSON.stringify(sorted(value)), "utf8");
  if (bytes.byteLength > EVIDENCE_LIMITS.artifactBytes) fail("ARTIFACT_INTEGRITY");
  return bytes;
}
export const bytesDigest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
export function decodeArtifact(bytes: Uint8Array, manifest: AdmittedEvidenceManifest): RetainedArtifact {
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { fail("ARTIFACT_INTEGRITY"); }
  const a = exact(parsed, ["schemaVersion", "manifest", "rows"], "ARTIFACT_INTEGRITY");
  if (a.schemaVersion !== 1 || canonicalDigest(validateManifest(a.manifest, manifest.tenantId)) !== canonicalDigest(manifest)) fail("ARTIFACT_INTEGRITY");
  const result: RetainedArtifact = { schemaVersion: 1, manifest, rows: validateRows(a.rows, manifest, true) };
  if (!Buffer.from(bytes).equals(Buffer.from(artifactBytes(result)))) fail("ARTIFACT_INTEGRITY");
  return immutable(result);
}
