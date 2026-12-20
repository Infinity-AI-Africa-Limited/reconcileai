import { EvidenceError, type ImmutableArtifactRead, type PrivateImmutableArtifactStore } from "./contracts";
import { bytesDigest, immutable, validateMetadata } from "./validation";

/** Synthetic test helper only: not durable storage, not a retention/erasure implementation. */
export function createTestMemoryArtifactStore(now: () => number): PrivateImmutableArtifactStore {
  if (process.env.NODE_ENV !== "test") throw new EvidenceError("UNAVAILABLE");
  const entries = new Map<string, ImmutableArtifactRead>();
  let sequence = 0;
  return {
    async putImmutable(input) {
      const { bytes, ...source } = input;
      const metadata = validateMetadata({ ...source, version: `synthetic-${++sequence}` }, input.tenantId);
      if (now() >= metadata.expiresAt) throw new EvidenceError("RETENTION_EXPIRED");
      if (!(bytes instanceof Uint8Array) || bytes.byteLength !== metadata.byteLength || bytesDigest(bytes) !== metadata.contentDigest
        || entries.has(metadata.locator)) throw new EvidenceError("ARTIFACT_INTEGRITY");
      entries.set(metadata.locator, { metadata, bytes: Uint8Array.from(bytes) });
      return immutable(metadata);
    },
    async readVersion(input) {
      const metadata = validateMetadata(input, input.tenantId);
      if (now() >= metadata.expiresAt) throw new EvidenceError("RETENTION_EXPIRED");
      const found = entries.get(metadata.locator);
      if (!found || found.metadata.tenantId !== metadata.tenantId || found.metadata.version !== metadata.version) return null;
      return { metadata: immutable(found.metadata), bytes: Uint8Array.from(found.bytes) };
    },
  };
}
