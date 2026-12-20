import { describe, expect, it, vi } from "vitest";
import { canonicalDigest } from "../activities";
import type { ExecutionActor } from "../access";
import { validateEvidence } from "../model/validator";
import { EvidenceError, type PrivateImmutableArtifactStore, type RetainedEvidenceCheckpoint } from "./contracts";
import { createTestMemoryArtifactStore } from "./memoryArtifactStore.testkit";
import { RetainedEvidenceReader } from "./retained";
import { ACTOR, NOW, OPAQUE, TENANT, admission, expectedRow, sourceRow } from "./fixtures.testkit";
import { artifactBytes, bytesDigest } from "./validation";

function fixture() {
  let now = NOW;
  let manifest: unknown = admission();
  let allowed = true;
  let role = "operations";
  let active = true;
  let guest = false;
  let readOnly = false;
  let actorTenant = TENANT;
  const actor = vi.fn(async (id: number): Promise<ExecutionActor> => ({ id, organizationId: actorTenant, role, isActive: active, isGuest: guest, isReadOnly: readOnly }));
  const admitted = vi.fn(async (tenant: number, id: string) => tenant === TENANT && id === "admission-1" ? manifest : null);
  const rows = vi.fn(async () => [sourceRow(108), sourceRow(101)]);
  const artifacts = createTestMemoryArtifactStore(() => now);
  const store: PrivateImmutableArtifactStore = { putImmutable: vi.fn(input => artifacts.putImmutable(input)), readVersion: vi.fn(input => artifacts.readVersion(input)) };
  const make = (override: Partial<ConstructorParameters<typeof RetainedEvidenceReader>[0]> = {}) => new RetainedEvidenceReader({
    source: { actor }, enrollment: () => ({ enabled: allowed, tenants: new Set([TENANT]), operators: new Set([`${TENANT}:${ACTOR}`]) }),
    admissions: { admitted }, rows: { read: rows }, artifacts: store, sourceContractVersion: "approved-ledger-7", now: () => now, opaqueId: () => OPAQUE, ...override,
  });
  return { reader: make(), make, actor, admitted, rows, store,
    setManifest: (m: unknown) => { manifest = m; }, setNow: (n: number) => { now = n; }, revoke: () => { allowed = false; },
    setActor: (change: { role?: string; active?: boolean; guest?: boolean; readOnly?: boolean; tenant?: number }) => {
      role = change.role ?? role; active = change.active ?? active; guest = change.guest ?? guest; readOnly = change.readOnly ?? readOnly; actorTenant = change.tenant ?? actorTenant;
    } };
}
async function rejection(promise: Promise<unknown>, code: EvidenceError["code"]) {
  await expect(promise).rejects.toBeInstanceOf(EvidenceError);
  await expect(promise).rejects.toMatchObject({ code, message: code });
}

describe("when evidence is captured from explicit admitted membership", () => {
  it("should capture exact sorted immutable content and issue only metadata", async () => {
    const f = fixture();
    const checkpoint = await f.reader.capture(ACTOR, TENANT, "admission-1");
    expect(checkpoint.admissionDigest).toBe(canonicalDigest(admission()));
    expect(checkpoint.artifact.locator).toBe(`org/${TENANT}/execution-evidence/${OPAQUE}`);
    expect(Object.keys(checkpoint).sort()).toEqual(["admissionDigest", "admissionId", "artifact", "schemaVersion", "tenantId"]);
    const retained = await f.reader.replay(ACTOR, TENANT, checkpoint);
    expect(retained).toEqual({ schemaVersion: 1, manifest: admission(), rows: [expectedRow(101), expectedRow(108)] });
    expect(Object.isFrozen(retained.rows[0])).toBe(true);
    expect(() => Object.assign(retained.rows[0], { amountMinor: 1 })).toThrow();
    expect(f.actor).toHaveBeenCalledTimes(6);
    expect(f.rows).toHaveBeenCalledTimes(1);
  });

  it("should replay the original artifact after mutable rows are changed or deleted", async () => {
    const f = fixture();
    const checkpoint = await f.reader.capture(ACTOR, TENANT, "admission-1");
    const before = await f.reader.replay(ACTOR, TENANT, checkpoint);
    f.rows.mockResolvedValue([]);
    const replay = await f.reader.replay(ACTOR, TENANT, checkpoint);
    expect(replay).toEqual(before);
    expect(canonicalDigest(replay)).toBe(canonicalDigest(before));
    expect(f.rows).toHaveBeenCalledTimes(1);
  });

  it("should produce identical content bytes independent of source/manifest ordering", async () => {
    const a = fixture(), b = fixture();
    b.setManifest({ ...admission(), batches: [{ batchId: 907, channelId: 12, rowIds: [108, 101] }] });
    b.rows.mockResolvedValue([sourceRow(101), sourceRow(108)]);
    const first = await a.reader.capture(ACTOR, TENANT, "admission-1");
    const second = await b.reader.capture(ACTOR, TENANT, "admission-1");
    expect(second).toEqual(first);
  });

  it.each([
    { label: "cross tenant", row: { ...sourceRow(101), tenantId: 72 } },
    { label: "wrong batch", row: sourceRow(101, 999) },
    { label: "wrong channel", row: { ...sourceRow(101), channelId: 13 } },
    { label: "wrong row", row: sourceRow(109) },
  ])("should reject $label before storage", async ({ row }) => {
    const f = fixture(); f.rows.mockResolvedValue([row, sourceRow(108)]);
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "SOURCE_MEMBERSHIP");
    expect(f.store.putImmutable).not.toHaveBeenCalled();
  });

  it.each([
    { label: "missing", rows: [sourceRow(101)] },
    { label: "extra", rows: [sourceRow(101), sourceRow(108), sourceRow(109)] },
    { label: "duplicate", rows: [sourceRow(101), sourceRow(101)] },
  ])("should reject $label membership", async ({ rows }) => {
    const f = fixture(); f.rows.mockResolvedValue(rows);
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "SOURCE_MEMBERSHIP");
  });

  it("should reject material mutation before capture without repairing the admitted digest", async () => {
    const f = fixture(); f.rows.mockResolvedValue([{ ...sourceRow(101), amount: "123.46" }, sourceRow(108)]);
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "SOURCE_CHANGED");
    expect(f.store.putImmutable).not.toHaveBeenCalled();
  });

  it("should reject injected raw/prose/status fields rather than retaining them", async () => {
    const f = fixture();
    f.rows.mockResolvedValue([{ ...sourceRow(101), rawData: { name: "synthetic" }, status: "matched" }, sourceRow(108)] as ReturnType<typeof sourceRow>[]);
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "INVALID_ROW");
  });

  it("should fail closed on absent admission, membership and contract versions", async () => {
    const f = fixture();
    f.setManifest(null);
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "INVALID_MANIFEST");
    f.setManifest({ ...admission(), batches: [] });
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "INVALID_MANIFEST");
    f.setManifest({ ...admission(), sourceContractVersion: "" });
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "INVALID_MANIFEST");
    f.setManifest({ ...admission(), sourceSchemaVersion: "legacy" });
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "VERSION_MISMATCH");
    f.setManifest({ ...admission(), sourceContractVersion: "approved-ledger-8" });
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "VERSION_MISMATCH");
    expect(f.rows).not.toHaveBeenCalled();
  });
});

describe("when current authority is rechecked for capture and replay", () => {
  it.each([{ tenant: 72 }, { active: false }, { guest: true }, { role: "user" }, { readOnly: true }])("should block capture for %j", async change => {
    const f = fixture(); f.setActor(change);
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "ACCESS_REVOKED");
    expect(f.rows).not.toHaveBeenCalled();
  });

  it("should block revoked replay before any artifact read", async () => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    vi.mocked(f.store.readVersion).mockClear(); f.revoke();
    await rejection(f.reader.replay(ACTOR, TENANT, c), "ACCESS_REVOKED");
    expect(f.store.readVersion).not.toHaveBeenCalled();
  });

  it("should recheck revocation after source read before artifact creation", async () => {
    const f = fixture(); f.rows.mockImplementation(async () => { f.revoke(); return [sourceRow(101), sourceRow(108)]; });
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "ACCESS_REVOKED");
    expect(f.store.putImmutable).not.toHaveBeenCalled();
  });

  it("should block artifact verification when access is revoked during the write", async () => {
    const f = fixture(); const original = f.store.putImmutable;
    f.store.putImmutable = async input => { const result = await original(input); f.revoke(); return result; };
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "ACCESS_REVOKED");
    expect(f.store.readVersion).not.toHaveBeenCalled();
  });

  it("should block checkpoint publication if admission changes during capture", async () => {
    const f = fixture(); f.rows.mockImplementation(async () => {
      f.setManifest({ ...admission(), policyDigest: "b".repeat(64) });
      return [sourceRow(101), sourceRow(108)];
    });
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "INVALID_MANIFEST");
    expect(f.store.putImmutable).not.toHaveBeenCalled();
  });

  it("should block revocation during artifact reread", async () => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    const original = f.store.readVersion;
    f.store.readVersion = async metadata => { const result = await original(metadata); f.revoke(); return result; };
    await rejection(f.reader.replay(ACTOR, TENANT, c), "ACCESS_REVOKED");
  });

  it("should allow currently authorized viewing after an operator becomes read-only", async () => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    f.setActor({ role: "compliance", readOnly: true });
    expect((await f.reader.replay(ACTOR, TENANT, c)).rows).toHaveLength(2);
  });
});

describe("when retained storage or checkpoint integrity changes", () => {
  it("should reject cross-tenant checkpoints without reading storage", async () => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    vi.mocked(f.store.readVersion).mockClear();
    await rejection(f.reader.replay(ACTOR, TENANT, { ...c, tenantId: 72 }), "INVALID_CHECKPOINT");
    await rejection(f.reader.replay(ACTOR, TENANT, { ...c, artifact: { ...c.artifact, locator: `org/72/execution-evidence/${OPAQUE}` } }), "ARTIFACT_INTEGRITY");
    expect(f.store.readVersion).not.toHaveBeenCalled();
  });

  it("should reject missing artifacts and wrong versions without source fallback", async () => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    await rejection(f.reader.replay(ACTOR, TENANT, { ...c, artifact: { ...c.artifact, version: "other-version" } }), "ARTIFACT_MISSING");
    vi.mocked(f.store.readVersion).mockResolvedValue(null);
    await rejection(f.reader.replay(ACTOR, TENANT, c), "ARTIFACT_MISSING");
    expect(f.rows).toHaveBeenCalledTimes(1);
  });

  it.each(["contentDigest", "version", "expiresAt", "retentionClass", "locator"])("should reject returned %s substitution", async key => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    const original = await f.store.readVersion(c.artifact); expect(original).not.toBeNull();
    const replacement = key === "expiresAt" ? admission().expiresAt + 1 : key === "contentDigest" ? "b".repeat(64) : key === "locator" ? `org/${TENANT}/execution-evidence/${"b".repeat(32)}` : "substituted";
    vi.mocked(f.store.readVersion).mockResolvedValue({ metadata: { ...c.artifact, [key]: replacement }, bytes: original!.bytes });
    await rejection(f.reader.replay(ACTOR, TENANT, c), "ARTIFACT_INTEGRITY");
  });

  it.each(["contentDigest", "expiresAt"])("should reject a checkpoint whose %s the store only echoes back", async key => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    const original = await f.store.readVersion(c.artifact); expect(original).not.toBeNull();
    const claimed = { ...c.artifact, [key]: key === "expiresAt" ? admission().expiresAt + 1 : "b".repeat(64) };
    // A store that answers with whatever metadata it was asked for. Only the
    // reader's own checks of the bytes and the admission can refuse the claim.
    vi.mocked(f.store.readVersion).mockResolvedValue({ metadata: claimed, bytes: original!.bytes });
    await rejection(f.reader.replay(ACTOR, TENANT, { ...c, artifact: claimed }), "ARTIFACT_INTEGRITY");
  });

  it("should reject changed content even when the store substitutes its own digest", async () => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    const original = await f.store.readVersion(c.artifact);
    const bytes = Uint8Array.from(original!.bytes); bytes[0] ^= 1;
    vi.mocked(f.store.readVersion).mockResolvedValue({ metadata: c.artifact, bytes });
    await rejection(f.reader.replay(ACTOR, TENANT, c), "ARTIFACT_INTEGRITY");
  });

  it("should reject attacker replacement of both checkpoint and storage digest with different material", async () => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    const bytes = artifactBytes({ schemaVersion: 1, manifest: admission(), rows: [{ ...expectedRow(101), amountMinor: 1 }, expectedRow(108)] });
    const artifact = { ...c.artifact, contentDigest: bytesDigest(bytes), byteLength: bytes.byteLength };
    vi.mocked(f.store.readVersion).mockResolvedValue({ metadata: artifact, bytes });
    await rejection(f.reader.replay(ACTOR, TENANT, { ...c, artifact }), "ARTIFACT_INTEGRITY");
  });

  it("should reject changed admission rather than regenerate a replay", async () => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    f.setManifest({ ...admission(), policyDigest: "b".repeat(64) });
    await rejection(f.reader.replay(ACTOR, TENANT, c), "INVALID_CHECKPOINT");
  });

  it("should reject exact retention expiry and expiry during reread", async () => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    f.setNow(admission().expiresAt);
    await rejection(f.reader.replay(ACTOR, TENANT, c), "RETENTION_EXPIRED");
    f.setNow(NOW);
    const original = f.store.readVersion;
    f.store.readVersion = async metadata => { const result = await original(metadata); f.setNow(admission().expiresAt); return result; };
    await rejection(f.reader.replay(ACTOR, TENANT, c), "RETENTION_EXPIRED");
  });

  it.each(["https://synthetic.invalid/object?token=secret", "../object", "b".repeat(31), "B".repeat(32)])("should reject invalid opaque locator %s before writing", async opaqueId => {
    const f = fixture();
    await rejection(f.make({ opaqueId: () => opaqueId }).capture(ACTOR, TENANT, "admission-1"), "ARTIFACT_INTEGRITY");
    expect(f.store.putImmutable).not.toHaveBeenCalled();
  });

  it("should return static errors without upstream text", async () => {
    const f = fixture(); f.rows.mockRejectedValue(new Error("synthetic secret payload"));
    await rejection(f.reader.capture(ACTOR, TENANT, "admission-1"), "UNAVAILABLE");
  });
});

describe("when a retained replay bridges to the existing model manifest", () => {
  it("should return authorized typed numeric facts only and stable row content references", async () => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    const result = await f.reader.replayForModel(ACTOR, TENANT, c, [108, 101]);
    expect(validateEvidence(result, TENANT)).toEqual(result);
    expect(result.items.map(item => item.id)).toEqual(["transaction:907:101", "transaction:907:108"]);
    expect(result.items[0].contentDigest).toBe(canonicalDigest(expectedRow(101)));
    expect(result.items[0].facts[0]).toEqual({ id: "amount", kind: "minor_units", value: 12345, currency: "NGN" });
    expect(JSON.stringify(result)).not.toMatch(/rawData|description|customer|https:/);
    f.rows.mockResolvedValue([]);
    expect(await f.reader.replayForModel(ACTOR, TENANT, c, [101, 108])).toEqual(result);
  });

  it.each([{ selected: [] }, { selected: [101, 101] }, { selected: Array.from({ length: 65 }, (_, i) => i + 1) }])("should refuse empty/duplicate/over-limit selection $selected", async ({ selected }) => {
    const f = fixture();
    await rejection(f.reader.replayForModel(ACTOR, TENANT, {} as RetainedEvidenceCheckpoint, selected), "MODEL_LIMIT");
    expect(f.actor).not.toHaveBeenCalled();
  });

  it("should refuse a row outside retained membership", async () => {
    const f = fixture(); const c = await f.reader.capture(ACTOR, TENANT, "admission-1");
    await rejection(f.reader.replayForModel(ACTOR, TENANT, c, [109]), "SOURCE_MEMBERSHIP");
  });
});
