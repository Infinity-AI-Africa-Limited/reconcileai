import { z } from "zod";

export const LEGAL_DECISIONS = ["D1", "D2", "D3", "D4", "D5", "D6"] as const;
export const LEGAL_DOCUMENTS = [
  "notice",
  "terms",
  "dpa",
  "schedules",
  "level1",
] as const;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const opaque = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/);
const utc = z
  .string()
  .refine(
    value =>
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value,
    "canonical UTC required"
  );
const document = z.object({ version: opaque, sha256: hash }).strict();
export const legalReleaseSchema = z
  .object({
    schemaVersion: z.literal(1),
    version: opaque,
    status: z.enum(["draft", "approved", "revoked"]),
    effectiveAt: utc,
    expiresAt: utc,
    target: z
      .object({
        sourceSha: z.string().regex(/^[a-f0-9]{40}$/),
        sourceTree: z.string().regex(/^[a-f0-9]{40}$/),
        configSha256: hash,
      })
      .strict(),
    scope: z
      .object({
        service: z.literal("shopify-scope-a"),
        permissions: z.tuple([z.literal("read_orders")]),
        orderWindowDays: z.literal(60),
        financialTerminalEligibilityDays: z.literal(90),
        caseAccess: z.literal("view-only"),
        fundsMovement: z.literal(false),
        onwardModelProcessing: z.literal(false),
        launchBilling: z.literal(false),
      })
      .strict(),
    documents: z
      .object({
        notice: document,
        terms: document,
        dpa: document,
        schedules: document,
        level1: document,
      })
      .strict(),
  })
  .strict();
export type LegalRelease = z.infer<typeof legalReleaseSchema>;
export const legalApprovalSchema = z
  .object({
    decision: z.enum(LEGAL_DECISIONS),
    role: z.enum(["legal", "richard"]),
    outcome: z.literal("accept"),
    subjectReference: opaque,
    privateReference: z.string().regex(/^PRV-[A-Za-z0-9_-]{1,80}$/),
    permissions: z.tuple([
      z.literal("publication"),
      z.literal("merchant-acceptance"),
    ]),
    releaseDigest: hash,
    approvedAt: utc,
    expiresAt: utc,
    revokedAt: utc.nullable(),
  })
  .strict();
export type LegalApproval = z.infer<typeof legalApprovalSchema>;
export const releaseRecordSchema = z
  .object({
    release: legalReleaseSchema,
    approvals: z.array(legalApprovalSchema).length(12),
  })
  .strict();
export type LegalReleaseRecord = z.infer<typeof releaseRecordSchema>;
export interface LegalStoreIdentity {
  storeId: number;
  organizationId: number;
  shopDomain: string;
  shopifyUserId: string;
}
export const merchantBindingSchema = z
  .object({
    storeId: z.number().int().positive().safe(),
    organizationId: z.number().int().positive().safe(),
    shopDomain: z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/),
    installationReference: opaque,
    merchantReference: opaque,
    sourceShopId: z.string().regex(/^\d{1,20}$/),
    sourceClaimedAt: utc,
    status: z.literal("active"),
  })
  .strict();
export type MerchantBinding = z.infer<typeof merchantBindingSchema>;
export const merchantAuthoritySchema = z
  .object({
    ...merchantBindingSchema.shape,
    shopifyUserId: z
      .string()
      .regex(/^(?:\d{1,20}|gid:\/\/shopify\/(?:StaffMember|User)\/\d{1,20})$/),
    actorReference: opaque,
    authorityRevision: opaque,
    canAcceptContract: z.literal(true),
    authorizedAt: utc,
    expiresAt: utc,
    revokedAt: utc.nullable(),
  })
  .strict();
export type MerchantAuthority = z.infer<typeof merchantAuthoritySchema>;
export const legalChallengeSchema = z
  .object({
    id: z.string().uuid(),
    releaseDigest: hash,
    releaseVersion: opaque,
    binding: merchantBindingSchema,
    actorReference: opaque,
    shopifyUserId: merchantAuthoritySchema.shape.shopifyUserId,
    authorityRevision: opaque,
    issuedAt: utc,
    expiresAt: utc,
    consumedAt: utc.nullable(),
  })
  .strict();
export type LegalChallenge = z.infer<typeof legalChallengeSchema>;
export const merchantLegalReceiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().uuid(),
    releaseDigest: hash,
    release: legalReleaseSchema,
    binding: merchantBindingSchema,
    actorReference: opaque,
    shopifyUserId: merchantAuthoritySchema.shape.shopifyUserId,
    authorityRevision: opaque,
    acceptedAt: utc,
    method: z.literal("explicit-challenge"),
  })
  .strict();
export type MerchantLegalReceipt = z.infer<typeof merchantLegalReceiptSchema>;
export const merchantLegalRevocationSchema = z
  .object({
    receiptId: z.string().uuid(),
    revokedAt: utc,
    actorReference: opaque,
    authorityRevision: opaque,
    reason: z.literal("merchant-withdrawal"),
  })
  .strict();
export type MerchantLegalRevocation = z.infer<
  typeof merchantLegalRevocationSchema
>;
export type LegalGateCode =
  | "legal_release_held"
  | "approval_invalid"
  | "authority_required"
  | "challenge_invalid"
  | "explicit_acceptance_required"
  | "receipt_unavailable"
  | "legal_service_unavailable";
export class ShopifyLegalGateError extends Error {
  constructor(public readonly code: LegalGateCode) {
    super(code);
    this.name = "ShopifyLegalGateError";
  }
}
/** No private identity, URL, approver email, or approval content belongs in a launch manifest. */
export interface LegalApprovalAuthority {
  /** Must verify current private authority/revocation, role and opaque evidence reference. Never trust request input. */
  verifyCurrent(approval: LegalApproval, at: string): Promise<boolean>;
}
export interface LegalTransaction {
  /** Metadata only; current release and authority rows locked for the whole transaction. */
  releaseRecord(): Promise<unknown>;
  binding(): Promise<unknown>;
  actorAuthority(): Promise<unknown>;
  insertChallenge(challenge: LegalChallenge): Promise<void>;
  challenge(id: string): Promise<LegalChallenge | null>;
  consumeChallenge(id: string, at: string): Promise<boolean>;
  insertReceipt(receipt: MerchantLegalReceipt): Promise<void>;
  receipt(id: string): Promise<MerchantLegalReceipt | null>;
  revocation(id: string): Promise<MerchantLegalRevocation | null>;
  insertRevocation(revocation: MerchantLegalRevocation): Promise<void>;
}
export interface LegalRepository {
  /** Atomic: lock current release first, then source active store, installation and actor. Roll back on any refusal. */
  withLockedStore<T>(
    identity: LegalStoreIdentity,
    work: (tx: LegalTransaction) => Promise<T>
  ): Promise<T>;
}
