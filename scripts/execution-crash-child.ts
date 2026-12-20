/** Synthetic-only subprocess; never an application bootstrap or deployment entry point. */
import { lstatSync } from "node:fs";
import { createPool } from "mysql2/promise";
import { Queue } from "bullmq";
import { createSqlExecutionStore, type ExecutionStore } from "../server/execution/store";
import { ExecutionService } from "../server/execution/service";
import { createExecutionWorker } from "../server/execution/worker";
import { executionWorkerRunning } from "../server/execution/workerRegistry";
import { createQueue } from "../server/jobQueue";
import { ApplicationLifecycle } from "../server/maintenance/lifecycle";
import type { CompletedJobSnapshot } from "../shared/durableExecution";
import { REHEARSAL_QUEUE, assertRedisHoldsOnlyRehearsal } from "./execution-crash-fixture";

export type CrashCheckpoint = "enqueue" | "prepared" | "dispatched" | "checkpoint" | "resume";

const socket = "/tmp/rai-exec-mysql/mysql.sock";
const database = "reconcileai_execution_crash_synthetic";
const phase = process.argv[2];
const runId = process.argv[3];
const allowedPhases = ["enqueue", "prepared", "dispatched", "checkpoint", "resume"];
if (process.env.EXECUTION_REHEARSAL !== "synthetic-only-20261210"
  || process.env.EXECUTION_TEST_MYSQL_SOCKET !== socket
  || process.env.REDIS_URL !== "redis://127.0.0.1:16379" || process.env.DATABASE_URL !== undefined
  || !allowedPhases.includes(phase) || !/^crash-[a-z]+$/.test(runId)) throw new Error("SYNTHETIC_GUARD_FAILED");
for (const file of ["/tmp/rai-exec-mysql", socket]) {
  const stat = lstatSync(file);
  if (stat.isSymbolicLink() || stat.uid !== process.getuid?.()) throw new Error("UNSAFE_SOCKET");
}
const pool = createPool({ socketPath: socket, user: "root", database, connectionLimit: 4, multipleStatements: false });
const [[networking]] = await pool.query<Array<{ skip_networking: number }> & import("mysql2").RowDataPacket[]>("SELECT @@skip_networking AS skip_networking");
if (networking.skip_networking !== 1) throw new Error("NETWORKING_NOT_DISABLED");
// The worker below writes to and consumes from this Redis, so it must be the
// rehearsal's own before the worker exists (execution-crash-fixture.ts).
const probe = new Queue(REHEARSAL_QUEUE, { connection: { host: "127.0.0.1", port: 16379 }, skipMetasUpdate: true });
try { await assertRedisHoldsOnlyRehearsal(await probe.client); } finally { await probe.close(); }
const raw = createSqlExecutionStore(pool);
let stopped = false;
function checkpoint(label: string): void {
  if (stopped || phase !== label) return;
  stopped = true;
  process.send?.({ type: "checkpoint", phase: label });
  process.kill(process.pid, "SIGSTOP");
}
const store = new Proxy(raw, {
  get(target, property, receiver) {
    if (property === "transact") return (async (...args: Parameters<ExecutionStore["transact"]>) => {
      const result = await target.transact(...args);
      const latest = result.attempts.at(-1);
      if (latest?.outcome === "prepared") checkpoint("prepared");
      if (latest?.outcome === "dispatched") checkpoint("dispatched");
      if (result.steps.some(step => step.status === "completed")) checkpoint("checkpoint");
      return result;
    }) satisfies ExecutionStore["transact"];
    const value: unknown = Reflect.get(target, property, receiver);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
const snapshot: CompletedJobSnapshot = { schemaVersion: 1, kind: "completed_job", organizationId: 201, jobId: 77, sourceRevision: "synthetic-v1", engineVersion: "synthetic", currency: "NGN", sourceCount: 3, targetCount: 3, matchedCount: 2, exceptionCount: 1, exceptionIds: [71] };
const enrollment = () => ({ enabled: true, tenants: new Set([201]), operators: new Set(["201:15"]) });
let now = 1000;
const service = new ExecutionService({ store, source: {
  actor: async () => ({ id: 15, organizationId: 201, role: "operations", isActive: true, isGuest: false, isReadOnly: false }),
  snapshot: async () => snapshot,
}, enrollment, workerRunning: executionWorkerRunning, now: () => now });
const worker = await createExecutionWorker({ store, service: { processOne: async (...args) => {
  if (phase === "enqueue") await new Promise<void>(() => undefined);
  return service.processOne(...args);
} }, enrollment, workerId: `synthetic-${phase}`, now: () => now, lifecycle: new ApplicationLifecycle(),
  queueFactory: async (name, handler, options) => {
    const queue = await createQueue(name, handler, options);
    return { backend: queue.backend, close: () => queue.close(), stats: () => queue.stats(), remove: queue.remove?.bind(queue),
      enqueue: async (...args) => { await queue.enqueue(...args); checkpoint("enqueue"); } };
  },
});
process.send?.({ type: "ready" });
try {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    // The synthetic clock advances lease expiry without changing production policy.
    if (phase === "resume") now = 40000;
    await worker.tick();
    const run = await raw.get(201, runId);
    if (phase === "resume" && run?.state === "needs_review") {
      process.send?.({ type: "finished", revision: run.revision });
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
} finally {
  await worker.close();
  await pool.end();
}
