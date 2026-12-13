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
    /** No store row at all. */
    noStore?: boolean;
    org?: Record<string, unknown>;
    noOrg?: boolean;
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
      organizations: overrides.noOrg
        ? []
        : [{ deletionState: "active", ...overrides.org }],
      shopify_connector_stores: overrides.noStore
        ? []
        : [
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
  const db = script.db as Pick<DbTransaction, "select"> & {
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
    "organisation-deleting",
  ])("should refuse %s source state", async mode => {
    const store =
      mode === "changed-installation"
        ? { claimedAt: new Date("2026-12-10T11:30:00.000Z") }
        : mode === "wrong-shop"
          ? { shopId: "999" }
          : mode === "privacy-fence"
            ? { privacyRedactionState: "customer_redacting" }
            : mode === "organisation-deleting"
              ? {}
              : { status: mode };
    const org =
      mode === "organisation-deleting" ? { deletionState: "deleting" } : {};
    const { f, repository, script } = setup({ store, org });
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
    const challengeRead = script.ops.find(
      op => op.kind === "select" && op.table === "shopify_legal_challenges"
    )!;
    expect(challengeRead.where?.params).toEqual([
      challengeId,
      f.identity.storeId,
      f.identity.organizationId,
    ]);
    expect(challengeRead.locked).toBe(true);
    const update = script.ops.find(op => op.kind === "update")!;
    expect(update.where?.sql).toContain("is null");
    expect(update.where?.params).toEqual([
      challengeId,
      f.identity.storeId,
      f.identity.organizationId,
    ]);
    const insert = script.ops.find(op => op.kind === "insert")!;
    expect(insert.txId).toBe(update.txId);
    // The installation and release are columns, copied from the receipt itself.
    expect(insert.data).toEqual({
      id: receipt.id,
      challengeId,
      storeId: f.identity.storeId,
      organizationId: f.identity.organizationId,
      releaseDigest: receipt.releaseDigest,
      sourceShopId: receipt.binding.sourceShopId,
      sourceClaimedAt: receipt.binding.sourceClaimedAt,
      acceptedAt: receipt.acceptedAt,
      record: receipt,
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
  it.each([
    ["another store", { storeId: 102 }],
    ["another organisation", { organizationId: 202 }],
    ["another Shopify shop id", { sourceShopId: "402" }],
    ["another installation", { sourceClaimedAt: "2026-12-10T09:00:00.000Z" }],
  ])(
    "should refuse a receipt describing %s and write nothing",
    async (_name, change) => {
      const { f, repository, receipt, script } = setup();
      await expect(
        repository.withLockedStore(f.identity, async tx => {
          await tx.consumeChallenge(challengeId, TEST_NOW);
          await tx.insertReceipt({
            ...receipt,
            binding: { ...receipt.binding, ...change },
          });
        })
      ).rejects.toMatchObject({ code: "challenge_invalid" });
      expect(script.ops.some(op => op.kind === "insert")).toBe(false);
      expect(
        script.committed().filter(op => op.kind !== "select")
      ).toHaveLength(0);
    }
  );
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
  it("should find the installation's current receipt with a locking read inside the transaction", async () => {
    const { f, repository, script, receipt } = setup();
    let found: unknown;
    await repository.withLockedStore(f.identity, async tx => {
      found = await tx.currentReceipt(receipt.releaseDigest);
    });
    expect(found).toEqual(receipt);
    const read = script.ops.find(
      op => op.kind === "select" && op.table === "shopify_legal_receipts"
    )!;
    expect(read.locked).toBe(true);
    expect(read.txId).not.toBeNull();
    expect(read.limit).toBe(1);
    expect(read.fields).toEqual(["record"]);
    expect(read.where?.params).toEqual([
      f.identity.storeId,
      f.identity.organizationId,
      receipt.releaseDigest,
      f.binding.sourceShopId,
      f.binding.sourceClaimedAt,
      f.identity.storeId,
      f.identity.organizationId,
    ]);
    // A withdrawn receipt is not current; a withdrawal counts only within the tenant pair.
    expect(read.where?.sql).toContain(
      "not exists (select 1 from `shopify_legal_revocations` where (`shopify_legal_revocations`.`receiptId` = `shopify_legal_receipts`.`id` and `shopify_legal_revocations`.`storeId` = ? and `shopify_legal_revocations`.`organizationId` = ?))"
    );
  });
});
describe("when a protected route or worker reads whether the merchant is bound", () => {
  it("should read the current release without a lock or a transaction", async () => {
    const { f, repository, script } = setup();
    expect(await repository.currentReleaseRecord()).toEqual(f.record);
    expect(script.ops).toHaveLength(1);
    expect(script.ops[0]).toMatchObject({
      kind: "select",
      table: "shopify_legal_current_release",
      locked: false,
      txId: null,
      limit: 1,
      fields: ["record"],
    });
    expect(script.ops[0].where?.params).toEqual([1]);
  });
  it("should read the organisation, the store and its current receipt, all within the tenant pair and unlocked", async () => {
    const { f, repository, script, receipt } = setup();
    const answer = await repository.currentAcceptance(
      {
        storeId: f.identity.storeId,
        organizationId: f.identity.organizationId,
      },
      receipt.releaseDigest
    );
    expect(answer).toEqual({
      installation: {
        storeId: f.identity.storeId,
        organizationId: f.identity.organizationId,
        shopDomain: f.identity.shopDomain,
        sourceShopId: f.binding.sourceShopId,
        sourceClaimedAt: f.binding.sourceClaimedAt,
      },
      receipt,
    });
    expect(script.ops.map(op => op.table)).toEqual([
      "organizations",
      "shopify_connector_stores",
      "shopify_legal_receipts",
    ]);
    for (const op of script.ops) {
      expect(op.locked).toBe(false);
      expect(op.txId).toBeNull();
      expect(op.limit).toBe(1);
    }
    expect(script.ops[0].where?.params).toEqual([f.identity.organizationId]);
    expect(script.ops[1].where?.params).toEqual([
      f.identity.storeId,
      f.identity.organizationId,
    ]);
    expect(script.ops[1].fields).toEqual(
      expect.arrayContaining([
        "claimedAt",
        "shopId",
        "status",
        "privacyRedactionState",
      ])
    );
    expect(script.ops[2].where?.params).toEqual([
      f.identity.storeId,
      f.identity.organizationId,
      receipt.releaseDigest,
      f.binding.sourceShopId,
      f.binding.sourceClaimedAt,
      f.identity.storeId,
      f.identity.organizationId,
    ]);
    expect(script.ops[2].where?.sql).toContain("not exists");
  });
  it.each([
    ["no organisation", { noOrg: true }],
    ["an organisation being deleted", { org: { deletionState: "deleting" } }],
    ["no store", { noStore: true }],
    ["an uninstalled store", { store: { status: "uninstalled" } }],
    ["a store being redacted", { store: { status: "redacting" } }],
    [
      "a privacy fence",
      { store: { privacyRedactionState: "customer_redacting" } },
    ],
    ["no claim time", { store: { claimedAt: null } }],
    ["another tenant's row", { store: { organizationId: 999 } }],
  ])(
    "should report no installation, and read no receipt, for %s",
    async (_name, overrides) => {
      const { f, repository, script, receipt } = setup(overrides);
      expect(
        await repository.currentAcceptance(
          {
            storeId: f.identity.storeId,
            organizationId: f.identity.organizationId,
          },
          receipt.releaseDigest
        )
      ).toEqual({ installation: null, receipt: null });
      expect(script.ops.some(op => op.table === "shopify_legal_receipts")).toBe(
        false
      );
    }
  );
});
