import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { CrashCheckpoint } from "../../scripts/execution-crash-child";
import type { RehearsalScenario } from "../../scripts/execution-crash-rehearsal";

const root = fileURLToPath(new URL("../../", import.meta.url));
const source = (name: string) => readFileSync(`${root}scripts/${name}.ts`, "utf8");
describe("when the real-worker crash rehearsal is prepared", () => {
  it("should typecheck exact synthetic scenario contracts without invoking a worker", () => {
    const phase: CrashCheckpoint = "prepared";
    const result: RehearsalScenario = { scenario: phase, state: "needs_review", events: 1, attempts: 1, checkpoints: 0 };
    expect(result.state).toBe("needs_review");
  });
  it("should reject invocation without explicit synthetic opt-in before any connection", () => {
    for (const name of ["execution-crash-rehearsal", "execution-crash-child"]) {
      let failure: unknown;
      try {
        execFileSync(process.execPath, ["--import", "tsx", `${root}scripts/${name}.ts`, "resume", "crash-guard"], {
          cwd: root, env: { PATH: "/usr/bin:/bin", HOME: "/tmp", NODE_ENV: "test" }, timeout: 10000, stdio: "pipe",
        });
      } catch (error) { failure = error; }
      expect(failure).toBeDefined();
      expect(String((failure as { stderr?: Buffer }).stderr)).toContain("SYNTHETIC_GUARD_FAILED");
    }
  });
  it("should require exact fixture identities and avoid application bootstrap or model calls", () => {
    for (const name of ["execution-crash-rehearsal", "execution-crash-child"]) {
      const text = source(name);
      expect(text).toContain('"synthetic-only-20261210"');
      expect(text).toContain('"/tmp/rai-exec-mysql/mysql.sock"');
      expect(text).toContain('"redis://127.0.0.1:16379"');
      expect(text).not.toMatch(/(?:import|from).*bootstrap|invokeLLM|dotenv|BUILT_IN_FORGE/);
      expect(text.indexOf('throw new Error("SYNTHETIC_GUARD_FAILED")')).toBeLessThan(text.indexOf("= createPool("));
    }
  });
});
