import { describe, expect, it, vi } from "vitest";
import { LEGAL_DECISIONS, LEGAL_DOCUMENTS } from "./legalContractTypes";
import { legalFixture, TEST_NOW } from "./legalContract.testkit";
import {
  createLegalReleaseVerifier,
  legalContentHash,
  legalRecordDigest,
  legalReleaseDigest,
  LEGAL_RELEASE_VERIFICATION_TTL_MS,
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
    "should refuse missing %s for legal or the business owner",
    async decision => {
      for (const role of ["legal", "business_owner"] as const) {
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
    "split-subject",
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
    // One role answered by two people: the legal approver also signs the
    // business owner's D1, and someone else signs the rest.
    if (mode === "split-subject")
      f.record.approvals
        .filter(a => a.role === "business_owner" && a.decision === "D1")
        .forEach(a => {
          a.subjectReference = "TEST-legal";
        });
    if (mode === "untrusted") verifyCurrent.mockResolvedValue(false);
    if (mode === "wrong-role") f.record.approvals[0].role = "business_owner";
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
    "not-yet-effective",
    "config",
    "source-sha",
    "source-tree",
    "empty",
    "oversize",
  ])(
    "should hold a %s release even when it is approved as it stands",
    async mode => {
      const { f, deps, verifyCurrent } = setup();
      if (mode === "draft" || mode === "revoked")
        f.record.release.status = mode;
      if (mode === "expired") f.record.release.expiresAt = TEST_NOW;
      if (mode === "not-yet-effective")
        f.record.release.effectiveAt = "2026-12-10T12:00:00.001Z";
      if (mode === "config")
        deps.target = { ...deps.target, configSha256: "a".repeat(64) };
      if (mode === "source-sha")
        deps.target = { ...deps.target, sourceSha: "a".repeat(40) };
      if (mode === "source-tree")
        deps.target = { ...deps.target, sourceTree: "a".repeat(40) };
      if (mode === "empty" || mode === "oversize") {
        // Pin the exact bytes, so the size rule is the only one they break.
        f.documents.dpa =
          mode === "empty" ? new Uint8Array() : new Uint8Array(1_048_577);
        f.record.release.documents.dpa.sha256 = legalContentHash(
          f.documents.dpa
        );
      }
      // Re-approve the changed release: the hold must come from the release
      // itself, not from approvals that no longer name its digest.
      f.approve();
      await expect(
        validateLegalRelease(f.record, TEST_NOW, deps)
      ).rejects.toMatchObject({ code: "legal_release_held" });
      if (mode !== "empty" && mode !== "oversize")
        expect(verifyCurrent).not.toHaveBeenCalled();
    }
  );
  it.each(["scope", "unknown", "offset"])(
    "should refuse a %s release record as malformed",
    async mode => {
      const { f, deps } = setup();
      if (mode === "scope")
        Reflect.set(f.record.release.scope, "fundsMovement", true);
      if (mode === "unknown")
        Reflect.set(f.record.release, "approvedByDefault", true);
      if (mode === "offset")
        f.record.release.effectiveAt = "2026-12-10T11:00:00+00:00";
      await expect(
        validateLegalRelease(f.record, TEST_NOW, deps)
      ).rejects.toMatchObject({ code: "legal_release_held" });
    }
  );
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
describe("when a verified release is reused across requests", () => {
  function verifierSetup() {
    const base = setup();
    let clock = Date.parse(TEST_NOW);
    const verifier = createLegalReleaseVerifier(
      base.deps,
      () => new Date(clock)
    );
    return {
      ...base,
      verifier,
      advance: (ms: number) => {
        clock += ms;
      },
      setClock: (value: string) => {
        clock = Date.parse(value);
      },
    };
  }
  it("should ask the approval authority and the artifact store once per record", async () => {
    const { f, verifier, verifyCurrent, read } = verifierSetup();
    for (let i = 0; i < 5; i += 1) {
      const approved = await verifier.verify(structuredClone(f.record));
      expect(approved.digest).toBe(legalReleaseDigest(f.record.release));
      expect(approved.recordDigest).toBe(legalRecordDigest(f.record));
    }
    expect(verifyCurrent).toHaveBeenCalledTimes(12);
    expect(read).toHaveBeenCalledTimes(LEGAL_DOCUMENTS.length);
  });
  it("should share one verification between concurrent requests", async () => {
    const { f, verifier, verifyCurrent } = verifierSetup();
    await Promise.all(
      Array.from({ length: 4 }, () =>
        verifier.verify(structuredClone(f.record))
      )
    );
    expect(verifyCurrent).toHaveBeenCalledTimes(12);
  });
  it("should verify again once the reuse period has passed", async () => {
    const { f, verifier, verifyCurrent, advance } = verifierSetup();
    await verifier.verify(f.record);
    advance(LEGAL_RELEASE_VERIFICATION_TTL_MS - 1);
    await verifier.verify(f.record);
    expect(verifyCurrent).toHaveBeenCalledTimes(12);
    advance(1);
    await verifier.verify(f.record);
    expect(verifyCurrent).toHaveBeenCalledTimes(24);
  });
  it("should verify again when the clock reads earlier than the verification", async () => {
    const { f, verifier, verifyCurrent, advance } = verifierSetup();
    await verifier.verify(f.record);
    advance(-1);
    await verifier.verify(f.record);
    expect(verifyCurrent).toHaveBeenCalledTimes(24);
  });
  it("should verify again when the stored record changes in any way", async () => {
    const { f, verifier, verifyCurrent } = verifierSetup();
    await verifier.verify(f.record);
    // A changed approval leaves the release digest as it was; it must still count.
    f.record.approvals[0].privateReference = "PRV-TEST-replaced";
    await verifier.verify(f.record);
    expect(verifyCurrent).toHaveBeenCalledTimes(24);
  });
  it("should never reuse a verification past an approval's expiry", async () => {
    const { f, verifier, setClock } = verifierSetup();
    f.record.approvals[3].expiresAt = "2026-12-10T12:01:00.000Z";
    await verifier.verify(f.record);
    setClock("2026-12-10T12:01:00.000Z");
    await expect(verifier.verify(f.record)).rejects.toMatchObject({
      code: "approval_invalid",
    });
  });
  it("should never reuse a verification past the release's expiry", async () => {
    const { f, verifier, setClock } = verifierSetup();
    f.record.release.expiresAt = "2026-12-10T12:01:00.000Z";
    f.approve();
    await verifier.verify(f.record);
    setClock("2026-12-10T12:01:00.000Z");
    await expect(verifier.verify(f.record)).rejects.toMatchObject({
      code: "legal_release_held",
    });
  });
  it("should not reuse a failed verification", async () => {
    const { f, verifier, verifyCurrent } = verifierSetup();
    verifyCurrent.mockResolvedValue(false);
    await expect(verifier.verify(f.record)).rejects.toMatchObject({
      code: "approval_invalid",
    });
    verifyCurrent.mockResolvedValue(true);
    await expect(verifier.verify(f.record)).resolves.toBeDefined();
    expect(verifyCurrent).toHaveBeenCalledTimes(24);
  });
  it("should verify afresh on request and discard the earlier result when that fails", async () => {
    const { f, verifier, verifyCurrent } = verifierSetup();
    await verifier.verify(f.record);
    verifyCurrent.mockResolvedValue(false);
    await expect(
      verifier.verify(f.record, { fresh: true })
    ).rejects.toMatchObject({ code: "approval_invalid" });
    await expect(verifier.verify(f.record)).rejects.toMatchObject({
      code: "approval_invalid",
    });
    expect(verifyCurrent).toHaveBeenCalledTimes(36);
  });
  it.each([
    ["a malformed record", { release: {} }],
    ["no record", undefined],
    ["an empty record", null],
  ])("should hold %s without calling out", async (_name, raw) => {
    const { verifier, verifyCurrent, read } = verifierSetup();
    await expect(verifier.verify(raw)).rejects.toMatchObject({
      code: "legal_release_held",
    });
    expect(verifyCurrent).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });
  it("should hand each caller its own copy of the record and the documents", async () => {
    const { f, verifier } = verifierSetup();
    const first = await verifier.verify(f.record);
    first.record.release.version = "TEST-tampered";
    first.document("dpa").fill(0);
    const bytes = first.document("dpa");
    bytes[0] = 0;
    const second = await verifier.verify(f.record);
    expect(second.record.release.version).toBe("TEST-1");
    expect(second.document("dpa")).toEqual(f.documents.dpa);
  });
});
describe("when verifications of one record overlap", () => {
  it("should not let a slow older success restore a verdict a newer verification refused", async () => {
    const { f, deps, verifyCurrent } = setup();
    const clock = Date.parse(TEST_NOW);
    const verifier = createLegalReleaseVerifier(deps, () => new Date(clock));
    let release: (value: boolean) => void = () => undefined;
    verifyCurrent.mockImplementationOnce(
      () => new Promise<boolean>(resolve => (release = resolve))
    );
    const older = verifier.verify(f.record);
    // The approval is withdrawn at the authority while the first check waits.
    verifyCurrent.mockResolvedValue(false);
    await expect(
      verifier.verify(f.record, { fresh: true })
    ).rejects.toMatchObject({ code: "approval_invalid" });
    verifyCurrent.mockResolvedValue(true);
    release(true);
    await expect(older).resolves.toBeDefined();
    const calls = verifyCurrent.mock.calls.length;
    // Nothing is reused: the next request verifies again.
    await verifier.verify(f.record);
    expect(verifyCurrent.mock.calls.length).toBe(calls + 12);
  });
  it("should start a fresh verification rather than join one already running", async () => {
    const { f, deps, verifyCurrent } = setup();
    const verifier = createLegalReleaseVerifier(deps, () => new Date(TEST_NOW));
    await Promise.all([
      verifier.verify(f.record),
      verifier.verify(f.record, { fresh: true }),
    ]);
    expect(verifyCurrent).toHaveBeenCalledTimes(24);
  });
});
