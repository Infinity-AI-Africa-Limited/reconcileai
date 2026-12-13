import { describe, expect, it, vi } from "vitest";
import { createShopifyLegalAcceptance } from "./legalAcceptance";
import {
  LEGAL_DOCUMENTS,
  type MerchantLegalReceipt,
} from "./legalContractTypes";
import { TEST_NOW, TestLegalRepository } from "./legalContract.testkit";
import { legalContentHash, legalReleaseDigest } from "./legalRelease";

function setup() {
  const repository = new TestLegalRepository();
  const f = repository.fixture;
  let clock = new Date(TEST_NOW);
  const authenticate = vi.fn(async () => f.identity);
  // Both are outside calls: they must never run while a store lock is held.
  const verifyCurrent = vi.fn(async () => {
    if (repository.inLock)
      throw new Error("approval authority called under a lock");
    return true;
  });
  const read = vi.fn(async (kind: (typeof LEGAL_DOCUMENTS)[number]) => {
    if (repository.inLock) throw new Error("artifact store read under a lock");
    return f.documents[kind];
  });
  const api = createShopifyLegalAcceptance({
    repository,
    authenticate,
    now: () => clock,
    target: f.record.release.target,
    approvalAuthority: { verifyCurrent },
    documents: { read },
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
  /** What a protected route or worker holds: the store and its organisation, nothing else. */
  const store = {
    storeId: f.identity.storeId,
    organizationId: f.identity.organizationId,
  };
  return {
    f,
    api,
    repository,
    authenticate,
    verifyCurrent,
    read,
    challenge,
    input,
    store,
    setClock: (value: string) => {
      clock = new Date(value);
    },
  };
}
describe("when a merchant explicitly accepts the exact legal release", () => {
  it("should bind server-authenticated store, installation, actor, hashes and UTC and export a copy", async () => {
    const { api, input, f, repository, authenticate, store } = setup();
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
    expect(await api.assertCurrentAcceptance(store)).toEqual({
      releaseDigest: receipt.releaseDigest,
      receiptId: receipt.id,
      grantsFeatureActivation: false,
    });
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
  it.each(["challenge", "authority", "release", "approval"])(
    "should refuse %s expiry crossed during an awaited challenge read",
    async boundary => {
      const { api, input, f, repository, setClock } = setup();
      const expiry =
        boundary === "challenge"
          ? "2026-12-10T12:05:00.000Z"
          : "2026-12-10T12:00:01.000Z";
      if (boundary === "authority") f.actor.expiresAt = expiry;
      if (boundary === "release") {
        f.record.release.expiresAt = expiry;
        f.approve();
      }
      if (boundary === "approval")
        for (const approval of f.record.approvals) approval.expiresAt = expiry;
      const pending = await input();
      const transaction = repository.withLockedStore.bind(repository);
      vi.spyOn(repository, "withLockedStore").mockImplementation(
        (identity, work) =>
          transaction(identity, tx =>
            work({
              ...tx,
              challenge: async id => {
                const value = await tx.challenge(id);
                setClock(expiry);
                return value;
              },
            })
          )
      );
      await expect(
        api.accept("synthetic-test-header", pending)
      ).rejects.toBeDefined();
      expect(repository.receipts.size).toBe(0);
      expect(
        repository.challenges.get(pending.challengeId)?.consumedAt
      ).toBeNull();
    }
  );
  it.each(["actor_read", "consume", "receipt_insert"])(
    "should rollback when authority expires during %s",
    async stage => {
      const controlled = setup();
      controlled.f.actor.expiresAt = "2026-12-10T12:00:01.000Z";
      const request = await controlled.input();
      const transaction = controlled.repository.withLockedStore.bind(
        controlled.repository
      );
      vi.spyOn(controlled.repository, "withLockedStore").mockImplementation(
        (identity, work) =>
          transaction(identity, tx =>
            work({
              ...tx,
              actorAuthority: async () => {
                const value = await tx.actorAuthority();
                if (stage === "actor_read")
                  controlled.setClock("2026-12-10T12:00:01.000Z");
                return value;
              },
              consumeChallenge: async (id, time) => {
                const value = await tx.consumeChallenge(id, time);
                if (stage === "consume")
                  controlled.setClock("2026-12-10T12:00:01.000Z");
                return value;
              },
              insertReceipt: async receipt => {
                await tx.insertReceipt(receipt);
                if (stage === "receipt_insert")
                  controlled.setClock("2026-12-10T12:00:01.000Z");
              },
            })
          )
      );
      await expect(
        controlled.api.accept("synthetic-test-header", request)
      ).rejects.toBeDefined();
      expect(controlled.repository.receipts.size).toBe(0);
      expect(
        controlled.repository.challenges.get(request.challengeId)?.consumedAt
      ).toBeNull();
    }
  );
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
    const { api, input, f, store } = setup();
    const pending = await input();
    const receipt = await api.accept("synthetic-test-header", pending);
    f.record.release.version = "TEST-2";
    f.approve();
    await expect(
      api.accept("synthetic-test-header", pending)
    ).rejects.toMatchObject({ code: "challenge_invalid" });
    await expect(api.assertCurrentAcceptance(store)).rejects.toMatchObject({
      code: "explicit_acceptance_required",
    });
    expect(
      JSON.parse(
        (
          await api.exportReceipt("synthetic-test-header", {
            receiptId: receipt.id,
          })
        ).body
      ).receipt.release.version
    ).toBe("TEST-1");
    const upgraded = await api.accept("synthetic-test-header", await input());
    expect(upgraded).toMatchObject({ release: { version: "TEST-2" } });
    expect(await api.assertCurrentAcceptance(store)).toMatchObject({
      receiptId: upgraded.id,
    });
  });
  it("should retain an exportable historical receipt after withdrawal but refuse current acceptance", async () => {
    const { api, input, store, setClock, repository } = setup();
    const receipt = await api.accept("synthetic-test-header", await input());
    const revoked = await api.revoke("synthetic-test-header", {
      receiptId: receipt.id,
    });
    expect(revoked.revokedAt).toBe(TEST_NOW);
    // A second withdrawal, later, returns the first one unchanged.
    setClock("2026-12-10T12:01:00.000Z");
    expect(
      await api.revoke("synthetic-test-header", { receiptId: receipt.id })
    ).toEqual(revoked);
    expect(repository.revocations.size).toBe(1);
    await expect(api.assertCurrentAcceptance(store)).rejects.toMatchObject({
      code: "explicit_acceptance_required",
    });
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
  it.each(["revoked", "expired"])(
    "should refuse a %s signer on challenge, export and withdrawal, and leave the merchant bound",
    async mode => {
      const { api, input, f, store, repository } = setup();
      const receipt = await api.accept("synthetic-test-header", await input());
      if (mode === "revoked") f.actor.revokedAt = TEST_NOW;
      // Expired at the current instant: an interval excludes its end.
      if (mode === "expired") f.actor.expiresAt = TEST_NOW;
      const refused = { code: "authority_required" };
      await expect(
        api.challenge("synthetic-test-header")
      ).rejects.toMatchObject(refused);
      await expect(
        api.exportReceipt("synthetic-test-header", { receiptId: receipt.id })
      ).rejects.toMatchObject(refused);
      await expect(
        api.revoke("synthetic-test-header", { receiptId: receipt.id })
      ).rejects.toMatchObject(refused);
      expect(repository.challenges.size).toBe(1);
      expect(repository.revocations.size).toBe(0);
      // The agreement is the merchant's: one signer losing authority does not undo it.
      expect(await api.assertCurrentAcceptance(store)).toMatchObject({
        receiptId: receipt.id,
      });
    }
  );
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
describe("when a protected route or worker asks whether the merchant is bound", () => {
  it("should answer from the store alone, with no session and no signer", async () => {
    const { api, input, store, authenticate } = setup();
    const receipt = await api.accept("synthetic-test-header", await input());
    authenticate.mockClear();
    authenticate.mockRejectedValue(new Error("no session on this path"));
    expect(await api.assertCurrentAcceptance(store)).toMatchObject({
      receiptId: receipt.id,
    });
    expect(authenticate).not.toHaveBeenCalled();
  });
  it("should accept a colleague's agreement and survive a renewed signer", async () => {
    const { api, input, f, store } = setup();
    const receipt = await api.accept("synthetic-test-header", await input());
    // Another staff member signs in, and the first signer's authority is renewed.
    f.identity.shopifyUserId = "302";
    f.actor.shopifyUserId = "302";
    f.actor.actorReference = "TEST-actor-2";
    f.actor.authorityRevision = "TEST-auth-2";
    expect(await api.assertCurrentAcceptance(store)).toMatchObject({
      receiptId: receipt.id,
    });
  });
  it("should refuse before anyone has accepted", async () => {
    const { api, store } = setup();
    await expect(api.assertCurrentAcceptance(store)).rejects.toMatchObject({
      code: "explicit_acceptance_required",
    });
  });
  it("should refuse after the agreement is withdrawn, and bind again after a new acceptance", async () => {
    const { api, input, store } = setup();
    const first = await api.accept("synthetic-test-header", await input());
    await api.revoke("synthetic-test-header", { receiptId: first.id });
    await expect(api.assertCurrentAcceptance(store)).rejects.toMatchObject({
      code: "explicit_acceptance_required",
    });
    const second = await api.accept("synthetic-test-header", await input());
    expect(await api.assertCurrentAcceptance(store)).toMatchObject({
      receiptId: second.id,
    });
  });
  it("should refuse an agreement made by a previous installation of the store", async () => {
    const { api, input, f, store } = setup();
    const receipt = await api.accept("synthetic-test-header", await input());
    // Uninstalled and installed again: the store row records a new claim time.
    f.binding.sourceClaimedAt = "2026-12-10T11:30:00.000Z";
    f.actor.sourceClaimedAt = "2026-12-10T11:30:00.000Z";
    await expect(api.assertCurrentAcceptance(store)).rejects.toMatchObject({
      code: "explicit_acceptance_required",
    });
    await expect(
      api.exportReceipt("synthetic-test-header", { receiptId: receipt.id })
    ).rejects.toMatchObject({ code: "receipt_unavailable" });
  });
  it("should refuse a store that is not active", async () => {
    const { api, input, repository, store } = setup();
    await api.accept("synthetic-test-header", await input());
    repository.installationActive = false;
    await expect(api.assertCurrentAcceptance(store)).rejects.toMatchObject({
      code: "explicit_acceptance_required",
    });
  });
  it.each([
    ["another organisation", { storeId: 101, organizationId: 202 }],
    ["another store", { storeId: 102, organizationId: 201 }],
  ])("should refuse the same agreement asked for %s", async (_name, key) => {
    const { api, input } = setup();
    await api.accept("synthetic-test-header", await input());
    await expect(api.assertCurrentAcceptance(key)).rejects.toMatchObject({
      code: "explicit_acceptance_required",
    });
  });
  it("should refuse an answer about a different store from the one asked about", async () => {
    const { api, input, repository } = setup();
    await api.accept("synthetic-test-header", await input());
    const answer = repository.currentAcceptance.bind(repository);
    // A repository that ignored the key would answer for the installed store.
    vi.spyOn(repository, "currentAcceptance").mockImplementation(
      (_key, digest) => answer({ storeId: 101, organizationId: 201 }, digest)
    );
    for (const key of [
      { storeId: 101, organizationId: 202 },
      { storeId: 102, organizationId: 201 },
    ])
      await expect(api.assertCurrentAcceptance(key)).rejects.toMatchObject({
        code: "explicit_acceptance_required",
      });
  });
  it.each<[string, (r: MerchantLegalReceipt) => void]>([
    [
      "another store",
      r => {
        r.binding.storeId = 102;
      },
    ],
    [
      "another organisation",
      r => {
        r.binding.organizationId = 202;
      },
    ],
    [
      "another shop domain",
      r => {
        r.binding.shopDomain = "other.myshopify.com";
      },
    ],
    [
      "another Shopify shop id",
      r => {
        r.binding.sourceShopId = "402";
      },
    ],
    [
      "an earlier installation",
      r => {
        r.binding.sourceClaimedAt = "2026-12-10T09:00:00.000Z";
      },
    ],
    [
      "another approved release",
      r => {
        r.release = { ...r.release, version: "TEST-2" };
        r.releaseDigest = legalReleaseDigest(r.release);
      },
    ],
    [
      "a release that does not hash to its digest",
      r => {
        r.release.version = "TEST-forged";
      },
    ],
    [
      "an acceptance before the release took effect",
      r => {
        r.acceptedAt = "2026-12-10T10:59:59.999Z";
      },
    ],
    [
      "a malformed receipt",
      r => {
        Reflect.set(r, "extra", true);
      },
    ],
  ])(
    "should refuse a receipt for %s even when the repository returns it",
    async (_name, change) => {
      const { api, input, store, repository } = setup();
      const receipt = await api.accept("synthetic-test-header", await input());
      const wrong = structuredClone(receipt);
      change(wrong);
      vi.spyOn(repository, "currentAcceptance").mockResolvedValue({
        installation: repository.installation(),
        receipt: wrong,
      });
      await expect(api.assertCurrentAcceptance(store)).rejects.toMatchObject({
        code: "explicit_acceptance_required",
      });
    }
  );
  it.each([
    ["no key", undefined],
    ["a store id as text", { storeId: "101", organizationId: 201 }],
    ["no organisation", { storeId: 101 }],
    ["an extra field", { storeId: 101, organizationId: 201, receiptId: "x" }],
    ["a zero id", { storeId: 0, organizationId: 201 }],
  ])("should refuse %s without reading anything", async (_name, key) => {
    const { api, input, verifyCurrent } = setup();
    await api.accept("synthetic-test-header", await input());
    verifyCurrent.mockClear();
    await expect(api.assertCurrentAcceptance(key)).rejects.toMatchObject({
      code: "explicit_acceptance_required",
    });
    expect(verifyCurrent).not.toHaveBeenCalled();
  });
  it("should refuse when the release is no longer approved", async () => {
    const { api, input, store, verifyCurrent, setClock } = setup();
    await api.accept("synthetic-test-header", await input());
    verifyCurrent.mockResolvedValue(false);
    // Past the reuse period, so the release is verified again.
    setClock("2026-12-10T12:05:00.000Z");
    await expect(api.assertCurrentAcceptance(store)).rejects.toMatchObject({
      code: "approval_invalid",
    });
  });
  it("should surface a static code, never the text of a failed read", async () => {
    const { api, input, store, repository } = setup();
    await api.accept("synthetic-test-header", await input());
    vi.spyOn(repository, "currentAcceptance").mockRejectedValue(
      new Error("synthetic-private-database-detail")
    );
    const failure = await api.assertCurrentAcceptance(store).catch(e => e);
    expect(failure).toMatchObject({ code: "legal_service_unavailable" });
    expect(String(failure.message)).not.toContain("synthetic-private");
  });
  it("should take no lock", async () => {
    const { api, input, store, repository } = setup();
    await api.accept("synthetic-test-header", await input());
    const locked = vi.spyOn(repository, "withLockedStore");
    await api.assertCurrentAcceptance(store);
    expect(locked).not.toHaveBeenCalled();
  });
});
describe("when the release is verified for many requests", () => {
  it("should ask the approval authority once for a challenge and many checks, and again to accept", async () => {
    const { api, challenge, input, store, verifyCurrent, read } = setup();
    await challenge();
    expect(verifyCurrent).toHaveBeenCalledTimes(12);
    expect(read).toHaveBeenCalledTimes(LEGAL_DOCUMENTS.length);
    const receipt = await api.accept("synthetic-test-header", await input());
    // The binding act verifies afresh; issuing its challenge did not.
    expect(verifyCurrent).toHaveBeenCalledTimes(24);
    for (let i = 0; i < 10; i += 1)
      expect(await api.assertCurrentAcceptance(store)).toMatchObject({
        receiptId: receipt.id,
      });
    expect(verifyCurrent).toHaveBeenCalledTimes(24);
  });
  it("should never call the approval authority or the artifact store under a store lock", async () => {
    const { api, input, store, verifyCurrent, read } = setup();
    const receipt = await api.accept("synthetic-test-header", await input());
    await api.assertCurrentAcceptance(store);
    await api.exportReceipt("synthetic-test-header", { receiptId: receipt.id });
    await api.revoke("synthetic-test-header", { receiptId: receipt.id });
    // Each mock throws when called under a lock; every call above succeeded.
    for (const result of [...verifyCurrent.mock.results, ...read.mock.results])
      expect(result.type).toBe("return");
    expect(verifyCurrent.mock.calls.length).toBeGreaterThan(0);
  });
  it("should refuse an acceptance once the approval is withdrawn, and stop honouring the release at once", async () => {
    const { api, input, store, verifyCurrent, repository } = setup();
    await api.accept("synthetic-test-header", await input());
    const pending = await input();
    expect(await api.assertCurrentAcceptance(store)).toBeDefined();
    // Withdrawn at the approval authority; the stored record is unchanged.
    verifyCurrent.mockResolvedValue(false);
    await expect(
      api.accept("synthetic-test-header", pending)
    ).rejects.toMatchObject({
      code: "approval_invalid",
    });
    expect(
      repository.challenges.get(pending.challengeId)?.consumedAt
    ).toBeNull();
    // The refused fresh verification ends the reuse of the earlier one now,
    // not when the reuse period runs out.
    await expect(api.assertCurrentAcceptance(store)).rejects.toMatchObject({
      code: "approval_invalid",
    });
  });
  it("should refuse when the release is replaced between verification and the lock", async () => {
    const { api, input, f, repository } = setup();
    const pending = await input();
    const transaction = repository.withLockedStore.bind(repository);
    vi.spyOn(repository, "withLockedStore").mockImplementation(
      (identity, work) => {
        f.record.release.version = "TEST-2";
        f.approve();
        return transaction(identity, work);
      }
    );
    await expect(
      api.accept("synthetic-test-header", pending)
    ).rejects.toMatchObject({
      code: "legal_release_held",
    });
    expect(repository.receipts.size).toBe(0);
    expect(
      repository.challenges.get(pending.challengeId)?.consumedAt
    ).toBeNull();
  });
  it("should refuse when an approval in the stored record changes between verification and the lock", async () => {
    const { api, f, repository } = setup();
    const transaction = repository.withLockedStore.bind(repository);
    vi.spyOn(repository, "withLockedStore").mockImplementation(
      (identity, work) => {
        // Same release, so the same release digest; only an approval differs.
        f.record.approvals[0].revokedAt = TEST_NOW;
        return transaction(identity, work);
      }
    );
    await expect(api.challenge("synthetic-test-header")).rejects.toMatchObject({
      code: "legal_release_held",
    });
    expect(repository.challenges.size).toBe(0);
  });
});
describe("when the merchant has already accepted the current release", () => {
  it("should refuse a second acceptance and leave its challenge unused", async () => {
    const { api, input, repository } = setup();
    await api.accept("synthetic-test-header", await input());
    const second = await input();
    await expect(
      api.accept("synthetic-test-header", second)
    ).rejects.toMatchObject({
      code: "already_accepted",
    });
    expect(repository.receipts.size).toBe(1);
    expect(
      repository.challenges.get(second.challengeId)?.consumedAt
    ).toBeNull();
  });
  it("should refuse a colleague's second acceptance too", async () => {
    const { api, input, f, repository } = setup();
    await api.accept("synthetic-test-header", await input());
    f.identity.shopifyUserId = "302";
    f.actor.shopifyUserId = "302";
    f.actor.actorReference = "TEST-actor-2";
    await expect(
      api.accept("synthetic-test-header", await input())
    ).rejects.toMatchObject({ code: "already_accepted" });
    expect(repository.receipts.size).toBe(1);
  });
  it("should accept after a previous installation's agreement", async () => {
    const { api, input, f, repository } = setup();
    await api.accept("synthetic-test-header", await input());
    f.binding.sourceClaimedAt = "2026-12-10T11:30:00.000Z";
    f.actor.sourceClaimedAt = "2026-12-10T11:30:00.000Z";
    await expect(
      api.accept("synthetic-test-header", await input())
    ).resolves.toBeDefined();
    expect(repository.receipts.size).toBe(2);
  });
});
describe("when a challenge is presented by someone other than the person it was issued to", () => {
  it("should refuse a colleague with the same authority revision", async () => {
    const { api, input, f, repository } = setup();
    const issued = await input();
    // A second staff member, authorised under the same authority revision.
    f.identity.shopifyUserId = "302";
    f.actor.shopifyUserId = "302";
    f.actor.actorReference = "TEST-actor-2";
    await expect(
      api.accept("synthetic-test-header", issued)
    ).rejects.toMatchObject({
      code: "challenge_invalid",
    });
    expect(repository.receipts.size).toBe(0);
    expect(
      repository.challenges.get(issued.challengeId)?.consumedAt
    ).toBeNull();
  });
});
describe("when a challenge was issued for an earlier release", () => {
  it("should refuse it even when the request names the new release", async () => {
    const { api, input, f, repository } = setup();
    const issued = await input();
    f.record.release.version = "TEST-2";
    f.approve();
    const current = await api.challenge("synthetic-test-header");
    await expect(
      api.accept("synthetic-test-header", {
        ...issued,
        releaseVersion: current.release.version,
        releaseDigest: current.releaseDigest,
      })
    ).rejects.toMatchObject({ code: "challenge_invalid" });
    expect(repository.receipts.size).toBe(0);
  });
});
describe("when a release is corrected without changing its version label", () => {
  it("should refuse a challenge issued for the earlier content", async () => {
    const { api, input, f, repository } = setup();
    const issued = await input();
    // Same version label, corrected document: a different release digest.
    f.documents.dpa = new TextEncoder().encode(
      "SYNTHETIC TEST ONLY dpa corrected\n"
    );
    f.record.release.documents.dpa.sha256 = legalContentHash(f.documents.dpa);
    f.approve();
    const current = await api.challenge("synthetic-test-header");
    expect(current.release.version).toBe(issued.releaseVersion);
    expect(current.releaseDigest).not.toBe(issued.releaseDigest);
    await expect(
      api.accept("synthetic-test-header", {
        ...issued,
        releaseDigest: current.releaseDigest,
      })
    ).rejects.toMatchObject({ code: "challenge_invalid" });
    expect(repository.receipts.size).toBe(0);
  });
  it("should refuse a stored challenge whose version label disagrees with its release", async () => {
    const { api, input, repository } = setup();
    const issued = await input();
    repository.challenges.get(issued.challengeId)!.releaseVersion =
      "TEST-other";
    await expect(
      api.accept("synthetic-test-header", issued)
    ).rejects.toMatchObject({
      code: "challenge_invalid",
    });
    expect(repository.receipts.size).toBe(0);
  });
});
describe("when a signer's authority expires while it is being read", () => {
  it.each(["challenge", "export", "withdraw"])(
    "should refuse to %s",
    async action => {
      const { api, input, f, repository, setClock } = setup();
      const receipt = await api.accept("synthetic-test-header", await input());
      f.actor.expiresAt = "2026-12-10T12:00:01.000Z";
      const transaction = repository.withLockedStore.bind(repository);
      vi.spyOn(repository, "withLockedStore").mockImplementation(
        (identity, work) =>
          transaction(identity, tx =>
            work({
              ...tx,
              actorAuthority: async () => {
                const value = await tx.actorAuthority();
                setClock("2026-12-10T12:00:01.000Z");
                return value;
              },
            })
          )
      );
      const run =
        action === "challenge"
          ? api.challenge("synthetic-test-header")
          : action === "export"
            ? api.exportReceipt("synthetic-test-header", {
                receiptId: receipt.id,
              })
            : api.revoke("synthetic-test-header", { receiptId: receipt.id });
      await expect(run).rejects.toMatchObject({ code: "authority_required" });
      expect(repository.challenges.size).toBe(1);
      expect(repository.revocations.size).toBe(0);
    }
  );
});
describe("when no release is configured", () => {
  it("should hold every action rather than report the service unavailable", async () => {
    const { api, repository, store, verifyCurrent } = setup();
    vi.spyOn(repository, "currentReleaseRecord").mockResolvedValue(undefined);
    await expect(api.challenge("synthetic-test-header")).rejects.toMatchObject({
      code: "legal_release_held",
    });
    await expect(api.assertCurrentAcceptance(store)).rejects.toMatchObject({
      code: "legal_release_held",
    });
    expect(repository.challenges.size).toBe(0);
    expect(verifyCurrent).not.toHaveBeenCalled();
  });
});
