import { describe, expect, it, vi } from "vitest";
import { createShopifyLegalAcceptance } from "./legalAcceptance";
import { LEGAL_DOCUMENTS } from "./legalContractTypes";
import { TEST_NOW, TestLegalRepository } from "./legalContract.testkit";

function setup() {
  const repository = new TestLegalRepository();
  const f = repository.fixture;
  let clock = new Date(TEST_NOW);
  const authenticate = vi.fn(async () => f.identity);
  const api = createShopifyLegalAcceptance({
    repository,
    authenticate,
    now: () => clock,
    target: f.record.release.target,
    approvalAuthority: { verifyCurrent: async () => true },
    documents: {
      read: async (kind: (typeof LEGAL_DOCUMENTS)[number]) => f.documents[kind],
    },
  });
  const challenge = () => api.challenge("synthetic-test-header");
  async function input() {
    const c = await challenge();
    return {
      challengeId: c.challengeId,
      releaseVersion: c.release.version,
      releaseDigest: c.releaseDigest,
      agree: true,
    };
  }
  return {
    f,
    api,
    repository,
    authenticate,
    challenge,
    input,
    setClock: (value: string) => {
      clock = new Date(value);
    },
  };
}
describe("when a merchant explicitly accepts the exact legal release", () => {
  it("should bind server-authenticated store, installation, actor, hashes and UTC and export a copy", async () => {
    const { api, input, f, repository, authenticate } = setup();
    const receipt = await api.accept("synthetic-test-header", await input());
    expect(receipt.binding).toEqual(f.binding);
    expect(receipt.shopifyUserId).toBe(f.identity.shopifyUserId);
    expect(receipt.acceptedAt).toBe(TEST_NOW);
    expect(receipt.release.documents).toEqual(f.record.release.documents);
    expect(repository.challenges.values().next().value?.consumedAt).toBe(
      TEST_NOW
    );
    expect(authenticate).toHaveBeenCalledWith("synthetic-test-header");
    const copy = await api.exportReceipt("synthetic-test-header", {
      receiptId: receipt.id,
    });
    expect(JSON.parse(copy.body).receipt).toEqual(receipt);
    expect(copy.cacheControl).toBe("no-store");
    expect(copy.body).not.toContain("PRV-TEST");
    expect(
      await api.assertCurrentAcceptance("synthetic-test-header", {
        receiptId: receipt.id,
      })
    ).toMatchObject({ grantsFeatureActivation: false });
  });
  it("should never default consent or accept install as agreement", async () => {
    const { api, challenge, input, repository } = setup();
    expect((await challenge()).agreeByDefault).toBe(false);
    const valid = await input();
    for (const invalid of [
      { ...valid, agree: false },
      { ...valid, agree: undefined },
      { installed: true },
      { ...valid, storeId: 999 },
      { ...valid, acceptedAt: TEST_NOW },
      { ...valid, actorReference: "forged" },
    ]) {
      await expect(
        api.accept("synthetic-test-header", invalid)
      ).rejects.toMatchObject({ code: "explicit_acceptance_required" });
    }
    expect(repository.receipts.size).toBe(0);
  });
  it.each([
    "store",
    "tenant",
    "shop",
    "actor",
    "revoked",
    "expired",
    "authority-revision",
    "installation",
    "merchant",
  ])("should refuse changed or unauthorized %s", async mode => {
    const { api, input, f, repository } = setup();
    const pending = await input();
    if (mode === "store") f.identity.storeId += 1;
    if (mode === "tenant") f.identity.organizationId += 1;
    if (mode === "shop") f.identity.shopDomain = "other.myshopify.com";
    if (mode === "actor") f.identity.shopifyUserId = "999";
    if (mode === "revoked") f.actor.revokedAt = TEST_NOW;
    if (mode === "expired") f.actor.expiresAt = TEST_NOW;
    if (mode === "authority-revision")
      f.actor.authorityRevision = "TEST-auth-2";
    if (mode === "installation") {
      f.binding.installationReference = "TEST-install-2";
      f.actor.installationReference = "TEST-install-2";
    }
    if (mode === "merchant") {
      f.binding.merchantReference = "TEST-merchant-2";
      f.actor.merchantReference = "TEST-merchant-2";
    }
    await expect(
      api.accept("synthetic-test-header", pending)
    ).rejects.toBeDefined();
    expect(repository.receipts.size).toBe(0);
  });
  it("should reject replay and concurrent double acceptance", async () => {
    const { api, input, repository } = setup();
    const pending = await input();
    const results = await Promise.allSettled([
      api.accept("synthetic-test-header", pending),
      api.accept("synthetic-test-header", pending),
    ]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    expect(repository.receipts.size).toBe(1);
    await expect(
      api.accept("synthetic-test-header", pending)
    ).rejects.toMatchObject({ code: "challenge_invalid" });
  });
  it.each(["challenge", "authority", "release", "approval"])("should refuse %s expiry crossed during an awaited challenge read", async boundary => {
    const { api, input, f, repository, setClock } = setup();
    const expiry = boundary === "challenge" ? "2026-12-10T12:05:00.000Z" : "2026-12-10T12:00:01.000Z";
    if (boundary === "authority") f.actor.expiresAt = expiry;
    if (boundary === "release") { f.record.release.expiresAt = expiry; f.approve(); }
    if (boundary === "approval") for (const approval of f.record.approvals) approval.expiresAt = expiry;
    const pending = await input();
    const transaction = repository.withLockedStore.bind(repository);
    vi.spyOn(repository, "withLockedStore").mockImplementation((identity, work) => transaction(identity, tx => work({
      ...tx, challenge: async id => { const value = await tx.challenge(id); setClock(expiry); return value; },
    })));
    await expect(api.accept("synthetic-test-header", pending)).rejects.toBeDefined();
    expect(repository.receipts.size).toBe(0);
    expect(repository.challenges.get(pending.challengeId)?.consumedAt).toBeNull();
  });
  it.each(["actor_read", "consume", "receipt_insert"])("should rollback when authority expires during %s", async stage => {
    const controlled = setup();
    controlled.f.actor.expiresAt = "2026-12-10T12:00:01.000Z";
    const request = await controlled.input();
    const transaction = controlled.repository.withLockedStore.bind(controlled.repository);
    vi.spyOn(controlled.repository, "withLockedStore").mockImplementation((identity, work) => transaction(identity, tx => work({
      ...tx,
      actorAuthority: async () => { const value = await tx.actorAuthority(); if (stage === "actor_read") controlled.setClock("2026-12-10T12:00:01.000Z"); return value; },
      consumeChallenge: async (id, time) => { const value = await tx.consumeChallenge(id, time); if (stage === "consume") controlled.setClock("2026-12-10T12:00:01.000Z"); return value; },
      insertReceipt: async receipt => { await tx.insertReceipt(receipt); if (stage === "receipt_insert") controlled.setClock("2026-12-10T12:00:01.000Z"); },
    })));
    await expect(controlled.api.accept("synthetic-test-header", request)).rejects.toBeDefined();
    expect(controlled.repository.receipts.size).toBe(0);
    expect(controlled.repository.challenges.get(request.challengeId)?.consumedAt).toBeNull();
  });
  it("should roll back nonce consumption when receipt persistence fails", async () => {
    const { api, input, repository } = setup();
    const pending = await input();
    repository.failReceipt = true;
    await expect(
      api.accept("synthetic-test-header", pending)
    ).rejects.toMatchObject({ code: "legal_service_unavailable" });
    expect(
      repository.challenges.get(pending.challengeId)?.consumedAt
    ).toBeNull();
    repository.failReceipt = false;
    await expect(
      api.accept("synthetic-test-header", pending)
    ).resolves.toBeDefined();
  });
  it("should refuse expired or unknown challenges and changed hashes", async () => {
    const { api, input, setClock } = setup();
    const pending = await input();
    await expect(
      api.accept("synthetic-test-header", {
        ...pending,
        releaseDigest: "a".repeat(64),
      })
    ).rejects.toMatchObject({ code: "challenge_invalid" });
    await expect(
      api.accept("synthetic-test-header", {
        ...pending,
        challengeId: "00000000-0000-4000-8000-000000000000",
      })
    ).rejects.toMatchObject({ code: "challenge_invalid" });
    setClock("2026-12-10T12:05:00.000Z");
    await expect(
      api.accept("synthetic-test-header", pending)
    ).rejects.toMatchObject({ code: "challenge_invalid" });
  });
  it("should require a new challenge and acceptance on approved version upgrade", async () => {
    const { api, input, f } = setup();
    const pending = await input();
    const receipt = await api.accept("synthetic-test-header", pending);
    f.record.release.version = "TEST-2";
    f.approve();
    await expect(
      api.accept("synthetic-test-header", pending)
    ).rejects.toMatchObject({ code: "challenge_invalid" });
    await expect(
      api.assertCurrentAcceptance("synthetic-test-header", {
        receiptId: receipt.id,
      })
    ).rejects.toMatchObject({ code: "explicit_acceptance_required" });
    expect(
      JSON.parse(
        (
          await api.exportReceipt("synthetic-test-header", {
            receiptId: receipt.id,
          })
        ).body
      ).receipt.release.version
    ).toBe("TEST-1");
    await expect(
      api.accept("synthetic-test-header", await input())
    ).resolves.toMatchObject({ release: { version: "TEST-2" } });
  });
  it("should retain an exportable historical receipt after withdrawal but refuse current acceptance", async () => {
    const { api, input } = setup();
    const receipt = await api.accept("synthetic-test-header", await input());
    const revoked = await api.revoke("synthetic-test-header", {
      receiptId: receipt.id,
    });
    expect(revoked.revokedAt).toBe(TEST_NOW);
    expect(
      await api.revoke("synthetic-test-header", { receiptId: receipt.id })
    ).toEqual(revoked);
    await expect(
      api.assertCurrentAcceptance("synthetic-test-header", {
        receiptId: receipt.id,
      })
    ).rejects.toMatchObject({ code: "explicit_acceptance_required" });
    expect(
      JSON.parse(
        (
          await api.exportReceipt("synthetic-test-header", {
            receiptId: receipt.id,
          })
        ).body
      ).revocation
    ).toEqual(revoked);
  });
  it("should refuse revoked actor even on receipt read and export", async () => {
    const { api, input, f } = setup();
    const receipt = await api.accept("synthetic-test-header", await input());
    f.actor.revokedAt = TEST_NOW;
    await expect(
      api.exportReceipt("synthetic-test-header", { receiptId: receipt.id })
    ).rejects.toMatchObject({ code: "authority_required" });
    await expect(
      api.assertCurrentAcceptance("synthetic-test-header", {
        receiptId: receipt.id,
      })
    ).rejects.toBeDefined();
  });
  it("should refuse forged receipt store or document hashes", async () => {
    const { api, input, repository } = setup();
    const receipt = await api.accept("synthetic-test-header", await input());
    const stored = repository.receipts.get(receipt.id)!;
    stored.release.documents.dpa.sha256 = "a".repeat(64);
    await expect(
      api.exportReceipt("synthetic-test-header", { receiptId: receipt.id })
    ).rejects.toMatchObject({ code: "receipt_unavailable" });
  });
  it("should surface only static codes on source authentication failure", async () => {
    const { api, authenticate, repository } = setup();
    authenticate.mockRejectedValue(
      new Error("synthetic-private-provider-payload")
    );
    await expect(api.challenge("synthetic-test-header")).rejects.toMatchObject({
      message: "legal_service_unavailable",
    });
    expect(repository.challenges.size).toBe(0);
  });
});
