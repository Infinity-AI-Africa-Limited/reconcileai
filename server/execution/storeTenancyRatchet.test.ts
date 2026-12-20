/**
 * Raw execution SQL must name its tenant. The Drizzle tenancy ratchets cannot
 * see these stores, so inspect every mysql2 call, including the budget store's
 * local `one(sql, values)` forwarding helper. Unresolved SQL fails closed.
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/** New stores join the gate automatically; tests are consumers, not SQL authority. */
function sqlSources(root: string): [string, string][] {
  const sources: [string, string][] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name) &&
               !/\.(?:test|spec|d)\.[cm]?[jt]sx?$/.test(entry.name)) {
        const source = readFileSync(path, "utf8");
        if (nodesIn(source).nodes.some(databaseCall))
          sources.push([relative(root, path), source]);
      }
    }
  };
  visit(root);
  return sources.sort(([a], [b]) => a.localeCompare(b));
}
const SOURCES = sqlSources(fileURLToPath(new URL(".", import.meta.url)));

/** Deliberate cross-tenant statements, with a reason for each exact prefix. */
const CROSS_TENANT: Record<string, string> = {
  "SELECT organization_id AS organizationId,id AS runId,revision FROM execution_runs WHERE wake_at<=?":
    "Worker recovery scan. It returns identifiers only, and each run it names is re-read through transact(organizationId, id).",
  "SELECT id,organization_id AS organizationId,run_id AS runId,event_sequence AS eventSequence FROM execution_outbox WHERE dispatched_at IS NULL":
    "Outbox dispatcher scan. The queue job it feeds carries the tenant, and processing re-reads the run within it.",
  "UPDATE execution_outbox SET dispatched_at=COALESCE(dispatched_at,?) WHERE id=?":
    "Marks one outbox row by its server-generated id, taken from the dispatcher scan above. No caller supplies it.",
};

/**
 * The model budget store's deliberate platform-wide reads, exact statements
 * only, each with its reason. They serve the owner's decision on calls whose
 * cost was never confirmed (#263, docs/execution/MODEL_BUDGET_ARCHITECTURE.md).
 */
const BUDGET_CROSS_TENANT: Record<string, string> = {
  "SELECT COUNT(*) AS unconfirmed FROM model_budget_reservations WHERE unconfirmed_at>=?":
    "The platform-wide pause on unconfirmed model calls. It returns one number and no tenant's rows. A provider fault hits every tenant at once, which no per-tenant count can see.",
  "SELECT organization_id,invocation_key,dispatched_at FROM model_budget_reservations WHERE state=? AND dispatched_at<=? ORDER BY dispatched_at,organization_id,invocation_key LIMIT 100":
    "Finds calls due for the 24-hour close. It returns identifiers only, and each is closed through closeUnconfirmed(organizationId, invocationKey), which re-reads it under that tenant's locks.",
  "SELECT organization_id,COUNT(*) AS holds,SUM(requested_cost_micros) AS maximum_cost_micros FROM model_budget_reservations WHERE unconfirmed_at>=? AND unconfirmed_at<? GROUP BY organization_id ORDER BY organization_id LIMIT 101":
    "The owner's daily email: per tenant, the count and reserved maximum of the day's unconfirmed calls. It goes to the owner only, never to a tenant's Audit Trail.",
};

/** Tables that hold no tenant's data, so a statement on one names no tenant. */
const PLATFORM_TABLES: Record<string, string> = {
  model_budget_alert_claims:
    "One row per owner alert window, so every instance shares one claim on sending it. It holds no tenant's data; a test below keeps it without organization_id.",
};

/** A statement on exactly one platform table, in none of the compound shapes. */
function platformOnly(statement: string): boolean {
  const table = (/^(?:INSERT INTO|UPDATE|DELETE FROM) (\w+)/.exec(statement) ??
    /^SELECT\b.*?\bFROM (\w+)/.exec(statement))?.[1];
  if (!table || !Object.hasOwn(PLATFORM_TABLES, table)) return false;
  if ((statement.match(/\bSELECT\b/gi)?.length ?? 0) > (statement.startsWith("SELECT") ? 1 : 0))
    return false;
  if (/;|--|\/\*|\$\{|\b(?:UNION|JOIN|EXISTS)\b/i.test(statement)) return false;
  return (statement.match(/\b(?:model_budget|execution)_\w+/g) ?? []).every(name => name === table);
}

const exempt = (file: string, statement: string): boolean =>
  (file === "store.ts" && listedAs(statement) !== undefined) ||
  (file === join("model", "budgetStore.ts") && Object.hasOwn(BUDGET_CROSS_TENANT, statement)) ||
  platformOnly(statement);

function nodesIn(source: string): { file: ts.SourceFile; nodes: ts.Node[] } {
  const file = ts.createSourceFile(
    "store.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  const nodes: ts.Node[] = [];
  const visit = (node: ts.Node): void => {
    nodes.push(node);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { file, nodes };
}

function databaseCall(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ["execute", "query"].includes(node.expression.name.text);
}

/** Preserve complete outer templates, even when SET contains nested backticks. */
function sqlLiteral(
  expression: ts.Expression | undefined,
  file: ts.SourceFile
): string {
  let sql: string;
  if (
    expression &&
    (ts.isStringLiteral(expression) ||
      ts.isNoSubstitutionTemplateLiteral(expression))
  )
    sql = expression.text;
  else if (expression && ts.isTemplateExpression(expression))
    sql =
      expression.head.text +
      expression.templateSpans
        .map(
          span => "${" + span.expression.getText(file) + "}" + span.literal.text
        )
        .join("");
  else
    throw new Error(
      "Unresolved SQL at a database call; use an explicit SQL literal."
    );
  if (!/^(SELECT|INSERT|UPDATE|DELETE)\b/.test(sql))
    throw new Error(
      "Unrecognised database statement; extend the tenancy check explicitly."
    );
  return sql.replace(/\s+/g, " ").trim();
}

function scan(source: string): {
  statements: string[];
  calls: number;
  coveredCalls: number;
} {
  const { file, nodes } = nodesIn(source);
  const calls = nodes.filter(databaseCall);
  const statements: string[] = [];
  let coveredCalls = 0;
  for (const call of calls) {
    const argument = call.arguments[0];
    if (!argument || !ts.isIdentifier(argument)) {
      statements.push(sqlLiteral(argument, file));
      coveredCalls++;
      continue;
    }
    // Resolve only a local arrow helper forwarding an unchanged SQL parameter.
    // Every reference to the helper must be a call with a literal first argument.
    let parent: ts.Node | undefined = call.parent;
    while (parent && !ts.isArrowFunction(parent)) parent = parent.parent;
    if (
      !parent ||
      !ts.isArrowFunction(parent) ||
      !ts.isVariableDeclaration(parent.parent) ||
      !ts.isIdentifier(parent.parent.name) ||
      parent.parameters[0]?.name.getText(file) !== argument.text
    )
      throw new Error("Unresolved SQL forwarding helper.");
    const helper = parent.parent;
    const parameter = parent.parameters[0].name;
    const helperBodyNodes = nodes.filter(
      node => node.pos >= parent.pos && node.end <= parent.end
    );
    const parameterRefs = helperBodyNodes.filter(
      node => ts.isIdentifier(node) && node.text === argument.text
    );
    if (
      parameterRefs.length !== 2 ||
      !parameterRefs.includes(parameter) ||
      !parameterRefs.includes(argument) ||
      helperBodyNodes.filter(databaseCall).length !== 1
    )
      throw new Error(
        "SQL forwarding helper must pass its parameter unchanged to exactly one database call."
      );
    const references = nodes.filter(
      node => ts.isIdentifier(node) && node.text === helper.name.getText(file)
    );
    const uses = references.filter(node => node !== helper.name);
    if (!uses.length)
      throw new Error("SQL forwarding helper has no inspected callers.");
    for (const use of uses) {
      if (!ts.isCallExpression(use.parent) || use.parent.expression !== use)
        throw new Error("SQL forwarding helper escapes inspection.");
      statements.push(sqlLiteral(use.parent.arguments[0], file));
    }
    coveredCalls++;
  }
  return { statements, calls: calls.length, coveredCalls };
}

const statementsIn = (source: string): string[] => scan(source).statements;

/** Why a statement is not confined to one tenant, or null when it is. */
function tenantProblem(statement: string): string | null {
  // This is an allowlisted grammar, not a general SQL parser. Unsupported query
  // blocks, comments and negation cannot pass by merely naming the tenant.
  const outer = statement.includes("${")
    ? nodesIn(`const query = \`${statement}\`;`).nodes.find(ts.isTemplateExpression)
    : undefined;
  const shape = outer ? outer.head.text
    + outer.templateSpans.map(span => "${dynamic}" + span.literal.text).join("") : statement;
  // Naming organization_id in the target columns/predicate does not scope a
  // source read. INSERT SELECT and SELECT in SET/upsert/WHERE all fail closed.
  if (/^(?:INSERT|UPDATE|DELETE)\b/i.test(statement) && /\bSELECT\b/i.test(statement))
    return "reads through SELECT inside a write";
  if (/;|--|\/\*|\b(?:UNION|NOT|JOIN|EXISTS|HAVING)\b/i.test(shape)
    || (shape.match(/\bSELECT\b/gi)?.length ?? 0) > 1)
    return "uses unsupported compound or negated SQL";
  if (statement.startsWith("INSERT")) {
    const columns = /^INSERT INTO \w+ \(([^)]*)\)/.exec(statement)?.[1];
    if (columns === undefined) return "is an INSERT without a column list";
    return columns
      .split(",")
      .map(column => column.trim())
      .includes("organization_id")
      ? null
      : "writes no organization_id";
  }
  const normalized = statement.replace(/\$\{lock \? " FOR UPDATE" : ""\}/g, "");
  const where =
    /\bWHERE\b(.*?)(?:\bORDER BY\b|\bLIMIT\b|\bFOR UPDATE\b|$)/.exec(
      normalized
    )?.[1];
  if (where === undefined) return "has no WHERE";
  // Only the known optional lock suffix may be dynamic in a scoped predicate.
  if (where.includes("${")) return "has an unresolved template in its WHERE";
  if (/\bOR\b/i.test(where))
    return "uses OR in its WHERE, so the tenant predicate may not bind";
  if (!where.trim().split(/\s+AND\s+/i).every(predicate =>
    /^[a-z_]+(?:=|<=|>=|<|>)\?$/.test(predicate.trim())))
    return "uses an unsupported WHERE predicate";
  return /(^|\s|\()organization_id=\?/.test(where)
    ? null
    : "has no organization_id=? in its WHERE";
}

const listedAs = (statement: string) =>
  Object.keys(CROSS_TENANT).find(prefix => {
    if (!statement.startsWith(prefix)) return false;
    const tail = statement.slice(prefix.length);
    return tail === "" || (prefix.startsWith("SELECT")
      && /^ ORDER BY [a-z_,]+ LIMIT \$\{boundedLimit\(limit\)\}$/.test(tail));
  });

for (const [name, source] of SOURCES) {
  describe(`when the ${name} talks to the database`, () => {
    it("should inspect every database call including every SQL helper caller", () => {
      const checked = scan(source);
      const textualCalls = source.match(/\.(execute|query)\s*[<(]/g) ?? [];
      expect(checked.statements.length).toBeGreaterThan(0);
      expect(checked.calls).toBe(textualCalls.length);
      expect(checked.coveredCalls).toBe(checked.calls);
    });

    it("should confine every statement to one tenant except those listed with a reason", () => {
      const offenders = statementsIn(source)
        .filter(statement => !exempt(name, statement))
        .map(statement => ({ statement, problem: tenantProblem(statement) }))
        .filter(entry => entry.problem !== null);
      expect(
        offenders,
        "Scope SQL to organization_id; do not ignore unrecognised SQL."
      ).toEqual([]);
    });
  });
}

describe("when the tenancy check reads its cross-tenant exceptions", () => {
  it("should list only statements that still exist in the execution store", () => {
    const statements = statementsIn(readFileSync(new URL("./store.ts", import.meta.url), "utf8"));
    const stale = Object.keys(CROSS_TENANT).filter(
      prefix => !statements.some(statement => statement.startsWith(prefix))
    );
    expect(stale).toEqual([]);
  });

  it("should refuse to broaden an exception with another predicate or query block", () => {
    for (const prefix of Object.keys(CROSS_TENANT)) {
      expect(listedAs(`${prefix} OR 1=1`)).toBeUndefined();
      expect(listedAs(`${prefix} UNION ALL SELECT * FROM execution_runs`)).toBeUndefined();
    }
  });

  it("should give the budget store only its listed platform-wide reads, each still in use", () => {
    const statements = statementsIn(readFileSync(new URL("./model/budgetStore.ts", import.meta.url), "utf8"));
    expect(statements.filter(listedAs)).toEqual([]);
    const unscoped = statements.filter(statement => tenantProblem(statement) !== null && !platformOnly(statement));
    expect([...new Set(unscoped)].sort()).toEqual(Object.keys(BUDGET_CROSS_TENANT).sort());
  });

  it("should keep every platform table free of tenant data in the reviewed schema", () => {
    const ddl = readFileSync(new URL("../../docs/execution/MODEL_BUDGET_SCHEMA_REVIEW.sql", import.meta.url), "utf8");
    for (const table of Object.keys(PLATFORM_TABLES)) {
      const definition = new RegExp(`CREATE TABLE IF NOT EXISTS ${table} \\(([\\s\\S]*?)\\) ENGINE`).exec(ddl)?.[1];
      expect(definition, table).toBeDefined();
      expect(definition).not.toMatch(/organization_id/);
    }
  });

  it.each([
    "DELETE FROM model_budget_reservations WHERE expires_at<?",
    "UPDATE model_budget_alert_claims SET claim_id=(SELECT invocation_key FROM model_budget_reservations) WHERE alert_key=?",
    "SELECT * FROM model_budget_alert_claims JOIN model_budget_reservations ON 1=1",
    "SELECT * FROM model_budget_alert_claims WHERE alert_key=? UNION SELECT * FROM model_budget_reservations",
    "DELETE FROM model_budget_alert_claims WHERE alert_key=? -- AND claim_id=?",
    "INSERT INTO model_budget_alert_claims (alert_key) SELECT invocation_key FROM model_budget_reservations",
    "UPDATE model_budget_alert_claims SET ${columns} WHERE alert_key=?",
  ])("should not treat %s as platform-only", statement => {
    expect(platformOnly(statement)).toBe(false);
  });
});

describe("when a new execution file sends SQL", () => {
  it("should discover and reject an unlisted nested file, not just the existing stores", () => {
    const root = mkdtempSync(join(tmpdir(), "execution-sql-ratchet-"));
    try {
      mkdirSync(join(root, "next"));
      writeFileSync(join(root, "next", "unlistedStore.ts"),
        'connection.execute("INSERT INTO model_budget_runs (organization_id,run_id) SELECT organization_id,run_id FROM model_budget_runs WHERE run_id=?", [runId]);\n');
      writeFileSync(join(root, "next", "unlistedStore.test.ts"),
        'mock.execute("uninspected test fixture");\n');
      const found = sqlSources(root);
      expect(found.map(([name]) => name)).toEqual(["next/unlistedStore.ts"]);
      expect(found.flatMap(([, source]) => statementsIn(source).map(tenantProblem)))
        .toEqual(["reads through SELECT inside a write"]);
      writeFileSync(join(root, "next", "unlistedStore.ts"), 'connection.query(sqlFromCaller);\n');
      expect(() => sqlSources(root).flatMap(([, source]) => statementsIn(source))).toThrow("Unresolved SQL");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("when the check reads a statement", () => {
  it.each([
    [
      "SELECT snapshot FROM execution_runs WHERE id=?",
      "has no organization_id=? in its WHERE",
    ],
    ["SELECT snapshot FROM execution_runs", "has no WHERE"],
    [
      "UPDATE execution_runs SET state=? WHERE organization_id=? OR id=?",
      "uses OR in its WHERE, so the tenant predicate may not bind",
    ],
    [
      "UPDATE execution_runs SET state=? WHERE other_organization_id=? AND id=?",
      "has no organization_id=? in its WHERE",
    ],
    [
      "DELETE FROM execution_events WHERE run_id=?",
      "has no organization_id=? in its WHERE",
    ],
    [
      "INSERT INTO execution_events (run_id,id) VALUES (?,?)",
      "writes no organization_id",
    ],
    [
      "INSERT INTO execution_events VALUES (?,?)",
      "is an INSERT without a column list",
    ],
    [
      "SELECT * FROM model_budget_runs WHERE organization_id=? ${condition}",
      "has an unresolved template in its WHERE",
    ],
    ["UPDATE execution_steps SET status=? WHERE NOT (organization_id=?) AND run_id=?", "uses unsupported compound or negated SQL"],
    ["SELECT * FROM execution_runs WHERE organization_id=? UNION ALL SELECT * FROM execution_runs", "uses unsupported compound or negated SQL"],
    ["SELECT * FROM execution_runs WHERE organization_id=?; DELETE FROM execution_runs", "uses unsupported compound or negated SQL"],
    ["SELECT * FROM execution_runs WHERE organization_id=? /* OR 1=1 */", "uses unsupported compound or negated SQL"],
    ["SELECT * FROM execution_runs WHERE organization_id=? AND EXISTS (SELECT * FROM execution_runs)", "uses unsupported compound or negated SQL"],
    ["SELECT * FROM execution_runs WHERE (organization_id=?) = FALSE", "uses an unsupported WHERE predicate"],
    ["INSERT INTO model_budget_runs (organization_id,run_id) SELECT organization_id,run_id FROM model_budget_runs WHERE run_id=?", "reads through SELECT inside a write"],
    ["INSERT INTO model_budget_runs (organization_id,run_id) VALUES (?,?) ON DUPLICATE KEY UPDATE run_id=(SELECT run_id FROM model_budget_runs WHERE run_id=?)", "reads through SELECT inside a write"],
    ["INSERT INTO model_budget_runs SET organization_id=?,run_id=(SELECT run_id FROM model_budget_runs)", "reads through SELECT inside a write"],
    ["UPDATE model_budget_runs SET run_id=(SELECT run_id FROM model_budget_runs WHERE run_id=?) WHERE organization_id=? AND run_id=?", "reads through SELECT inside a write"],
    ["DELETE FROM model_budget_runs WHERE organization_id=? AND run_id=(SELECT run_id FROM model_budget_runs)", "reads through SELECT inside a write"],
    ['UPDATE model_budget_runs SET ${"(SELECT run_id FROM model_budget_runs)"} WHERE organization_id=? AND run_id=?', "reads through SELECT inside a write"],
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

  it("should read templates and multi-line statements as one statement", () => {
    expect(
      statementsIn(
        "x.execute(`SELECT a\n  FROM t WHERE organization_id=? LIMIT ${n}`, [o])"
      )
    ).toEqual(["SELECT a FROM t WHERE organization_id=? LIMIT ${n}"]);
  });

  it("should retain the WHERE after nested SET templates and detect an unscoped update", () => {
    const source =
      'x.execute(`UPDATE model_budget_runs SET ${columns.map(column => `${column}=?`).join(",")} WHERE run_id=?`, [r])';
    const [statement] = statementsIn(source);
    expect(statement).toBe(
      'UPDATE model_budget_runs SET ${columns.map(column => `${column}=?`).join(",")} WHERE run_id=?'
    );
    expect(tenantProblem(statement)).toBe(
      "has no organization_id=? in its WHERE"
    );
    expect(
      tenantProblem(
        statement.replace(
          "WHERE run_id=?",
          "WHERE organization_id=? AND run_id=?"
        )
      )
    ).toBeNull();
  });

  it("should resolve every literal caller of the unchanged local SQL helper", () => {
    expect(
      statementsIn(
        'const one = async (sql: string) => { const [rows] = await x.execute(sql); return rows[0]; }; one("SELECT * FROM t WHERE organization_id=?"); one(`SELECT * FROM u WHERE organization_id=?`);'
      )
    ).toHaveLength(2);
  });

  it.each([
    "x.execute(sql)",
    "const one = async (sql: string) => x.execute(sql); one(sqlFromCaller);",
    "const one = async (sql: string) => x.execute(sql); export { one };",
    'const one = async (sql: string) => { sql = replacement; return x.execute(sql); }; one("SELECT * FROM t WHERE organization_id=?");',
    'x.query("CALL arbitrary_sql()")',
  ])("should fail closed for unresolved SQL %s", source => {
    expect(() => statementsIn(source)).toThrow();
  });
});
