import { describe, expect, it } from "vitest";
import type { DbTransaction } from "../../db";
import { legalFixture, TEST_NOW } from "./legalContract.testkit";
import { createShopifyLegalSqlRepository } from "./legalSqlRepository";
import { scriptedDb } from "./scriptedDb.testkit";
import type {
  LegalChallenge,
  MerchantLegalReceipt,
} from "./legalContractTypes";

const challengeId = "00000000-0000-4000-8000-000000000001";
function setup(
  overrides: {
    store?: Record<string, unknown>;
    actor?: Record<string, unknown>;
    consumed?: number;
    insertFail?: boolean;
  } = {}
) {
  const f = legalFixture();
  const challenge: LegalChallenge = {
    id: challengeId,
    releaseDigest: f.record.approvals[0].releaseDigest,
    releaseVersion: f.record.release.version,
    binding: f.binding,
    actorReference: f.actor.actorReference,
    shopifyUserId: f.identity.shopifyUserId,
    authorityRevision: f.actor.authorityRevision,
    issuedAt: TEST_NOW,
    expiresAt: "2026-12-10T12:05:00.000Z",
    consumedAt: null,
  };
  const receipt: MerchantLegalReceipt = {
    schemaVersion: 1,
    id: "00000000-0000-4000-8000-000000000002",
    releaseDigest: challenge.releaseDigest,
    release: f.record.release,
    binding: f.binding,
    actorReference: f.actor.actorReference,
    shopifyUserId: f.actor.shopifyUserId,
    authorityRevision: f.actor.authorityRevision,
    acceptedAt: TEST_NOW,
    method: "explicit-challenge",
  };
  const script = scriptedDb({
    standing: {
      shopify_legal_current_release: [{ record: f.record }],
      organizations: [{ deletionState: "active" }],
      shopify_connector_stores: [
        {
          id: f.identity.storeId,
          organizationId: f.identity.organizationId,
          shopDomain: f.identity.shopDomain,
          shopId: f.binding.sourceShopId,
          claimedAt: new Date(f.binding.sourceClaimedAt),
          status: "active",
          privacyRedactionState: "active",
          ...overrides.store,
        },
      ],
      shopify_legal_merchant_authorities: [
        { record: { ...f.actor, ...overrides.actor } },
      ],
      shopify_legal_challenges: [{ record: challenge, consumedAt: null }],
      shopify_legal_receipts: [{ record: receipt }],
      shopify_legal_revocations: [],
    },
    update: { shopify_legal_challenges: [overrides.consumed ?? 1] },
    insert: {
      shopify_legal_receipts: overrides.insertFail
        ? [new Error("synthetic insert failure")]
        : [1],
    },
  });
  // Scripted DB models SQL and rollback, NOT a live engine or TiDB isolation proof.
  const db = script.db as {
    transaction<T>(work: (tx: DbTransaction) => Promise<T>): Promise<T>;
  };
  return {
    f,
    script,
    challenge,
    receipt,
    repository: createShopifyLegalSqlRepository(db),
  };
}
describe("when the bounded legal SQL repository is used explicitly", () => {
  it("should lock current release then organization, source store and actor within tenant scope", async () => {
    const { f, script, repository } = setup();
    await repository.withLockedStore(f.identity, async tx => {
      expect(await tx.releaseRecord()).toEqual(f.record);
      expect(await tx.binding()).toEqual(f.binding);
      expect(await tx.actorAuthority()).toEqual(f.actor);
    });
    expect(script.ops.map(op => op.table)).toEqual([
      "shopify_legal_current_release",
      "organizations",
      "shopify_connector_stores",
      "shopify_legal_merchant_authorities",
    ]);
    for (const op of script.ops) {
      expect(op.locked).toBe(true);
      expect(op.limit).toBe(1);
      expect(op.txId).not.toBeNull();
    }
    expect(script.ops[2].where?.params).toEqual([
      f.identity.storeId,
      f.identity.organizationId,
      f.identity.shopDomain,
    ]);
    expect(script.ops[3].where?.params).toEqual([
      f.identity.storeId,
      f.identity.organizationId,
      f.identity.shopifyUserId,
    ]);
  });
  it.each([
    "uninstalled",
    "redacting",
    "changed-installation",
    "wrong-shop",
    "privacy-fence",
  ])("should refuse %s source state", async mode => {
    const store =
      mode === "changed-installation"
        ? { claimedAt: new Date("2026-12-10T11:30:00.000Z") }
        : mode === "wrong-shop"
          ? { shopId: "999" }
          : mode === "privacy-fence"
            ? { privacyRedactionState: "customer_redacting" }
            : { status: mode };
    const { f, repository, script } = setup({ store });
    await expect(
      repository.withLockedStore(f.identity, async () => true)
    ).rejects.toMatchObject({ code: "authority_required" });
    expect(script.committed()).toHaveLength(0);
  });
  it("should condition nonce consume on tenant and NULL consumption and pair receipt in one transaction", async () => {
    const { f, repository, script, receipt } = setup();
    await repository.withLockedStore(f.identity, async tx => {
      await tx.challenge(challengeId);
      expect(await tx.consumeChallenge(challengeId, TEST_NOW)).toBe(true);
      await tx.insertReceipt(receipt);
      await tx.receipt(receipt.id);
      await tx.revocation(receipt.id);
    });
    const update = script.ops.find(op => op.kind === "update")!;
    expect(update.where?.sql).toContain("is null");
    expect(update.where?.params).toEqual([
      challengeId,
      f.identity.storeId,
      f.identity.organizationId,
    ]);
    const insert = script.ops.find(op => op.kind === "insert")!;
    expect(insert.txId).toBe(update.txId);
    expect(insert.data).toMatchObject({
      challengeId,
      storeId: f.identity.storeId,
      organizationId: f.identity.organizationId,
    });
    for (const read of script.ops.filter(
      op =>
        ["shopify_legal_receipts", "shopify_legal_revocations"].includes(
          op.table
        ) && op.kind === "select"
    )) {
      expect(read.where?.params?.slice(-2)).toEqual([
        f.identity.storeId,
        f.identity.organizationId,
      ]);
      expect(read.locked).toBe(true);
      expect(read.limit).toBe(1);
    }
  });
  it("should refuse insert without successful nonce consumption", async () => {
    const { f, repository, receipt, script } = setup({ consumed: 0 });
    await expect(
      repository.withLockedStore(f.identity, async tx => {
        expect(await tx.consumeChallenge(challengeId, TEST_NOW)).toBe(false);
        await tx.insertReceipt(receipt);
      })
    ).rejects.toMatchObject({ code: "challenge_invalid" });
    expect(script.committed()).toHaveLength(0);
  });
  it("should roll back consumed nonce if SQL insert fails", async () => {
    const { f, repository, receipt, script } = setup({ insertFail: true });
    await expect(
      repository.withLockedStore(f.identity, async tx => {
        await tx.consumeChallenge(challengeId, TEST_NOW);
        await tx.insertReceipt(receipt);
      })
    ).rejects.toThrow("synthetic insert failure");
    expect(script.committed()).toHaveLength(0);
  });
});
