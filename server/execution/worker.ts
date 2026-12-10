import { randomUUID } from "node:crypto";
import { createQueue, type JobHandler, type JobQueue, type QueueCreateOptions } from "../jobQueue";
import { applicationLifecycle, type ApplicationLifecycle } from "../maintenance/lifecycle";
import type { ExecutionEnrollment } from "./access";
import type { ExecutionService } from "./service";
import type { ExecutionStore } from "./store";
import { registerExecutionWorker } from "./workerRegistry";

export interface ExecutionWake { organizationId: number; runId: string }
export interface ExecutionWorkerDependencies {
  store: ExecutionStore;
  service: Pick<ExecutionService, "processOne">;
  enrollment: () => ExecutionEnrollment;
  workerId?: string;
  now?: () => number;
  lifecycle?: ApplicationLifecycle;
  queueFactory?: (name: string, handler: JobHandler<ExecutionWake>, options: QueueCreateOptions<ExecutionWake>) => Promise<JobQueue<ExecutionWake>>;
}
export class ExecutionWorkerError extends Error {
  constructor() { super("Durable investigation worker unavailable."); }
}
/** Explicit future lifecycle hook. Importing never starts work. No standalone timer or bootstrap registration. */
export async function createExecutionWorker(deps: ExecutionWorkerDependencies) {
  if (!deps.enrollment().enabled) throw new ExecutionWorkerError();
  const lifecycle = deps.lifecycle ?? applicationLifecycle;
  const now = deps.now ?? Date.now;
  const workerId = deps.workerId ?? randomUUID();
  let stopped = false;
  // People are offered the feature only while a worker runs (workerRegistry.ts).
  let unregisterWorker = () => {};
  let inFlight: Promise<{ dispatched: number; recovered: number }> | undefined;
  const unregisterStop = lifecycle.registerStop(() => { stopped = true; unregisterWorker(); });
  let queue: JobQueue<ExecutionWake>;
  try {
    queue = await (deps.queueFactory ?? createQueue)("deterministic-investigations-v1", async ({ data }) => {
      if (stopped || !deps.enrollment().enabled) throw new ExecutionWorkerError();
      if (!Number.isSafeInteger(data.organizationId) || data.organizationId <= 0 || !/^[A-Za-z0-9._-]{1,128}$/.test(data.runId)) throw new ExecutionWorkerError();
      await deps.service.processOne(data.organizationId, data.runId, workerId);
    }, { requireDurable: true, uniqueJobNames: true, replaceFailedOnEnqueue: true, attempts: 3, backoffMs: 1000, concurrency: 1 });
    // The factory's requireDurable refuses fallback. Also reject an invalid injected backend.
    if (queue.backend !== "bullmq") { await queue.close(); throw new ExecutionWorkerError(); }
  } catch { unregisterStop(); throw new ExecutionWorkerError(); }
  if (!stopped) unregisterWorker = registerExecutionWorker();

  async function dispatch() {
    if (stopped || !deps.enrollment().enabled) throw new ExecutionWorkerError();
    let dispatched = 0, recovered = 0;
    // Delivery timeout leaves the row pending. Acceptance is unknown; the same name is safe to retry.
    for (const entry of await deps.store.pendingOutbox(50)) {
      if (stopped || !deps.enrollment().enabled) break;
      await queue.enqueue(`event-${entry.id}`, { organizationId: entry.organizationId, runId: entry.runId });
      await deps.store.markDispatched(entry.id);
      dispatched++;
    }
    for (const run of await deps.store.listRecoverable(now(), 50)) {
      if (stopped || !deps.enrollment().enabled) break;
      await queue.enqueue(`recover-${run.organizationId}-${run.runId}-${run.revision}`, { organizationId: run.organizationId, runId: run.runId });
      recovered++;
    }
    return { dispatched, recovered };
  }
  return {
    /** Caller must await each bounded tick in its approved, lifecycle-owned producer loop. */
    tick(): Promise<{ dispatched: number; recovered: number }> {
      if (stopped) return Promise.reject(new ExecutionWorkerError());
      inFlight ??= lifecycle.runRoot("background", dispatch).finally(() => { inFlight = undefined; });
      return inFlight;
    },
    /** Stop acquisition through normal app drain first; close resources only after it completes. */
    async close() {
      stopped = true;
      unregisterWorker();
      await inFlight;
      await queue.close();
      unregisterStop();
    },
  };
}
