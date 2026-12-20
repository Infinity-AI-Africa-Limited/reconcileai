/** Additive, disabled-by-default model envelope; no production reader or adapter. */
export const MODEL_CONTRACT_VERSION = "model-investigation/v1" as const;
export const MODEL_ACTIVITIES = ["diagnose_exception", "draft_investigation"] as const;
export type ModelActivity = typeof MODEL_ACTIVITIES[number];
export const MODEL_LIMITS = Object.freeze({
  identifier: 160, providerRequestId: 160, evidenceItems: 64, factsPerItem: 16,
  references: 64, numericClaims: 32, statements: 16, text: 2000, summary: 1000,
  outputBytes: 32768,
});

export interface ModelRoute { readonly provider: string; readonly model: string }
/** Integer micro-USD per million tokens; charge rounds the combined cost up once. */
export interface TokenPriceSchedule {
  readonly inputMicroUsdPerMillionTokens: number;
  readonly outputMicroUsdPerMillionTokens: number;
}
export type NumericFact =
  | { readonly id: string; readonly kind: "minor_units"; readonly value: number; readonly currency: string }
  | { readonly id: string; readonly kind: "count"; readonly value: number };
export interface EvidenceItem {
  readonly id: string;
  readonly contentDigest: string;
  readonly facts: readonly NumericFact[];
}
export interface AuthorizedEvidenceManifest {
  readonly schemaVersion: 1;
  readonly tenantId: number;
  readonly items: readonly EvidenceItem[];
}
export interface ModelPolicy {
  readonly schemaVersion: 1;
  readonly tenantId: number;
  readonly allowedActivities: readonly ModelActivity[];
  readonly route: ModelRoute;
  readonly pricingVersion: string;
  readonly prices: TokenPriceSchedule;
  readonly effectClass: "model_read_only";
  readonly financialAuthority: "none";
}
export interface ModelInput {
  readonly contractVersion: typeof MODEL_CONTRACT_VERSION;
  readonly tenantId: number;
  readonly runId: string;
  readonly invocationKey: string;
  readonly attempt: number;
  readonly fence: number;
  readonly revision: number;
  readonly activity: ModelActivity;
  readonly activityVersion: string;
  readonly promptVersion: string;
  readonly adapterVersion: string;
  readonly policyDigest: string;
  readonly evidenceDigest: string;
  readonly policy: ModelPolicy;
  readonly evidence: AuthorizedEvidenceManifest;
  readonly route: ModelRoute;
  readonly pricingVersion: string;
  readonly prices: TokenPriceSchedule;
  readonly deadlineAt: number;
  readonly leaseOwner: string;
  readonly leaseId: string;
  readonly leaseUntil: number;
  readonly effectClass: "model_read_only";
  readonly financialAuthority: "none";
}
export interface EvidenceReference { readonly id: string; readonly contentDigest: string }
export interface NumericClaim {
  readonly evidenceId: string;
  readonly contentDigest: string;
  readonly fact: NumericFact;
}
export interface Hypothesis {
  readonly label: "hypothesis";
  readonly text: string;
  readonly references: readonly EvidenceReference[];
  readonly numericClaims: readonly NumericClaim[];
}
export interface DraftSuggestion {
  readonly label: "draft_suggestion";
  readonly text: string;
  readonly references: readonly EvidenceReference[];
  readonly numericClaims: readonly NumericClaim[];
}
interface ModelOutputBase {
  readonly contractVersion: typeof MODEL_CONTRACT_VERSION;
  readonly schemaVersion: 1;
  readonly tenantId: number;
  readonly summary: string;
  readonly financialAuthority: "none";
  readonly effectClass: "model_read_only";
}
export type ModelOutput =
  | (ModelOutputBase & { readonly kind: "diagnosis"; readonly activity: "diagnose_exception"; readonly hypotheses: readonly Hypothesis[] })
  | (ModelOutputBase & { readonly kind: "draft"; readonly activity: "draft_investigation"; readonly suggestions: readonly DraftSuggestion[] });

/** Measured usage is validated separately from output; raw output never enters a stored receipt. */
export interface ProviderReceipt {
  readonly provider: string;
  readonly model: string;
  readonly providerRequestId: string;
  /** The UNCACHED input only, as Anthropic reports `input_tokens`. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  /**
   * Anthropic's `cache_creation_input_tokens` and `cache_read_input_tokens`.
   * Prompt caching is OFF for this feature, so both must be reported, as 0.
   * Cache writes cost 1.25x (5-minute) or 2x (1-hour) the input price, and
   * the price schedule and the reservation maximum carry neither, so a cached
   * call's cost would not be bounded by what was reserved. A receipt showing
   * either is refused (PROMPT_CACHE_USED) and the call stays unconfirmed.
   * Turning caching on first needs both fields priced in the reservation
   * maximum AND in the settled cost.
   */
  readonly cacheCreationInputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly output: unknown;
}
export interface ProviderUsage {
  readonly provider: string;
  readonly model: string;
  readonly providerRequestId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicroUsd: number;
  readonly pricingVersion: string;
  readonly prices: TokenPriceSchedule;
}
export type CompletionDisposition = "accepted" | "invalid" | "stale";
export interface CompletionReceipt {
  readonly contractVersion: typeof MODEL_CONTRACT_VERSION;
  readonly tenantId: number;
  readonly runId: string;
  readonly invocationKey: string;
  readonly attempt: number;
  readonly fence: number;
  readonly revision: number;
  readonly leaseOwner: string;
  readonly leaseId: string;
  readonly leaseUntil: number;
  readonly deadlineAt: number;
  readonly activity: ModelActivity;
  readonly activityVersion: string;
  readonly promptVersion: string;
  readonly adapterVersion: string;
  readonly inputDigest: string;
  readonly evidenceDigest: string;
  readonly policyDigest: string;
  readonly provider: string;
  readonly model: string;
  readonly providerRequestId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costMicroUsd: number;
  readonly pricingVersion: string;
  readonly prices: TokenPriceSchedule;
  readonly outputDigest: string | null;
  readonly output: ModelOutput | null;
  readonly disposition: CompletionDisposition;
  readonly errorCode: ModelValidationCode | null;
  readonly effectClass: "model_read_only";
  readonly financialAuthority: "none";
}
/** Server-side state at acceptance, not provider-supplied claims of ownership or permission. */
export interface CurrentModelContext {
  readonly tenantId: number;
  readonly runId: string;
  readonly invocationKey: string;
  readonly attempt: number;
  readonly fence: number;
  readonly revision: number;
  readonly leaseOwner: string;
  readonly leaseId: string;
  readonly leaseUntil: number;
  readonly deadlineAt: number;
  readonly inputDigest: string;
  readonly evidenceDigest: string;
  readonly policyDigest: string;
  readonly now: number;
  readonly cancelled: boolean;
  readonly accessAllowed: boolean;
}
export type ModelValidationCode =
  | "INVALID_MODEL_INPUT" | "INVALID_EVIDENCE" | "INVALID_POLICY" | "INVALID_MODEL_OUTPUT"
  | "INVALID_PROVIDER_RECEIPT" | "MISSING_USAGE" | "ROUTE_MISMATCH" | "USAGE_OVERFLOW"
  | "INVALID_CURRENT" | "INVOCATION_CHANGED" | "FENCE_CHANGED" | "REVISION_CHANGED"
  | "INPUT_CHANGED" | "EVIDENCE_CHANGED" | "POLICY_CHANGED" | "LEASE_CHANGED"
  | "LEASE_EXPIRED" | "DEADLINE_EXCEEDED" | "CANCELLED" | "ACCESS_REVOKED" | "COMPLETION_TIMEOUT"
  | "PROMPT_CACHE_USED";
export type CurrentCheck = { readonly ok: true } | { readonly ok: false; readonly code: ModelValidationCode };
export type CompletionValidation =
  | { readonly accounting: "known"; readonly receipt: CompletionReceipt }
  | { readonly accounting: "unknown"; readonly code: ModelValidationCode };
export interface ProviderLimits {
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  /** An adapter must send no cache_control, top-level or on any block. */
  readonly promptCaching: "off";
}
/** Injection only: importing contracts does not create clients or perform I/O. */
export interface ModelProvider {
  invoke(input: ModelInput, signal: AbortSignal, limits: ProviderLimits): Promise<ProviderReceipt>;
}
