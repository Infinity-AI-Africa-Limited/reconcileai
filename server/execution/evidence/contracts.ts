/** Review-only injection contracts. Nothing is registered with application composition. */
export const RETAINED_SCHEMA_VERSION = "transactions-minimal/v1" as const;
export const RETENTION_CLASS = "investigation_evidence/v1" as const;
export const EVIDENCE_LIMITS = Object.freeze({ batches: 16, rows: 256, artifactBytes: 262144 });
/** Narrow v1 admission scope; table scale 2 is not every currency's minor-unit exponent. */
export const EVIDENCE_CURRENCIES = ["NGN", "USD"] as const;

export interface AdmittedEvidenceManifest {
  readonly schemaVersion: 1;
  readonly admissionId: string;
  readonly tenantId: number;
  readonly sourceSchemaVersion: typeof RETAINED_SCHEMA_VERSION;
  readonly sourceContractVersion: string;
  /** Capture time assigned by the separately approved admission authority. */
  readonly capturedAt: number;
  readonly policyDigest: string;
  readonly materialDigest: string;
  readonly retentionClass: typeof RETENTION_CLASS;
  readonly expiresAt: number;
  readonly batches: readonly {
    readonly batchId: number;
    readonly channelId: number;
    readonly rowIds: readonly number[];
  }[];
}
/** Must resolve immutable, explicitly admitted membership; not completed-job counts. */
export interface EvidenceAdmissionReader {
  admitted(tenantId: number, admissionId: string): Promise<unknown | null>;
}
/** Exact projection returned by the scoped source reader. Dates are UTC epoch milliseconds. */
export interface MinimalSourceRow {
  readonly tenantId: number;
  readonly batchId: number;
  readonly id: number;
  readonly channelId: number;
  readonly amount: string;
  readonly currency: string;
  readonly transactionAt: number;
  readonly valueAt: number | null;
  readonly createdAt: number;
  readonly debitCredit: "debit" | "credit";
}
export interface RetainedRow extends Omit<MinimalSourceRow, "amount"> {
  readonly amountMinor: number;
}
export interface EvidenceSourceReader {
  /** Must prove batch ownership and return exactly manifest membership in one snapshot. */
  read(manifest: AdmittedEvidenceManifest): Promise<readonly MinimalSourceRow[]>;
}
export interface RetainedArtifact {
  readonly schemaVersion: 1;
  readonly manifest: AdmittedEvidenceManifest;
  readonly rows: readonly RetainedRow[];
}
export interface ArtifactMetadata {
  readonly tenantId: number;
  /** Exactly org/<tenant>/execution-evidence/<32 lowercase hex characters>; never a URL. */
  readonly locator: string;
  /** Immutable storage version, not a latest-object alias. */
  readonly version: string;
  readonly contentDigest: string;
  readonly byteLength: number;
  readonly retentionClass: typeof RETENTION_CLASS;
  readonly expiresAt: number;
}
export interface ImmutableArtifactWrite extends Omit<ArtifactMetadata, "version"> {
  readonly bytes: Uint8Array;
}
export interface ImmutableArtifactRead {
  readonly metadata: ArtifactMetadata;
  readonly bytes: Uint8Array;
}
/** Private, version-specific, create-only storage. No bearer URLs or latest-version fallback.
 * Implementations must enforce tenancy, immutability and approved retention/erasure policy.
 * This contract is not evidence that any production backend satisfies those properties.
 */
export interface PrivateImmutableArtifactStore {
  putImmutable(input: ImmutableArtifactWrite): Promise<ArtifactMetadata>;
  readVersion(metadata: ArtifactMetadata): Promise<ImmutableArtifactRead | null>;
}
/** Small metadata checkpoint only; large content remains in private artifact storage. */
export interface RetainedEvidenceCheckpoint {
  readonly schemaVersion: 1;
  readonly tenantId: number;
  readonly admissionId: string;
  readonly admissionDigest: string;
  readonly artifact: ArtifactMetadata;
}
export type EvidenceErrorCode =
  | "INVALID_MANIFEST" | "VERSION_MISMATCH" | "ACCESS_REVOKED" | "SOURCE_MEMBERSHIP"
  | "SOURCE_CHANGED" | "INVALID_ROW" | "DECIMAL_OVERFLOW" | "RETENTION_EXPIRED"
  | "INVALID_CHECKPOINT" | "ARTIFACT_MISSING" | "ARTIFACT_INTEGRITY" | "MODEL_LIMIT"
  | "UNAVAILABLE";
export class EvidenceError extends Error {
  constructor(public readonly code: EvidenceErrorCode) { super(code); this.name = "EvidenceError"; }
}
