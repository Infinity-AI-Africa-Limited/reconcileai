/**
 * Source-only checks for the held Release 1 documentation corrections to #238.
 * These read no environment files, import no app modules and prove no hosted setting.
 * Update the status assertions with reviewed evidence when the cutover really occurs;
 * they are not permanent release policy or an execution-approval mechanism.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const read = (file: string) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const prose = (text: string) => text.replace(/\s+/g, " ");
const railway = prose(read("docs/DEPLOYMENT_RAILWAY.md"));
const claude = prose(read("CLAUDE.md"));
const phases = read("docs/DEPLOY_PHASES_1-3.md");
const records = [
  ["Railway runbook", railway],
  ["Claude context", claude],
] as const;

// Restrict table checks to the recipe, not unrelated feature or hosting tables.
const recipeRows = [
  /\| Builder \| Railpack/,
  /\| Build command \| `pnpm build` \|/,
  /\| Pre-deploy command \| `pnpm db:migrate`/,
  /\| Start command \| `NODE_ENV=production exec node dist\/index\.js` \|/,
  /\| Health(?:check path \/ timeout| check) \|[^|]*120 s/,
  /\| Restart policy \| (?:ON_FAILURE|On failure), up to 10 retries \|/,
  /\| Draining \/ overlap \| 120 s \/ 0 s \|/,
];

describe("when the held Release 1 recipe is documented", () => {
  it.each(records)("should retain the reviewed recipe in %s without claiming it is active", (_name, text) => {
    for (const row of recipeRows) expect(text).toMatch(row);
    expect(text).toContain("Release 1 remains held");
    expect(text).toContain("cutover is not completed");
    expect(text).toContain("December-key adoption is not proved");
    expect(text).not.toMatch(/recipe moved into|dashboard is now the only|since the cutover release|was deleted in the cutover release/i);
  });

  it.each(records)("should keep the cutoff uncertain and source selection stopped in %s", (_name, text) => {
    expect(text).toContain("1 January 2027");
    expect(text).toMatch(/timezone.*unlock.*uncertain/i);
    expect(text).toMatch(/Deploy Latest Commit.*disconnected.branch.*uncertain.*stop.*reviewed.*owner.approved resolution/i);
    expect(text).toMatch(/do not reconnect.*experiment/i);
  });

  it.each(records)("should distinguish recovery and key prerequisites from merge authority in %s", (_name, text) => {
    expect(text).toContain("accepted portable backup AND successful isolated restore");
    expect(text).toMatch(/December key renewal.*before any new.*main.*merge/i);
    expect(text).toMatch(/Richard.*personally performs all merges.*Neither Manus nor Claude/i);
  });

  it("should not restore the stale automatic-deploy or Wait for CI instructions", () => {
    for (const text of [railway, claude]) {
      expect(text).not.toMatch(/Railway (?:builds and deploys|redeploys) automatically|Deploys trigger automatically on push|Auto-deploys from `main`, except/i);
      expect(text).not.toMatch(/enable \*\*"Wait for CI"\*\*|autonomous deploy on push|deploy in < 5 min/i);
    }
    for (const file of ["docs/DEPLOYMENT_RAILWAY.md", "CLAUDE.md"]) {
      expect(read(file)).not.toMatch(/^pnpm start\b/m);
    }
    expect(railway).toMatch(/Do not enable Wait for CI.*separate.*approval/i);
    expect(railway).toMatch(/historical.*17 November 2026.*fresh.*observation/i);
  });

  it("should keep health timeout separate from outgoing shutdown and the source default", () => {
    const source = read("server/maintenance/config.ts");
    const literal = /export const DEFAULT_DRAIN_TIMEOUT_MS = ([\d_]+);/.exec(source)?.[1];
    expect(literal).toBeDefined();
    const seconds = Number(literal!.replace(/_/g, "")) / 1000;
    expect(seconds).toBe(90);
    expect(railway).toContain(`up to ${seconds} s by default`);
    expect(railway).toMatch(/120 s healthcheck timeout.*incoming.*not.*outgoing shutdown/i);
  });

  it("should document the pin and timeout recommendation without inventing a setting", () => {
    expect(railway).toContain("RAILPACK_VERSION=0.43.0");
    expect(railway).toMatch(/600 seconds.*recommendation.*not a known editable field/i);
    expect(railway).toMatch(/independently validated.*visible.*editable.*separately approved/i);
    expect(railway).toContain("Do not invent a variable");
    expect(railway).not.toMatch(/(?:PRE_DEPLOY|PREDEPLOY|RAILWAY_PRE_DEPLOY)_TIMEOUT(?:_MS|_SECONDS)?=/);
  });

  it("should not present broad live smoke writes or a redeploy as Release 1 permission", () => {
    expect(railway).toContain("Historical feature smoke checklist — not Release 1");
    expect(railway).toMatch(/health.*storage probe objects.*bounded approval/i);
    expect(railway).toMatch(/Abort.*only if explicitly approved.*Initializing or Building/i);
    expect(railway).not.toContain("**Redeploy** (instant)");
  });
});

describe("when the older Phases 1–3 runbook is read", () => {
  it("should quarantine its obsolete deployment commands as historical, not current directions", () => {
    const banner = prose(phases.slice(0, phases.indexOf("<details>")));
    expect(banner).toContain("HISTORICAL — NOT RELEASE 1 EXECUTION GUIDANCE");
    expect(banner).toContain("DEPLOYMENT_RAILWAY.md");
    expect(banner).toContain("cutover is not completed");
    // Keep the old guidance available, but inside an explicitly labelled record.
    const historical = phases.indexOf("<summary>Historical Phases 1–3 instructions");
    expect(historical).toBeGreaterThan(0);
    expect(phases.indexOf("\npnpm start")).toBeGreaterThan(historical);
    expect(phases.indexOf("Merge the release to `main`")).toBeGreaterThan(historical);
    expect(phases.trimEnd().endsWith("</details>")).toBe(true);
  });
});
