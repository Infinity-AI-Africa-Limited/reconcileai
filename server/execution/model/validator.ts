import { canonicalDigest } from "../activities";
import {
  MODEL_ACTIVITIES, MODEL_CONTRACT_VERSION, MODEL_LIMITS,
  type AuthorizedEvidenceManifest, type CompletionReceipt, type CompletionValidation,
  type CurrentCheck, type CurrentModelContext, type ModelInput, type ModelOutput,
  type ModelPolicy, type ModelValidationCode, type NumericFact, type ProviderUsage,
  type TokenPriceSchedule,
} from "./contracts";

/** No payloads, provider exceptions or URLs are included in error messages. */
export class ModelValidationError extends Error {
  constructor(public readonly code: ModelValidationCode) {
    super(code);
    this.name = "ModelValidationError";
  }
}
function fail(code: ModelValidationCode): never { throw new ModelValidationError(code); }
function plain(value: unknown, code: ModelValidationCode): void {
  try { canonicalDigest(value); } catch { fail(code); }
}
type JsonRecord = Record<string, unknown>;
function exact(value: unknown, keys: readonly string[], code: ModelValidationCode): JsonRecord {
  const actual = value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).sort() : [];
  const expected = [...keys].sort();
  if (!value || typeof value !== "object" || Array.isArray(value)
    || actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) fail(code);
  return value as JsonRecord;
}
const safe = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && !Object.is(v, -0);
const positive = (v: unknown): v is number => safe(v) && v > 0;
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && !Object.is(v, -0);
const id = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:@/\-]{0,159}$/.test(v) && !v.includes("://");
const opaqueRequest = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._\-]{0,159}$/.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const text = (v: unknown, limit: number): v is string => typeof v === "string" && v.length > 0 && v.length <= limit && v.trim().length > 0 && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v);
function boundedArray(v: unknown, max: number, code: ModelValidationCode, min = 0): unknown[] {
  if (!Array.isArray(v) || v.length < min || v.length > max) fail(code);
  return v;
}
function detached<T>(value: T): T {
  const result = structuredClone(value);
  function freeze(v: unknown): void {
    if (v && typeof v === "object") {
      for (const child of Object.values(v)) freeze(child);
      Object.freeze(v);
    }
  }
  freeze(result);
  return result;
}
function route(value: unknown, code: ModelValidationCode): void {
  const r = exact(value, ["provider", "model"], code);
  if (!id(r.provider) || !id(r.model)) fail(code);
}
function prices(value: unknown, code: ModelValidationCode): TokenPriceSchedule {
  const p = exact(value, ["inputMicroUsdPerMillionTokens", "outputMicroUsdPerMillionTokens"], code);
  if (!safe(p.inputMicroUsdPerMillionTokens) || !safe(p.outputMicroUsdPerMillionTokens)) fail(code);
  return p as unknown as TokenPriceSchedule;
}
function numericFact(value: unknown, code: ModelValidationCode): NumericFact {
  const f = value as JsonRecord;
  if (!f || typeof f !== "object" || Array.isArray(f)) fail(code);
  if (f.kind === "minor_units") {
    exact(f, ["id", "kind", "value", "currency"], code);
    if (!id(f.id) || !integer(f.value) || typeof f.currency !== "string" || !/^[A-Z]{3}$/.test(f.currency)) fail(code);
  } else if (f.kind === "count") {
    exact(f, ["id", "kind", "value"], code);
    if (!id(f.id) || !safe(f.value)) fail(code);
  } else fail(code);
  return f as unknown as NumericFact;
}

/** Only authorized IDs, content hashes and typed facts; never customer rows or free-form evidence text. */
export function validateEvidence(value: unknown, tenantId: number): AuthorizedEvidenceManifest {
  plain(value, "INVALID_EVIDENCE");
  const e = exact(value, ["schemaVersion", "tenantId", "items"], "INVALID_EVIDENCE");
  if (e.schemaVersion !== 1 || !positive(tenantId) || e.tenantId !== tenantId) fail("INVALID_EVIDENCE");
  const items = boundedArray(e.items, MODEL_LIMITS.evidenceItems, "INVALID_EVIDENCE");
  const ids = new Set<string>();
  for (const value of items) {
    const item = exact(value, ["id", "contentDigest", "facts"], "INVALID_EVIDENCE");
    if (!id(item.id) || !digest(item.contentDigest) || ids.has(item.id)) fail("INVALID_EVIDENCE");
    ids.add(item.id);
    const facts = boundedArray(item.facts, MODEL_LIMITS.factsPerItem, "INVALID_EVIDENCE");
    const factIds = new Set<string>();
    for (const value of facts) {
      const fact = numericFact(value, "INVALID_EVIDENCE");
      if (factIds.has(fact.id)) fail("INVALID_EVIDENCE");
      factIds.add(fact.id);
    }
  }
  return detached(e as unknown as AuthorizedEvidenceManifest);
}
export function validatePolicy(value: unknown, tenantId: number): ModelPolicy {
  plain(value, "INVALID_POLICY");
  const p = exact(value, ["schemaVersion", "tenantId", "allowedActivities", "route", "pricingVersion", "prices", "effectClass", "financialAuthority"], "INVALID_POLICY");
  if (p.schemaVersion !== 1 || !positive(tenantId) || p.tenantId !== tenantId
    || p.effectClass !== "model_read_only" || p.financialAuthority !== "none" || !id(p.pricingVersion)) fail("INVALID_POLICY");
  const activities = boundedArray(p.allowedActivities, MODEL_ACTIVITIES.length, "INVALID_POLICY", 1);
  if (new Set(activities).size !== activities.length || activities.some(a => !MODEL_ACTIVITIES.includes(a as never))) fail("INVALID_POLICY");
  route(p.route, "INVALID_POLICY");
  prices(p.prices, "INVALID_POLICY");
  return detached(p as unknown as ModelPolicy);
}
const INPUT_KEYS = ["contractVersion", "tenantId", "runId", "invocationKey", "attempt", "fence", "revision", "activity", "activityVersion", "promptVersion", "adapterVersion", "policyDigest", "evidenceDigest", "policy", "evidence", "route", "pricingVersion", "prices", "deadlineAt", "leaseOwner", "leaseId", "leaseUntil", "effectClass", "financialAuthority"];
export function validateModelInput(value: unknown): ModelInput {
  // Descriptor validation precedes every property read, including nested manifests.
  plain(value, "INVALID_MODEL_INPUT");
  const i = exact(value, INPUT_KEYS, "INVALID_MODEL_INPUT");
  if (i.contractVersion !== MODEL_CONTRACT_VERSION || !positive(i.tenantId)
    || ![i.runId, i.invocationKey, i.activityVersion, i.promptVersion, i.adapterVersion, i.pricingVersion, i.leaseOwner, i.leaseId].every(id)
    || ![i.attempt, i.fence, i.revision].every(positive)
    || ![i.deadlineAt, i.leaseUntil].every(positive) || (i.leaseUntil as number) > (i.deadlineAt as number)
    || !MODEL_ACTIVITIES.includes(i.activity as never) || !digest(i.policyDigest) || !digest(i.evidenceDigest)
    || i.financialAuthority !== "none" || i.effectClass !== "model_read_only") fail("INVALID_MODEL_INPUT");
  route(i.route, "INVALID_MODEL_INPUT");
  prices(i.prices, "INVALID_MODEL_INPUT");
  const policy = validatePolicy(i.policy, i.tenantId);
  const evidence = validateEvidence(i.evidence, i.tenantId);
  if (canonicalDigest(policy) !== i.policyDigest || !policy.allowedActivities.includes(i.activity as never)
    || canonicalDigest(policy.route) !== canonicalDigest(i.route) || policy.pricingVersion !== i.pricingVersion) fail("INVALID_POLICY");
  if (canonicalDigest(policy.prices) !== canonicalDigest(i.prices)) fail("INVALID_POLICY");
  if (canonicalDigest(evidence) !== i.evidenceDigest) fail("INVALID_EVIDENCE");
  return detached(i as unknown as ModelInput);
}

/** A reservation binds semantic work, not the worker/lease that may recover an undispatched hold.
 * Validate before destructuring so neither hidden fields nor caller accessors can be discarded.
 * Revision, deadline, evidence, policy, route, prices and all version pins remain semantic identity.
 * Full canonicalDigest(input) remains the current-context and dispatch/receipt identity.
 */
export function modelRequestDigest(value: unknown): string {
  const { attempt: _attempt, fence: _fence,
    leaseOwner: _leaseOwner, leaseId: _leaseId, leaseUntil: _leaseUntil, ...semantic } = validateModelInput(value);
  return canonicalDigest(semantic);
}

/** BigInt fixed-point arithmetic; one ceiling on the combined charge, never per-token rounding. */
export function priceUsage(schedule: unknown, inputTokens: unknown, outputTokens: unknown): number {
  plain(schedule, "INVALID_PROVIDER_RECEIPT");
  const p = prices(schedule, "INVALID_PROVIDER_RECEIPT");
  if (!safe(inputTokens) || !safe(outputTokens)) fail("MISSING_USAGE");
  if (BigInt(inputTokens) + BigInt(outputTokens) > BigInt(Number.MAX_SAFE_INTEGER)) fail("USAGE_OVERFLOW");
  const numerator = BigInt(inputTokens) * BigInt(p.inputMicroUsdPerMillionTokens) + BigInt(outputTokens) * BigInt(p.outputMicroUsdPerMillionTokens);
  const cost = (numerator + 999999n) / 1000000n;
  if (cost > BigInt(Number.MAX_SAFE_INTEGER)) fail("USAGE_OVERFLOW");
  return Number(cost);
}

/** Deliberately never traverses raw output. Malformed output must not erase measured charges. */
export function validateProviderUsage(value: unknown, input: ModelInput): ProviderUsage {
  const i = validateModelInput(input);
  let measured: JsonRecord;
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) fail("INVALID_PROVIDER_RECEIPT");
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) fail("INVALID_PROVIDER_RECEIPT");
    const keys = Reflect.ownKeys(value);
    if (keys.some(k => typeof k !== "string") || keys.some(k => !["provider", "model", "providerRequestId", "inputTokens", "outputTokens",
      "cacheCreationInputTokens", "cacheReadInputTokens", "output"].includes(k as string))) fail("INVALID_PROVIDER_RECEIPT");
    measured = {};
    for (const key of keys as string[]) {
      const d = Object.getOwnPropertyDescriptor(value, key);
      // Raw-output descriptors are an acceptance concern only; never invoke an output getter.
      if (key === "output") continue;
      if (!d || !("value" in d) || !d.enumerable) fail("INVALID_PROVIDER_RECEIPT");
      measured[key] = d.value;
    }
  } catch (error) {
    if (error instanceof ModelValidationError) throw error;
    fail("INVALID_PROVIDER_RECEIPT");
  }
  if (!Object.hasOwn(measured, "inputTokens") || !Object.hasOwn(measured, "outputTokens")
    || !Object.hasOwn(measured, "cacheCreationInputTokens") || !Object.hasOwn(measured, "cacheReadInputTokens")) fail("MISSING_USAGE");
  plain(measured, "INVALID_PROVIDER_RECEIPT");
  if (!safe(measured.inputTokens) || !safe(measured.outputTokens)
    || !safe(measured.cacheCreationInputTokens) || !safe(measured.cacheReadInputTokens)) fail("MISSING_USAGE");
  // Caching is off for this feature: cached tokens are priced nowhere, so the
  // reserved maximum would not bound this call's cost (contracts.ts).
  if (measured.cacheCreationInputTokens !== 0 || measured.cacheReadInputTokens !== 0) fail("PROMPT_CACHE_USED");
  if (!id(measured.provider) || !id(measured.model) || !opaqueRequest(measured.providerRequestId)) fail("INVALID_PROVIDER_RECEIPT");
  if (measured.provider !== i.route.provider || measured.model !== i.route.model) fail("ROUTE_MISMATCH");
  const costMicroUsd = priceUsage(i.prices, measured.inputTokens, measured.outputTokens);
  return detached({ provider: measured.provider, model: measured.model, providerRequestId: measured.providerRequestId,
    inputTokens: measured.inputTokens, outputTokens: measured.outputTokens, costMicroUsd, pricingVersion: i.pricingVersion, prices: i.prices });
}

/** Structural validity is NOT proof of semantic truth in model-authored text. */
export function validateModelOutput(value: unknown, input: ModelInput): ModelOutput {
  const i = validateModelInput(input);
  plain(value, "INVALID_MODEL_OUTPUT");
  // Plain JSON has no accessors/toJSON hook; count serialized UTF-8 bytes, not UTF-16 text length.
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MODEL_LIMITS.outputBytes) fail("INVALID_MODEL_OUTPUT");
  const field = i.activity === "diagnose_exception" ? "hypotheses" : "suggestions";
  const o = exact(value, ["contractVersion", "schemaVersion", "tenantId", "summary", "financialAuthority", "effectClass", "kind", "activity", field], "INVALID_MODEL_OUTPUT");
  if (o.contractVersion !== MODEL_CONTRACT_VERSION || o.schemaVersion !== 1 || o.tenantId !== i.tenantId
    || o.activity !== i.activity || o.kind !== (field === "hypotheses" ? "diagnosis" : "draft")
    || o.financialAuthority !== "none" || o.effectClass !== "model_read_only" || !text(o.summary, MODEL_LIMITS.summary)) fail("INVALID_MODEL_OUTPUT");
  const statements = boundedArray(o[field], MODEL_LIMITS.statements, "INVALID_MODEL_OUTPUT", 1);
  const manifest = new Map(i.evidence.items.map(e => [e.id, e]));
  for (const value of statements) {
    const statement = exact(value, ["label", "text", "references", "numericClaims"], "INVALID_MODEL_OUTPUT");
    if (statement.label !== (field === "hypotheses" ? "hypothesis" : "draft_suggestion") || !text(statement.text, MODEL_LIMITS.text)) fail("INVALID_MODEL_OUTPUT");
    const refs = boundedArray(statement.references, MODEL_LIMITS.references, "INVALID_MODEL_OUTPUT", 1);
    const refIds = new Set<string>();
    for (const value of refs) {
      const ref = exact(value, ["id", "contentDigest"], "INVALID_MODEL_OUTPUT");
      if (!id(ref.id) || !digest(ref.contentDigest) || refIds.has(ref.id) || manifest.get(ref.id)?.contentDigest !== ref.contentDigest) fail("INVALID_MODEL_OUTPUT");
      refIds.add(ref.id);
    }
    const claims = boundedArray(statement.numericClaims, MODEL_LIMITS.numericClaims, "INVALID_MODEL_OUTPUT");
    const claimIds = new Set<string>();
    for (const value of claims) {
      const claim = exact(value, ["evidenceId", "contentDigest", "fact"], "INVALID_MODEL_OUTPUT");
      if (!id(claim.evidenceId) || !digest(claim.contentDigest) || !refIds.has(claim.evidenceId)
        || manifest.get(claim.evidenceId)?.contentDigest !== claim.contentDigest) fail("INVALID_MODEL_OUTPUT");
      const fact = numericFact(claim.fact, "INVALID_MODEL_OUTPUT");
      const key = `${claim.evidenceId}\0${fact.id}`;
      const authorized = manifest.get(claim.evidenceId)?.facts.find(f => f.id === fact.id);
      if (!authorized || claimIds.has(key) || canonicalDigest(authorized) !== canonicalDigest(fact)) fail("INVALID_MODEL_OUTPUT");
      claimIds.add(key);
    }
  }
  return detached(o as unknown as ModelOutput);
}
const CURRENT_KEYS = ["tenantId", "runId", "invocationKey", "attempt", "fence", "revision", "leaseOwner", "leaseId", "leaseUntil", "deadlineAt", "inputDigest", "evidenceDigest", "policyDigest", "now", "cancelled", "accessAllowed"];
/** Pure check, no worker mutation and no charge release. At exact expiry boundaries results are stale. */
export function checkCurrent(input: ModelInput, current: CurrentModelContext): CurrentCheck {
  try {
    const i = validateModelInput(input);
    plain(current, "INVALID_CURRENT");
    const c = exact(current, CURRENT_KEYS, "INVALID_CURRENT");
    if (!positive(c.tenantId) || ![c.attempt, c.fence, c.revision].every(positive)
      || ![c.now, c.leaseUntil, c.deadlineAt].every(safe)
      || ![c.runId, c.invocationKey, c.leaseOwner, c.leaseId].every(id)
      || ![c.inputDigest, c.evidenceDigest, c.policyDigest].every(digest)
      || typeof c.cancelled !== "boolean" || typeof c.accessAllowed !== "boolean") fail("INVALID_CURRENT");
    if (c.cancelled) fail("CANCELLED");
    if (!c.accessAllowed) fail("ACCESS_REVOKED");
    if (c.tenantId !== i.tenantId || c.runId !== i.runId || c.invocationKey !== i.invocationKey || c.attempt !== i.attempt) fail("INVOCATION_CHANGED");
    if (c.fence !== i.fence) fail("FENCE_CHANGED");
    if (c.revision !== i.revision) fail("REVISION_CHANGED");
    if (c.policyDigest !== i.policyDigest) fail("POLICY_CHANGED");
    if (c.evidenceDigest !== i.evidenceDigest) fail("EVIDENCE_CHANGED");
    if (c.inputDigest !== canonicalDigest(i)) fail("INPUT_CHANGED");
    if (c.deadlineAt !== i.deadlineAt) fail("INPUT_CHANGED");
    if (c.leaseOwner !== i.leaseOwner || c.leaseId !== i.leaseId || c.leaseUntil !== i.leaseUntil) fail("LEASE_CHANGED");
    if ((c.now as number) >= i.deadlineAt) fail("DEADLINE_EXCEEDED");
    if ((c.now as number) >= i.leaseUntil) fail("LEASE_EXPIRED");
    return { ok: true };
  } catch (error) {
    return { ok: false, code: error instanceof ModelValidationError ? error.code : "INVALID_CURRENT" };
  }
}
export function canAccept(input: ModelInput, current: CurrentModelContext): boolean { return checkCurrent(input, current).ok; }

/** Accounting and acceptance are independent; never executes or regenerates a model response.
 * `accepted` is activity-output acceptance only, NOT a financial approval or ExecutionRun transition.
 * The coordinator/store must atomically fence acceptance with settlement; this pure check alone is not a lock.
 */
export function validateCompletion(value: unknown, input: ModelInput, current: CurrentModelContext): CompletionValidation {
  let i: ModelInput;
  let usage: ProviderUsage;
  try {
    i = validateModelInput(input);
    usage = validateProviderUsage(value, i);
  } catch (error) {
    return { accounting: "unknown", code: error instanceof ModelValidationError ? error.code : "INVALID_PROVIDER_RECEIPT" };
  }
  let output: ModelOutput | null = null;
  let outputCode: ModelValidationCode | null = null;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, "output");
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) fail("INVALID_MODEL_OUTPUT");
    output = validateModelOutput(descriptor.value, i);
  } catch { outputCode = "INVALID_MODEL_OUTPUT"; }
  const check = checkCurrent(i, current);
  const disposition = !check.ok ? "stale" : outputCode ? "invalid" : "accepted";
  const receipt: CompletionReceipt = {
    contractVersion: MODEL_CONTRACT_VERSION, tenantId: i.tenantId, runId: i.runId,
    invocationKey: i.invocationKey, attempt: i.attempt, fence: i.fence, revision: i.revision,
    leaseOwner: i.leaseOwner, leaseId: i.leaseId, leaseUntil: i.leaseUntil, deadlineAt: i.deadlineAt,
    activity: i.activity, activityVersion: i.activityVersion, promptVersion: i.promptVersion, adapterVersion: i.adapterVersion,
    inputDigest: canonicalDigest(i), evidenceDigest: i.evidenceDigest, policyDigest: i.policyDigest,
    ...usage, outputDigest: output === null ? null : canonicalDigest(output), output,
    disposition, errorCode: !check.ok ? check.code : outputCode,
    effectClass: "model_read_only", financialAuthority: "none",
  };
  return { accounting: "known", receipt: detached(receipt) };
}
