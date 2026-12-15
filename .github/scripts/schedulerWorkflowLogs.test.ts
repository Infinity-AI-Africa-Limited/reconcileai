/**
 * The scheduler workflows call production and print what happened into this
 * repository's Actions logs. The repository is public, so anyone signed in to
 * GitHub can read those logs for 90 days. Until December 2026 both workflows
 * printed each response whole. That published our SHOPLINE stores' names and
 * order counts on every run, and stack frames during the October 2026 outage.
 *
 * These tests run every workflow step that calls `curl` the way GitHub runs it
 * (bash -eo pipefail), with `curl` replaced on PATH by a stand-in that answers
 * with a planted response. Whatever the response holds, none of it may reach
 * the log, the job summary or the step outputs, beyond the counts the step
 * names. And a sync that failed for a store must still fail the run: once the
 * response is not printed, the run's result is the only signal GitHub gives.
 *
 * The stand-in is a script on PATH rather than an injected command, so the step
 * runs exactly as written. startTestMysql.test.ts does the same with `docker`.
 *
 * They need bash and jq, as GitHub's Ubuntu runners have (README, "Quick
 * Start"). Where either is missing, the first tests below fail saying so, and
 * the cases that need it are skipped. No step runs unless the stand-in won the
 * PATH lookup: the steps POST to production.
 */
import { describe, it, expect, vi } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import {
  SCHEDULED_RESPONSE_FIELDS,
  type ScheduledHandler,
} from "../../server/connectors/shopline/scheduledResponses";

/** Each case spawns a real bash, which can take seconds under parallel load. */
vi.setConfig({ testTimeout: 30_000 });

const WORKFLOW_DIR = path.join(__dirname, "..", "workflows");
const SHOPLINE_STEP = "shopline-sync.yml › trigger › Trigger handler";
const WOODCORE_STEP = "woodcore-sync.yml › trigger-sync › Trigger mirror sync";

/** Planted in the responses below. None of it may reach the log. */
const PLANTED_STORE = "planted-shop-9f3c";
const PLANTED_VOLUME = 424242;
const PLANTED = /9f3c|424242/;

// ─── Reading the workflows ───────────────────────────────────────────────────

type Mapping = Record<string, unknown>;

function isMapping(value: unknown): value is Mapping {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function envOf(value: unknown, where: string): Record<string, string> {
  if (value === undefined) return {};
  if (!isMapping(value)) throw new Error(`${where}: env is not a mapping`);
  return Object.fromEntries(Object.entries(value).map(([name, v]) => [name, String(v)]));
}

interface WorkflowStep {
  /** "<file> › <job> › <step name>" */
  key: string;
  step: Mapping;
  /** The workflow's, job's and step's env, as written: expressions unresolved. */
  env: Record<string, string>;
}

/** Every step of every workflow, with the env GitHub gives it. */
function allSteps(): WorkflowStep[] {
  return fs
    .readdirSync(WORKFLOW_DIR)
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
    .flatMap((file) => {
      const doc: unknown = parse(fs.readFileSync(path.join(WORKFLOW_DIR, file), "utf8"));
      if (!isMapping(doc) || !isMapping(doc.jobs)) return [];
      const workflowEnv = envOf(doc.env, file);
      return Object.entries(doc.jobs).flatMap(([jobId, job]) => {
        if (!isMapping(job) || !Array.isArray(job.steps)) return [];
        const jobEnv = envOf(job.env, `${file} › ${jobId}`);
        return job.steps.filter(isMapping).map((step, i) => {
          const key = `${file} › ${jobId} › ${typeof step.name === "string" ? step.name : `step ${i + 1}`}`;
          return { key, step, env: { ...workflowEnv, ...jobEnv, ...envOf(step.env, key) } };
        });
      });
    });
}

/** The steps that call curl: the ones that can bring a response into the log. */
function curlSteps(): Array<WorkflowStep & { run: string }> {
  return allSteps().flatMap((s) => (typeof s.step.run === "string" && /\bcurl\b/.test(s.step.run) ? [{ ...s, run: s.step.run }] : []));
}

function curlStep(key: string): WorkflowStep & { run: string } {
  const found = curlSteps().find((s) => s.key === key);
  if (!found) throw new Error(`no step ${key}`);
  return found;
}

// ─── Running a step ──────────────────────────────────────────────────────────

/**
 * Stand-in for curl. The planted body goes where `-o` points (stdout without
 * `-o`), the planted status is printed when `-w` asks for one, and the URL is
 * recorded.
 */
const FAKE_CURL = `#!/usr/bin/env bash
out=""; status=""; url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -w) status="$FAKE_CURL_STATUS"; shift 2 ;;
    -H|-X|--max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\\n' "$url" >> "$FAKE_CURL_CALLS"
if [ -n "$out" ]; then cat "$FAKE_CURL_BODY" > "$out"; else cat "$FAKE_CURL_BODY"; fi
printf '%s' "$status"
`;

interface Planted {
  status: number;
  body: string;
}

interface Outcome {
  exitCode: number | null;
  /** stdout and stderr: what GitHub's log shows. */
  log: string;
  /** What the step wrote to the job summary and its outputs. */
  written: string;
  /** The URLs curl was called with. */
  calls: string[];
}

/** The step's env, with each GitHub expression replaced by the value the test gives it. */
function stepEnv(step: WorkflowStep, given: Record<string, string>): Record<string, string> {
  for (const name of Object.keys(given)) {
    if (!(name in step.env)) throw new Error(`${step.key} has no env ${name}`);
  }
  return Object.fromEntries(
    Object.entries(step.env).map(([name, value]) => {
      if (name in given) return [name, given[name]];
      if (value.includes("${{")) throw new Error(`${step.key}: env ${name} is a GitHub expression the test must supply`);
      return [name, value];
    }),
  );
}

/** Exit status of the outer shell when the stand-in curl lost the PATH lookup. */
const STAND_IN_LOST = 97;

/**
 * Bash that runs around every step, and then the step itself.
 *
 * - It puts the stand-in curl first on PATH and stops unless the stand-in won
 *   the lookup. The steps POST to production, so a real curl here would be a
 *   request to the live service, not merely a wrong result.
 * - PATH is assembled inside bash, as startTestMysql.test.ts does. Git Bash
 *   ignores a Windows-style entry and wants `:` where Windows uses `;`;
 *   cygpath exists only there. chmod runs here too, since on Windows
 *   fs.chmodSync only toggles the read-only flag.
 * - With HIDE_JQ set, PATH holds only the stand-in's directory, plus shims for
 *   the other tools the step and the stand-in run.
 *
 * Then the step runs as GitHub runs it: bash --noprofile --norc -eo pipefail.
 */
const OUTER_SHELL = String.raw`set -e
if command -v cygpath >/dev/null 2>&1; then FAKE_BIN="$(cygpath -u "$FAKE_BIN")"; fi
chmod +x "$FAKE_BIN/curl"
real_bash="$(command -v bash)"
if [ -n "$HIDE_JQ" ]; then
  for tool in bash cat grep sed; do
    real="$(command -v "$tool")"
    printf '#!%s\nexec "%s" "$@"\n' "$real_bash" "$real" > "$FAKE_BIN/$tool"
    chmod +x "$FAKE_BIN/$tool"
  done
  export PATH="$FAKE_BIN"
else
  export PATH="$FAKE_BIN:$PATH"
fi
case "$(command -v curl)" in
  "$FAKE_BIN"/*) ;;
  *) echo "the stand-in curl is not first on PATH: $(command -v curl)" >&2; exit ${STAND_IN_LOST} ;;
esac
exec "$real_bash" --noprofile --norc -eo pipefail "$STEP_SCRIPT"
`;

/** Forward slashes: bash reads these paths on Windows too (Git Bash). */
const forBash = (at: string) => at.replace(/\\/g, "/");

function runStep(
  step: WorkflowStep & { run: string },
  given: Record<string, string>,
  response: Planted,
  options: { withoutJq?: boolean } = {},
): Outcome {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scheduler-step-"));
  try {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "curl"), FAKE_CURL);
    const file = (name: string, content = "") => {
      const at = path.join(dir, name);
      fs.writeFileSync(at, content);
      return forBash(at);
    };
    const body = file("body", response.body);
    const calls = file("calls");
    const summary = file("summary");
    const output = file("output");
    const script = file("step.sh", step.run);
    const runnerTemp = path.join(dir, "runner-temp");
    fs.mkdirSync(runnerTemp);

    const result = spawnSync("bash", ["--noprofile", "--norc", "-c", OUTER_SHELL], {
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: process.env.PATH ?? "",
        FAKE_BIN: forBash(bin),
        STEP_SCRIPT: script,
        ...(options.withoutJq ? { HIDE_JQ: "1" } : {}),
        HOME: forBash(dir),
        RUNNER_TEMP: forBash(runnerTemp),
        GITHUB_STEP_SUMMARY: summary,
        GITHUB_OUTPUT: output,
        FAKE_CURL_STATUS: String(response.status),
        FAKE_CURL_BODY: body,
        FAKE_CURL_CALLS: calls,
        ...stepEnv(step, given),
      },
    });
    // No status means bash never ran or was killed: say so, rather than let a
    // case fail on an empty log.
    if (result.error) throw new Error(`bash could not run the step: ${result.error.message}`);
    return {
      exitCode: result.status,
      log: `${result.stdout}${result.stderr}`,
      written: fs.readFileSync(summary, "utf8") + fs.readFileSync(output, "utf8"),
      calls: fs.readFileSync(calls, "utf8").split("\n").filter(Boolean),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A dummy, never a real secret: the stand-in curl ignores it. */
const SECRET = { SYNC_SECRET: "test-secret-not-real", SECRET_SOURCE: "CRON_SECRET" };

function shopline(handler: ScheduledHandler, response: Planted, catchUpFrom = "", options: { withoutJq?: boolean } = {}): Outcome {
  return runStep(curlStep(SHOPLINE_STEP), { ...SECRET, HANDLER: handler, CATCH_UP_FROM: catchUpFrom }, response, options);
}

function woodcore(response: Planted): Outcome {
  return runStep(curlStep(WOODCORE_STEP), SECRET, response);
}

// ─── This machine ────────────────────────────────────────────────────────────

/**
 * Why the steps cannot run here as GitHub runs them, found once by running the
 * outer shell around a probe in place of a step. `steps` stops every step;
 * `jq` stops the SHOPLINE step, which reads its response with jq.
 *
 * The first tests below fail with the reason, and the cases that need what is
 * missing are skipped. Run anyway, they would fail on a log that says nothing
 * about why, or pass without reading the response at all.
 */
function machineProblems(): { steps: string | null; jq: string | null } {
  const probe = { key: "probe", step: {}, env: {}, run: "command -v jq >/dev/null 2>&1 || exit 3" };
  let outcome: Outcome;
  try {
    outcome = runStep(probe, {}, { status: 200, body: "" });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    return { steps: `${reason}. These tests run each workflow step in bash, as GitHub does.`, jq: null };
  }
  if (outcome.exitCode === STAND_IN_LOST) {
    return { steps: `${outcome.log.trim()}, so no step was run: a real curl would call production.`, jq: null };
  }
  if (outcome.exitCode === 3) {
    return {
      steps: null,
      jq:
        "jq is not on PATH. The SHOPLINE step reads its response with jq, which GitHub's Ubuntu runners include. " +
        "Install it: `sudo apt-get install jq` (Debian, Ubuntu) or `brew install jq` (macOS).",
    };
  }
  if (outcome.exitCode !== 0) return { steps: `the probe exited ${outcome.exitCode}: ${outcome.log.trim()}`, jq: null };
  return { steps: null, jq: null };
}

const MACHINE = machineProblems();
/** For cases that run a step. */
const describeStep = describe.skipIf(MACHINE.steps !== null);
/** For cases that run the SHOPLINE step, which needs jq as well. */
const describeShoplineStep = describe.skipIf(MACHINE.steps !== null || MACHINE.jq !== null);

// ─── Responses ───────────────────────────────────────────────────────────────

const json = (value: unknown) => JSON.stringify(value);

/** A current answer: every field the handler lists, zero unless given. */
function answer(handler: ScheduledHandler, values: Record<string, unknown> = {}): Planted {
  const fields: readonly string[] = SCHEDULED_RESPONSE_FIELDS[handler];
  const body: Record<string, unknown> = {};
  for (const field of fields) body[field] = field === "ok" ? true : field === "catchUpRewind" ? null : 0;
  for (const [field, value] of Object.entries(values)) {
    if (!fields.includes(field)) throw new Error(`${handler} answers no ${field}`);
    body[field] = value;
  }
  return { status: 200, body: json(body) };
}

/** What the 15-minute poll answered before December 2026, per-store detail and all. */
function oldPollAnswer(failCount: number): Planted {
  return {
    status: 200,
    body: json({
      ok: true,
      storesProcessed: 3,
      successCount: 3 - failCount,
      failCount,
      caughtUpCount: 3 - failCount,
      webhookReplay: { examined: PLANTED_VOLUME, processed: PLANTED_VOLUME, failed: 0, movedToDlq: 0, skipped: 0 },
      catchUpRewind: null,
      totalOrders: PLANTED_VOLUME,
      totalPayments: PLANTED_VOLUME,
      totalPayouts: PLANTED_VOLUME,
      totalExceptions: PLANTED_VOLUME,
      totalUndatedSkipped: 0,
      durationMs: 1234,
      reports: [0, 1, 2].map((i) => ({
        store: `${PLANTED_STORE}-${i}`,
        success: i >= failCount,
        window: { from: "2026-12-03T00:00:00.000Z", to: "2026-12-04T00:00:00.000Z" },
        steps: 1,
        caughtUp: i >= failCount,
        orders: PLANTED_VOLUME,
        payments: PLANTED_VOLUME,
        payouts: PLANTED_VOLUME,
        matched: PLANTED_VOLUME,
        exceptions: PLANTED_VOLUME,
        undatedSkipped: 0,
        error: i < failCount ? `SHOPLINE answered 503 for ${PLANTED_STORE}-${i}.myshopline.com` : null,
        durationMs: 400,
      })),
    }),
  };
}

const OLD_DAILY_BATCH_ANSWER: Planted = {
  status: 200,
  body: json({
    ok: true,
    storesProcessed: 1,
    successCount: 1,
    failCount: 0,
    totalOrders: PLANTED_VOLUME,
    totalPayments: PLANTED_VOLUME,
    totalPayouts: PLANTED_VOLUME,
    totalReconciled: PLANTED_VOLUME,
    totalExceptions: PLANTED_VOLUME,
    totalUndatedSkipped: 0,
    durationMs: 999,
    reports: [{ store: PLANTED_STORE, success: true, matched: PLANTED_VOLUME, exceptions: PLANTED_VOLUME, undatedSkipped: 0 }],
  }),
};

function oldReconcilerAnswer(totalErrors: number): Planted {
  return {
    status: 200,
    body: json({
      ok: true,
      storesChecked: 1,
      totalMissing: 0,
      totalRegistered: 0,
      totalErrors,
      durationMs: 900,
      results: [
        {
          storeHandle: PLANTED_STORE,
          existingCount: 1,
          subscriptions: [{ topic: "orders/paid", apiVersion: "v20240101-9f3c" }],
          apiVersions: { "v20240101-9f3c": 1 },
          missingTopics: [],
          registeredCount: 0,
          errors: Array.from({ length: totalErrors }, (_, i) => `Failed to register topic ${i} for ${PLANTED_STORE}`),
        },
      ],
    }),
  };
}

/** A failure as the handlers answered it before December 2026: stack frames and the URL included. */
const OLD_FAILURE: Planted = {
  status: 500,
  body: json({
    error: "database error (ER_ACCESS_DENIED_ERROR)",
    frames: [`at getActiveStores (/app/dist/${PLANTED_STORE}.js:1:1)`],
    context: { url: `/api/scheduled/shoplineSyncCycle?store=${PLANTED_STORE}` },
    timestamp: "2026-10-27T00:00:00.000Z",
  }),
};

/** What the Woodcore route answered a sync already running, before December 2026. */
const OLD_WOODCORE_CONFLICT: Planted = {
  status: 409,
  body: json({
    error: "already running",
    state: {
      running: true,
      tables: [{ mirror: "wc_m_loan", status: "error", copied: PLANTED_VOLUME, reason: `Access denied for ${PLANTED_STORE}` }],
      error: null,
    },
  }),
};

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("the machine running these tests", () => {
  it("should run each workflow step in bash, with the stand-in curl first on PATH", () => {
    expect(MACHINE.steps).toBeNull();
  });

  it("should have jq, which the SHOPLINE step reads its response with", () => {
    expect(MACHINE.jq).toBeNull();
  });
});

describe("every workflow step that calls curl", () => {
  it("should be one these tests run, so a new one cannot print a response unnoticed", () => {
    expect(curlSteps().map((s) => s.key)).toEqual([SHOPLINE_STEP, WOODCORE_STEP]);
  });

  it("should take every GitHub expression through env, so it runs here exactly as written", () => {
    for (const s of curlSteps()) expect(s.run, s.key).not.toContain("${{");
  });
});

describe("every workflow", () => {
  it("should upload no artifact: a public repository's artifacts are public too", () => {
    for (const { key, step } of allSteps()) {
      if (typeof step.uses === "string") expect(step.uses, key).not.toMatch(/upload-artifact/i);
    }
  });
});

describe("the counts the SHOPLINE step reads", () => {
  it("should all be fields a handler lists in its answer", () => {
    const read = [...curlStep(SHOPLINE_STEP).run.matchAll(/\$\(count ([A-Za-z.]+)\)/g)].map((m) => m[1].split(".")[0]);
    const answered: string[] = Object.values(SCHEDULED_RESPONSE_FIELDS).flat();
    expect(read.length).toBeGreaterThan(0);
    for (const field of read) expect(answered, field).toContain(field);
  });
});

const ANY_RESPONSE: Array<[string, ScheduledHandler, Planted]> = [
  ["the old poll answer", "shoplineSyncCycle", oldPollAnswer(0)],
  ["the old poll answer with a failed store", "shoplineSyncCycle", oldPollAnswer(1)],
  ["the old daily batch answer", "shoplineDailyBatch", OLD_DAILY_BATCH_ANSWER],
  ["the old reconciler answer", "shoplineWebhookReconciler", oldReconcilerAnswer(0)],
  ["the old reconciler answer with errors", "shoplineWebhookReconciler", oldReconcilerAnswer(2)],
  ["the old failure, with stack frames and the URL", "shoplineSyncCycle", OLD_FAILURE],
  ["a failure whose text names a store", "shoplineDailyBatch", { status: 500, body: json({ error: `SHOPLINE answered 503 for ${PLANTED_STORE}` }) }],
  ["a body that is not JSON", "shoplineSyncCycle", { status: 200, body: `<html>${PLANTED_STORE} ${PLANTED_VOLUME}</html>` }],
  ["two JSON values", "shoplineSyncCycle", { status: 200, body: answer("shoplineSyncCycle").body + json({ failCount: PLANTED_VOLUME }) }],
  [
    "counts that are not whole numbers",
    "shoplineSyncCycle",
    { status: 200, body: json({ storesProcessed: PLANTED_STORE, failCount: "$(echo 9f3c)", successCount: 4242.42 }) },
  ],
  ["a refusal", "shoplineWebhookReconciler", { status: 403, body: json({ error: PLANTED_STORE }) }],
  ["a gateway's error page", "shoplineDailyBatch", { status: 524, body: `<html>${PLANTED_STORE}</html>` }],
];

describeShoplineStep.each(ANY_RESPONSE)("when the SHOPLINE step is answered with %s", (_label, handler, response) => {
  it("should print nothing from the response but its status and counts", () => {
    const outcome = shopline(handler, response);

    expect(outcome.log).toContain(`HTTP ${response.status}`);
    expect(outcome.log).not.toMatch(PLANTED);
    expect(outcome.written).not.toMatch(PLANTED);
  });
});

describeShoplineStep("when the 15-minute poll syncs every store", () => {
  it("should pass and print the store counts", () => {
    const outcome = shopline("shoplineSyncCycle", answer("shoplineSyncCycle", { storesProcessed: 3, successCount: 3, caughtUpCount: 2 }));

    expect(outcome.exitCode).toBe(0);
    expect(outcome.log).toContain("Stores: 3 processed, 3 synced, 0 failed.");
    expect(outcome.log).toContain("Caught up to now: 2 of 3.");
    expect(outcome.log).toContain(`Per-store results are in the server log (Railway): search "[shoplineSyncCycle] store=".`);
    expect(outcome.calls).toEqual(["https://www.reconcileaiafrica.com/api/scheduled/shoplineSyncCycle"]);
  });

  it("should read the old answer the same way, for the runs before the server is deployed", () => {
    const outcome = shopline("shoplineSyncCycle", oldPollAnswer(0));

    expect(outcome.exitCode).toBe(0);
    expect(outcome.log).toContain("Stores: 3 processed, 3 synced, 0 failed.");
  });
});

describeShoplineStep("when a store fails to sync", () => {
  it.each([
    ["the poll", "shoplineSyncCycle", answer("shoplineSyncCycle", { storesProcessed: 3, successCount: 2, failCount: 1 })],
    ["the poll, answering as before", "shoplineSyncCycle", oldPollAnswer(1)],
    ["the daily batch", "shoplineDailyBatch", answer("shoplineDailyBatch", { storesProcessed: 3, successCount: 2, failCount: 1 })],
  ] as Array<[string, ScheduledHandler, Planted]>)("should fail the run for %s, naming no store", (_label, handler, response) => {
    const outcome = shopline(handler, response);

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log).toContain(`::error::1 failure(s) across 3 store(s). Which store, and why, is in the server log (Railway): search "[${handler}] store=".`);
    expect(outcome.log).not.toMatch(PLANTED);
  });
});

describeShoplineStep("when the webhook reconciler checks the stores", () => {
  it("should pass and print the subscription counts when nothing failed", () => {
    const outcome = shopline(
      "shoplineWebhookReconciler",
      answer("shoplineWebhookReconciler", { storesChecked: 3, subscriptionsListed: 37, subscriptionsNotPinned: 1, totalMissing: 2, totalRegistered: 2 }),
    );

    expect(outcome.exitCode).toBe(0);
    expect(outcome.log).toContain("Stores checked: 3. Errors: 0.");
    expect(outcome.log).toContain("Topics missing: 2; re-registered: 2.");
    expect(outcome.log).toContain("Subscriptions listed: 37; at an API version other than the pinned one: 1.");
    expect(outcome.log).toContain("Subscriptions listed at an address other than this app's webhook receiver: 0.");
    expect(outcome.log).not.toContain("::warning::");
  });

  it("should pass with a warning when a subscription is listed at another address", () => {
    const outcome = shopline("shoplineWebhookReconciler", answer("shoplineWebhookReconciler", { storesChecked: 3, subscriptionsElsewhere: 2 }));

    expect(outcome.exitCode).toBe(0);
    expect(outcome.log).toContain("Subscriptions listed at an address other than this app's webhook receiver: 2.");
    expect(outcome.log).toContain(
      "::warning::2 subscription(s) are listed at an address other than this app's webhook receiver, so their events may not reach it. " +
        'Which store, topic and address is in the server log (Railway): search "[shoplineWebhookReconciler] store=".',
    );
  });

  it("should print the count as unknown, without a warning, when the server had no address to compare with", () => {
    const outcome = shopline("shoplineWebhookReconciler", answer("shoplineWebhookReconciler", { storesChecked: 3, subscriptionsElsewhere: null }));

    expect(outcome.exitCode).toBe(0);
    expect(outcome.log).toContain("Subscriptions listed at an address other than this app's webhook receiver: ?.");
    expect(outcome.log).not.toContain("::warning::");
  });

  it("should pass, and count it, when the server was checking a store at the same time", () => {
    // Since December 2026 the server runs the reconciler too. A store it is
    // checking is left to it, under the store's webhook lease: not an error.
    const outcome = shopline(
      "shoplineWebhookReconciler",
      answer("shoplineWebhookReconciler", { storesChecked: 3, storesBusy: 1 }),
    );

    expect(outcome.exitCode).toBe(0);
    expect(outcome.log).toContain("Stores checked: 3. Errors: 0.");
    expect(outcome.log).toContain(
      "Left to another check of the same store, which held its webhook lease (not an error): 1.",
    );
  });

  it("should fail the run when it could not check or repair a store", () => {
    const outcome = shopline("shoplineWebhookReconciler", answer("shoplineWebhookReconciler", { storesChecked: 3, storesWithErrors: 1, totalErrors: 2 }));

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log).toContain("::error::2 failure(s) across 3 store(s).");
  });
});

describeShoplineStep("when a store skipped rows it could not date", () => {
  it("should pass with a warning, since the sync succeeded but is partial", () => {
    const outcome = shopline("shoplineDailyBatch", answer("shoplineDailyBatch", { storesProcessed: 3, successCount: 3, storesWithUndatedRows: 1 }));

    expect(outcome.exitCode).toBe(0);
    expect(outcome.log).toContain("::warning::1 store(s) skipped rows they could not date");
  });
});

describeShoplineStep("when there is no active store", () => {
  it("should pass and say so", () => {
    const outcome = shopline("shoplineDailyBatch", { status: 200, body: json({ ok: true, skipped: "no_active_stores", durationMs: 3 }) });

    expect(outcome.exitCode).toBe(0);
    expect(outcome.log).toContain("No active SHOPLINE stores: nothing to do.");
  });
});

describeShoplineStep("when a 200 answer does not hold the counts", () => {
  it.each([
    ["a body that is not JSON", "<html>maintenance</html>"],
    ["an empty body", ""],
    ["counts as text", json({ storesProcessed: "3", failCount: "0" })],
    ["a negative count", json({ storesProcessed: 3, failCount: -1 })],
    ["two JSON values", answer("shoplineSyncCycle").body + answer("shoplineSyncCycle").body],
  ])("should fail the run for %s, rather than pass it unread", (_label, body) => {
    const outcome = shopline("shoplineSyncCycle", { status: 200, body });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log).toContain("::error::HTTP 200, but the response did not hold the expected counts.");
  });
});

describeShoplineStep("when a count is written in another JSON number form", () => {
  it("should read it as the whole number it is, so a failure still fails the run", () => {
    // JSON.stringify never writes these, but jq 1.7 prints a number as it was
    // written, and the step's -gt test cannot read "1.0" or "2E+0".
    const body =
      '{"ok":true,"storesProcessed":3.0,"successCount":2e0,"failCount":1.0,"caughtUpCount":-0,"storesWithUndatedRows":0,"catchUpRewind":null,"durationMs":5}';
    const outcome = shopline("shoplineSyncCycle", { status: 200, body });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log).toContain("Stores: 3 processed, 2 synced, 1 failed.");
    expect(outcome.log).toContain("Caught up to now: 0 of 3.");
    expect(outcome.log).toContain("::error::1 failure(s) across 3 store(s).");
  });
});

describeShoplineStep("when the handler fails outright", () => {
  it("should fail the run and print a database error's code, which names no store", () => {
    const outcome = shopline("shoplineSyncCycle", OLD_FAILURE);

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log).toContain(
      "::error::Unexpected status 500 from https://www.reconcileaiafrica.com/api/scheduled/shoplineSyncCycle (database error (ER_ACCESS_DENIED_ERROR))",
    );
    expect(outcome.log).toContain(`The cause is in the server log (Railway): search "[shoplineSyncCycle]".`);
  });

  it("should fail the run without printing any other error text", () => {
    const outcome = shopline("shoplineSyncCycle", { status: 500, body: json({ error: "internal error" }) });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log).toContain("::error::Unexpected status 500 from https://www.reconcileaiafrica.com/api/scheduled/shoplineSyncCycle\n");
    expect(outcome.log).not.toContain("internal error");
  });
});

describeShoplineStep("when the server refuses the credential", () => {
  it("should fail the run and say which secret to fix", () => {
    const outcome = shopline("shoplineSyncCycle", { status: 403, body: json({ error: "forbidden" }) });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log).toContain("::error::403 forbidden — the secret this workflow sent (CRON_SECRET) no longer matches the server's CRON_SECRET.");
  });
});

describeShoplineStep("when an operator runs a catch-up", () => {
  const FROM = "2026-10-26T02:35:00Z";

  it("should send the instant, and print it with how many stores were rewound", () => {
    const outcome = shopline(
      "shoplineSyncCycle",
      answer("shoplineSyncCycle", { storesProcessed: 3, successCount: 3, caughtUpCount: 1, catchUpRewind: { to: PLANTED_STORE, storesRewound: 3 } }),
      FROM,
    );

    expect(outcome.exitCode).toBe(0);
    expect(outcome.calls).toEqual([`https://www.reconcileaiafrica.com/api/scheduled/shoplineSyncCycle?catchUpFrom=${FROM}`]);
    // The operator's own input is printed, never the server's text.
    expect(outcome.log).toContain(`Catch-up: 3 store(s) rewound to ${FROM}.`);
    expect(outcome.log).toContain("Caught up to now: 1 of 3.");
    expect(outcome.log).not.toMatch(PLANTED);
  });

  it("should fail the run with the rule when the server refuses the instant", () => {
    const outcome = shopline("shoplineSyncCycle", { status: 400, body: json({ error: `catchUpFrom ${PLANTED_STORE}` }) }, FROM);

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log).toContain(
      "::error::The server refused catch_up_from. It must be a real UTC instant, in the past, and within the last 90 days.",
    );
    expect(outcome.log).not.toMatch(PLANTED);
  });
});

describeStep("when the runner has no jq", () => {
  it("should fail the run and say so, rather than report the counts as unreadable", () => {
    const outcome = shopline("shoplineSyncCycle", answer("shoplineSyncCycle", { storesProcessed: 3, successCount: 3 }), "", { withoutJq: true });

    expect(outcome.exitCode).toBe(1);
    expect(outcome.log).toContain("::error::jq is not installed on this runner, so the response cannot be read.");
  });
});

describeStep("the Woodcore step", () => {
  it.each([
    ["a start", { status: 202, body: json({ started: true, planted: PLANTED_STORE }) }, 0],
    ["a sync already running, answered as before", OLD_WOODCORE_CONFLICT, 0],
    ["a refusal", { status: 403, body: json({ error: PLANTED_STORE }) }, 1],
    ["a failure", { status: 500, body: json({ error: PLANTED_STORE, frames: [PLANTED_STORE] }) }, 1],
  ] as Array<[string, Planted, number]>)("should print nothing from %s but its status", (_label, response, exitCode) => {
    const outcome = woodcore(response);

    expect(outcome.exitCode).toBe(exitCode);
    expect(outcome.log).toContain(`HTTP ${response.status}`);
    expect(outcome.log).not.toMatch(PLANTED);
    expect(outcome.written).not.toMatch(PLANTED);
  });

  it("should say where the sync's result is once it has started", () => {
    const outcome = woodcore({ status: 202, body: json({ started: true }) });

    expect(outcome.log).toContain(`Mirror sync started. Its result is in the server log (Railway): search "[woodcoreSync]".`);
  });

  it("should pass when a sync is already running, since one is under way", () => {
    const outcome = woodcore(OLD_WOODCORE_CONFLICT);

    expect(outcome.exitCode).toBe(0);
    expect(outcome.log).toContain("A mirror sync is already running, so none was started.");
  });
});
