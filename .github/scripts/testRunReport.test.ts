/**
 * The check that every test ran in one of the Tests job's runs
 * (testRunReport.ts). The reports here are written by hand in the shape
 * vitest's JSON reporter writes, so each case can name exactly which tests ran.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkRedisRun,
  checkSuiteWithoutRedis,
  main,
  REDIS_TEST_FILE,
  REPO_ROOT,
  trackedRedisTestFiles,
  type VitestJsonReport,
} from "./testRunReport";

const ROOT = path.join(os.tmpdir(), "repo");

type Status = "passed" | "failed" | "skipped" | "todo";

/** One file of a report: its tests' statuses, and how the file itself ended. */
function file(relative: string, statuses: Status[], fileStatus?: { status: string; message: string }) {
  return {
    name: path.join(ROOT, relative),
    status: fileStatus?.status ?? (statuses.includes("failed") ? "failed" : "passed"),
    message: fileStatus?.message ?? "",
    assertionResults: statuses.map((status, i) => ({ fullName: `${relative} case ${i + 1}`, status })),
  };
}

function report(...files: ReturnType<typeof file>[]): VitestJsonReport {
  return { testResults: files };
}

const REDIS_FILES = ["server/a.redis.test.ts", "server/nested/b.redis.test.ts"];

describe("when the full suite runs without Redis", () => {
  it("should pass when the only tests that did not run are in *.redis.test.ts files", () => {
    const check = checkSuiteWithoutRedis(
      report(
        file("server/plain.test.ts", ["passed", "passed"]),
        file("server/a.redis.test.ts", ["passed", "skipped", "skipped"]),
      ),
      ROOT,
    );

    expect(check.problems).toEqual([]);
    expect(check.lines).toEqual([
      "the suite without Redis: 2 files, 5 tests: 3 passed, 0 failed, 2 did not run",
      "  server/a.redis.test.ts: 2 tests left to the Redis step",
    ]);
  });

  it("should fail when a test in any other file did not run, naming it", () => {
    const check = checkSuiteWithoutRedis(
      report(file("server/durability.test.ts", ["passed", "skipped", "todo"])),
      ROOT,
    );

    expect(check.problems[0]).toBe(
      "server/durability.test.ts: 2 tests did not run, and no other step runs them:\n" +
        "    - server/durability.test.ts case 2\n" +
        "    - server/durability.test.ts case 3",
    );
    // And says what to do about it, once.
    expect(check.problems).toHaveLength(2);
    expect(check.problems[1]).toContain("belongs in a file named *.redis.test.ts");
  });

  it("should list only the first few names when many did not run", () => {
    const check = checkSuiteWithoutRedis(report(file("server/x.test.ts", Array<Status>(8).fill("skipped"))), ROOT);

    expect(check.problems[0].split("\n")).toHaveLength(1 + 5 + 1);
    expect(check.problems[0]).toContain("… and 3 more");
  });

  it("should fail on a failed test, and on a file that failed outside any test", () => {
    const check = checkSuiteWithoutRedis(
      report(
        file("server/broken.test.ts", ["passed", "failed"]),
        file("server/unloadable.test.ts", [], { status: "failed", message: "Error: Cannot find module './gone'\n  at …" }),
      ),
      ROOT,
    );

    expect(check.problems).toEqual([
      "server/broken.test.ts: 1 test failed",
      "server/unloadable.test.ts failed: Error: Cannot find module './gone'",
    ]);
  });

  it("should fail when no file ran at all", () => {
    expect(checkSuiteWithoutRedis(report(), ROOT).problems).toEqual(["No test file ran."]);
  });
});

describe("when the Redis step runs", () => {
  it("should pass when every *.redis.test.ts file ran and nothing was skipped, listing each", () => {
    const check = checkRedisRun(
      report(file("server/nested/b.redis.test.ts", ["passed"]), file("server/a.redis.test.ts", ["passed", "passed"])),
      ROOT,
      REDIS_FILES,
    );

    expect(check.problems).toEqual([]);
    expect(check.lines).toEqual([
      "the Redis-backed tests: 2 files, 3 tests: 3 passed, 0 failed, 0 did not run",
      "  server/a.redis.test.ts: 2 passed",
      "  server/nested/b.redis.test.ts: 1 passed",
    ]);
  });

  it("should fail when a *.redis.test.ts file in the repository did not run", () => {
    const check = checkRedisRun(report(file("server/a.redis.test.ts", ["passed"])), ROOT, REDIS_FILES);

    expect(check.problems).toHaveLength(1);
    expect(check.problems[0]).toMatch(/^server\/nested\/b\.redis\.test\.ts did not run\./);
  });

  it("should fail when a test was skipped, and say what the step needs", () => {
    const check = checkRedisRun(
      report(file("server/a.redis.test.ts", ["passed"]), file("server/nested/b.redis.test.ts", ["skipped"])),
      ROOT,
      REDIS_FILES,
    );

    expect(check.lines).toContain("  server/nested/b.redis.test.ts: 0 passed, 1 skipped");
    expect(check.problems).toEqual([
      "server/nested/b.redis.test.ts: 1 test skipped:\n    - server/nested/b.redis.test.ts case 1",
      expect.stringContaining("RECONCILEAI_TEST_REDIS_URL set to the same exact redis://127.0.0.1:<port>"),
    ]);
  });

  it("should fail when a file other than a *.redis.test.ts ran in it", () => {
    const check = checkRedisRun(
      report(
        file("server/a.redis.test.ts", ["passed"]),
        file("server/nested/b.redis.test.ts", ["passed"]),
        file("server/gateway.test.ts", ["passed"]),
      ),
      ROOT,
      REDIS_FILES,
    );

    expect(check.problems).toEqual([
      "server/gateway.test.ts ran in the Redis step. Only *.redis.test.ts files may: REDIS_URL changes how other tests behave.",
    ]);
  });

  it("should fail when a file ran no tests at all", () => {
    const check = checkRedisRun(
      report(file("server/a.redis.test.ts", ["passed"]), file("server/nested/b.redis.test.ts", [])),
      ROOT,
      REDIS_FILES,
    );

    expect(check.problems).toEqual(["server/nested/b.redis.test.ts ran no tests."]);
  });

  it("should fail on a failed test", () => {
    const check = checkRedisRun(
      report(file("server/a.redis.test.ts", ["failed"]), file("server/nested/b.redis.test.ts", ["passed"])),
      ROOT,
      REDIS_FILES,
    );

    expect(check.problems).toEqual(["server/a.redis.test.ts: 1 test failed"]);
  });
});

describe("when this repository's *.redis.test.ts files are listed", () => {
  it("should find them by path from the repository root, as the report names them", () => {
    const listed = trackedRedisTestFiles(REPO_ROOT);

    expect(listed).toEqual(
      expect.arrayContaining(["server/jobQueue.durability.redis.test.ts", "server/shoplineRealtimeSync.redis.test.ts"]),
    );
    for (const name of listed) expect(name).toMatch(REDIS_TEST_FILE);
  });
});

describe("when run from the command line", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    return { io: { log: (line: string) => out.push(line), error: (line: string) => err.push(line) }, out, err };
  }

  function written(content: unknown): string {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "test-run-report-"));
    const at = path.join(dir, "report.json");
    fs.writeFileSync(at, typeof content === "string" ? content : JSON.stringify(content));
    return at;
  }

  it("should refuse an unknown mode, a missing report path or an extra argument", () => {
    for (const args of [[], ["everything", "r.json"], ["redis"], ["redis", "r.json", "extra"]]) {
      const { io, err } = capture();
      expect(main(args, io, ROOT, () => REDIS_FILES)).toBe(2);
      expect(err[0]).toMatch(/^usage: /);
    }
  });

  it("should fail when the report cannot be read, or is not a vitest report", () => {
    const missing = capture();
    expect(main(["redis", path.join(os.tmpdir(), "no-such-report.json")], missing.io, ROOT, () => REDIS_FILES)).toBe(1);
    expect(missing.err[0]).toContain("could not read the report");

    const notAReport = capture();
    expect(main(["redis", written({ results: [] })], notAReport.io, ROOT, () => REDIS_FILES)).toBe(1);
    expect(notAReport.err[0]).toContain("is not a vitest JSON report");
  });

  it("should exit 0 and log what ran when the run shows everything ran", () => {
    const at = written(report(file("server/a.redis.test.ts", ["passed"]), file("server/nested/b.redis.test.ts", ["passed"])));
    const { io, out, err } = capture();

    expect(main(["redis", at], io, ROOT, () => REDIS_FILES)).toBe(0);
    expect(err).toEqual([]);
    expect(out[0]).toBe("[test-run] the Redis-backed tests: 2 files, 2 tests: 2 passed, 0 failed, 0 did not run");
  });

  it("should exit 1 and print each problem when it does not", () => {
    const at = written(report(file("server/plain.test.ts", ["skipped"])));
    const { io, err } = capture();

    expect(main(["without-redis", at], io, ROOT, () => REDIS_FILES)).toBe(1);
    expect(err[0]).toMatch(/^\[test-run\] server\/plain\.test\.ts: 1 test did not run/);
  });
});
