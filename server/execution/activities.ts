import { createHash } from "node:crypto";
import type { CompletedJobSnapshot, ExecutionStepKey } from "../../shared/durableExecution";
import type { ActivityOutput } from "./core";

export type ExecutionErrorCode =
  | "INVALID_INPUT" | "INVALID_SNAPSHOT" | "INVALID_OUTPUT" | "INTEGRITY_ERROR"
  | "VERSION_MISMATCH" | "REVISION_CONFLICT" | "REQUEST_CONFLICT" | "SNAPSHOT_CHANGED"
  | "INVALID_STATE" | "LEASE_CONFLICT" | "LEASE_EXPIRED" | "FENCE_MISMATCH"
  | "DEADLINE_EXCEEDED" | "ATTEMPT_CONFLICT" | "RETRY_EXHAUSTED" | "CAPACITY_EXCEEDED";

/** Static codes only: never serialize an upstream exception or source payload. */
export class ExecutionError extends Error {
  constructor(public readonly code: ExecutionErrorCode) {
    super(code);
    this.name = "ExecutionError";
  }
}

/** Canonical JSON subset. Rejects accessors, symbols, sparse arrays and non-plain values. */
export function canonicalDigest(value: unknown): string {
  const ancestors = new Set<object>();
  let nodes = 0;
  function encode(input: unknown, depth: number): string {
    if (++nodes > 10000 || depth > 32) throw new ExecutionError("INVALID_INPUT");
    if (input === null) return "null";
    if (typeof input === "string") {
      if (input.length > 100000) throw new ExecutionError("INVALID_INPUT");
      return JSON.stringify(input);
    }
    if (typeof input === "boolean") return String(input);
    if (typeof input === "number" && Number.isFinite(input)) return JSON.stringify(input);
    if (typeof input !== "object") throw new ExecutionError("INVALID_INPUT");
    if (ancestors.has(input)) throw new ExecutionError("INVALID_INPUT");
    const array = Array.isArray(input);
    const proto = Object.getPrototypeOf(input);
    if (array ? proto !== Array.prototype : proto !== Object.prototype && proto !== null) throw new ExecutionError("INVALID_INPUT");
    const keys = Reflect.ownKeys(input);
    if (keys.some(key => typeof key !== "string")) throw new ExecutionError("INVALID_INPUT");
    ancestors.add(input);
    let encoded: string;
    if (array) {
      if (input.length > 10000 || keys.length !== input.length + 1) throw new ExecutionError("INVALID_INPUT");
      const items: string[] = [];
      for (let i = 0; i < input.length; i++) {
        const descriptor = Object.getOwnPropertyDescriptor(input, String(i));
        if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw new ExecutionError("INVALID_INPUT");
        items.push(encode(descriptor.value, depth + 1));
      }
      encoded = `[${items.join(",")}]`;
    } else {
      encoded = `{${(keys as string[]).sort().map(key => {
        const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
        if (!("value" in descriptor) || !descriptor.enumerable) throw new ExecutionError("INVALID_INPUT");
        return `${JSON.stringify(key)}:${encode(descriptor.value, depth + 1)}`;
      }).join(",")}}`;
    }
    ancestors.delete(input);
    return encoded;
  }
  return createHash("sha256").update(encode(value, 0)).digest("hex");
}

const SNAPSHOT_KEYS = ["schemaVersion", "kind", "organizationId", "jobId", "sourceRevision", "engineVersion", "currency", "sourceCount", "targetCount", "matchedCount", "exceptionCount", "exceptionIds"].sort();
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const positive = (value: unknown): value is number => count(value) && value > 0;

/** Checks the complete allowlist before returning a detached snapshot. */
export function validateSnapshot(value: unknown): CompletedJobSnapshot {
  try {
    canonicalDigest(value);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new ExecutionError("INVALID_SNAPSHOT");
    const s = value as CompletedJobSnapshot;
    if (JSON.stringify(Object.keys(s).sort()) !== JSON.stringify(SNAPSHOT_KEYS)
      || s.schemaVersion !== 1 || s.kind !== "completed_job"
      || !positive(s.organizationId) || !positive(s.jobId)
      || typeof s.sourceRevision !== "string" || !/^[A-Za-z0-9._:@/\-]{1,160}$/.test(s.sourceRevision)
      || typeof s.engineVersion !== "string" || !/^[A-Za-z0-9._:@/\-]{1,160}$/.test(s.engineVersion)
      || typeof s.currency !== "string" || !/^[A-Z]{3}$/.test(s.currency)
      || ![s.sourceCount, s.targetCount, s.matchedCount, s.exceptionCount].every(count)
      || !Array.isArray(s.exceptionIds) || s.exceptionIds.length > 500
      || s.exceptionIds.length > s.exceptionCount || !s.exceptionIds.every(positive)
      || new Set(s.exceptionIds).size !== s.exceptionIds.length) throw new ExecutionError("INVALID_SNAPSHOT");
    return { ...s, exceptionIds: [...s.exceptionIds] };
  } catch {
    throw new ExecutionError("INVALID_SNAPSHOT");
  }
}

/** Read-only local adapters: reports existing counts, never recomputes matching or approves exceptions. */
export function executeActivity(snapshot: CompletedJobSnapshot, stepKey: ExecutionStepKey): ActivityOutput {
  const s = validateSnapshot(snapshot);
  const common = { schemaVersion: 1 as const, snapshotDigest: canonicalDigest(s), financialAuthority: "none" as const };
  switch (stepKey) {
    case "verify_snapshot":
      return { ...common, stepKey, jobId: s.jobId, sourceRevision: s.sourceRevision, engineVersion: s.engineVersion };
    case "validate_results":
      return { ...common, stepKey, currency: s.currency, reportedCounts: { source: s.sourceCount, target: s.targetCount, matched: s.matchedCount, exceptions: s.exceptionCount } };
    case "prepare_review_pack":
      return { ...common, stepKey, reviewPack: {
        title: "Completed reconciliation snapshot review",
        observations: [
          "This pack describes an existing completed job snapshot; matching was not rerun.",
          `Reported source rows: ${s.sourceCount}; target rows: ${s.targetCount}.`,
          `Reported matched count: ${s.matchedCount}; exception count: ${s.exceptionCount}.`,
          `Exception identifiers included: ${s.exceptionIds.length} of ${s.exceptionCount}.`,
          "Acknowledgment records receipt only. No exception is approved or closed, and no funds or source records are changed.",
        ],
        exceptionIds: [...s.exceptionIds], financialAuthority: "none",
      } };
    default:
      throw new ExecutionError("INVALID_INPUT");
  }
}
