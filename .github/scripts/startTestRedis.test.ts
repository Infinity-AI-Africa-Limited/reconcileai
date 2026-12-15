/**
 * start-test-redis.sh: the Redis the Tests job's Redis-backed tests run on.
 *
 * Its pull and readiness loops are test-container.sh's, which
 * startTestMysql.test.ts exercises in every outage shape through the MySQL
 * script. These cases pin what is Redis's own: the pinned image, the port bound
 * to loopback only, persistence off, and a readiness probe that waits for PONG.
 * redis-cli exits 0 on an error reply too, so a server that answers "LOADING"
 * must not read as ready. They also show the shared loops are wired in.
 *
 * Like startTestMysql.test.ts, they run the REAL script against a fake `docker`
 * first on PATH, exactly as CI invokes it.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const run = promisify(execFile);

/** How long one run of the script may take before it is killed. */
const SCRIPT_TIMEOUT_MS = 30_000;

// Looser than the script's own kill timeout, for startTestMysql.test.ts's reason:
// then a stuck run fails on what it printed, not on "Test timed out".
vi.setConfig({ testTimeout: SCRIPT_TIMEOUT_MS + 5_000 });

/** Every variable the script reads, scrubbed from the inherited environment before each run. */
const SCRIPT_ENV_KNOBS = [
  "REDIS_IMAGE",
  "REDIS_CONTAINER",
  "REDIS_PULL_ATTEMPTS",
  "REDIS_PULL_BACKOFF_SECONDS",
  "REDIS_READY_ATTEMPTS",
  "REDIS_READY_INTERVAL_SECONDS",
] as const;

/** Forward slashes: bash reads this path on Windows too (Git Bash). */
const SCRIPT = path.resolve(__dirname, "start-test-redis.sh").replace(/\\/g, "/");

/**
 * A `docker` whose behaviour FAKE_DOCKER_MODE chooses. It tallies pulls into
 * COUNT_FILE and logs every other call to CALL_LOG, each argument shell-quoted
 * so an empty one (`--save ""`) stays visible.
 */
const FAKE_DOCKER = `#!/usr/bin/env bash
case "$1" in
  pull)
    n=$(( $(cat "$COUNT_FILE" 2>/dev/null || echo 0) + 1 ))
    echo "$n" > "$COUNT_FILE"
    case "$FAKE_DOCKER_MODE" in
      pull_fails_twice) if [ "$n" -ge 3 ]; then exit 0; fi; echo "fake: auth.docker.io timeout" >&2; exit 1 ;;
      pull_always_fails) echo "fake: auth.docker.io timeout" >&2; exit 1 ;;
      *) exit 0 ;;
    esac ;;
  run) { printf 'run'; shift; printf ' %q' "$@"; echo; } >> "$CALL_LOG"; echo "fakecontainerid"; exit 0 ;;
  exec)
    { printf 'exec'; shift; printf ' %q' "$@"; echo; } >> "$CALL_LOG"
    if [ "$FAKE_DOCKER_MODE" = "container_dies" ]; then exit 1; fi
    # redis-cli's answers: PONG when ready; an error reply, with exit 0, while loading.
    if [ "$FAKE_DOCKER_MODE" = "loading" ]; then echo "LOADING Redis is loading the dataset in memory"; exit 0; fi
    echo "PONG"; exit 0 ;;
  inspect)
    if [ "$FAKE_DOCKER_MODE" = "container_dies" ]; then echo "false"; exit 0; fi
    echo "true"; exit 0 ;;
  logs) echo "FAKE CONTAINER LOG LINE"; exit 0 ;;
  *) exit 0 ;;
esac
`;

let workDir: string;
let countFile: string;
let callLog: string;

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), "start-redis-test-"));
  const bin = path.join(workDir, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "docker"), FAKE_DOCKER);
  countFile = path.join(workDir, "pulls");
  callLog = path.join(workDir, "calls");
  fs.writeFileSync(countFile, "");
  fs.writeFileSync(callLog, "");
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

type Result = { code: number; out: string; pulls: number; calls: string[] };

/** Run the script with the fake ahead of the real `docker` (PATH handling as in startTestMysql.test.ts). */
async function runScript(mode: string, env: Record<string, string> = {}): Promise<Result> {
  const bin = path.join(workDir, "bin").replace(/\\/g, "/");
  const inherited: NodeJS.ProcessEnv = { ...process.env };
  for (const knob of SCRIPT_ENV_KNOBS) delete inherited[knob];
  const command = [
    'if command -v cygpath >/dev/null 2>&1; then FAKE_BIN="$(cygpath -u "$FAKE_BIN")"; fi',
    'chmod +x "$FAKE_BIN/docker"',
    'export PATH="$FAKE_BIN:$PATH"',
    'case "$(command -v docker)" in "$FAKE_BIN"/*) ;; *) echo "FAKE NOT ON PATH: $(command -v docker)" >&2; exit 97 ;; esac',
    'exec bash "$SCRIPT_PATH"',
  ].join("; ");
  let code = 0;
  let out = "";
  try {
    const { stdout, stderr } = await run("bash", ["-c", command], {
      env: {
        ...inherited,
        FAKE_BIN: bin,
        SCRIPT_PATH: SCRIPT,
        FAKE_DOCKER_MODE: mode,
        COUNT_FILE: countFile.replace(/\\/g, "/"),
        CALL_LOG: callLog.replace(/\\/g, "/"),
        // Zero waits: the loops' COUNTING is what matters, not wall-clock time.
        REDIS_PULL_ATTEMPTS: "3",
        REDIS_PULL_BACKOFF_SECONDS: "0",
        REDIS_READY_ATTEMPTS: "4",
        REDIS_READY_INTERVAL_SECONDS: "0",
        ...env,
      },
      timeout: SCRIPT_TIMEOUT_MS,
    });
    out = stdout + stderr;
  } catch (err) {
    const e = err as { code?: number; killed?: boolean; signal?: string; stdout?: string; stderr?: string };
    code = typeof e.code === "number" ? e.code : 1;
    out = (e.stdout ?? "") + (e.stderr ?? "");
    if (e.killed) out += `\n[killed by the test after ${SCRIPT_TIMEOUT_MS}ms (${e.signal})]`;
  }
  return {
    code,
    out,
    pulls: Number(fs.readFileSync(countFile, "utf8").trim() || "0"),
    calls: fs.readFileSync(callLog, "utf8").split("\n").filter(Boolean),
  };
}

const runLine = (result: Result) => result.calls.find((call) => call.startsWith("run "));
const pings = (result: Result) => result.calls.filter((call) => call.startsWith("exec ")).length;

describe("when the registry is healthy", () => {
  it("should pull once, start the container, and report ready on loopback", async () => {
    const result = await runScript("ready");

    expect(result.code).toBe(0);
    expect(result.pulls).toBe(1);
    expect(result.out).toContain("[start-test-redis] Redis answered after");
    expect(result.out).toContain("[start-test-redis] ready on 127.0.0.1:6379");
  });

  it("should start the pinned image on the runner's loopback only, with persistence off", async () => {
    const result = await runScript("ready");

    expect(runLine(result)).toBe(
      "run --detach --name reconcileai-test-redis --publish 127.0.0.1:6379:6379 redis:7.4-alpine " +
        "redis-server --save '' --appendonly no",
    );
  });

  it("should ask the server itself whether it is ready", async () => {
    const result = await runScript("ready");

    expect(result.calls).toContain("exec reconcileai-test-redis redis-cli ping");
  });
});

describe("when the server answers, but not PONG", () => {
  it("should keep waiting to the readiness cap and print the container log, not read the answer as ready", async () => {
    // redis-cli exits 0 on an error reply, so a probe trusting the exit status
    // would call a loading server ready on the first ping.
    const result = await runScript("loading");

    expect(result.code).not.toBe(0);
    expect(pings(result)).toBe(4);
    expect(result.out).toContain("Redis did not become ready");
    expect(result.out).toContain("FAKE CONTAINER LOG LINE");
    expect(result.out).not.toContain("ready on 127.0.0.1:6379");
  });
});

describe("when the registry fails and then recovers", () => {
  it("should retry through the shared loop and succeed", async () => {
    const result = await runScript("pull_fails_twice");

    expect(result.code).toBe(0);
    expect(result.pulls).toBe(3);
    expect(result.out).toContain("pulled redis:7.4-alpine on attempt 3");
  });
});

describe("when the registry is down for the whole window", () => {
  it("should give up at the attempt cap and never start a container", async () => {
    const result = await runScript("pull_always_fails");

    expect(result.code).not.toBe(0);
    expect(result.pulls).toBe(3);
    expect(result.out).toContain("could not pull redis:7.4-alpine after 3 attempts");
    expect(runLine(result)).toBeUndefined();
  });
});

describe("when the container exits during startup", () => {
  it("should fail fast and print the container log", async () => {
    const result = await runScript("container_dies");

    expect(result.code).not.toBe(0);
    expect(pings(result)).toBe(1);
    expect(result.out).toContain("no longer running");
    expect(result.out).toContain("FAKE CONTAINER LOG LINE");
  });
});

describe("when the developer's own shell exports the script's variables", () => {
  it("should still run the defaults CI runs", async () => {
    const saved = new Map(SCRIPT_ENV_KNOBS.map((knob) => [knob, process.env[knob]]));
    Object.assign(process.env, { REDIS_IMAGE: "redis:5", REDIS_CONTAINER: "my-redis" });
    try {
      const result = await runScript("ready");

      expect(runLine(result)).toContain("--name reconcileai-test-redis");
      expect(runLine(result)).toContain(" redis:7.4-alpine ");
    } finally {
      for (const [knob, value] of saved) {
        if (value === undefined) delete process.env[knob];
        else process.env[knob] = value;
      }
    }
  });
});
