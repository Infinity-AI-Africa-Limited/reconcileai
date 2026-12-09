import { describe, expect, it } from "vitest";
import { EXECUTION_STEP_KEYS, type CompletedJobSnapshot } from "../../shared/durableExecution";
import { canonicalDigest, executeActivity, ExecutionError, validateSnapshot } from "./activities";

const snapshot = (): CompletedJobSnapshot => ({
  schemaVersion: 1, kind: "completed_job", organizationId: 1, jobId: 7,
  sourceRevision: "revision-1", engineVersion: "existing-engine/v1", currency: "NGN",
  sourceCount: 10, targetCount: 9, matchedCount: 8, exceptionCount: 2, exceptionIds: [41, 42],
});
function shouldFail(action: () => unknown, code: string) {
  try { action(); throw new Error("Expected failure"); } catch (error) {
    expect(error).toBeInstanceOf(ExecutionError);
    expect((error as ExecutionError).code).toBe(code);
  }
}

describe("canonicalDigest", () => {
  it("when object insertion order changes should produce the same SHA256", () => {
    expect(canonicalDigest({ b: [1, { z: true, a: null }], a: "x" })).toBe(canonicalDigest({ a: "x", b: [1, { a: null, z: true }] }));
    expect(canonicalDigest(null)).toBe("74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b");
    expect(canonicalDigest([1, 2])).not.toBe(canonicalDigest([2, 1]));
    expect(canonicalDigest("1")).not.toBe(canonicalDigest(1));
  });
  it.each([undefined, NaN, Infinity, -Infinity, 1n, () => 1, Symbol("x"), new Date(), new Map(), new Set(), /x/])(
    "when given unsupported value %s should reject it", value => shouldFail(() => canonicalDigest(value), "INVALID_INPUT"),
  );
  it("when undefined, cycles, symbols or accessors are nested should reject without evaluating getters", () => {
    shouldFail(() => canonicalDigest({ a: undefined }), "INVALID_INPUT");
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    shouldFail(() => canonicalDigest(cyclic), "INVALID_INPUT");
    shouldFail(() => canonicalDigest({ [Symbol("secret")]: "x" }), "INVALID_INPUT");
    let calls = 0;
    shouldFail(() => canonicalDigest({ get secret() { calls++; return "unsafe"; } }), "INVALID_INPUT");
    expect(calls).toBe(0);
    shouldFail(() => canonicalDigest(Object.create({ inherited: true })), "INVALID_INPUT");
    shouldFail(() => canonicalDigest(Object.defineProperty({}, "hidden", { value: 1 })), "INVALID_INPUT");
  });
  it("when arrays are sparse or carry extra fields should reject rather than silently omit data", () => {
    shouldFail(() => canonicalDigest(new Array(2)), "INVALID_INPUT");
    shouldFail(() => canonicalDigest(Object.assign([1], { secret: true })), "INVALID_INPUT");
  });
  it("when depth or input size is excessive should reject boundedly", () => {
    let nested: unknown = null;
    for (let i = 0; i < 40; i++) nested = { nested };
    shouldFail(() => canonicalDigest(nested), "INVALID_INPUT");
    shouldFail(() => canonicalDigest("x".repeat(100001)), "INVALID_INPUT");
    shouldFail(() => canonicalDigest(Array(10001).fill(0)), "INVALID_INPUT");
  });
});

describe("executeActivity", () => {
  it("when executing the registry should produce deterministic minimized outputs without mutating the snapshot", () => {
    const input = snapshot(); const before = structuredClone(input);
    for (const key of EXECUTION_STEP_KEYS) {
      const output = executeActivity(input, key);
      expect(output).toEqual(executeActivity(structuredClone(input), key));
      expect(output.snapshotDigest).toBe(canonicalDigest(input));
      expect(output.financialAuthority).toBe("none");
      expect(output.stepKey).toBe(key);
      expect(output).not.toHaveProperty("exceptionDecisions");
      expect(output).not.toHaveProperty("approved");
    }
    expect(input).toEqual(before);
  });
  it("when preparing a review pack should report original counts and acknowledgment scope without claiming payment truth", () => {
    const input = snapshot();
    const result = executeActivity(input, "prepare_review_pack");
    expect(result.stepKey).toBe("prepare_review_pack");
    if (result.stepKey !== "prepare_review_pack") throw new Error("Wrong step");
    expect(result.reviewPack.financialAuthority).toBe("none");
    expect(result.reviewPack.observations.join(" ")).toContain("matching was not rerun");
    expect(result.reviewPack.observations.join(" ")).toContain("No exception is approved or closed");
    result.reviewPack.exceptionIds.push(999);
    expect(input.exceptionIds).toEqual([41, 42]);
    expect(executeActivity(input, "prepare_review_pack")).not.toEqual(result);
  });
  it("when counts are semantically unusual should only report them rather than invent matching conclusions", () => {
    const input = { ...snapshot(), matchedCount: 200, sourceCount: 0 };
    const result = executeActivity(input, "validate_results");
    expect(result.stepKey === "validate_results" && result.reportedCounts.matched).toBe(200);
  });
  it.each([
    { sourceCount: -1 }, { targetCount: 1.5 }, { matchedCount: Number.MAX_SAFE_INTEGER + 1 },
    { exceptionCount: NaN }, { sourceCount: Infinity }, { exceptionIds: [0] },
    { exceptionIds: [1, 1] }, { exceptionIds: [1.2] }, { exceptionIds: [1, 2, 3] },
    { currency: "ngn" }, { currency: "N" }, { currency: "NGN\n" },
    { schemaVersion: 2 }, { kind: "pending_job" }, { organizationId: 0 }, { jobId: -1 },
    { sourceRevision: "" }, { engineVersion: "unsafe\nversion" }, { credentials: "not-permitted" },
  ])("when snapshot contains invalid fields %j should reject safely", change => {
    shouldFail(() => executeActivity({ ...snapshot(), ...change } as CompletedJobSnapshot, "verify_snapshot"), "INVALID_SNAPSHOT");
  });
  it("when exception IDs exceed the bound should reject rather than truncate", () => {
    shouldFail(() => validateSnapshot({ ...snapshot(), exceptionCount: 501, exceptionIds: Array.from({ length: 501 }, (_, i) => i + 1) }), "INVALID_SNAPSHOT");
    expect(validateSnapshot({ ...snapshot(), exceptionCount: 500, exceptionIds: Array.from({ length: 500 }, (_, i) => i + 1) }).exceptionIds).toHaveLength(500);
  });
  it("when IDs are a bounded subset should disclose counts without pretending the pack contains every exception", () => {
    const result = executeActivity({ ...snapshot(), exceptionCount: 20 }, "prepare_review_pack");
    expect(result.stepKey === "prepare_review_pack" && result.reviewPack.observations.join(" ")).toContain("2 of 20");
  });
  it("when a tool name is not registered should reject it", () => {
    shouldFail(() => executeActivity(snapshot(), "send_money" as never), "INVALID_INPUT");
  });
  it("when snapshots are frozen should copy every array", () => {
    const input = snapshot(); Object.freeze(input.exceptionIds); Object.freeze(input);
    const validated = validateSnapshot(input);
    validated.exceptionIds.push(43);
    expect(input.exceptionIds).toEqual([41, 42]);
  });
});
