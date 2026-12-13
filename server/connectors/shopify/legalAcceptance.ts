import { randomUUID } from "node:crypto";
import { z } from "zod";
import { authenticateShopifyEmbeddedRequest } from "./embeddedAuth";
import {
  LEGAL_DOCUMENTS,
  legalChallengeSchema,
  legalStoreKeySchema,
  merchantLegalReceiptSchema,
  merchantLegalRevocationSchema,
  merchantAuthoritySchema,
  merchantBindingSchema,
  releaseRecordSchema,
  ShopifyLegalGateError,
  type LegalDocumentKind,
  type LegalInstallation,
  type LegalRepository,
  type LegalTransaction,
  type LegalStoreIdentity,
  type MerchantBinding,
  type MerchantLegalReceipt,
} from "./legalContractTypes";
import {
  activeInterval,
  boundedLegalRead,
  createLegalReleaseVerifier,
  legalRecordDigest,
  legalReleaseDigest,
  type LegalReleaseDependencies,
  type VerifiedLegalRelease,
} from "./legalRelease";

const acceptInput = z
  .object({
    challengeId: z.string().uuid(),
    releaseVersion: z.string().min(1).max(96),
    releaseDigest: z.string().regex(/^[a-f0-9]{64}$/),
    agree: z.literal(true),
  })
  .strict();
const receiptInput = z.object({ receiptId: z.string().uuid() }).strict();
const CHALLENGE_TTL_MS = 300_000;
export interface LegalAcceptanceDependencies extends LegalReleaseDependencies {
  repository: LegalRepository;
  /** Tests only. Production default is the existing signed-shop + LIVE current-staff source authority. */
  authenticate?: (
    authorization: string | undefined
  ) => Promise<LegalStoreIdentity>;
  now?: () => Date;
}
function installationOf(binding: MerchantBinding): LegalInstallation {
  return {
    storeId: binding.storeId,
    organizationId: binding.organizationId,
    shopDomain: binding.shopDomain,
    sourceShopId: binding.sourceShopId,
    sourceClaimedAt: binding.sourceClaimedAt,
  };
}
/**
 * The receipt, when it binds this installation to this verified release: the
 * exact release, accepted while it was in force, on the same store and the same
 * installation (Shopify's shop id and the store's claim time). Who accepted it
 * does not matter here: the agreement is the merchant's.
 */
function bindingReceipt(
  raw: unknown,
  installation: LegalInstallation,
  approved: VerifiedLegalRelease
): MerchantLegalReceipt | null {
  const parsed = merchantLegalReceiptSchema.safeParse(raw);
  if (!parsed.success) return null;
  const receipt = parsed.data,
    b = receipt.binding;
  return receipt.releaseDigest === approved.digest &&
    legalReleaseDigest(receipt.release) === receipt.releaseDigest &&
    b.storeId === installation.storeId &&
    b.organizationId === installation.organizationId &&
    b.shopDomain === installation.shopDomain &&
    b.sourceShopId === installation.sourceShopId &&
    b.sourceClaimedAt === installation.sourceClaimedAt &&
    activeInterval(
      receipt.release.effectiveAt,
      receipt.release.expiresAt,
      receipt.acceptedAt
    )
    ? receipt
    : null;
}
/** No app registration, install handler, feature switch or acceptance side effect at import time. */
export function createShopifyLegalAcceptance(
  deps: LegalAcceptanceDependencies
) {
  const now = deps.now ?? (() => new Date());
  const authenticate =
    deps.authenticate ??
    (authorization =>
      authenticateShopifyEmbeddedRequest(
        authorization,
        {},
        { freshness: "live" }
      ));
  const at = () => now().toISOString();
  const verifier = createLegalReleaseVerifier(deps, now);
  /** The approval authority and the artifact store are outside calls: never made under a lock. */
  async function currentRelease(fresh: boolean) {
    return verifier.verify(
      await boundedLegalRead(deps.repository.currentReleaseRecord()),
      { fresh }
    );
  }
  async function guard<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ShopifyLegalGateError) throw error;
      // Provider/database errors may contain private data; never expose their cause/message.
      throw new ShopifyLegalGateError("legal_service_unavailable");
    }
  }
  /** A signer's action, under the store lock. */
  function signed<T>(
    authorization: string | undefined,
    work: (tx: LegalTransaction, identity: LegalStoreIdentity) => Promise<T>
  ) {
    return guard(async () => {
      // No store, organization, actor, timestamp or authority field comes from merchant input.
      const identity = await authenticate(authorization);
      return deps.repository.withLockedStore(identity, tx =>
        work(tx, identity)
      );
    });
  }
  /**
   * A signer's action on the current release: verified before the lock is
   * taken, then confirmed unchanged under it. A release replaced in between
   * refuses, and the caller tries again against the new one.
   */
  function signedOnRelease<T>(
    authorization: string | undefined,
    fresh: boolean,
    work: (
      tx: LegalTransaction,
      identity: LegalStoreIdentity,
      approved: VerifiedLegalRelease
    ) => Promise<T>
  ) {
    return guard(async () => {
      const identity = await authenticate(authorization);
      const approved = await currentRelease(fresh);
      return deps.repository.withLockedStore(identity, async tx => {
        const locked = releaseRecordSchema.safeParse(await tx.releaseRecord());
        if (
          !locked.success ||
          legalRecordDigest(locked.data) !== approved.recordDigest
        )
          throw new ShopifyLegalGateError("legal_release_held");
        return work(tx, identity, approved);
      });
    });
  }
  async function authority(tx: LegalTransaction, identity: LegalStoreIdentity) {
    const binding = merchantBindingSchema.safeParse(await tx.binding());
    const actor = merchantAuthoritySchema.safeParse(await tx.actorAuthority());
    if (!binding.success || !actor.success)
      throw new ShopifyLegalGateError("authority_required");
    const time = at(); // after the reads, which may cross an expiry boundary
    const b = binding.data,
      a = actor.data;
    if (
      b.storeId !== identity.storeId ||
      b.organizationId !== identity.organizationId ||
      b.shopDomain !== identity.shopDomain ||
      a.storeId !== b.storeId ||
      a.organizationId !== b.organizationId ||
      a.shopDomain !== b.shopDomain ||
      a.merchantReference !== b.merchantReference ||
      a.installationReference !== b.installationReference ||
      a.sourceShopId !== b.sourceShopId ||
      a.sourceClaimedAt !== b.sourceClaimedAt ||
      a.shopifyUserId !== identity.shopifyUserId ||
      a.revokedAt !== null ||
      !activeInterval(a.authorizedAt, a.expiresAt, time)
    ) {
      throw new ShopifyLegalGateError("authority_required");
    }
    return { binding: b, actor: a };
  }
  async function ownedReceipt(
    tx: LegalTransaction,
    identity: LegalStoreIdentity,
    id: string
  ) {
    const current = await authority(tx, identity);
    const parsed = merchantLegalReceiptSchema.safeParse(await tx.receipt(id));
    if (!parsed.success) throw new ShopifyLegalGateError("receipt_unavailable");
    const receipt = parsed.data;
    if (
      receipt.id !== id ||
      receipt.schemaVersion !== 1 ||
      receipt.method !== "explicit-challenge" ||
      receipt.binding.storeId !== current.binding.storeId ||
      receipt.binding.organizationId !== current.binding.organizationId ||
      receipt.binding.shopDomain !== current.binding.shopDomain ||
      receipt.binding.merchantReference !== current.binding.merchantReference ||
      receipt.binding.installationReference !==
        current.binding.installationReference ||
      receipt.binding.sourceShopId !== current.binding.sourceShopId ||
      receipt.binding.sourceClaimedAt !== current.binding.sourceClaimedAt ||
      receipt.release.status !== "approved" ||
      !activeInterval(
        receipt.release.effectiveAt,
        receipt.release.expiresAt,
        receipt.acceptedAt
      ) ||
      legalReleaseDigest(receipt.release) !== receipt.releaseDigest
    )
      throw new ShopifyLegalGateError("receipt_unavailable");
    return { receipt, current };
  }
  async function revocationOf(tx: LegalTransaction, id: string) {
    const raw = await tx.revocation(id);
    if (raw === null) return null;
    const parsed = merchantLegalRevocationSchema.safeParse(raw);
    if (!parsed.success || parsed.data.receiptId !== id)
      throw new ShopifyLegalGateError("receipt_unavailable");
    return parsed.data;
  }
  return {
    challenge(authorization: string | undefined) {
      return signedOnRelease(
        authorization,
        false,
        async (tx, identity, approved) => {
          const current = await authority(tx, identity);
          const time = at();
          const challenge = {
            id: randomUUID(),
            releaseDigest: approved.digest,
            releaseVersion: approved.record.release.version,
            binding: current.binding,
            actorReference: current.actor.actorReference,
            shopifyUserId: identity.shopifyUserId,
            authorityRevision: current.actor.authorityRevision,
            issuedAt: time,
            expiresAt: new Date(
              Date.parse(time) + CHALLENGE_TTL_MS
            ).toISOString(),
            consumedAt: null,
          };
          await tx.insertChallenge(challenge);
          return {
            challengeId: challenge.id,
            releaseDigest: challenge.releaseDigest,
            release: approved.record.release,
            expiresAt: challenge.expiresAt,
            documents: Object.fromEntries(
              LEGAL_DOCUMENTS.map(kind => [kind, approved.document(kind)])
            ) as Record<LegalDocumentKind, Uint8Array>,
            agreeByDefault: false as const,
          };
        }
      );
    },
    accept(authorization: string | undefined, input: unknown) {
      const parsed = acceptInput.safeParse(input);
      if (!parsed.success)
        return Promise.reject(
          new ShopifyLegalGateError("explicit_acceptance_required")
        );
      // Fresh: the binding act asks the approval authority again, never reusing a verdict.
      return signedOnRelease(
        authorization,
        true,
        async (tx, identity, approved) => {
          const current = await authority(tx, identity);
          const { challengeId, releaseDigest, releaseVersion } = parsed.data;
          const stored = legalChallengeSchema.safeParse(
            await tx.challenge(challengeId)
          );
          if (!stored.success)
            throw new ShopifyLegalGateError("challenge_invalid");
          const challenge = stored.data;
          const assertIntervals = (time: string) => {
            if (
              !activeInterval(challenge.issuedAt, challenge.expiresAt, time) ||
              !activeInterval(
                current.actor.authorizedAt,
                current.actor.expiresAt,
                time
              ) ||
              !activeInterval(
                approved.record.release.effectiveAt,
                approved.record.release.expiresAt,
                time
              ) ||
              approved.record.approvals.some(
                a => !activeInterval(a.approvedAt, a.expiresAt, time)
              )
            )
              throw new ShopifyLegalGateError("challenge_invalid");
          };
          if (
            challenge.id !== challengeId ||
            challenge.consumedAt !== null ||
            challenge.releaseDigest !== approved.digest ||
            releaseDigest !== approved.digest ||
            challenge.releaseVersion !== approved.record.release.version ||
            releaseVersion !== approved.record.release.version ||
            challenge.actorReference !== current.actor.actorReference ||
            challenge.shopifyUserId !== identity.shopifyUserId ||
            challenge.authorityRevision !== current.actor.authorityRevision ||
            JSON.stringify(challenge.binding) !==
              JSON.stringify(current.binding)
          ) {
            throw new ShopifyLegalGateError("challenge_invalid");
          }
          // One current agreement per installation and release, so that
          // withdrawing it is enough to leave the merchant unbound.
          if (
            bindingReceipt(
              await tx.currentReceipt(approved.digest),
              installationOf(current.binding),
              approved
            )
          )
            throw new ShopifyLegalGateError("already_accepted");
          const time = at(); // freshness after ALL awaited authority/challenge reads
          assertIntervals(time);
          if (!(await tx.consumeChallenge(challengeId, time)))
            throw new ShopifyLegalGateError("challenge_invalid");
          const acceptedAt = at();
          assertIntervals(acceptedAt); // rollback even if consume crossed the boundary
          const receipt: MerchantLegalReceipt = {
            schemaVersion: 1,
            id: randomUUID(),
            releaseDigest: approved.digest,
            release: approved.record.release,
            binding: current.binding,
            actorReference: current.actor.actorReference,
            shopifyUserId: identity.shopifyUserId,
            authorityRevision: current.actor.authorityRevision,
            acceptedAt,
            method: "explicit-challenge",
          };
          await tx.insertReceipt(receipt); // same transaction as consume; a failed insert rolls both back
          assertIntervals(at()); // receipt persistence must not outlive approval/challenge authority
          return receipt;
        }
      );
    },
    /**
     * Is this store's current installation bound by the current release? For
     * protected routes and workers, so it needs no session and no signer: any
     * staff member's acceptance binds the merchant, and a later change to that
     * person's authority does not undo it. Withdrawal, a new release and a new
     * installation do. Plain reads, no lock; the release is verified at most
     * once per record (`LEGAL_RELEASE_VERIFICATION_TTL_MS`).
     */
    assertCurrentAcceptance(input: unknown) {
      const parsed = legalStoreKeySchema.safeParse(input);
      if (!parsed.success)
        return Promise.reject(
          new ShopifyLegalGateError("explicit_acceptance_required")
        );
      const store = parsed.data;
      return guard(async () => {
        const approved = await currentRelease(false);
        const { installation, receipt } = await boundedLegalRead(
          deps.repository.currentAcceptance(store, approved.digest)
        );
        const bound =
          installation &&
          installation.storeId === store.storeId &&
          installation.organizationId === store.organizationId
            ? bindingReceipt(receipt, installation, approved)
            : null;
        if (!bound)
          throw new ShopifyLegalGateError("explicit_acceptance_required");
        // Legal slice only: runtime/privacy/key/recovery/reviewer gates remain independent.
        return {
          releaseDigest: approved.digest,
          receiptId: bound.id,
          grantsFeatureActivation: false as const,
        };
      });
    },
    exportReceipt(authorization: string | undefined, input: unknown) {
      const parsed = receiptInput.safeParse(input);
      if (!parsed.success)
        return Promise.reject(new ShopifyLegalGateError("receipt_unavailable"));
      return signed(authorization, async (tx, identity) => {
        const { receipt } = await ownedReceipt(
          tx,
          identity,
          parsed.data.receiptId
        );
        const revocation = await revocationOf(tx, receipt.id);
        // Historical receipt is still exportable after withdrawal/upgrade. It grants no current access.
        return {
          contentType: "application/json" as const,
          cacheControl: "no-store" as const,
          body: JSON.stringify(
            { receipt, revocation, grantsCurrentAccess: false },
            null,
            2
          ),
        };
      });
    },
    revoke(authorization: string | undefined, input: unknown) {
      const parsed = receiptInput.safeParse(input);
      if (!parsed.success)
        return Promise.reject(new ShopifyLegalGateError("receipt_unavailable"));
      // Any current signer for the merchant may withdraw the merchant's agreement.
      return signed(authorization, async (tx, identity) => {
        const { receipt, current } = await ownedReceipt(
          tx,
          identity,
          parsed.data.receiptId
        );
        const existing = await revocationOf(tx, receipt.id);
        if (existing) return existing;
        const revocation = {
          receiptId: receipt.id,
          revokedAt: at(),
          actorReference: current.actor.actorReference,
          authorityRevision: current.actor.authorityRevision,
          reason: "merchant-withdrawal" as const,
        };
        await tx.insertRevocation(revocation);
        return revocation;
      });
    },
  };
}
