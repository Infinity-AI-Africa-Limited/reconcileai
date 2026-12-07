/**
 * Which tests a CI run actually ran, read from vitest's JSON report.
 *
 * A skipped test does not fail a run. The Redis-backed tests skip unless
 * REDIS_URL is set, and until December 2026 CI set none: every proof of the
 * queue behaviour production relies on was reported green while not one of
 * them ran. So the Tests job reads each run's report, and fails unless every
 * test in the repository ran in one of them:
 *
 * - The full suite runs WITHOUT Redis, because production code picks its queue
 *   backend from REDIS_URL and some tests behave differently when it is set
 *   (the Tests job in .github/workflows/ci.yml names them). It may skip only
 *   tests in *.redis.test.ts files.
 * - The Redis step runs every *.redis.test.ts file WITH Redis, and only those.
 *   It may skip nothing.
 *
 * A test that needs a real Redis, in a file named anything else, therefore
 * fails the first check instead of never running. Three such files went
 * unnoticed until December 2026.
 *
 * Run by `check-test-run.ts`, beside this file.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The parts of vitest's JSON report (`--reporter=json`) read here. */
export interface VitestJsonReport {
  testResults: Array<{
    /** The test file's absolute path. */
    name: string;
    /** "failed" when the file failed, including before running any test. */
    status: string;
    message?: string;
    assertionResults: Array<{ fullName: string; status: string }>;
  }>;
}

/** A file whose tests need a real Redis. CI's Redis step runs these, and only these. */
export const REDIS_TEST_FILE = /\.redis\.test\.ts$/;

export interface RunCheck {
  /** What ran, for the log. */
  lines: string[];
  /** Why the run does not show what it must. Empty when it does. */
  problems: string[];
}

interface FileOutcome {
  /** Relative to the repository root, with forward slashes. */
  file: string;
  passed: number;
  failed: number;
  /** The tests that neither passed nor failed: skipped, todo or pending. */
  notRun: string[];
  /** Why the file failed outside any one test (a throwing import or hook), if it did. */
  fileError: string | null;
}

/** How many names of tests that did not run a problem lists before summarising the rest. */
const NAMES_LISTED = 5;

function outcomesOf(report: VitestJsonReport, root: string): FileOutcome[] {
  return report.testResults
    .map((result) => {
      const outcome: FileOutcome = {
        file: path.relative(root, result.name).split(path.sep).join("/"),
        passed: 0,
        failed: 0,
        notRun: [],
        fileError: null,
      };
      for (const test of result.assertionResults) {
        if (test.status === "passed") outcome.passed += 1;
        else if (test.status === "failed") outcome.failed += 1;
        else outcome.notRun.push(test.fullName);
      }
      if (result.status === "failed" && outcome.failed === 0) {
        outcome.fileError = result.message?.trim().split("\n")[0] || "the file failed outside any test";
      }
      return outcome;
    })
    .sort((a, b) => a.file.localeCompare(b.file));
}

function tests(n: number): string {
  return n === 1 ? "1 test" : `${n} tests`;
}

function summary(files: FileOutcome[]): string {
  const passed = files.reduce((n, f) => n + f.passed, 0);
  const failed = files.reduce((n, f) => n + f.failed, 0);
  const notRun = files.reduce((n, f) => n + f.notRun.length, 0);
  return `${files.length} files, ${tests(passed + failed + notRun)}: ${passed} passed, ${failed} failed, ${notRun} did not run`;
}

function listed(names: string[]): string {
  const shown = names.slice(0, NAMES_LISTED).map((name) => `    - ${name}`);
  if (names.length > NAMES_LISTED) shown.push(`    … and ${names.length - NAMES_LISTED} more`);
  return shown.join("\n");
}

function failures(file: FileOutcome): string[] {
  const found: string[] = [];
  if (file.fileError !== null) found.push(`${file.file} failed: ${file.fileError}`);
  if (file.failed > 0) found.push(`${file.file}: ${tests(file.failed)} failed`);
  return found;
}

/**
 * The full suite, run without Redis: every test must run, except those in
 * *.redis.test.ts files, which the Redis step runs.
 */
export function checkSuiteWithoutRedis(report: VitestJsonReport, root: string): RunCheck {
  const files = outcomesOf(report, root);
  const lines = [`the suite without Redis: ${summary(files)}`];
  const problems: string[] = [];
  let unrunOutsideRedisFiles = false;
  for (const file of files) {
    problems.push(...failures(file));
    if (file.notRun.length === 0) continue;
    if (REDIS_TEST_FILE.test(file.file)) {
      lines.push(`  ${file.file}: ${tests(file.notRun.length)} left to the Redis step`);
      continue;
    }
    unrunOutsideRedisFiles = true;
    problems.push(`${file.file}: ${tests(file.notRun.length)} did not run, and no other step runs them:\n${listed(file.notRun)}`);
  }
  if (unrunOutsideRedisFiles) {
    problems.push(
      "A test that did not run proves nothing, and is still reported green. One that needs a real Redis " +
        "belongs in a file named *.redis.test.ts, which the Redis step runs with REDIS_URL set; any other " +
        "test must run in the full suite.",
    );
  }
  if (files.length === 0) problems.push("No test file ran.");
  return { lines, problems };
}

/**
 * The Redis step: every *.redis.test.ts file in the repository ran, nothing
 * else did, and not one test was skipped.
 */
export function checkRedisRun(report: VitestJsonReport, root: string, redisTestFiles: readonly string[]): RunCheck {
  const files = outcomesOf(report, root);
  const lines = [`the Redis-backed tests: ${summary(files)}`];
  const problems: string[] = [];
  const ran = new Set(files.map((file) => file.file));
  for (const expected of [...redisTestFiles].sort()) {
    if (!ran.has(expected)) {
      problems.push(
        `${expected} did not run. The Redis step must run every *.redis.test.ts file, and vitest collects ` +
          "only the directories its config includes (vitest.config.ts).",
      );
    }
  }
  let skipped = false;
  for (const file of files) {
    if (!REDIS_TEST_FILE.test(file.file)) {
      problems.push(`${file.file} ran in the Redis step. Only *.redis.test.ts files may: REDIS_URL changes how other tests behave.`);
      continue;
    }
    const counts = [`${file.passed} passed`];
    if (file.failed > 0) counts.push(`${file.failed} failed`);
    if (file.notRun.length > 0) counts.push(`${file.notRun.length} skipped`);
    lines.push(`  ${file.file}: ${counts.join(", ")}`);
    problems.push(...failures(file));
    if (file.notRun.length > 0) {
      skipped = true;
      problems.push(`${file.file}: ${tests(file.notRun.length)} skipped:\n${listed(file.notRun)}`);
    } else if (file.passed === 0 && file.failed === 0 && file.fileError === null) {
      problems.push(`${file.file} ran no tests.`);
    }
  }
  if (skipped) {
    problems.push(
      "Nothing may be skipped here: this step is the only one that runs these tests. It needs a Redis, " +
        "REDIS_URL pointing at it, and RECONCILEAI_TEST_REDIS_URL set to the same exact " +
        "redis://127.0.0.1:<port> (the maintenance tests insist on a loopback Redis).",
    );
  }
  if (files.length === 0) problems.push("No test file ran.");
  return { lines, problems };
}

/** The repository's root: two directories up from this file. */
export const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** Every *.redis.test.ts file the repository holds, relative to its root. */
export function trackedRedisTestFiles(root: string): string[] {
  return execFileSync("git", ["ls-files", "-z", "--", "*.redis.test.ts"], { cwd: root, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
}

const USAGE = "usage: check-test-run.ts <without-redis|redis> <vitest JSON report>";

/** The command line: returns the exit status. */
export function main(
  args: readonly string[],
  io: Pick<Console, "log" | "error"> = console,
  root: string = REPO_ROOT,
  listRedisTestFiles: (root: string) => string[] = trackedRedisTestFiles,
): number {
  const [mode, reportPath, ...extra] = args;
  if ((mode !== "without-redis" && mode !== "redis") || !reportPath || extra.length > 0) {
    io.error(USAGE);
    return 2;
  }
  let report: VitestJsonReport;
  try {
    report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as VitestJsonReport;
  } catch (err) {
    io.error(`[test-run] could not read the report at ${reportPath}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (!Array.isArray(report?.testResults)) {
    io.error(`[test-run] ${reportPath} is not a vitest JSON report: it has no testResults`);
    return 1;
  }
  const check =
    mode === "redis" ? checkRedisRun(report, root, listRedisTestFiles(root)) : checkSuiteWithoutRedis(report, root);
  for (const line of check.lines) io.log(`[test-run] ${line}`);
  for (const problem of check.problems) io.error(`[test-run] ${problem}`);
  return check.problems.length === 0 ? 0 : 1;
}
