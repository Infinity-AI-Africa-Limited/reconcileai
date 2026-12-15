/**
 * Where each loop the server starts by itself may run (deployedService.ts).
 *
 * A laptop's `.env` names production's database, and a Railway PR or staging
 * environment copies production's variables, so either can boot holding
 * production's DATABASE_URL. A loop started there acts on production's data
 * from unmerged code. Three rules decide where each one runs:
 *
 * - the platform's own work, only in the deployed production service: the
 *   Shopify order backstop and privacy recovery loop. A bank's on-premise
 *   install has no Shopify store.
 * - the product's loops, in that service or a bank's on-premise install: the
 *   scheduler, SFTP and bucket polling, SLA alerts and the exception-workflow
 *   due monitor. The bank's install needs every one of them.
 * - first-boot defaults, wherever the database is provably this process's own:
 *   the global template seeds and the guest-demo prewarm.
 *
 * Every dependency is a stand-in: nothing here reaches a database, a queue, a
 * mail service or a network. The SHOPLINE schedules (the poll, the daily batch
 * and the webhook reconciler, all on scheduledChain.ts) and the demo timeline
 * roll are pinned in their own tests (scheduledChain.test.ts,
 * pollSchedule.test.ts, batchSchedules.test.ts, demoTimelineRoll.test.ts).
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  getDb: vi.fn<() => Promise<null>>(),
  getDueScheduledTasks: vi.fn<() => Promise<never[]>>(),
  dispatch: vi.fn<() => Promise<void>>(),
  backstopRun: vi.fn<() => Promise<void>>(),
}));
vi.mock("./db", () => ({
  getDb: deps.getDb,
  getDueScheduledTasks: deps.getDueScheduledTasks,
  resetDb: vi.fn(),
  getAllUsers: vi.fn(async () => []),
  createAuditLog: vi.fn(async () => {}),
}));
vi.mock("./_core/env", () => ({
  ENV: { appUrl: "", shopifyClientId: "test-only-id", shopifyClientSecret: "test-only-secret" },
}));
vi.mock("./_core/notification", () => ({ notifyOwner: vi.fn(async () => {}) }));
vi.mock("./emailReportService", () => ({ sendReconciliationReport: vi.fn(async () => {}) }));
vi.mock("./apiIngestionService", () => ({
  validateParsedRows: vi.fn(), storeTransactions: vi.fn(), calculateFileHash: vi.fn(),
}));
vi.mock("./exceptionWorkflowDeadline", () => ({
  DUE_DATE_ELAPSED_NOTE: "test-only-note", recordElapsedDeadline: vi.fn(),
}));
vi.mock("./demoSeedEngine", () => ({ seedDemoData: vi.fn() }));
vi.mock("./jobQueue", () => ({ createQueue: vi.fn() }));
vi.mock("./connectors/shopify/privacyCompletion", () => ({
  cleanupExpiredShopifyPrivacyArtifacts: vi.fn(async () => {}),
  dispatchShopifyPrivacyOutbox: deps.dispatch,
  handleShopifyPrivacyJob: vi.fn(),
}));
vi.mock("./connectors/shopify/customerRedaction", () => ({ handleShopifyCustomerRedactionJob: vi.fn() }));
vi.mock("./connectors/shopify/shopRedaction", () => ({ handleShopifyShopRedactionJob: vi.fn() }));
vi.mock("./connectors/shopify/privacyDeadlines", () => ({ runShopifyPrivacyDeadlineCheck: vi.fn(async () => {}) }));
vi.mock("./connectors/shopify/evidenceRetention", () => ({ runShopifyScopeAEvidenceRetentionIfDue: vi.fn(async () => {}) }));
vi.mock("./connectors/shopify/syncOrchestrator", () => ({ runShopifyOrderSyncToNow: vi.fn() }));
vi.mock("./connectors/shopify/storeClassification", () => ({ recheckShopifyStoreClassifications: vi.fn() }));

const HOUR = 60 * 60_000;

/** A remote database: production's, as far as any process can tell. */
const PRODUCTION_DB = "mysql://user:synthetic-password@gateway02.us-east-1.prod.aws.tidbcloud.com:4000/reconcileai";
/** The deployed production service, as Railway runs it. */
const PRODUCTION = { NODE_ENV: "production", RAILWAY_ENVIRONMENT_NAME: "production", DATABASE_URL: PRODUCTION_DB };
/** A bank's install, as deploy/on-prem runs it: the built server beside its own database. */
const ON_PREMISE = {
  NODE_ENV: "production",
  DEPLOYMENT_MODE: "on_premise",
  DATABASE_URL: "mysql://reconcileai:synthetic-password@db:3306/reconcileai",
};

/**
 * Where a process can hold production's DATABASE_URL without being the
 * deployed service: a laptop's `.env`, `pnpm start` (which sets
 * NODE_ENV=production on any machine), and Railway environments that copy
 * production's variables.
 */
const NOT_THE_SERVICE: Array<[string, NodeJS.ProcessEnv]> = [
  ["a developer's dev server", { NODE_ENV: "development", DATABASE_URL: PRODUCTION_DB }],
  ["`pnpm start` off Railway", { NODE_ENV: "production", DATABASE_URL: PRODUCTION_DB }],
  ["a Railway PR environment", { ...PRODUCTION, RAILWAY_ENVIRONMENT_NAME: "pr-251" }],
  ["a Railway staging environment", { ...PRODUCTION, RAILWAY_ENVIRONMENT_NAME: "staging" }],
  ["an on-premise checkout's dev server", { ...ON_PREMISE, NODE_ENV: "development", DATABASE_URL: PRODUCTION_DB }],
  ["a test run", { ...PRODUCTION, VITEST: "true" }],
];

/** Starts one loop; answers whether it runs. */
type Starter = (env: NodeJS.ProcessEnv) => boolean;
type Loop = { name: string; start: Starter; notStartedLog: string };

async function loadLoops() {
  const scheduler = await import("./schedulingEngine");
  const sftp = await import("./sftpService");
  const bucket = await import("./bucketIngestionService");
  const sla = await import("./slaMonitoringService");
  const due = await import("./exceptionWorkflowDueMonitor");
  const backstop = await import("./connectors/shopify/orderBackstop");
  const privacy = await import("./connectors/shopify/privacyQueue");
  const { applicationLifecycle } = await import("./maintenance/lifecycle");
  const productLoops: Loop[] = [
    { name: "the scheduler", start: (env) => scheduler.startScheduler(60_000, env), notStartedLog: "[Scheduler] not started:" },
    { name: "SFTP polling", start: (env) => sftp.startSftpPolling(env), notStartedLog: "[SFTP Polling] not started:" },
    { name: "bucket polling", start: (env) => bucket.startBucketPolling(env), notStartedLog: "[BucketIngestion] not started:" },
    { name: "SLA monitoring", start: (env) => sla.startSLAMonitoring(60, env) !== null, notStartedLog: "[SLA Monitor] not started:" },
    {
      name: "the exception-workflow due monitor",
      start: (env) => due.startExceptionWorkflowDueMonitor(env) !== null,
      notStartedLog: "[exception-workflow-due-monitor] not started:",
    },
  ];
  const platformLoops: Loop[] = [
    {
      name: "the Shopify order backstop",
      start: (env) => backstop.startShopifyOrderBackstopLoop({ env, run: deps.backstopRun, firstDelayMs: 1_000 }),
      notStartedLog: "[shopify-backstop] not started:",
    },
    {
      name: "the Shopify privacy recovery loop",
      start: (env) => privacy.startShopifyPrivacyRecoveryLoop(30_000, env),
      notStartedLog: "[shopify-privacy] recovery loop not started:",
    },
  ];
  return { productLoops, platformLoops, applicationLifecycle };
}

const PRODUCT_LOOPS = [
  "the scheduler",
  "SFTP polling",
  "bucket polling",
  "SLA monitoring",
  "the exception-workflow due monitor",
];
const PLATFORM_LOOPS = ["the Shopify order backstop", "the Shopify privacy recovery loop"];

async function loop(name: string) {
  const loaded = await loadLoops();
  const found = [...loaded.productLoops, ...loaded.platformLoops].find((candidate) => candidate.name === name);
  if (!found) throw new Error(`no loop named ${name}`);
  return { ...found, applicationLifecycle: loaded.applicationLifecycle };
}

/** Everything a loop could have done by now. */
function workDone() {
  return {
    databaseReads: deps.getDb.mock.calls.length,
    scheduledTaskReads: deps.getDueScheduledTasks.mock.calls.length,
    privacyDispatches: deps.dispatch.mock.calls.length,
    backstopTicks: deps.backstopRun.mock.calls.length,
  };
}
const NOTHING = { databaseReads: 0, scheduledTaskReads: 0, privacyDispatches: 0, backstopTicks: 0 };

/** The first argument of every console.log and console.info call so far. */
function loggedLines(): string[] {
  return [vi.mocked(console.log), vi.mocked(console.info)].flatMap((spy) =>
    spy.mock.calls.map((call) => String(call[0])),
  );
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  // Never consume an inherited encryption credential when importing the SFTP module.
  vi.stubEnv("SFTP_ENCRYPTION_KEY", "0".repeat(64));
  deps.getDb.mockReset().mockResolvedValue(null);
  deps.getDueScheduledTasks.mockReset().mockResolvedValue([]);
  deps.dispatch.mockReset().mockResolvedValue(undefined);
  deps.backstopRun.mockReset().mockResolvedValue(undefined);
  for (const method of ["log", "info", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("when the process is not the deployed production service", () => {
  describe.each([...PRODUCT_LOOPS, ...PLATFORM_LOOPS])("%s", (name) => {
    it.each(NOT_THE_SERVICE)("should not start in %s", async (_where, env) => {
      const { start } = await loop(name);

      expect(start(env)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2 * HOUR);

      expect(workDone()).toEqual(NOTHING);
    });

    it("should say why in the log, so a deploy that did not start it can tell", async () => {
      const { start, notStartedLog } = await loop(name);

      start({ ...PRODUCTION, RAILWAY_ENVIRONMENT_NAME: "pr-251" });

      expect(loggedLines()).toContainEqual(
        expect.stringMatching(new RegExp(`^${escapeRegExp(notStartedLog)} not the deployed production service`)),
      );
    });

    it("should not start under the real environment of a test run", async () => {
      const { start } = await loop(name);
      expect(start(process.env)).toBe(false);
    });
  });
});

describe("when the process is the deployed production service", () => {
  it.each([...PRODUCT_LOOPS, ...PLATFORM_LOOPS])("should start %s", async (name) => {
    const { start, applicationLifecycle } = await loop(name);

    expect(start(PRODUCTION)).toBe(true);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    applicationLifecycle.beginDrain();
    await expect(applicationLifecycle.drain(1_000)).resolves.toMatchObject({ status: "drained" });
  });
});

describe("when the process is a bank's on-premise install", () => {
  it.each(PRODUCT_LOOPS)("should start %s, which the bank's own install needs", async (name) => {
    const { start, applicationLifecycle } = await loop(name);

    expect(start(ON_PREMISE)).toBe(true);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    applicationLifecycle.beginDrain();
    await expect(applicationLifecycle.drain(1_000)).resolves.toMatchObject({ status: "drained" });
  });

  it.each(PLATFORM_LOOPS)("should not start %s: the install has no Shopify store", async (name) => {
    const { start, notStartedLog } = await loop(name);

    expect(start(ON_PREMISE)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2 * HOUR);

    expect(workDone()).toEqual(NOTHING);
    expect(loggedLines()).toContain(`${notStartedLog} on-premise deployment`);
  });
});

// ─── First-boot defaults ─────────────────────────────────────────────

/** Where the database is provably this process's own. */
const DATABASE_OWNED: Array<[string, NodeJS.ProcessEnv]> = [
  ["the deployed production service", PRODUCTION],
  ["an on-premise install", ON_PREMISE],
  ["a developer's dev server on a local database", { NODE_ENV: "development", DATABASE_URL: "mysql://root:root@127.0.0.1:3306/reconcileai" }],
  ["the Docker dev stack, on the host's database", { NODE_ENV: "development", DATABASE_URL: "mysql://root:root@host.docker.internal:3306/reconcileai" }],
];

/** Where it is not, or cannot be shown to be. */
const DATABASE_NOT_OWNED: Array<[string, NodeJS.ProcessEnv]> = [
  ...NOT_THE_SERVICE,
  // Its own Railway database would be safe to seed, but nothing in the
  // environment proves that a database service is not production's.
  [
    "a Railway PR environment with a database service of its own",
    { ...PRODUCTION, RAILWAY_ENVIRONMENT_NAME: "pr-251", DATABASE_URL: "mysql://root:synthetic-password@mysql.railway.internal:3306/railway" },
  ],
];

function fakeSeeds() {
  const order: string[] = [];
  const seed = (label: string, inserted: number) => vi.fn(async () => {
    order.push(label);
    return { inserted };
  });
  const seeds: Array<readonly [string, () => Promise<{ inserted: number }>]> = [
    ["first template(s)", seed("first", 3)],
    ["second template(s)", seed("second", 0)],
    ["third template(s)", seed("third", 1)],
  ];
  return { seeds, order };
}

describe("when a boot seeds the global default templates", () => {
  // Every tenant is shown them, so a branch's templates seeded into
  // production's database reach every tenant, and an older branch puts back
  // names production has retired.
  it.each(DATABASE_NOT_OWNED)("should seed nothing in %s", async (_where, env) => {
    const { seedGlobalDefaultsAtBoot } = await import("./seedResolutionTemplates");
    const { seeds, order } = fakeSeeds();

    await expect(seedGlobalDefaultsAtBoot(env, seeds)).resolves.toBe(false);

    expect(order).toEqual([]);
  });

  it("should say why in the log, naming the database's host and never its password", async () => {
    const { seedGlobalDefaultsAtBoot } = await import("./seedResolutionTemplates");

    await seedGlobalDefaultsAtBoot({ NODE_ENV: "development", DATABASE_URL: PRODUCTION_DB }, fakeSeeds().seeds);

    const line = loggedLines().find((logged) => logged.startsWith("[seed] global default templates not seeded:"));
    expect(line).toContain("gateway02.us-east-1.prod.aws.tidbcloud.com");
    expect(line).not.toContain("synthetic-password");
  });

  it.each(DATABASE_OWNED)("should run every seed, in order, in %s", async (_where, env) => {
    const { seedGlobalDefaultsAtBoot } = await import("./seedResolutionTemplates");
    const { seeds, order } = fakeSeeds();

    await expect(seedGlobalDefaultsAtBoot(env, seeds)).resolves.toBe(true);

    expect(order).toEqual(["first", "second", "third"]);
    expect(loggedLines()).toEqual(expect.arrayContaining(["[seed] inserted 3 first template(s)", "[seed] inserted 1 third template(s)"]));
  });

  it("should run the seeds after one that fails, and not throw to the boot", async () => {
    const { seedGlobalDefaultsAtBoot } = await import("./seedResolutionTemplates");
    const { seeds, order } = fakeSeeds();
    const failing: Array<readonly [string, () => Promise<{ inserted: number }>]> = [
      ["failing template(s)", async () => { throw new Error("synthetic seed failure"); }],
      ...seeds,
    ];

    await expect(seedGlobalDefaultsAtBoot(PRODUCTION, failing)).resolves.toBe(true);

    expect(order).toEqual(["first", "second", "third"]);
    expect(vi.mocked(console.error)).toHaveBeenCalledWith("[seed] failing template(s) failed:", expect.anything());
  });

  it("should seed nothing under the real environment of a test run", async () => {
    const { seedGlobalDefaultsAtBoot } = await import("./seedResolutionTemplates");
    const { seeds, order } = fakeSeeds();

    await expect(seedGlobalDefaultsAtBoot(process.env, seeds)).resolves.toBe(false);
    expect(order).toEqual([]);
  });
});

describe("when a boot pre-warms the guest demo", () => {
  // The prewarm creates the guest-demo organisation and user and seeds the
  // demo data. Where it does not run, the first guest sign-in seeds instead.
  it.each(DATABASE_NOT_OWNED)("should not touch the database in %s", async (_where, env) => {
    const { prewarmDemoUser, isPrewarmComplete } = await import("./prewarmDemoUser");

    await prewarmDemoUser(env);

    expect(deps.getDb).not.toHaveBeenCalled();
    expect(isPrewarmComplete()).toBe(false);
  });

  it("should say why in the log", async () => {
    const { prewarmDemoUser } = await import("./prewarmDemoUser");

    await prewarmDemoUser({ ...PRODUCTION, RAILWAY_ENVIRONMENT_NAME: "pr-251" });

    expect(loggedLines()).toContainEqual(expect.stringMatching(/^\[Prewarm\] not started: not the deployed production service/));
  });

  it.each(DATABASE_OWNED)("should pre-warm in %s", async (_where, env) => {
    const { prewarmDemoUser } = await import("./prewarmDemoUser");

    await prewarmDemoUser(env);

    expect(deps.getDb).toHaveBeenCalledTimes(1);
  });

  it("should not touch the database under the real environment of a test run", async () => {
    const { prewarmDemoUser } = await import("./prewarmDemoUser");

    await prewarmDemoUser();

    expect(deps.getDb).not.toHaveBeenCalled();
  });
});

// ─── The class, not the instances ────────────────────────────────────
//
// The gates above protect the loops that exist. These two keep a new one from
// arriving without a decision: a recurring timer in a file nobody has
// classified, or a template seed called at boot around its gate. Read as
// syntax, not text, so a comment or a string does not count.

const SERVER = __dirname;

/** A timer that fires again and again: a loop, as opposed to a one-off deadline. */
const RECURRING_TIMER = new Set(["setInterval"]);
const PRODUCTION_ONLY = "deployedProductionService";
const PRODUCTION_OR_ON_PREMISE = "deployedProductionServiceOrOnPremise";

/** The global default template seeds in seedResolutionTemplates.ts. */
const TEMPLATE_SEEDS = new Set([
  "seedDefaultResolutionTemplates",
  "seedNigerianExceptionDefaults",
  "seedRetailExceptionDefaults",
  "seedUgandaExceptionDefaults",
]);

function serverSources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : serverSources(full);
    return /\.ts$/.test(entry.name) && !/\.(test|spec)\.ts$/.test(entry.name) && !entry.name.endsWith(".testkit.ts")
      ? [full]
      : [];
  });
}

function relativeName(full: string): string {
  return path.relative(SERVER, full).split(path.sep).join("/");
}

/** Lines where `text` names one of `names` as code: a call, an import, a reference. */
function identifierLines(file: string, text: string, names: ReadonlySet<string>): number[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const lines: number[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && names.has(node.text)) {
      lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

/**
 * Lines where `text` calls one of `names`, bare or as a property
 * (`globalThis.setInterval(…)`). A type such as `ReturnType<typeof
 * setInterval>` names the function without calling it, so it does not count.
 */
function callLines(file: string, text: string, names: ReadonlySet<string>): number[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const lines: number[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
      if (name !== null && names.has(name)) lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

describe("when the scanner reads a file", () => {
  it.each([
    ["a bare call", "const t = setInterval(() => {}, 1000);"],
    ["a call through globalThis", "globalThis.setInterval(() => {}, 1000);"],
  ])("should find a recurring timer started by %s", (_label, text) => {
    expect(callLines("fixture.ts", text, RECURRING_TIMER)).toHaveLength(1);
  });

  it("should not count a timer's type, a comment or a string", () => {
    const text = 'let t: ReturnType<typeof setInterval> | null = null;\n// setInterval(tick)\nconst s = "setInterval(";';
    expect(callLines("fixture.ts", text, RECURRING_TIMER)).toEqual([]);
  });

  it("should find a template seed passed as a value, not only called", () => {
    expect(identifierLines("fixture.ts", "const seeds = [seedUgandaExceptionDefaults];", TEMPLATE_SEEDS)).toHaveLength(1);
  });
});

/**
 * Every file that starts a recurring timer, and where it may run: one of the
 * two gates in deployedService.ts, which the file must call, or a reason it
 * acts on no stored data.
 */
const RECURRING_TIMERS: Record<string, { gate: string } | { noGateBecause: string }> = {
  "schedulingEngine.ts": { gate: PRODUCTION_OR_ON_PREMISE },
  "sftpService.ts": { gate: PRODUCTION_OR_ON_PREMISE },
  "bucketIngestionService.ts": { gate: PRODUCTION_OR_ON_PREMISE },
  "slaMonitoringService.ts": { gate: PRODUCTION_OR_ON_PREMISE },
  "exceptionWorkflowDueMonitor.ts": { gate: PRODUCTION_OR_ON_PREMISE },
  "connectors/shopify/orderBackstop.ts": { gate: PRODUCTION_ONLY },
  "connectors/shopify/privacyQueue.ts": { gate: PRODUCTION_ONLY },
  // The SHOPLINE poll, daily batch and webhook reconciler: one chain each.
  "scheduledChain.ts": { gate: PRODUCTION_ONLY },
  "demoTimelineRoll.ts": { gate: PRODUCTION_ONLY },
  "_core/rateLimit.ts": { noGateBecause: "Sweeps this process's in-memory rate windows; touches no database." },
  "_core/index.ts": { noGateBecause: "Pings one open monitoring stream, and stops when it closes; writes nothing stored." },
  "routers.ts": {
    noGateBecause: "A running reconciliation's own heartbeat, cleared when the run ends: part of work already admitted, not a loop of its own.",
  },
};

describe("when a file starts a recurring timer", () => {
  it("should be listed with the gate that decides where it runs, or a reason it needs none", () => {
    const unlisted = serverSources(SERVER).flatMap((full) => {
      const relative = relativeName(full);
      if (relative in RECURRING_TIMERS) return [];
      return callLines(relative, fs.readFileSync(full, "utf8"), RECURRING_TIMER).map((line) => `${relative}:${line}`);
    });
    expect(unlisted).toEqual([]);
  });

  it("should call the gate it is listed with", () => {
    const ungated = Object.entries(RECURRING_TIMERS).flatMap(([relative, rule]) => {
      if (!("gate" in rule)) return [];
      const text = fs.readFileSync(path.join(SERVER, relative), "utf8");
      return callLines(relative, text, new Set([rule.gate])).length > 0 ? [] : [`${relative} (${rule.gate})`];
    });
    expect(ungated).toEqual([]);
  });

  it("should list only files that exist and still start one", () => {
    const stale = Object.keys(RECURRING_TIMERS).filter((relative) => {
      const full = path.join(SERVER, relative);
      return !fs.existsSync(full) || callLines(relative, fs.readFileSync(full, "utf8"), RECURRING_TIMER).length === 0;
    });
    expect(stale).toEqual([]);
  });
});

/** The only files that may name a template seed directly, and why. */
const TEMPLATE_SEED_CALLERS: Record<string, string> = {
  "seedResolutionTemplates.ts": "Defines the seeds, and runs them at boot through seedGlobalDefaultsAtBoot's gate.",
  "connectors/shopline/onboarding.ts": "Provisioning a merchant seeds the retail templates on purpose: a request, not a boot.",
};

describe("when the server seeds the global default templates", () => {
  it("should reach the seeds only through the boot gate, unless its file is listed with a reason", () => {
    const offenders = serverSources(SERVER).flatMap((full) => {
      const relative = relativeName(full);
      if (relative in TEMPLATE_SEED_CALLERS) return [];
      return identifierLines(relative, fs.readFileSync(full, "utf8"), TEMPLATE_SEEDS).map((line) => `${relative}:${line}`);
    });
    expect(offenders).toEqual([]);
  });

  it("should seed at boot through seedGlobalDefaultsAtBoot", () => {
    const boot = fs.readFileSync(path.join(SERVER, "_core/index.ts"), "utf8");
    expect(callLines("_core/index.ts", boot, new Set(["seedGlobalDefaultsAtBoot"]))).toHaveLength(1);
  });

  it("should list only files that exist and still name a seed", () => {
    const stale = Object.keys(TEMPLATE_SEED_CALLERS).filter((relative) => {
      const full = path.join(SERVER, relative);
      return !fs.existsSync(full) || identifierLines(relative, fs.readFileSync(full, "utf8"), TEMPLATE_SEEDS).length === 0;
    });
    expect(stale).toEqual([]);
  });
});

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
