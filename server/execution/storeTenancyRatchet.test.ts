/**
 * Every statement the execution store sends names the tenant.
 *
 * The store is raw SQL through mysql2, so the repository's tenancy ratchets,
 * which read Drizzle calls (`db.update(`, `db.select(` and friends), cannot see
 * it (#261). This one reads the store's own source instead: each SELECT, UPDATE
 * and DELETE must say `organization_id=?` in its WHERE, with no OR beside it,
 * and each INSERT must write organization_id. The statements that span tenants
 * on purpose are listed below with the reason. Anything new that spans tenants
 * fails CI until it is either scoped or listed here.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(new URL("./store.ts", import.meta.url), "utf8");

/** The store's deliberate cross-tenant statements, as they begin, and why each is safe. */
const CROSS_TENANT: Record<string, string> = {
  "SELECT organization_id AS organizationId,id AS runId,revision FROM execution_runs WHERE wake_at<=?":
    "Worker recovery scan. It returns identifiers only, and each run it names is re-read through transact(organizationId, id).",
  "SELECT id,organization_id AS organizationId,run_id AS runId,event_sequence AS eventSequence FROM execution_outbox WHERE dispatched_at IS NULL":
    "Outbox dispatcher scan. The queue job it feeds carries the tenant, and processing re-reads the run within it.",
  "UPDATE execution_outbox SET dispatched_at=COALESCE(dispatched_at,?) WHERE id=?":
    "Marks one outbox row by its server-generated id, taken from the dispatcher scan above. No caller supplies it.",
};

/** Every SQL string literal in the source, whitespace folded. */
function statementsIn(source: string): string[] {
  return [...source.matchAll(/(["`])((?:SELECT|INSERT|UPDATE|DELETE)\b[\s\S]*?)\1/g)].map(match =>
    match[2].replace(/\s+/g, " ").trim()
  );
}

/** Why a statement is not confined to one tenant, or null when it is. */
function tenantProblem(statement: string): string | null {
  if (statement.startsWith("INSERT")) {
    const columns = /^INSERT INTO \w+ \(([^)]*)\)/.exec(statement)?.[1];
    if (columns === undefined) return "is an INSERT without a column list";
    return columns.split(",").map(column => column.trim()).includes("organization_id") ? null : "writes no organization_id";
  }
  const where = /\bWHERE\b(.*?)(?:\bORDER BY\b|\bLIMIT\b|\bFOR UPDATE\b|$)/.exec(statement)?.[1];
  if (where === undefined) return "has no WHERE";
  if (/\bOR\b/i.test(where)) return "uses OR in its WHERE, so the tenant predicate may not bind";
  return /(^|\s|\()organization_id=\?/.test(where) ? null : "has no organization_id=? in its WHERE";
}

const listedAs = (statement: string) => Object.keys(CROSS_TENANT).find(prefix => statement.startsWith(prefix));

describe("when the execution store talks to the database", () => {
  const statements = statementsIn(SOURCE);

  it("should find one statement for every database call, so none escapes the check", () => {
    const calls = SOURCE.match(/\.(execute|query)\s*[<(]/g) ?? [];
    expect(statements.length).toBeGreaterThan(0);
    expect(statements).toHaveLength(calls.length);
  });

  it("should confine every statement to one tenant, except those listed with a reason", () => {
    const offenders = statements
      .filter(statement => !listedAs(statement))
      .map(statement => ({ statement, problem: tenantProblem(statement) }))
      .filter(entry => entry.problem !== null);
    expect(offenders, "Scope the statement to organization_id, or list it in CROSS_TENANT with the reason.").toEqual([]);
  });

  it("should list only statements that still exist", () => {
    const stale = Object.keys(CROSS_TENANT).filter(prefix => !statements.some(statement => statement.startsWith(prefix)));
    expect(stale).toEqual([]);
  });
});

describe("when the check reads a statement", () => {
  it.each([
    ["SELECT snapshot FROM execution_runs WHERE id=?", "has no organization_id=? in its WHERE"],
    ["SELECT snapshot FROM execution_runs", "has no WHERE"],
    ["UPDATE execution_runs SET state=? WHERE organization_id=? OR id=?", "uses OR in its WHERE, so the tenant predicate may not bind"],
    ["UPDATE execution_runs SET state=? WHERE other_organization_id=? AND id=?", "has no organization_id=? in its WHERE"],
    ["DELETE FROM execution_events WHERE run_id=?", "has no organization_id=? in its WHERE"],
    ["INSERT INTO execution_events (run_id,id) VALUES (?,?)", "writes no organization_id"],
    ["INSERT INTO execution_events VALUES (?,?)", "is an INSERT without a column list"],
  ])("should refuse %s", (statement, problem) => {
    expect(tenantProblem(statement)).toBe(problem);
  });

  it.each([
    "SELECT snapshot FROM execution_runs WHERE organization_id=? AND id=? FOR UPDATE",
    "UPDATE execution_steps SET status=? WHERE organization_id=? AND run_id=? AND step_key=?",
    "INSERT INTO execution_outbox (id,organization_id,run_id) VALUES (?,?,?)",
  ])("should accept %s", statement => {
    expect(tenantProblem(statement)).toBeNull();
  });

  it("should read template literals and multi-line statements as one statement", () => {
    expect(statementsIn("x.execute(`SELECT a\n  FROM t WHERE organization_id=? LIMIT ${n}`, [o])")).toEqual([
      "SELECT a FROM t WHERE organization_id=? LIMIT ${n}",
    ]);
  });
});
