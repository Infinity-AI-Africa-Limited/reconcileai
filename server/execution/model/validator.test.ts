import { describe, expect, it } from "vitest";
import { canonicalDigest } from "../activities";
import {
  MODEL_CONTRACT_VERSION, MODEL_LIMITS, type AuthorizedEvidenceManifest,
  type CurrentModelContext, type ModelInput, type ModelOutput, type ModelPolicy, type ProviderReceipt,
} from "./contracts";
import {
  canAccept, checkCurrent, modelRequestDigest, ModelValidationError, priceUsage, validateCompletion,
  validateEvidence, validateModelInput, validateModelOutput, validatePolicy, validateProviderUsage,
} from "./validator";

const hash = (value: string) => canonicalDigest(value);
const evidence = (): AuthorizedEvidenceManifest => ({
  schemaVersion: 1, tenantId: 7, items: [{ id: "exception-1:v1", contentDigest: hash("authorized-version-1"), facts: [
    { id: "source-amount", kind: "minor_units", value: 15000, currency: "NGN" },
    { id: "row-count", kind: "count", value: 2 },
  ] }],
});
const policy = (): ModelPolicy => ({
  schemaVersion: 1, tenantId: 7, allowedActivities: ["diagnose_exception", "draft_investigation"],
  route: { provider: "synthetic", model: "test-model/v1" }, pricingVersion: "synthetic-prices/v1",
  prices: { inputMicroUsdPerMillionTokens: 2000000, outputMicroUsdPerMillionTokens: 3000000 },
  effectClass: "model_read_only", financialAuthority: "none",
});
const input = (): ModelInput => ({
  contractVersion: MODEL_CONTRACT_VERSION, tenantId: 7, runId: "run-1", invocationKey: "invoke-1",
  attempt: 1, fence: 2, revision: 3, activity: "diagnose_exception", activityVersion: MODEL_CONTRACT_VERSION,
  promptVersion: "diagnosis-prompt/v1", adapterVersion: "synthetic-adapter/v1",
  policyDigest: canonicalDigest(policy()), evidenceDigest: canonicalDigest(evidence()), policy: policy(), evidence: evidence(),
  route: policy().route, pricingVersion: policy().pricingVersion, prices: policy().prices,
  deadlineAt: 2000, leaseOwner: "worker-1", leaseId: "lease-1", leaseUntil: 1500,
  effectClass: "model_read_only", financialAuthority: "none",
});
function current(i: ModelInput = input()): CurrentModelContext {
  return { tenantId: i.tenantId, runId: i.runId, invocationKey: i.invocationKey, attempt: i.attempt,
    fence: i.fence, revision: i.revision, leaseOwner: i.leaseOwner, leaseId: i.leaseId,
    leaseUntil: i.leaseUntil, deadlineAt: i.deadlineAt, inputDigest: canonicalDigest(i),
    evidenceDigest: i.evidenceDigest, policyDigest: i.policyDigest, now: 1000, cancelled: false, accessAllowed: true };
}
function output(i: ModelInput = input(), text = "A timing discrepancy is a hypothesis, not a proven cause."): ModelOutput {
  const statement = { label: "hypothesis" as const, text,
    references: [{ id: i.evidence.items[0].id, contentDigest: i.evidence.items[0].contentDigest }],
    numericClaims: [{ evidenceId: i.evidence.items[0].id, contentDigest: i.evidence.items[0].contentDigest, fact: { ...i.evidence.items[0].facts[0] } }],
  };
  const common = { contractVersion: MODEL_CONTRACT_VERSION, schemaVersion: 1 as const, tenantId: i.tenantId,
    summary: "Internal investigation only; no approval or source mutation.", financialAuthority: "none" as const, effectClass: "model_read_only" as const };
  return i.activity === "diagnose_exception" ? { ...common, kind: "diagnosis", activity: i.activity, hypotheses: [statement] }
    : { ...common, kind: "draft", activity: i.activity, suggestions: [{ ...statement, label: "draft_suggestion" }] };
}
function provider(i: ModelInput = input()): ProviderReceipt {
  return { provider: i.route.provider, model: i.route.model, providerRequestId: "req-1", inputTokens: 10, outputTokens: 20, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, output: output(i) };
}
function shouldFail(action: () => unknown, code: string): void {
  let caught: unknown;
  try { action(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(ModelValidationError);
  expect((caught as ModelValidationError).code).toBe(code);
  expect((caught as ModelValidationError).message).toBe(code);
}
function statement(o: ModelOutput) { return o.kind === "diagnosis" ? o.hypotheses[0] : o.suggestions[0]; }
function repinEvidence(i: ModelInput, e: AuthorizedEvidenceManifest): ModelInput {
  return { ...i, evidence: e, evidenceDigest: canonicalDigest(e) };
}

describe("model envelope", () => {
  it("when the input is valid should return detached immutable read-only contract identity", () => {
    const original = input();
    const before = structuredClone(original);
    const result = validateModelInput(original);
    expect(result).toEqual(original);
    expect(result).not.toBe(original);
    expect(Object.isFrozen(result.evidence.items[0].facts[0])).toBe(true);
    expect(original).toEqual(before);
    expect(result.contractVersion).not.toBe("completed-job-review/v1");
    expect(result.financialAuthority).toBe("none");
  });
  it.each([undefined, null, "{malformed-json", JSON.stringify(input()), [], NaN, Infinity, () => 1, new Date(), new Map()])("when an envelope is non-JSON %s should reject it", v => {
    shouldFail(() => validateModelInput(v), "INVALID_MODEL_INPUT");
  });
  it.each([
    { tenantId: 0 }, { tenantId: "7" }, { runId: "" }, { runId: "https://unsafe.example" },
    { invocationKey: "x".repeat(161) }, { fence: 0 }, { attempt: -1 }, { revision: 1.5 },
    { attempt: Number.MAX_SAFE_INTEGER + 1 }, { promptVersion: "unsafe\nversion" },
    { contractVersion: "completed-job-review/v1" }, { activity: "approve_exception" },
    { financialAuthority: "approve" }, { effectClass: "external_write" },
    { policyDigest: "A".repeat(64) }, { evidenceDigest: "bad" }, { leaseUntil: 2001 }, { deadlineAt: 0 },
    { rawCustomerPayload: "forbidden" }, { tools: [] }, { action: "pay" },
  ])("when envelope fields are invalid %j should reject them", change => {
    shouldFail(() => validateModelInput({ ...input(), ...change }), "INVALID_MODEL_INPUT");
  });
  it("when nested input is malformed should reject cycles, descriptors and arrays without running getters", () => {
    let getterCalls = 0;
    const top = { ...input() };
    Object.defineProperty(top, "tenantId", { enumerable: true, get() { getterCalls++; return 7; } });
    shouldFail(() => validateModelInput(top), "INVALID_MODEL_INPUT");
    const item = { ...evidence().items[0] };
    Object.defineProperty(item, "facts", { enumerable: true, get() { getterCalls++; return []; } });
    shouldFail(() => validateModelInput({ ...input(), evidence: { ...evidence(), items: [item] } }), "INVALID_MODEL_INPUT");
    expect(getterCalls).toBe(0);
    const cycle: Record<string, unknown> = { ...input() }; cycle.policy = cycle;
    shouldFail(() => validateModelInput(cycle), "INVALID_MODEL_INPUT");
    shouldFail(() => validateModelInput({ ...input(), policy: undefined }), "INVALID_MODEL_INPUT");
    shouldFail(() => validateModelInput(Object.defineProperty({ ...input() }, "hidden", { value: "secret" })), "INVALID_MODEL_INPUT");
    shouldFail(() => validateModelInput({ ...input(), [Symbol("secret")]: true }), "INVALID_MODEL_INPUT");
    shouldFail(() => validateModelInput({ ...input(), evidence: { ...evidence(), items: new Array(2) } }), "INVALID_MODEL_INPUT");
    shouldFail(() => validateModelInput(Object.create(input())), "INVALID_MODEL_INPUT");
  });
  it("when evidence or policy identity changes should enforce tenant, digest and route binding", () => {
    shouldFail(() => validateEvidence({ ...evidence(), tenantId: 8 }, 7), "INVALID_EVIDENCE");
    shouldFail(() => validateEvidence({ ...evidence(), payload: {} }, 7), "INVALID_EVIDENCE");
    shouldFail(() => validatePolicy({ ...policy(), tenantId: 8 }, 7), "INVALID_POLICY");
    shouldFail(() => validatePolicy({ ...policy(), allowedActivities: ["approve_exception"] }, 7), "INVALID_POLICY");
    shouldFail(() => validatePolicy({ ...policy(), allowedActivities: ["diagnose_exception", "diagnose_exception"] }, 7), "INVALID_POLICY");
    shouldFail(() => validatePolicy({ ...policy(), route: { ...policy().route, key: "forbidden" } }, 7), "INVALID_POLICY");
    shouldFail(() => validateModelInput({ ...input(), evidenceDigest: hash("changed") }), "INVALID_EVIDENCE");
    shouldFail(() => validateModelInput({ ...input(), policyDigest: hash("changed") }), "INVALID_POLICY");
    shouldFail(() => validateModelInput({ ...input(), route: { ...policy().route, model: "another-model" } }), "INVALID_POLICY");
    shouldFail(() => validateModelInput({ ...input(), pricingVersion: "other-pricing" }), "INVALID_POLICY");
    shouldFail(() => validateModelInput({ ...input(), prices: { ...input().prices, inputMicroUsdPerMillionTokens: 1 } }), "INVALID_POLICY");
    const p = { ...policy(), allowedActivities: ["draft_investigation" as const] };
    shouldFail(() => validateModelInput({ ...input(), policy: p, policyDigest: canonicalDigest(p) }), "INVALID_POLICY");
  });
  it("when evidence manifests are supplied should enforce bounds and exact integer and currency facts", () => {
    for (const change of [{ value: 1.1 }, { value: Number.MAX_SAFE_INTEGER + 1 }, { value: -0 }, { currency: "ngn" }, { currency: "NGN\n" }, { kind: "decimal_amount" }, { approval: true }]) {
      const e = evidence();
      const item = { ...e.items[0], facts: [{ ...e.items[0].facts[0], ...change }] };
      shouldFail(() => validateEvidence({ ...e, items: [item] }, 7), "INVALID_EVIDENCE");
    }
    const e = evidence();
    shouldFail(() => validateEvidence({ ...e, items: [e.items[0], e.items[0]] }, 7), "INVALID_EVIDENCE");
    shouldFail(() => validateEvidence({ ...e, items: [{ ...e.items[0], facts: [e.items[0].facts[0], e.items[0].facts[0]] }] }, 7), "INVALID_EVIDENCE");
    const items = Array.from({ length: MODEL_LIMITS.evidenceItems }, (_, n) => ({
      id: `e-${n}`, contentDigest: hash(`e-${n}`), facts: Array.from({ length: MODEL_LIMITS.factsPerItem }, (_, m) => ({ id: `f-${m}`, kind: "minor_units" as const, value: Number.MAX_SAFE_INTEGER, currency: "NGN" })),
    }));
    const boundary = { ...e, items };
    expect(validateEvidence(boundary, 7).items).toHaveLength(MODEL_LIMITS.evidenceItems);
    expect(validateModelInput(repinEvidence(input(), boundary)).evidence.items).toHaveLength(MODEL_LIMITS.evidenceItems);
    shouldFail(() => validateEvidence({ ...boundary, items: [...items, { ...items[0], id: "overflow" }] }, 7), "INVALID_EVIDENCE");
    shouldFail(() => validateEvidence({ ...e, items: [{ ...items[0], facts: [...items[0].facts, { id: "overflow", kind: "count", value: 0 }] }] }, 7), "INVALID_EVIDENCE");
    expect(validateEvidence({ ...e, items: [{ ...e.items[0], facts: [{ id: "negative", kind: "minor_units", value: -Number.MAX_SAFE_INTEGER, currency: "NGN" }] }] }, 7).items[0].facts[0].value).toBe(-Number.MAX_SAFE_INTEGER);
  });
  it("when identifiers reach exact bounds should accept null-prototype JSON and reject excess characters", () => {
    const i = { ...input(), runId: "x".repeat(MODEL_LIMITS.identifier) };
    expect(validateModelInput(Object.assign(Object.create(null), i)).runId).toHaveLength(160);
    shouldFail(() => validateModelInput({ ...i, runId: "x".repeat(161) }), "INVALID_MODEL_INPUT");
  });
  it.each([
    { attempt: 2 }, { fence: 3 }, { leaseOwner: "worker-2" }, { leaseId: "lease-2" }, { leaseUntil: 1600 },
  ])("when transient execution ownership changes %j should preserve logical identity but change full provenance", change => {
    const original = input();
    const recovered = { ...original, ...change };
    expect(modelRequestDigest(recovered)).toBe(modelRequestDigest(original));
    expect(canonicalDigest(recovered)).not.toBe(canonicalDigest(original));
    expect(checkCurrent(recovered, current(original)).ok).toBe(false);
  });
  it.each([
    { revision: 4 }, { runId: "run-2" }, { invocationKey: "invoke-2" },
    { activity: "draft_investigation" as const }, { activityVersion: "activity-v2" },
    { promptVersion: "prompt-v2" }, { adapterVersion: "adapter-v2" }, { deadlineAt: 2100 },
  ])("when semantic request identity changes %j should change the logical digest", change => {
    expect(modelRequestDigest({ ...input(), ...change })).not.toBe(modelRequestDigest(input()));
  });
  it("when evidence, policy, route, prices or tenant change should preserve their full semantic binding", () => {
    const original = input();
    const e = evidence();
    const changedEvidence = { ...e, items: [{ ...e.items[0], facts: [{ id: "row-count", kind: "count" as const, value: 3 }] }] };
    expect(modelRequestDigest(repinEvidence(original, changedEvidence))).not.toBe(modelRequestDigest(original));
    const changedPolicies: ModelPolicy[] = [
      { ...policy(), allowedActivities: ["diagnose_exception"] },
      { ...policy(), route: { provider: "synthetic-2", model: "test-model/v2" } },
      { ...policy(), pricingVersion: "synthetic-prices/v2" },
      { ...policy(), prices: { ...policy().prices, inputMicroUsdPerMillionTokens: 2000001 } },
    ];
    for (const p of changedPolicies) {
      const changed = { ...original, policy: p, policyDigest: canonicalDigest(p), route: p.route, pricingVersion: p.pricingVersion, prices: p.prices };
      expect(modelRequestDigest(changed)).not.toBe(modelRequestDigest(original));
    }
    const tenantPolicy = { ...policy(), tenantId: 8 };
    const tenantEvidence = { ...evidence(), tenantId: 8 };
    expect(modelRequestDigest({ ...original, tenantId: 8, policy: tenantPolicy, policyDigest: canonicalDigest(tenantPolicy), evidence: tenantEvidence, evidenceDigest: canonicalDigest(tenantEvidence) })).not.toBe(modelRequestDigest(original));
  });
  it("when transient fields contain accessors or unknown fields should validate before excluding them from the digest", () => {
    let calls = 0;
    const unsafe = { ...input() };
    Object.defineProperty(unsafe, "leaseOwner", { enumerable: true, get() { calls++; return "worker-1"; } });
    shouldFail(() => modelRequestDigest(unsafe), "INVALID_MODEL_INPUT");
    shouldFail(() => modelRequestDigest({ ...input(), unexpected: "not-semantic" }), "INVALID_MODEL_INPUT");
    expect(calls).toBe(0);
  });
});

describe("non-deterministic structured output", () => {
  it("when two responses are valid should accept them independently without model replay", () => {
    const i = input();
    const first = validateModelOutput(output(i, "Timing is one possible explanation."), i);
    const second = validateModelOutput(output(i, "Mapping inconsistency is another hypothesis."), i);
    expect(canonicalDigest(first)).not.toBe(canonicalDigest(second));
    expect(first).toEqual(validateModelOutput(first, i));
    expect(Object.isFrozen(statement(first).references)).toBe(true);
  });
  it("when internal drafts are supplied should require explicit labels and no executable fields", () => {
    const i: ModelInput = { ...input(), activity: "draft_investigation" };
    expect(validateModelOutput(output(i), i).kind).toBe("draft");
    shouldFail(() => validateModelOutput(output(input()), i), "INVALID_MODEL_OUTPUT");
    const o = output(i);
    shouldFail(() => validateModelOutput({ ...o, suggestions: [{ ...statement(o), label: "approved_action" }] }, i), "INVALID_MODEL_OUTPUT");
  });
  it.each([
    { contractVersion: "completed-job-review/v1" }, { schemaVersion: 2 }, { tenantId: 8 }, { kind: "payment" },
    { activity: "draft_investigation" }, { financialAuthority: "approve" }, { effectClass: "external_write" },
    { summary: "" }, { summary: " " }, { summary: "bad\u0000text" }, { summary: "x".repeat(1001) },
    { tools: [] }, { tool_calls: [] }, { actions: [] }, { approval: true }, { executable: "pay()" },
  ])("when output fields have executable or wrong identity data %j should reject them", change => {
    shouldFail(() => validateModelOutput({ ...output(), ...change }, input()), "INVALID_MODEL_OUTPUT");
  });
  it("when executable fields appear at permitted nested levels should reject them", () => {
    const o = output(); const s = statement(o);
    for (const change of [{ action: "pay" }, { tool: "write_source" }, { label: "fact" }, { text: "x".repeat(2001) }, { references: [] }, { numericClaims: [{ ...s.numericClaims[0], action: "pay" }] }, { references: [{ ...s.references[0], tools: [] }] }, { numericClaims: [{ ...s.numericClaims[0], fact: { ...s.numericClaims[0].fact, executable: true } }] }]) {
      shouldFail(() => validateModelOutput({ ...o, hypotheses: [{ ...s, ...change }] }, input()), "INVALID_MODEL_OUTPUT");
    }
  });
  it("when output is malformed, cyclic, sparse or accessor-backed should reject it without invoking getters", () => {
    let calls = 0;
    const o = output();
    const s = { ...statement(o) };
    Object.defineProperty(s, "text", { enumerable: true, get() { calls++; throw new Error("raw-secret"); } });
    shouldFail(() => validateModelOutput({ ...o, hypotheses: [s] }, input()), "INVALID_MODEL_OUTPUT");
    expect(calls).toBe(0);
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    for (const invalid of [undefined, "{", JSON.stringify(o), cycle, new Date(), { ...o, hypotheses: new Array(1) }, { ...o, hidden: undefined }, Object.defineProperty({ ...o }, "hidden", { value: "secret" })]) {
      shouldFail(() => validateModelOutput(invalid, input()), "INVALID_MODEL_OUTPUT");
    }
  });
  it("when references are fabricated, cross-tenant or numerically changed should reject them", () => {
    const o = output(); const s = statement(o); const claim = s.numericClaims[0];
    for (const change of [
      { references: [{ ...s.references[0], id: "fabricated" }] },
      { references: [{ ...s.references[0], contentDigest: hash("changed") }] },
      { references: [{ ...s.references[0], tenantId: 8 }] },
      { references: [s.references[0], s.references[0]] },
      { numericClaims: [{ ...claim, evidenceId: "other-tenant-evidence" }] },
      { numericClaims: [{ ...claim, contentDigest: hash("changed") }] },
      { numericClaims: [{ ...claim, fact: { ...claim.fact, id: "fabricated-fact" } }] },
      { numericClaims: [{ ...claim, fact: { ...claim.fact, value: 15001 } }] },
      { numericClaims: [{ ...claim, fact: { ...claim.fact, value: 150.00 } }] },
      { numericClaims: [{ ...claim, fact: { ...claim.fact, currency: "USD" } }] },
      { numericClaims: [claim, claim] },
    ]) shouldFail(() => validateModelOutput({ ...o, hypotheses: [{ ...s, ...change }] }, input()), "INVALID_MODEL_OUTPUT");
    const countClaim = { ...claim, fact: evidence().items[0].facts[1] };
    expect(validateModelOutput({ ...o, hypotheses: [{ ...s, numericClaims: [countClaim] }] }, input())).toBeTruthy();
    shouldFail(() => validateModelOutput({ ...o, hypotheses: [{ ...s, numericClaims: [{ ...countClaim, fact: { ...countClaim.fact, value: 3 } }] }] }, input()), "INVALID_MODEL_OUTPUT");
  });
  it("when text and statements reach exact bounds should enforce limits without asserting semantic truth", () => {
    const o = output(input(), "x".repeat(MODEL_LIMITS.text));
    const atLimit = { ...o, summary: "x".repeat(MODEL_LIMITS.summary), hypotheses: Array(MODEL_LIMITS.statements).fill({ ...statement(o), text: "x" }) };
    expect(validateModelOutput(atLimit, input())).toEqual(atLimit);
    expect(validateModelOutput(o, input())).toEqual(o);
    shouldFail(() => validateModelOutput({ ...atLimit, hypotheses: [...atLimit.hypotheses, statement(o)] }, input()), "INVALID_MODEL_OUTPUT");
    // Numeric text is NOT parsed into monetary proof, executable instructions, or approvals.
    expect(validateModelOutput(output(input(), "Unproven prose mentioning 999 USD."), input())).toBeTruthy();
  });
  it("when UTF-8 output exceeds exact bounds should reject it while retaining measured charges", () => {
    const base = output(); const s = statement(base);
    const atLimit = { ...base, summary: "x", hypotheses: Array.from({ length: 16 }, () => ({ ...s, text: "x" })) };
    let remaining = MODEL_LIMITS.outputBytes - Buffer.byteLength(JSON.stringify(atLimit), "utf8");
    for (const h of atLimit.hypotheses) {
      const added = Math.min(remaining, MODEL_LIMITS.text - h.text.length);
      h.text += "x".repeat(added);
      remaining -= added;
    }
    expect(remaining).toBe(0);
    expect(Buffer.byteLength(JSON.stringify(atLimit), "utf8")).toBe(MODEL_LIMITS.outputBytes);
    expect(validateModelOutput(atLimit, input())).toEqual(atLimit);
    const tooLarge = { ...atLimit, summary: "xx" };
    expect(Buffer.byteLength(JSON.stringify(tooLarge), "utf8")).toBe(MODEL_LIMITS.outputBytes + 1);
    shouldFail(() => validateModelOutput(tooLarge, input()), "INVALID_MODEL_OUTPUT");
    const multibyte = { ...base, hypotheses: Array(8).fill({ ...s, text: "界".repeat(1800) }) };
    expect(JSON.stringify(multibyte).length).toBeLessThan(MODEL_LIMITS.outputBytes);
    expect(Buffer.byteLength(JSON.stringify(multibyte), "utf8")).toBeGreaterThan(MODEL_LIMITS.outputBytes);
    const result = validateCompletion({ ...provider(), output: multibyte }, input(), current());
    expect(result.accounting === "known" && result.receipt).toMatchObject({ disposition: "invalid", costMicroUsd: 80, output: null });
    const accepted = validateCompletion({ ...provider(), output: atLimit }, input(), current());
    expect(accepted.accounting).toBe("known");
    expect(Buffer.byteLength(JSON.stringify(accepted), "utf8")).toBeLessThan(65536);
  });
});

describe("independent provider accounting", () => {
  it("when token usage is priced should use fixed-point micro-USD with one combined ceiling", () => {
    expect(priceUsage(input().prices, 10, 20)).toBe(80);
    expect(priceUsage(input().prices, 0, 0)).toBe(0);
    expect(priceUsage({ inputMicroUsdPerMillionTokens: 1000000, outputMicroUsdPerMillionTokens: 0 }, Number.MAX_SAFE_INTEGER, 0)).toBe(Number.MAX_SAFE_INTEGER);
    expect(validateProviderUsage(provider(), input())).toMatchObject({ costMicroUsd: 80, pricingVersion: input().pricingVersion });
    expect(priceUsage({ inputMicroUsdPerMillionTokens: 1, outputMicroUsdPerMillionTokens: 1 }, 1, 1)).toBe(1);
    expect(priceUsage({ inputMicroUsdPerMillionTokens: 1, outputMicroUsdPerMillionTokens: 1 }, 999999, 1)).toBe(1);
    expect(priceUsage({ inputMicroUsdPerMillionTokens: 1, outputMicroUsdPerMillionTokens: 1 }, 1000000, 1)).toBe(2);
    expect(priceUsage({ inputMicroUsdPerMillionTokens: Number.MAX_SAFE_INTEGER, outputMicroUsdPerMillionTokens: 0 }, 1000000, 0)).toBe(Number.MAX_SAFE_INTEGER);
  });
  it("when token arithmetic overflows should reject it rather than lose accounting precision", () => {
    shouldFail(() => priceUsage({ inputMicroUsdPerMillionTokens: 2000000, outputMicroUsdPerMillionTokens: 0 }, Number.MAX_SAFE_INTEGER, 0), "USAGE_OVERFLOW");
    shouldFail(() => priceUsage({ inputMicroUsdPerMillionTokens: Number.MAX_SAFE_INTEGER, outputMicroUsdPerMillionTokens: 1000000 }, 1000000, 1), "USAGE_OVERFLOW");
    shouldFail(() => priceUsage({ inputMicroUsdPerMillionTokens: 0, outputMicroUsdPerMillionTokens: 0 }, Number.MAX_SAFE_INTEGER, 1), "USAGE_OVERFLOW");
    shouldFail(() => priceUsage({ inputMicroUsdPerMillionTokens: 0.1, outputMicroUsdPerMillionTokens: 0 }, 1, 1), "INVALID_PROVIDER_RECEIPT");
    for (const v of [-1, -0, 0.5, NaN, Infinity, undefined, "1", Number.MAX_SAFE_INTEGER + 1]) {
      shouldFail(() => priceUsage(input().prices, v, 0), "MISSING_USAGE");
    }
    const result = validateCompletion({ ...provider(), inputTokens: Number.MAX_SAFE_INTEGER }, input(), current());
    expect(result).toEqual({ accounting: "unknown", code: "USAGE_OVERFLOW" });
  });
  it("when usage is supplied should pin provider, model and opaque bounded request ID", () => {
    for (const change of [{ provider: "other-provider" }, { model: "other-model" }]) {
      shouldFail(() => validateProviderUsage({ ...provider(), ...change }, input()), "ROUTE_MISMATCH");
      expect(validateCompletion({ ...provider(), ...change }, input(), current())).toEqual({ accounting: "unknown", code: "ROUTE_MISMATCH" });
    }
    for (const v of ["", "https://example.com/secret", "req/secret", "x".repeat(161), "req\nsecret"]) {
      shouldFail(() => validateProviderUsage({ ...provider(), providerRequestId: v }, input()), "INVALID_PROVIDER_RECEIPT");
    }
    expect(validateProviderUsage({ ...provider(), providerRequestId: "x".repeat(160) }, input()).providerRequestId).toHaveLength(160);
  });
  it("when usage is missing or accessor-backed should remain unknown without guessing or reading getters", () => {
    const p = provider(); const { inputTokens: _unused, ...missing } = p;
    expect(validateCompletion(missing, input(), current())).toEqual({ accounting: "unknown", code: "MISSING_USAGE" });
    let calls = 0;
    const accessor = { ...p };
    Object.defineProperty(accessor, "inputTokens", { enumerable: true, get() { calls++; throw new Error("raw-secret"); } });
    shouldFail(() => validateProviderUsage(accessor, input()), "INVALID_PROVIDER_RECEIPT");
    Object.defineProperty(accessor, "output", { enumerable: true, get() { calls++; return output(); } });
    expect(validateCompletion(accessor, input(), current()).accounting).toBe("unknown");
    expect(calls).toBe(0);
    shouldFail(() => validateProviderUsage({ ...p, error: "raw-secret" }, input()), "INVALID_PROVIDER_RECEIPT");
  });
  describe("when the provider reports prompt-cache tokens", () => {
    // Caching is off for this feature: cached tokens are priced nowhere, so the
    // reserved maximum would not bound the call's cost.
    it.each([
      ["a cache write", { cacheCreationInputTokens: 1 }],
      ["a cache read", { cacheReadInputTokens: 1 }],
    ])("should refuse %s and keep the call unconfirmed", (_name, cached) => {
      shouldFail(() => validateProviderUsage({ ...provider(), ...cached }, input()), "PROMPT_CACHE_USED");
      expect(validateCompletion({ ...provider(), ...cached }, input(), current())).toEqual({
        accounting: "unknown",
        code: "PROMPT_CACHE_USED",
      });
    });
    it.each(["cacheCreationInputTokens", "cacheReadInputTokens"] as const)(
      "should treat a receipt without %s as missing usage, never as zero",
      field => {
        const { [field]: _omitted, ...missing } = provider();
        shouldFail(() => validateProviderUsage(missing, input()), "MISSING_USAGE");
        for (const v of [-1, 0.5, "0", null, Number.MAX_SAFE_INTEGER + 1])
          shouldFail(() => validateProviderUsage({ ...provider(), [field]: v }, input()), "MISSING_USAGE");
      }
    );
  });
  it("when raw output is invalid should retain measured charges without traversing it", () => {
    let calls = 0;
    const raw = { get secret() { calls++; throw new Error("raw-secret"); } };
    const cycle: Record<string, unknown> = {}; cycle.self = cycle;
    for (const output of [raw, cycle, undefined, "malformed", { tool_calls: [{ name: "pay" }] }]) {
      const p = { ...provider(), output };
      expect(validateProviderUsage(p, input()).costMicroUsd).toBe(80);
      const result = validateCompletion(p, input(), current());
      expect(result.accounting).toBe("known");
      if (result.accounting !== "known") throw new Error("EXPECTED_KNOWN");
      expect(result.receipt).toMatchObject({ disposition: "invalid", costMicroUsd: 80, output: null, outputDigest: null, errorCode: "INVALID_MODEL_OUTPUT" });
      expect(JSON.stringify(result)).not.toContain("raw-secret");
      expect(JSON.stringify(result)).not.toContain("tool_calls");
    }
    expect(calls).toBe(0);
  });
  it("when raw output uses accessors should reject it without evaluating them or discarding verified usage", () => {
    let calls = 0;
    const p = { ...provider() };
    Object.defineProperty(p, "output", { enumerable: true, get() { calls++; throw new Error("raw-secret"); } });
    expect(validateProviderUsage(p, input()).costMicroUsd).toBe(80);
    const result = validateCompletion(p, input(), current());
    expect(result.accounting === "known" && result.receipt).toMatchObject({ disposition: "invalid", costMicroUsd: 80, output: null, errorCode: "INVALID_MODEL_OUTPUT" });
    expect(calls).toBe(0);
  });
});

describe("fenced pure completion", () => {
  it("when completion is valid should build normalized immutable provenance without regenerating output", () => {
    const i = input(); const p = provider(i); const before = structuredClone(p);
    const result = validateCompletion(p, i, current(i));
    expect(result.accounting).toBe("known");
    if (result.accounting !== "known") throw new Error("EXPECTED_KNOWN");
    expect(result.receipt).toMatchObject({ contractVersion: MODEL_CONTRACT_VERSION, tenantId: i.tenantId, runId: i.runId,
      invocationKey: i.invocationKey, attempt: i.attempt, fence: i.fence, revision: i.revision, leaseId: i.leaseId,
      inputDigest: canonicalDigest(i), evidenceDigest: i.evidenceDigest, policyDigest: i.policyDigest,
      promptVersion: i.promptVersion, adapterVersion: i.adapterVersion, activityVersion: i.activityVersion,
      provider: p.provider, model: p.model, providerRequestId: p.providerRequestId, inputTokens: 10, outputTokens: 20,
      costMicroUsd: 80, pricingVersion: i.pricingVersion, prices: i.prices, outputDigest: canonicalDigest(p.output),
      disposition: "accepted", financialAuthority: "none", effectClass: "model_read_only", errorCode: null });
    expect(Object.isFrozen(result.receipt.output)).toBe(true);
    expect(p).toEqual(before);
    expect(validateCompletion(p, i, current(i))).toEqual(result);
    const different = validateCompletion({ ...p, output: output(i, "An independently valid alternative hypothesis.") }, i, current(i));
    expect(different.accounting === "known" && different.receipt.disposition).toBe("accepted");
    expect(canonicalDigest(different)).not.toBe(canonicalDigest(result));
    expect(canAccept(i, current(i))).toBe(true);
  });
  it.each([
    [{ tenantId: 8 }, "INVOCATION_CHANGED"], [{ runId: "run-2" }, "INVOCATION_CHANGED"],
    [{ invocationKey: "invoke-2" }, "INVOCATION_CHANGED"], [{ attempt: 2 }, "INVOCATION_CHANGED"],
    [{ fence: 3 }, "FENCE_CHANGED"], [{ revision: 4 }, "REVISION_CHANGED"],
    [{ policyDigest: hash("new-policy") }, "POLICY_CHANGED"], [{ evidenceDigest: hash("new-evidence") }, "EVIDENCE_CHANGED"],
    [{ inputDigest: hash("new-input") }, "INPUT_CHANGED"], [{ deadlineAt: 2001 }, "INPUT_CHANGED"],
    [{ leaseOwner: "other-worker" }, "LEASE_CHANGED"], [{ leaseId: "new-lease" }, "LEASE_CHANGED"],
    [{ leaseUntil: 1501 }, "LEASE_CHANGED"], [{ now: 1500 }, "LEASE_EXPIRED"],
    [{ now: 2000 }, "DEADLINE_EXCEEDED"], [{ cancelled: true }, "CANCELLED"], [{ accessAllowed: false }, "ACCESS_REVOKED"],
    [{ now: -1 }, "INVALID_CURRENT"], [{ extra: true }, "INVALID_CURRENT"],
  ])("when current state is stale %j should refuse acceptance without dropping accounting", (change, code) => {
    const c = { ...current(), ...change } as CurrentModelContext;
    expect(checkCurrent(input(), c)).toEqual({ ok: false, code });
    expect(canAccept(input(), c)).toBe(false);
    const result = validateCompletion(provider(), input(), c);
    expect(result.accounting).toBe("known");
    if (result.accounting !== "known") throw new Error("EXPECTED_KNOWN");
    expect(result.receipt).toMatchObject({ disposition: "stale", errorCode: code, costMicroUsd: 80, inputTokens: 10, outputTokens: 20, financialAuthority: "none" });
    expect(result.receipt.outputDigest).toBe(canonicalDigest(output()));
  });
  it("when leases approach expiry should enforce exact boundaries without reading current getters", () => {
    expect(checkCurrent(input(), { ...current(), now: 1499 })).toEqual({ ok: true });
    const i = { ...input(), leaseUntil: input().deadlineAt };
    expect(checkCurrent(i, { ...current(i), now: 1999 })).toEqual({ ok: true });
    expect(checkCurrent(i, { ...current(i), now: 2000 })).toEqual({ ok: false, code: "DEADLINE_EXCEEDED" });
    let calls = 0;
    const c = { ...current() };
    Object.defineProperty(c, "now", { enumerable: true, get() { calls++; throw new Error("raw-secret"); } });
    expect(checkCurrent(input(), c)).toEqual({ ok: false, code: "INVALID_CURRENT" });
    expect(calls).toBe(0);
    const cycle: Record<string, unknown> = { ...current() }; cycle.extra = cycle;
    expect(checkCurrent(input(), cycle as unknown as CurrentModelContext)).toEqual({ ok: false, code: "INVALID_CURRENT" });
  });
  it("when output is both invalid and stale should preserve accounting", () => {
    const result = validateCompletion({ ...provider(), output: { tools: ["pay"] } }, input(), { ...current(), cancelled: true });
    expect(result.accounting).toBe("known");
    if (result.accounting !== "known") throw new Error("EXPECTED_KNOWN");
    expect(result.receipt).toMatchObject({ disposition: "stale", errorCode: "CANCELLED", costMicroUsd: 80, output: null, outputDigest: null });
  });
});
