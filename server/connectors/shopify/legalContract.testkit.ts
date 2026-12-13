import {
  LEGAL_DECISIONS,
  LEGAL_DOCUMENTS,
  type LegalApproval,
  type LegalChallenge,
  type LegalInstallation,
  type LegalRelease,
  type LegalReleaseRecord,
  type LegalRepository,
  type LegalStoreIdentity,
  type LegalStoreKey,
  type MerchantAuthority,
  type MerchantBinding,
  type MerchantLegalReceipt,
  type MerchantLegalRevocation,
} from "./legalContractTypes";
import { legalContentHash, legalReleaseDigest } from "./legalRelease";

/** TEST ONLY: synthetic metadata, never an approval fixture for deployment. */
export const TEST_NOW = "2026-12-10T12:00:00.000Z";
export function legalFixture() {
  const documents = Object.fromEntries(
    LEGAL_DOCUMENTS.map(kind => [
      kind,
      new TextEncoder().encode(`SYNTHETIC TEST ONLY ${kind}\n`),
    ])
  ) as Record<(typeof LEGAL_DOCUMENTS)[number], Uint8Array>;
  const release: LegalRelease = {
    schemaVersion: 1,
    version: "TEST-1",
    status: "approved",
    effectiveAt: "2026-12-10T11:00:00.000Z",
    expiresAt: "2026-12-11T12:00:00.000Z",
    target: {
      sourceSha: "1".repeat(40),
      sourceTree: "2".repeat(40),
      configSha256: "3".repeat(64),
    },
    scope: {
      service: "shopify-scope-a",
      permissions: ["read_orders"],
      orderWindowDays: 60,
      financialTerminalEligibilityDays: 90,
      caseAccess: "view-only",
      fundsMovement: false,
      onwardModelProcessing: false,
      launchBilling: false,
    },
    documents: Object.fromEntries(
      LEGAL_DOCUMENTS.map(kind => [
        kind,
        { version: "TEST-1", sha256: legalContentHash(documents[kind]) },
      ])
    ) as LegalRelease["documents"],
  };
  const record: LegalReleaseRecord = { release, approvals: [] };
  function approve() {
    record.approvals = (["legal", "business_owner"] as const).flatMap(role =>
      LEGAL_DECISIONS.map(
        decision =>
          ({
            decision,
            role,
            subjectReference: `TEST-${role}`,
            outcome: "accept",
            privateReference: `PRV-TEST-${role}-${decision}`,
            permissions: ["publication", "merchant-acceptance"],
            releaseDigest: legalReleaseDigest(record.release),
            approvedAt: "2026-12-10T11:00:00.000Z",
            expiresAt: "2026-12-11T12:00:00.000Z",
            revokedAt: null,
          }) satisfies LegalApproval
      )
    );
  }
  approve();
  const identity: LegalStoreIdentity = {
    storeId: 101,
    organizationId: 201,
    shopDomain: "synthetic.myshopify.com",
    shopifyUserId: "301",
  };
  const binding: MerchantBinding = {
    storeId: identity.storeId,
    organizationId: identity.organizationId,
    shopDomain: identity.shopDomain,
    installationReference: "TEST-install-1",
    merchantReference: "TEST-merchant-1",
    sourceShopId: "401",
    sourceClaimedAt: "2026-12-10T10:00:00.000Z",
    status: "active",
  };
  const actor: MerchantAuthority = {
    ...binding,
    shopifyUserId: identity.shopifyUserId,
    actorReference: "TEST-actor-1",
    authorityRevision: "TEST-auth-1",
    canAcceptContract: true,
    authorizedAt: "2026-12-10T11:00:00.000Z",
    expiresAt: "2026-12-11T12:00:00.000Z",
    revokedAt: null,
  };
  return { documents, record, approve, identity, binding, actor };
}
export class TestLegalRepository implements LegalRepository {
  challenges = new Map<string, LegalChallenge>();
  receipts = new Map<string, MerchantLegalReceipt>();
  revocations = new Map<string, MerchantLegalRevocation>();
  failReceipt = false;
  /** The store and its organisation are active (installed, not redacting, not being deleted). */
  installationActive = true;
  /** True while a store lock is held: nothing may call outside the database then. */
  inLock = false;
  private pending: Promise<unknown> = Promise.resolve();
  constructor(public fixture = legalFixture()) {}
  /** The store row's current installation, as the fixture binding records it. */
  installation(): LegalInstallation {
    const b = this.fixture.binding;
    return {
      storeId: b.storeId,
      organizationId: b.organizationId,
      shopDomain: b.shopDomain,
      sourceShopId: b.sourceShopId,
      sourceClaimedAt: b.sourceClaimedAt,
    };
  }
  /** The newest unwithdrawn receipt binding this installation to the release. */
  private currentOf(installation: LegalInstallation, releaseDigest: string) {
    const matching = [...this.receipts.values()].filter(
      r =>
        r.binding.storeId === installation.storeId &&
        r.binding.organizationId === installation.organizationId &&
        r.binding.sourceShopId === installation.sourceShopId &&
        r.binding.sourceClaimedAt === installation.sourceClaimedAt &&
        r.releaseDigest === releaseDigest &&
        !this.revocations.has(r.id)
    );
    matching.sort((x, y) =>
      x.acceptedAt === y.acceptedAt
        ? y.id.localeCompare(x.id)
        : y.acceptedAt.localeCompare(x.acceptedAt)
    );
    return structuredClone(matching[0] ?? null);
  }
  /** Unknown, as the repository contract says: the service must parse it. */
  async currentReleaseRecord(): Promise<unknown> {
    return structuredClone(this.fixture.record);
  }
  async currentAcceptance(key: LegalStoreKey, releaseDigest: string) {
    const installation = this.installation();
    if (
      !this.installationActive ||
      key.storeId !== installation.storeId ||
      key.organizationId !== installation.organizationId
    )
      return { installation: null, receipt: null };
    return {
      installation,
      receipt: this.currentOf(installation, releaseDigest),
    };
  }
  withLockedStore<T>(
    identity: LegalStoreIdentity,
    work: Parameters<LegalRepository["withLockedStore"]>[1]
  ): Promise<T> {
    const operation = this.pending.then(async () => {
      const saved = structuredClone({
        challenges: this.challenges,
        receipts: this.receipts,
        revocations: this.revocations,
      });
      this.inLock = true;
      try {
        return await work({
          releaseRecord: async () => structuredClone(this.fixture.record),
          binding: async () => this.fixture.binding,
          currentReceipt: async releaseDigest =>
            this.currentOf(this.installation(), releaseDigest),
          actorAuthority: async () => this.fixture.actor,
          insertChallenge: async c => {
            this.challenges.set(c.id, structuredClone(c));
          },
          challenge: async id =>
            structuredClone(this.challenges.get(id) ?? null),
          consumeChallenge: async (id, time) => {
            const c = this.challenges.get(id);
            if (!c || c.consumedAt !== null) return false;
            c.consumedAt = time;
            return true;
          },
          insertReceipt: async r => {
            if (this.failReceipt) throw new Error("synthetic failure");
            this.receipts.set(r.id, structuredClone(r));
          },
          receipt: async id => structuredClone(this.receipts.get(id) ?? null),
          revocation: async id =>
            structuredClone(this.revocations.get(id) ?? null),
          insertRevocation: async r => {
            this.revocations.set(r.receiptId, structuredClone(r));
          },
        });
      } catch (error) {
        this.challenges = saved.challenges;
        this.receipts = saved.receipts;
        this.revocations = saved.revocations;
        throw error;
      } finally {
        this.inLock = false;
      }
    });
    this.pending = operation.catch(() => undefined);
    return operation as Promise<T>;
  }
}
