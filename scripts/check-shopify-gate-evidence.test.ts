import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { SCREENED_JSON_MAX_BYTES } from "../tools/screenedJsonFile";
import { SHOPIFY_RUNTIME_SCENARIOS, type RecoveryEvidence, type RuntimeEvidence, type ShopifyGateCandidate } from "../tools/shopifyGateEvidence";
const require = createRequire(import.meta.url);
const cli = path.resolve(import.meta.dirname, "check-shopify-gate-evidence.ts");
const tsx = require.resolve("tsx/cli");
const directories: string[] = [];
const HOUR_MS = 60 * 60_000;
const digest = "a".repeat(64);
function fixture(text: string, name = "screened.json") {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rai-shopify-screened-")); directories.push(dir);
  const file = path.join(dir, name); writeFileSync(file, text, { mode: 0o600 });
  return { dir, file };
}
function invoke(...args: string[]) {
  return spawnSync(process.execPath, [tsx, cli, ...args], {
    env: { PATH: process.env.PATH, HOME: os.tmpdir(), NODE_ENV: "test" }, encoding: "utf8", timeout: 10_000,
  });
}
/** A drill the command accepts on today's clock, the only clock it uses. */
function currentRecovery(): RecoveryEvidence {
  const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
  return {
    schema: "reconcileai.portable-recovery/v1", evidenceKind: "AUTHORIZED_PRIVATE_OPERATOR",
    sourceIdentityReceipt: "PRV-SOURCE-001", executionApprovalReceipt: "PRV-APPROVAL-001", operatorReceipt: "PRV-OPERATOR-001",
    scope: "FULL_PROJECT", consistency: "VERIFIED_WRITER_FREEZE", consistencyEvidenceReceipt: "PRV-DRAIN-001",
    freezeRequired: true, freezeVerified: true, snapshotValidated: false, exportExitCode: 0,
    exportCompletedAt: at(-3 * HOUR_MS), portableCopyDigest: digest, portableCopyEncrypted: true,
    portableCopyExpiresAt: at(30 * 24 * HOUR_MS), privateCustodyReceipt: "PRV-CUSTODY-001",
    isolatedTargetIdentityReceipt: "PRV-TARGET-001", noProductionRouteReceipt: "PRV-ISOLATION-001",
    restoreCompletedAt: at(-2 * HOUR_MS), restoreExitCode: 0, schemaVerified: true,
    countsVerified: true, tenantBoundariesVerified: true, invariantsVerified: true,
    disposalOrApprovedRetentionReceipt: "PRV-DISPOSAL-001", ownerBackupAcceptanceReceipt: "PRV-BACKUP-001",
    ownerRestoreAcceptanceReceipt: "PRV-RESTORE-001",
  };
}
const candidate: ShopifyGateCandidate = {
  sourceSha: "a".repeat(40), sourceTree: "b".repeat(40), buildDigest: digest,
  configurationDigest: digest, noticeDigest: digest, termsDigest: digest, dpaDigest: digest,
  app: "ReconcileAI Dev Store", embedded: true, scopes: ["read_orders"],
  caseActions: "view_only", billing: false, fundsMovement: false,
};
function currentRuntime(): RuntimeEvidence {
  return {
    schema: "reconcileai.shopify.runtime-gates/v1", candidate: structuredClone(candidate),
    deployedSourceSha: candidate.sourceSha, deployedSourceTree: candidate.sourceTree,
    activeBuildDigest: digest, activeConfigurationDigest: digest, activeNoticeDigest: digest,
    activeTermsDigest: digest, activeDpaDigest: digest, twoStoreIsolationReceipt: "PRV-ISOLATION-001",
    readRevocationWindowAcceptedSeconds: 60, readRevocationWindowAcceptanceReceipt: "PRV-REVOCATION-WINDOW-001",
    observations: SHOPIFY_RUNTIME_SCENARIOS.map((scenario) => ({
      scenario, status: "PASS", evidenceKind: "AUTHORIZED_RUNTIME", observedAt: new Date(Date.now() - HOUR_MS).toISOString(),
      operatorReceipt: "PRV-OPERATOR-001", approvalReceipt: "PRV-APPROVAL-001", artifactDigest: digest,
    })),
  };
}
/** Valid JSON followed by spaces, to exactly `bytes` bytes. */
function padded(value: unknown, bytes: number) {
  const text = JSON.stringify(value);
  return text + " ".repeat(bytes - Buffer.byteLength(text));
}
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe("when a private operator invokes the screened evidence CLI", () => {
  it("should reject malformed JSON without echoing any input or local path", () => {
    const { file } = fixture("SYNTHETIC_RESTRICTED_VALUE_NOT_JSON"); const r = invoke("recovery", file);
    expect(r.status).toBe(2); expect(r.stdout).toContain("INVALID_SCREENED_INPUT");
    expect(r.stdout).not.toContain("SYNTHETIC_RESTRICTED_VALUE"); expect(r.stdout).not.toContain(file);
    expect(r.stderr).toBe("");
  });
  it("should reject an incomplete proof and never authorize production or submission", () => {
    const { file } = fixture(JSON.stringify({ quoteReceived: true })); const r = invoke("recovery", file);
    expect(r.status).toBe(2); expect(JSON.parse(r.stdout)).toMatchObject({ status: "INVALID", submissionAuthorized: false, productionActionAuthorized: false });
    expect(r.stderr).toBe("");
  });
  it("should accept a current drill and name the time it judged against", () => {
    const { file } = fixture(JSON.stringify(currentRecovery()));
    const before = Date.now(); const r = invoke("recovery", file); const after = Date.now();
    expect(r.stderr).toBe(""); expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out).toMatchObject({ status: "EVIDENCE_READY_FOR_PRIVATE_VERIFICATION", errors: [], submissionAuthorized: false, productionActionAuthorized: false });
    expect(Date.parse(out.checkedAt)).toBeGreaterThanOrEqual(before); expect(Date.parse(out.checkedAt)).toBeLessThanOrEqual(after);
  });
  it("should check current runtime evidence against the candidate it is given", () => {
    const evidence = fixture(JSON.stringify(currentRuntime()), "runtime.json");
    const expected = fixture(JSON.stringify(candidate), "candidate.json");
    const r = invoke("runtime", evidence.file, expected.file);
    expect(r.stderr).toBe(""); expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ status: "EVIDENCE_READY_FOR_PRIVATE_VERIFICATION", errors: [] });
    const other = fixture(JSON.stringify({ ...candidate, buildDigest: "c".repeat(64) }), "other-candidate.json");
    const held = invoke("runtime", evidence.file, other.file);
    expect(held.status).toBe(2); expect(JSON.parse(held.stdout).errors).toEqual(expect.arrayContaining(["CANDIDATE_MISMATCH", "BUILD_MISMATCH"]));
  });
  it.each([
    ["a time after a recovery record", ["recovery", "FILE", "2026-12-01T12:00:00Z"]],
    ["the old placeholder form", ["recovery", "FILE", "-", "2026-12-01T12:00:00Z"]],
    ["a time after a runtime record", ["runtime", "FILE", "FILE", "2026-12-01T12:00:00Z"]],
    ["a runtime record without a candidate", ["runtime", "FILE"]],
    ["an unknown kind", ["restore", "FILE"]],
  ])("should refuse %s and judge nothing", (_, args) => {
    const { file } = fixture(JSON.stringify(currentRecovery()));
    const r = invoke(...args.map((arg) => (arg === "FILE" ? file : arg)));
    expect(r.status).toBe(2); expect(r.stdout).toBe(""); expect(r.stderr).toContain("Usage:");
  });
  it("should reject symbolic links even when their target is a regular file", () => {
    const { dir, file } = fixture(JSON.stringify(currentRecovery())); const link = path.join(dir, "link.json"); symlinkSync(file, link);
    const r = invoke("recovery", link); expect(r.status).toBe(2); expect(r.stdout).toContain("INVALID_SCREENED_INPUT");
    expect(r.stderr).toBe("");
  });
  it("should accept a valid record of exactly the byte bound", () => {
    const { file } = fixture(padded(currentRecovery(), SCREENED_JSON_MAX_BYTES)); const r = invoke("recovery", file);
    expect(r.stderr).toBe(""); expect(r.status).toBe(0);
  });
  it("should reject a valid record one byte past the bound", () => {
    const { file } = fixture(padded(currentRecovery(), SCREENED_JSON_MAX_BYTES + 1)); const r = invoke("recovery", file);
    expect(r.status).toBe(2); expect(JSON.parse(r.stdout).errors).toEqual(["INVALID_SCREENED_INPUT"]);
    expect(r.stderr).toBe("");
  });
  it("should promptly reject an unwritten FIFO without leaking its path", () => {
    const { dir } = fixture("{}"); const fifo = path.join(dir, "synthetic-input.fifo");
    const created = spawnSync("/usr/bin/mkfifo", [fifo], { timeout: 2_000 });
    expect(created.status).toBe(0);
    const r = invoke("recovery", fifo);
    expect(r.error).toBeUndefined(); expect(r.signal).toBeNull(); expect(r.status).toBe(2);
    expect(r.stdout).toContain("INVALID_SCREENED_INPUT");
    expect(r.stdout).not.toContain(fifo); expect(r.stderr).toBe("");
  });
});
