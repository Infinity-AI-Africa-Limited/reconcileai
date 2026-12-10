import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

const folder = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(folder, "../../..");
const modules = () => readdirSync(folder)
  .filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts"))
  .map(name => ({ name, source: readFileSync(resolve(folder, name), "utf8") }));

describe("model component activation boundary", () => {
  it("when model primitives are imported should have no real provider client or runtime configuration dependency", () => {
    const files = modules();
    expect(files.length).toBeGreaterThanOrEqual(5);
    for (const { source } of files) {
      expect(source).not.toMatch(/(?:from|import\s*\()\s*["'][^"']*(?:_core\/llm|superAgentEngine|openai|anthropic|bootstrap|jobQueue|dbSession|\/db)["']/);
      expect(source).not.toMatch(/\b(?:process\.env|fetch\s*\(|createPool\s*\(|createConnection\s*\()/);
    }
  });

  it("when the application starts should not register the model coordinator or candidate accounting schema", () => {
    for (const relative of ["server/_core/bootstrap.ts", "server/routers.ts", "drizzle/schema.ts"]) {
      const source = readFileSync(resolve(root, relative), "utf8");
      expect(source).not.toMatch(/execution\/model|model_budget|modelBudget|model-investigation/);
    }
  });

  it("when the completed review workflow runs should retain the exact pure activity contract", () => {
    const shared = readFileSync(resolve(root, "shared/durableExecution.ts"), "utf8");
    const activities = readFileSync(resolve(root, "server/execution/activities.ts"), "utf8");
    const core = readFileSync(resolve(root, "server/execution/core.ts"), "utf8");
    expect(shared).toContain('"completed-job-review/v1"');
    expect(shared).toContain('["verify_snapshot", "validate_results", "prepare_review_pack"]');
    expect(activities).not.toMatch(/model\/|diagnose_exception|draft_investigation|invokeLLM/);
    expect(core).toContain("canonicalDigest(executeActivity(run.snapshot, attempt.stepKey))");
  });
});
