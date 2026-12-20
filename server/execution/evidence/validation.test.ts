import { describe, expect, it } from "vitest";
import { canonicalDigest } from "../activities";
import { EvidenceError, type RetainedArtifact } from "./contracts";
import { artifactBytes, bytesDigest, decimalToMinor, decodeArtifact, validateManifest, validateRows } from "./validation";
import { TENANT, admission, expectedRow, sourceRow } from "./fixtures.testkit";

describe("when decimal table amounts become model-safe integer minor units", () => {
  it.each([["0", 0], ["-0.00", 0], ["0.1", 10], ["1.01", 101], ["-0.29", -29], ["123.45", 12345], ["90071992547409.91", Number.MAX_SAFE_INTEGER], ["-90071992547409.91", -Number.MAX_SAFE_INTEGER]] as const)("should convert %s to exact %i", (source, expected) => {
    const result = decimalToMinor(source);
    expect(result).toBe(expected);
    expect(Object.is(result, -0)).toBe(false);
  });
  it.each(["90071992547409.92", "-90071992547409.92", "9999999999999999.99"])("should reject safe integer overflow %s", value => {
    expect(() => decimalToMinor(value)).toThrowError(new EvidenceError("DECIMAL_OVERFLOW"));
  });
  it.each([1.01, "1e2", "1.001", "1,000.00", " 1.00", "+1.00", ".01", "01.00", "NaN", "Infinity", "1.", "10000000000000000.00", "1".repeat(1000)])("should refuse non-exact table input %s", value => {
    expect(() => decimalToMinor(value)).toThrowError(new EvidenceError("INVALID_ROW"));
  });
  it.each(["JPY", "KWD", "UNKNOWN", "ngn"])("should reject unadmitted minor-unit currency %s", currency => {
    expect(() => validateRows([{ ...sourceRow(101), currency }, sourceRow(108)], admission())).toThrowError(new EvidenceError("INVALID_ROW"));
  });
});

describe("when admission metadata is supplied", () => {
  it.each(["sourceSchemaVersion", "sourceContractVersion", "materialDigest", "capturedAt", "policyDigest", "retentionClass", "batches"])("should reject missing %s", key => {
    const value = { ...admission() } as Record<string, unknown>; delete value[key];
    expect(() => validateManifest(value, TENANT)).toThrowError(new EvidenceError("INVALID_MANIFEST"));
  });
  it.each([
    [{ batchId: 907, channelId: 12, rowIds: [101, 101] }],
    [{ batchId: 907, channelId: 12, rowIds: [101] }, { batchId: 907, channelId: 12, rowIds: [108] }],
    [{ batchId: 907, channelId: 12, rowIds: [101] }, { batchId: 908, channelId: 12, rowIds: [101] }],
    [{ batchId: 907, channelId: 12, rowIds: [] }],
    [{ batchId: 907, channelId: 12, rowIds: Array.from({ length: 257 }, (_, i) => i + 1) }],
  ])("should reject ambiguous or excessive membership %j", (...batches) => {
    expect(() => validateManifest({ ...admission(), batches }, TENANT)).toThrowError(new EvidenceError("INVALID_MANIFEST"));
  });
  it("should reject accessors without executing their prose or source hooks", () => {
    let calls = 0;
    const m = admission();
    Object.defineProperty(m, "policyDigest", { enumerable: true, get: () => { calls++; return "a".repeat(64); } });
    expect(() => validateManifest(m, TENANT)).toThrow(); expect(calls).toBe(0);
    const row = sourceRow(101);
    Object.defineProperty(row, "amount", { enumerable: true, get: () => { calls++; return "1"; } });
    expect(() => validateRows([row, sourceRow(108)], admission())).toThrow(); expect(calls).toBe(0);
  });
  it("should require an exact allowlist, not allow field-name delimiter tricks", () => {
    const m = { ...admission() } as Record<string, unknown>;
    m["capturedAt\0expiresAt"] = m.capturedAt; delete m.capturedAt; delete m.expiresAt;
    expect(() => validateManifest(m, TENANT)).toThrow();
  });
});

describe("when an immutable artifact is decoded", () => {
  const artifact: RetainedArtifact = { schemaVersion: 1, manifest: admission(), rows: [expectedRow(101), expectedRow(108)] };
  it("should preserve stable canonical bytes and original content", () => {
    const bytes = artifactBytes(artifact);
    const result = decodeArtifact(bytes, admission());
    expect(result).toEqual(artifact);
    expect(bytesDigest(artifactBytes(result))).toBe(bytesDigest(bytes));
    expect(canonicalDigest(result.rows)).toBe(admission().materialDigest);
  });
  it("should reject content whose digest was substituted together with artifact metadata", () => {
    const changed = { ...artifact, rows: [{ ...expectedRow(101), amountMinor: 1 }, expectedRow(108)] };
    expect(() => decodeArtifact(artifactBytes(changed), admission())).toThrowError(new EvidenceError("ARTIFACT_INTEGRITY"));
  });
  it.each([
    { ...artifact, rows: [expectedRow(101)] },
    { ...artifact, rows: [expectedRow(101), expectedRow(108), expectedRow(109)] },
    { ...artifact, rows: [expectedRow(101), expectedRow(101)] },
    { ...artifact, rows: [{ ...expectedRow(101), batchId: 999 }, expectedRow(108)] },
    { ...artifact, rows: [{ ...expectedRow(101), tenantId: 72 }, expectedRow(108)] },
  ])("should reject altered retained membership %j", value => {
    expect(() => decodeArtifact(artifactBytes(value), admission())).toThrowError(new EvidenceError("SOURCE_MEMBERSHIP"));
  });
  it("should reject noncanonical, malformed and non-UTF8 content", () => {
    expect(() => decodeArtifact(Buffer.from(JSON.stringify(artifact, null, 2)), admission())).toThrow();
    expect(() => decodeArtifact(Buffer.from("{"), admission())).toThrow();
    expect(() => decodeArtifact(Uint8Array.from([0xff]), admission())).toThrow();
  });
});
