import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { CrashCheckpoint } from "../../scripts/execution-crash-child";
import type { RehearsalScenario } from "../../scripts/execution-crash-rehearsal";
import { REHEARSAL_KEY_BUDGET, REHEARSAL_QUEUE, assertRedisHoldsOnlyRehearsal } from "../../scripts/execution-crash-fixture";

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
  it("should refuse a DATABASE_URL even with the synthetic opt-in", () => {
    for (const name of ["execution-crash-rehearsal", "execution-crash-child"]) {
      let failure: unknown;
      try {
        execFileSync(process.execPath, ["--import", "tsx", `${root}scripts/${name}.ts`, "resume", "crash-guard"], {
          cwd: root, timeout: 10000, stdio: "pipe",
          env: { PATH: "/usr/bin:/bin", HOME: "/tmp", NODE_ENV: "test", EXECUTION_REHEARSAL: "synthetic-only-20261210",
            EXECUTION_TEST_MYSQL_SOCKET: "/tmp/rai-exec-mysql/mysql.sock", REDIS_URL: "redis://127.0.0.1:16379", DATABASE_URL: "mysql://refused.invalid/app" },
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

/** A Redis answering INFO keyspace and SCAN from fixed pages; cursor n returns page n. */
function redisHolding(pages: string[][], keyspace = "# Keyspace\r\ndb0:keys=1,expires=0,avg_ttl=0\r\n") {
  const cursors: string[] = [];
  return { cursors, info: async () => keyspace, scan: async (cursor: string): Promise<[string, string[]]> => {
    cursors.push(cursor);
    const page = Number(cursor);
    return [page + 1 < pages.length ? String(page + 1) : "0", pages[page]];
  } };
}
const own = (suffix: string) => `bull:${REHEARSAL_QUEUE}:${suffix}`;

describe("when the rehearsal checks the Redis it is about to use", () => {
  it("should accept an empty Redis", async () => {
    await expect(assertRedisHoldsOnlyRehearsal(redisHolding([[]], "# Keyspace\r\n"))).resolves.toBeUndefined();
  });
  it("should accept a Redis holding only the rehearsal's queue, reading every page", async () => {
    const redis = redisHolding([[own("meta")], [own("id"), own("wait")]]);
    await expect(assertRedisHoldsOnlyRehearsal(redis)).resolves.toBeUndefined();
    expect(redis.cursors).toEqual(["0", "1"]);
  });
  it("should refuse a key outside the rehearsal's queue, even on a later page", async () => {
    await expect(assertRedisHoldsOnlyRehearsal(redisHolding([[own("meta")], ["bull:shopline-poll:meta"]]))).rejects.toThrow("REDIS_NOT_DEDICATED");
  });
  it("should refuse a key that only starts like the queue's name", async () => {
    await expect(assertRedisHoldsOnlyRehearsal(redisHolding([[`bull:${REHEARSAL_QUEUE}-v2:meta`]]))).rejects.toThrow("REDIS_NOT_DEDICATED");
  });
  it("should refuse a Redis whose INFO has no Keyspace section", async () => {
    await expect(assertRedisHoldsOnlyRehearsal(redisHolding([[]], "# Server\r\nredis_version:7.4.0\r\n"))).rejects.toThrow("REDIS_NOT_DEDICATED");
  });
  it("should read databases from the Keyspace section only", async () => {
    const info = "# Server\r\ndb9:not-a-keyspace-line\r\n\r\n# Keyspace\r\ndb0:keys=1,expires=0,avg_ttl=0\r\n";
    await expect(assertRedisHoldsOnlyRehearsal(redisHolding([[own("meta")]], info))).resolves.toBeUndefined();
  });
  it("should stop reading at the section after Keyspace", async () => {
    const info = "# Keyspace\r\ndb0:keys=1,expires=0,avg_ttl=0\r\n\r\n# Later\r\ndb7:not-a-keyspace-line\r\n";
    await expect(assertRedisHoldsOnlyRehearsal(redisHolding([[own("meta")]], info))).resolves.toBeUndefined();
  });
  it("should refuse keys in any other database", async () => {
    const keyspace = "# Keyspace\r\ndb0:keys=1,expires=0,avg_ttl=0\r\ndb3:keys=9,expires=0,avg_ttl=0\r\n";
    await expect(assertRedisHoldsOnlyRehearsal(redisHolding([[own("meta")]], keyspace))).rejects.toThrow("REDIS_NOT_DEDICATED");
  });
  it("should refuse a Redis holding more keys than a rehearsal writes", async () => {
    const keys = Array.from({ length: REHEARSAL_KEY_BUDGET + 1 }, (_, index) => own(`${index}`));
    await expect(assertRedisHoldsOnlyRehearsal(redisHolding([keys]))).rejects.toThrow("REDIS_NOT_DEDICATED");
  });
  it("should name the queue the execution worker really uses", () => {
    expect(readFileSync(`${root}server/execution/worker.ts`, "utf8")).toContain(JSON.stringify(REHEARSAL_QUEUE));
  });
  it("should check before either script first writes to Redis", () => {
    for (const name of ["execution-crash-rehearsal", "execution-crash-child"]) {
      const text = source(name);
      const queues = text.match(/new Queue\([^;]*\);/g) ?? [];
      expect(queues.length).toBeGreaterThan(0);
      for (const queue of queues) expect(queue).toContain("skipMetasUpdate: true");
      const checked = text.indexOf("await assertRedisHoldsOnlyRehearsal(");
      expect(checked).toBeGreaterThan(-1);
      const firstWrite = name === "execution-crash-rehearsal" ? text.indexOf(".obliterate(") : text.indexOf("createExecutionWorker(");
      expect(checked).toBeLessThan(firstWrite);
    }
    const parent = source("execution-crash-rehearsal");
    expect(parent.indexOf("await assertRedisHoldsOnlyRehearsal(")).toBeLessThan(parent.indexOf("try {"));
  });
});
