import { createHash } from "node:crypto";
import {
  LEGAL_APPROVER_ROLES,
  LEGAL_DECISIONS,
  LEGAL_DOCUMENTS,
  releaseRecordSchema,
  ShopifyLegalGateError,
  type LegalApprovalAuthority,
  type LegalDocumentKind,
  type LegalRelease,
  type LegalReleaseRecord,
} from "./legalContractTypes";

export function legalContentHash(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
/** Sorted keys, UTF-8 JSON, no whitespace; documents hash their EXACT bytes, never normalized prose. */
export function legalReleaseDigest(release: LegalRelease): string {
  return legalContentHash(canonical(release));
}
/**
 * The digest of a whole stored record, its approvals included. The release
 * digest alone is not enough to say a record is unchanged: an approval revoked
 * in the record leaves the release, and so its digest, as it was.
 */
export function legalRecordDigest(record: LegalReleaseRecord): string {
  return legalContentHash(canonical(record));
}
export interface LegalDocumentStore {
  /** Private approved artifact store; max 1 MiB per artifact. Never a merchant URL or repository draft. */
  read(
    kind: (typeof LEGAL_DOCUMENTS)[number],
    version: string
  ): Promise<Uint8Array>;
}
export interface LegalReleaseDependencies {
  approvalAuthority: LegalApprovalAuthority;
  documents: LegalDocumentStore;
  /** Exact independently verified build/config target, not supplied by an HTTP caller. */
  target: LegalRelease["target"];
}
const DEADLINE_MS = 3_000;
/** Deadline bounds waiting only; backing read implementations must cancel/release their resources. */
export async function boundedLegalRead<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new ShopifyLegalGateError("legal_service_unavailable")),
          DEADLINE_MS
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export function activeInterval(
  start: string,
  end: string,
  at: string
): boolean {
  const a = Date.parse(start),
    b = Date.parse(end),
    n = Date.parse(at);
  return (
    Number.isFinite(a) &&
    Number.isFinite(b) &&
    Number.isFinite(n) &&
    a <= n &&
    n < b
  );
}
export async function validateLegalRelease(
  raw: unknown,
  at: string,
  deps: LegalReleaseDependencies
): Promise<{
  record: LegalReleaseRecord;
  digest: string;
  bytes: Record<(typeof LEGAL_DOCUMENTS)[number], Uint8Array>;
}> {
  const started = performance.now();
  const parsed = releaseRecordSchema.safeParse(raw);
  if (!parsed.success) throw new ShopifyLegalGateError("legal_release_held");
  const record = parsed.data,
    { release, approvals } = record;
  if (
    release.status !== "approved" ||
    !activeInterval(release.effectiveAt, release.expiresAt, at) ||
    release.target.sourceSha !== deps.target.sourceSha ||
    release.target.sourceTree !== deps.target.sourceTree ||
    release.target.configSha256 !== deps.target.configSha256
  )
    throw new ShopifyLegalGateError("legal_release_held");
  const digest = legalReleaseDigest(release);
  const subjects = new Map<string, string>();
  for (const role of LEGAL_APPROVER_ROLES) {
    for (const decision of LEGAL_DECISIONS) {
      const matches = approvals.filter(
        item => item.role === role && item.decision === decision
      );
      const approval = matches[0];
      if (
        matches.length !== 1 ||
        approval.releaseDigest !== digest ||
        approval.revokedAt !== null ||
        !activeInterval(approval.approvedAt, approval.expiresAt, at)
      )
        throw new ShopifyLegalGateError("approval_invalid");
      const subject = subjects.get(role);
      if (subject !== undefined && subject !== approval.subjectReference)
        throw new ShopifyLegalGateError("approval_invalid");
      subjects.set(role, approval.subjectReference);
    }
  }
  if (subjects.get("legal") === subjects.get("business_owner"))
    throw new ShopifyLegalGateError("approval_invalid");
  const verified = await boundedLegalRead(
    Promise.all(
      approvals.map(approval =>
        deps.approvalAuthority.verifyCurrent(approval, at)
      )
    )
  );
  if (verified.some(value => value !== true))
    throw new ShopifyLegalGateError("approval_invalid");
  const documents = await boundedLegalRead(
    Promise.all(
      LEGAL_DOCUMENTS.map(async kind => {
        const pin = release.documents[kind];
        const content = await deps.documents.read(kind, pin.version);
        if (
          !(content instanceof Uint8Array) ||
          content.byteLength > 1_048_576 ||
          content.byteLength === 0 ||
          legalContentHash(content) !== pin.sha256
        )
          throw new ShopifyLegalGateError("legal_release_held");
        return [kind, content.slice()] as const;
      })
    )
  );
  const finishedAt = new Date(
    Date.parse(at) + Math.max(0, Math.ceil(performance.now() - started))
  ).toISOString();
  if (
    !activeInterval(release.effectiveAt, release.expiresAt, finishedAt) ||
    approvals.some(a => !activeInterval(a.approvedAt, a.expiresAt, finishedAt))
  ) {
    throw new ShopifyLegalGateError("legal_release_held");
  }
  return {
    record,
    digest,
    bytes: Object.fromEntries(documents) as Record<
      (typeof LEGAL_DOCUMENTS)[number],
      Uint8Array
    >,
  };
}
/**
 * Longest a verification is reused. An approval withdrawn at the approval
 * authority, without any change to the stored record, takes effect within it.
 */
export const LEGAL_RELEASE_VERIFICATION_TTL_MS = 300_000;
export interface VerifiedLegalRelease {
  record: LegalReleaseRecord;
  /** The release's digest: what approvals, challenges and receipts name. */
  digest: string;
  /** The digest of the whole verified record, approvals included. */
  recordDigest: string;
  /** A fresh copy of one verified document's exact bytes. */
  document(kind: LegalDocumentKind): Uint8Array;
}
export interface LegalReleaseVerifier {
  /**
   * The verified release for this stored record. A verification of the same
   * record is reused until the earliest of: the release's expiry, any
   * approval's expiry, and `LEGAL_RELEASE_VERIFICATION_TTL_MS` after it began.
   * `fresh` verifies again regardless; a failure discards the reused result.
   */
  verify(
    raw: unknown,
    options?: { fresh?: boolean }
  ): Promise<VerifiedLegalRelease>;
}
type Verified = Awaited<ReturnType<typeof validateLegalRelease>>;
/**
 * One verifier per process. It calls the approval authority and the artifact
 * store once per record, not once per request, and never while a caller holds
 * a database lock: callers verify before they open a transaction.
 */
export function createLegalReleaseVerifier(
  deps: LegalReleaseDependencies,
  now: () => Date = () => new Date()
): LegalReleaseVerifier {
  let reused: {
    recordDigest: string;
    from: number;
    until: number;
    result: Verified;
  } | null = null;
  const pending = new Map<string, Promise<Verified>>();
  // Verifications are numbered as they start. Only one newer than every
  // verification already settled may change what is reused, so a slow older
  // success cannot restore a verdict that a newer verification refused.
  let started = 0;
  let settled = 0;
  const view = (
    result: Verified,
    recordDigest: string
  ): VerifiedLegalRelease => ({
    record: structuredClone(result.record),
    digest: result.digest,
    recordDigest,
    document: kind => result.bytes[kind].slice(),
  });
  return {
    async verify(raw, options = {}) {
      const parsed = releaseRecordSchema.safeParse(raw);
      if (!parsed.success)
        throw new ShopifyLegalGateError("legal_release_held");
      const recordDigest = legalRecordDigest(parsed.data);
      const time = now().getTime();
      if (
        !options.fresh &&
        reused?.recordDigest === recordDigest &&
        reused.from <= time &&
        time < reused.until
      )
        return view(reused.result, recordDigest);
      // A fresh request starts its own verification rather than joining one
      // that began before it.
      let work = options.fresh ? undefined : pending.get(recordDigest);
      if (!work) {
        const generation = ++started;
        const startedAt = now();
        // The bookkeeping is part of the promise every caller awaits, so it
        // has run before any of them resumes, and nothing is left detached.
        const verification: Promise<Verified> = validateLegalRelease(
          parsed.data,
          startedAt.toISOString(),
          deps
        )
          .then(
            result => {
              if (generation >= settled) {
                settled = generation;
                const { release, approvals } = result.record;
                reused = {
                  recordDigest,
                  from: startedAt.getTime(),
                  until: Math.min(
                    Date.parse(release.expiresAt),
                    ...approvals.map(a => Date.parse(a.expiresAt)),
                    startedAt.getTime() + LEGAL_RELEASE_VERIFICATION_TTL_MS
                  ),
                  result,
                };
              }
              return result;
            },
            (error: unknown) => {
              if (generation >= settled) {
                settled = generation;
                if (reused?.recordDigest === recordDigest) reused = null;
              }
              throw error;
            }
          )
          .finally(() => {
            if (pending.get(recordDigest) === verification)
              pending.delete(recordDigest);
          });
        work = verification;
        pending.set(recordDigest, verification);
      }
      return view(await work, recordDigest);
    },
  };
}
/** No approved record/authority/artifact store is configured in production by this module. */
export const SHOPIFY_LEGAL_REGISTRATION = Object.freeze({
  enabled: false,
  status: "decisions-required" as const,
});
