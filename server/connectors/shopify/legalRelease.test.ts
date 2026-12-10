import { describe, expect, it, vi } from "vitest";
import { LEGAL_DECISIONS, LEGAL_DOCUMENTS } from "./legalContractTypes";
import { legalFixture, TEST_NOW } from "./legalContract.testkit";
import {
  legalContentHash,
  legalReleaseDigest,
  SHOPIFY_LEGAL_REGISTRATION,
  validateLegalRelease,
} from "./legalRelease";

function setup() {
  const f = legalFixture();
  const verifyCurrent = vi.fn(async () => true);
  const read = vi.fn(
    async (kind: (typeof LEGAL_DOCUMENTS)[number]) => f.documents[kind]
  );
  return {
    f,
    deps: {
      target: f.record.release.target,
      approvalAuthority: { verifyCurrent },
      documents: { read },
    },
    verifyCurrent,
    read,
  };
}
describe("when a versioned legal release is proposed", () => {
  it("should require exact artifacts and twelve independent explicit approvals", async () => {
    const { f, deps, verifyCurrent } = setup();
    const result = await validateLegalRelease(f.record, TEST_NOW, deps);
    expect(result.digest).toBe(legalReleaseDigest(f.record.release));
    expect(verifyCurrent).toHaveBeenCalledTimes(12);
    expect(SHOPIFY_LEGAL_REGISTRATION).toEqual({
      enabled: false,
      status: "decisions-required",
    });
  });
  it.each(LEGAL_DOCUMENTS)("should refuse altered %s bytes", async kind => {
    const { f, deps } = setup();
    f.documents[kind] = new TextEncoder().encode("altered\n");
    await expect(
      validateLegalRelease(f.record, TEST_NOW, deps)
    ).rejects.toMatchObject({ code: "legal_release_held" });
  });
  it.each(LEGAL_DOCUMENTS)(
    "should invalidate approvals when %s pin changes",
    async kind => {
      const { f, deps } = setup();
      f.record.release.documents[kind].sha256 = "0".repeat(64);
      await expect(
        validateLegalRelease(f.record, TEST_NOW, deps)
      ).rejects.toMatchObject({ code: "approval_invalid" });
    }
  );
  it.each(LEGAL_DECISIONS)(
    "should refuse missing %s for legal or Richard",
    async decision => {
      for (const role of ["legal", "richard"] as const) {
        const { f, deps } = setup();
        f.record.approvals = f.record.approvals.filter(
          a => a.decision !== decision || a.role !== role
        );
        await expect(
          validateLegalRelease(f.record, TEST_NOW, deps)
        ).rejects.toBeDefined();
      }
    }
  );
  it("should refuse repeated D1 instead of D6 even when twelve records exist", async () => {
    const { f, deps } = setup();
    f.record.approvals[5] = { ...f.record.approvals[0] };
    await expect(
      validateLegalRelease(f.record, TEST_NOW, deps)
    ).rejects.toMatchObject({ code: "approval_invalid" });
  });
  it.each([
    "expired",
    "revoked",
    "future",
    "same-subject",
    "untrusted",
    "wrong-role",
    "no-publication",
  ])("should refuse %s approval", async mode => {
    const { f, deps, verifyCurrent } = setup();
    if (mode === "expired") f.record.approvals[0].expiresAt = TEST_NOW;
    if (mode === "revoked") f.record.approvals[0].revokedAt = TEST_NOW;
    if (mode === "future")
      f.record.approvals[0].approvedAt = "2026-12-11T12:00:00.000Z";
    if (mode === "same-subject")
      f.record.approvals.forEach(a => {
        a.subjectReference = "TEST-same";
      });
    if (mode === "untrusted") verifyCurrent.mockResolvedValue(false);
    if (mode === "wrong-role") f.record.approvals[0].role = "richard";
    if (mode === "no-publication")
      Reflect.set(f.record.approvals[0], "permissions", [
        "merchant-acceptance",
      ]);
    await expect(
      validateLegalRelease(f.record, TEST_NOW, deps)
    ).rejects.toBeDefined();
  });
  it.each([
    "draft",
    "revoked",
    "expired",
    "target",
    "scope",
    "unknown",
    "empty",
    "oversize",
    "offset",
  ])("should refuse %s release", async mode => {
    const { f, deps } = setup();
    if (mode === "draft" || mode === "revoked") f.record.release.status = mode;
    if (mode === "expired") f.record.release.expiresAt = TEST_NOW;
    if (mode === "target")
      deps.target = { ...deps.target, configSha256: "a".repeat(64) };
    if (mode === "scope")
      Reflect.set(f.record.release.scope, "fundsMovement", true);
    if (mode === "unknown")
      Reflect.set(f.record.release, "approvedByDefault", true);
    if (mode === "offset")
      f.record.release.effectiveAt = "2026-12-10T11:00:00+00:00";
    if (mode === "empty") f.documents.dpa = new Uint8Array();
    if (mode === "oversize") f.documents.dpa = new Uint8Array(1_048_577);
    await expect(
      validateLegalRelease(f.record, TEST_NOW, deps)
    ).rejects.toBeDefined();
  });
  it("should hash exact bytes rather than trim or normalize prose", () => {
    expect(legalContentHash("draft\n")).not.toBe(legalContentHash("draft"));
    const { f } = setup();
    const reordered = {
      ...f.record.release,
      target: {
        configSha256: f.record.release.target.configSha256,
        sourceTree: f.record.release.target.sourceTree,
        sourceSha: f.record.release.target.sourceSha,
      },
    };
    expect(legalReleaseDigest(reordered)).toBe(
      legalReleaseDigest(f.record.release)
    );
  });
  it("should bound stalled authority calls and release timers", async () => {
    vi.useFakeTimers();
    try {
      const { f, deps } = setup();
      deps.approvalAuthority.verifyCurrent.mockImplementation(
        () => new Promise<boolean>(() => undefined)
      );
      const result = expect(
        validateLegalRelease(f.record, TEST_NOW, deps)
      ).rejects.toMatchObject({ code: "legal_service_unavailable" });
      await vi.advanceTimersByTimeAsync(3_000);
      await result;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
