import { createHash } from "node:crypto";
import {
  LEGAL_DECISIONS,
  LEGAL_DOCUMENTS,
  releaseRecordSchema,
  ShopifyLegalGateError,
  type LegalApprovalAuthority,
  type LegalRelease,
  type LegalReleaseRecord,
} from "./legalContractTypes";

export function legalContentHash(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}
/** Sorted keys, UTF-8 JSON, no whitespace; documents hash their EXACT bytes, never normalized prose. */
export function legalReleaseDigest(release: LegalRelease): string {
  const canonical = (value: unknown): string => {
    if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
    if (value !== null && typeof value === "object") {
      return `{${Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
        .join(",")}}`;
    }
    return JSON.stringify(value);
  };
  return legalContentHash(canonical(release));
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
  for (const role of ["legal", "richard"] as const) {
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
  if (subjects.get("legal") === subjects.get("richard"))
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
/** No approved record/authority/artifact store is configured in production by this module. */
export const SHOPIFY_LEGAL_REGISTRATION = Object.freeze({
  enabled: false,
  status: "decisions-required" as const,
});
