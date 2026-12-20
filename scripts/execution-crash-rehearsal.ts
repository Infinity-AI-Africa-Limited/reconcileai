/** Opt-in synthetic acceptance only. It cannot connect to an application database. */
import { strict as assert } from "node:assert";
import { lstatSync, readFileSync } from "node:fs";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createPool, type RowDataPacket } from "mysql2/promise";
import { Queue } from "bullmq";
import { createSqlExecutionStore } from "../server/execution/store";
import { admitRun } from "../server/execution/core";
import { canonicalDigest } from "../server/execution/activities";
import { REHEARSAL_QUEUE, assertRedisHoldsOnlyRehearsal } from "./execution-crash-fixture";
import type { CompletedJobSnapshot, ExecutionRun } from "../shared/durableExecution";

export interface RehearsalScenario { scenario: string; state: string; events: number; attempts: number; checkpoints: number }

const socket = "/tmp/rai-exec-mysql/mysql.sock";
const database = "reconcileai_execution_crash_synthetic";
const redis = "redis://127.0.0.1:16379";
if (process.env.EXECUTION_REHEARSAL !== "synthetic-only-20261210"
  || process.env.EXECUTION_TEST_MYSQL_SOCKET !== socket
  || process.env.REDIS_URL !== redis || process.env.DATABASE_URL !== undefined)
  throw new Error("SYNTHETIC_GUARD_FAILED");
for (const path of ["/tmp/rai-exec-mysql", socket]) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || stat.uid !== process.getuid?.()) throw new Error("UNSAFE_SOCKET");
}
const admin = createPool({ socketPath: socket, user: "root", connectionLimit: 2, multipleStatements: false });
const [rows] = await admin.query<RowDataPacket[]>("SELECT @@skip_networking AS disabled");
assert.equal(rows[0].disabled, 1);
// skipMetasUpdate: a Queue otherwise writes its meta key as it connects, before
// anything has checked which Redis answered (execution-crash-fixture.ts).
const inspector = new Queue(REHEARSAL_QUEUE, { connection: { host: "127.0.0.1", port: 16379 }, skipMetasUpdate: true });
// Before the try: its finally obliterates the queue, so a refused Redis must never reach it.
await assertRedisHoldsOnlyRehearsal(await inspector.client);
const children = new Set<ChildProcess>();
const results: RehearsalScenario[] = [];
const snapshot: CompletedJobSnapshot = { schemaVersion: 1, kind: "completed_job", organizationId: 201, jobId: 77, sourceRevision: "synthetic-v1", engineVersion: "synthetic", currency: "NGN", sourceCount: 3, targetCount: 3, matchedCount: 2, exceptionCount: 1, exceptionIds: [71] };
function start(phase: string, runId: string) {
  const child = fork(fileURLToPath(new URL("./execution-crash-child.ts", import.meta.url)), [phase, runId], {
    execArgv: ["--import", "tsx"],
    env: { PATH: process.env.PATH, HOME: "/tmp", NODE_ENV: "test", EXECUTION_REHEARSAL: "synthetic-only-20261210", EXECUTION_TEST_MYSQL_SOCKET: socket, REDIS_URL: redis },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  children.add(child);
  const messages: Array<Record<string, unknown>> = [];
  child.on("message", message => { if (message && typeof message === "object") messages.push(message as Record<string, unknown>); });
  child.on("exit", () => children.delete(child));
  return { child, async wait(type: string, limit = 25000) {
    const until = Date.now() + limit;
    while (Date.now() < until) {
      const found = messages.find(message => message.type === type);
      if (found) return found;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("CHILD_EXITED_BEFORE_CHECKPOINT");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error("CHILD_CHECKPOINT_TIMEOUT");
  } };
}
async function terminate(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const finished = new Promise<void>(resolve => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await Promise.race([finished, new Promise<never>((_, reject) => setTimeout(() => reject(new Error("CHILD_KILL_TIMEOUT")), 5000).unref())]);
}
async function waitExit(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await Promise.race([new Promise<void>(resolve => child.once("exit", () => resolve())), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("CHILD_EXIT_TIMEOUT")), 10000).unref())]);
  assert.equal(child.exitCode, 0);
}
function prefixPreserved(before: ExecutionRun, after: ExecutionRun) {
  assert.equal(canonicalDigest(before.events), canonicalDigest(after.events.slice(0, before.events.length)));
  assert.equal(canonicalDigest(before.evidence), canonicalDigest(after.evidence.slice(0, before.evidence.length)));
  for (const step of before.steps.filter(item => item.status === "completed")) {
    assert.equal(after.steps.find(item => item.key === step.key)?.outputDigest, step.outputDigest);
  }
}
let pool: ReturnType<typeof createPool> | undefined;
try {
  // The database and queue are private fixture namespaces, never a URL-selected target.
  await admin.query(`CREATE DATABASE IF NOT EXISTS ${database}`);
  pool = createPool({ socketPath: socket, user: "root", database, connectionLimit: 8, multipleStatements: false });
  const schema = readFileSync(fileURLToPath(new URL("../docs/execution/SCHEMA_REVIEW.sql", import.meta.url)), "utf8").replace(/^--.*$/gm, "");
  for (const statement of schema.split(";").map(text => text.trim()).filter(Boolean)) await pool.query(statement);
  const store = createSqlExecutionStore(pool);
  for (const phase of ["enqueue", "prepared", "dispatched", "checkpoint"]) {
    await inspector.obliterate({ force: true });
    const runId = `crash-${phase}`;
    await store.create(admitRun({ id: runId, organizationId: 201, requestKey: `request-${phase}`, snapshot, actorId: 15, now: 1000, deadlineAt: 100000 }));
    const crashing = start(phase, runId);
    await crashing.wait("checkpoint");
    await terminate(crashing.child);
    const before = await store.get(201, runId);
    assert.ok(before);
    if (phase === "enqueue") assert.ok((await store.pendingOutbox(50)).some(entry => entry.runId === runId));
    if (phase === "prepared" || phase === "dispatched") assert.equal(before.attempts.at(-1)?.outcome, phase);
    if (phase === "checkpoint") assert.equal(before.steps[0].status, "completed");
    const resuming = start("resume", runId);
    await resuming.wait("finished");
    await waitExit(resuming.child);
    const after = await store.get(201, runId);
    assert.ok(after);
    assert.equal(after.state, "needs_review");
    assert.equal(after.steps.filter(step => step.status === "completed").length, 3);
    assert.equal(after.attempts.filter(attempt => attempt.outcome === "succeeded").length, 3);
    assert.equal(after.reviewPack?.financialAuthority, "none");
    prefixPreserved(before, after);
    results.push({ scenario: `kill_after_${phase}`, state: after.state, events: after.events.length, attempts: after.attempts.length, checkpoints: after.evidence.filter(item => item.kind === "checkpoint").length });
  }
  // Real duplicate worker processes must still publish exactly one outcome per step.
  await inspector.obliterate({ force: true });
  const runId = "crash-competing";
  await store.create(admitRun({ id: runId, organizationId: 201, requestKey: "request-competing", snapshot, actorId: 15, now: 1000, deadlineAt: 100000 }));
  const workers = [start("resume", runId), start("resume", runId)];
  await Promise.all(workers.map(worker => worker.wait("finished")));
  await Promise.all(workers.map(worker => waitExit(worker.child)));
  const final = await store.get(201, runId);
  assert.ok(final);
  assert.equal(final.state, "needs_review");
  assert.equal(final.attempts.filter(attempt => attempt.outcome === "succeeded").length, 3);
  results.push({ scenario: "two_real_workers", state: final.state, events: final.events.length, attempts: final.attempts.length, checkpoints: final.evidence.filter(item => item.kind === "checkpoint").length });
  console.log(JSON.stringify({ result: "pass", syntheticOnly: true, scenarios: results, financialAuthority: "none", modelCalls: 0 }, null, 2));
} finally {
  await Promise.all([...children].map(terminate));
  await inspector.obliterate({ force: true }).catch(() => undefined);
  await inspector.close();
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS ${database}`);
  await admin.end();
}
