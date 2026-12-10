import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
const require = createRequire(import.meta.url);
const cli = path.resolve(import.meta.dirname, "check-shopify-gate-evidence.ts");
const tsx = require.resolve("tsx/cli");
const directories: string[] = [];
function fixture(text: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rai-shopify-screened-")); directories.push(dir);
  const file = path.join(dir, "screened.json"); writeFileSync(file, text, { mode: 0o600 });
  return { dir, file };
}
function invoke(file: string) {
  return spawnSync(process.execPath, [tsx, cli, "recovery", file, "-", "2026-12-10T21:00:00.000Z"], {
    env: { PATH: process.env.PATH, HOME: os.tmpdir(), NODE_ENV: "test" }, encoding: "utf8", timeout: 10_000,
  });
}
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
describe("when a private operator invokes the screened evidence CLI", () => {
  it("should reject malformed JSON without echoing any input or local path", () => {
    const { file } = fixture("SYNTHETIC_RESTRICTED_VALUE_NOT_JSON"); const r = invoke(file);
    expect(r.status).toBe(2); expect(r.stdout).toContain("INVALID_SCREENED_INPUT");
    expect(r.stdout + r.stderr).not.toContain("SYNTHETIC_RESTRICTED_VALUE"); expect(r.stdout + r.stderr).not.toContain(file);
  });
  it("should reject an incomplete proof and never authorize production or submission", () => {
    const { file } = fixture(JSON.stringify({ quoteReceived: true })); const r = invoke(file);
    expect(r.status).toBe(2); expect(JSON.parse(r.stdout)).toMatchObject({ status: "INVALID", submissionAuthorized: false, productionActionAuthorized: false });
  });
  it("should reject symbolic links even when their target is a regular file", () => {
    const { dir, file } = fixture("{}"); const link = path.join(dir, "link.json"); symlinkSync(file, link);
    const r = invoke(link); expect(r.status).toBe(2); expect(r.stdout).toContain("INVALID_SCREENED_INPUT");
  });
  it("should reject input larger than the exact byte bound", () => {
    const { file } = fixture(" ".repeat(128_001)); const r = invoke(file);
    expect(r.status).toBe(2); expect(r.stdout).toContain("INVALID_SCREENED_INPUT");
  });
  it("should promptly reject an unwritten FIFO without leaking its path", () => {
    const { dir } = fixture("{}"); const fifo = path.join(dir, "synthetic-input.fifo");
    const created = spawnSync("/usr/bin/mkfifo", [fifo], { timeout: 2_000 });
    expect(created.status).toBe(0);
    const r = invoke(fifo);
    expect(r.error).toBeUndefined(); expect(r.signal).toBeNull(); expect(r.status).toBe(2);
    expect(r.stdout).toContain("INVALID_SCREENED_INPUT");
    expect(r.stdout + r.stderr).not.toContain(fifo);
  });
});
