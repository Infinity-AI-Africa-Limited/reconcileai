import { describe, expect, it, vi } from "vitest";
import type { JobHandler, JobQueue, QueueCreateOptions } from "../jobQueue";
import { ApplicationLifecycle } from "../maintenance/lifecycle";
import { readExecutionEnrollment } from "./access";
import { admitRun, claimRun } from "./core";
import { MemoryExecutionStore } from "./store";
import { createExecutionWorker, type ExecutionWake } from "./worker";
import { executionWorkerRunning } from "./workerRegistry";

const enrollment = () => readExecutionEnrollment({ RECONCILE_EXECUTION_ENABLED: "true", RECONCILE_EXECUTION_TENANTS: "42", RECONCILE_EXECUTION_OPERATORS: "42:7" });
function fixture() {
  const store = new MemoryExecutionStore();
  const lifecycle = new ApplicationLifecycle();
  const processOne = vi.fn().mockResolvedValue(undefined);
  const enqueue = vi.fn().mockResolvedValue(undefined);
  const close = vi.fn().mockResolvedValue(undefined);
  let handler!: JobHandler<ExecutionWake>;
  let options!: QueueCreateOptions<ExecutionWake>;
  const queue: JobQueue<ExecutionWake> = { backend: "bullmq", enqueue, close, stats: async () => ({ backend: "bullmq", durable: true }) };
  const queueFactory = vi.fn(async (_name: string, fn: JobHandler<ExecutionWake>, opts: QueueCreateOptions<ExecutionWake>) => { handler = fn; options = opts; return queue; });
  const run = admitRun({ id: "run-1", organizationId: 42, actorId: 7, requestKey: "admission-1", now: 1000, deadlineAt: 100_000, snapshot: { schemaVersion: 1, kind: "completed_job", organizationId: 42, jobId: 9, sourceRevision: "a".repeat(64), engineVersion: "b".repeat(64), currency: "NGN", sourceCount: 10, targetCount: 10, matchedCount: 9, exceptionCount: 1, exceptionIds: [12] } });
  const start = () => createExecutionWorker({ store, lifecycle, service: { processOne }, enrollment, workerId: "worker-1", now: () => 40_000, queueFactory });
  return { store, lifecycle, processOne, enqueue, close, queueFactory, run, start, handler: () => handler, options: () => options };
}

describe("when the explicit execution worker is not activated", () => {
  it("should refuse disabled startup before constructing any queue", async () => {
    const f = fixture();
    await expect(createExecutionWorker({ store: f.store, service: { processOne: f.processOne }, enrollment: () => readExecutionEnrollment({}), queueFactory: f.queueFactory })).rejects.toThrow("worker unavailable");
    expect(f.queueFactory).not.toHaveBeenCalled();
  });
  it("should require durable unique bounded queue delivery and reject memory fallback", async () => {
    const f = fixture();
    const worker = await f.start();
    expect(f.options()).toMatchObject({ requireDurable: true, uniqueJobNames: true, attempts: 3, concurrency: 1, replaceFailedOnEnqueue: true });
    await worker.close();
    const memory: JobQueue<ExecutionWake> = { backend: "in-process", enqueue: f.enqueue, close: f.close, stats: async () => ({ backend: "in-process", durable: false }) };
    await expect(createExecutionWorker({ store: f.store, service: { processOne: f.processOne }, enrollment, queueFactory: async () => memory })).rejects.toThrow("worker unavailable");
    expect(f.close).toHaveBeenCalledTimes(2);
  });
});

describe("when SQL outbox delivery is retried", () => {
  it("should mark acceptance only after enqueue and preserve unknown timeout for same-name retry", async () => {
    const f = fixture();
    await f.store.create(f.run);
    const worker = await f.start();
    f.enqueue.mockRejectedValueOnce(new Error("synthetic timeout"));
    await expect(worker.tick()).rejects.toThrow("synthetic timeout");
    expect(await f.store.pendingOutbox()).toHaveLength(1);
    const originalName = f.enqueue.mock.calls[0][0];
    await expect(worker.tick()).resolves.toMatchObject({ dispatched: 1 });
    expect(f.enqueue.mock.calls[1][0]).toBe(originalName);
    expect(await f.store.pendingOutbox()).toHaveLength(0);
    expect(f.processOne).not.toHaveBeenCalled();
    await worker.close();
  });
  it("should wake expired leases from durable state after all outbox rows are marked", async () => {
    const f = fixture();
    await f.store.create(f.run);
    await f.store.transact(42, f.run.id, run => claimRun(run, { workerId: "crashed", now: 1000, leaseMs: 30_000, expectedVersion: run.revision }));
    for (const entry of await f.store.pendingOutbox()) await f.store.markDispatched(entry.id);
    const worker = await f.start();
    expect(await worker.tick()).toEqual({ dispatched: 0, recovered: 1 });
    expect(f.enqueue).toHaveBeenCalledWith(expect.stringMatching(/^recover-42-run-1-2$/), { organizationId: 42, runId: "run-1" });
    await worker.close();
  });
  it("should pass only tenant and run wake metadata into the service and reject malformed delivery", async () => {
    const f = fixture();
    const worker = await f.start();
    await f.handler()({ name: "event-1", data: { organizationId: 42, runId: "run-1" }, attempt: 1 });
    expect(f.processOne).toHaveBeenCalledWith(42, "run-1", "worker-1");
    await expect(f.handler()({ name: "event-2", data: { organizationId: 0, runId: "run-1" }, attempt: 1 })).rejects.toThrow("worker unavailable");
    expect(f.processOne).toHaveBeenCalledTimes(1);
    await worker.close();
  });
});

describe("when maintenance or close fences the producer", () => {
  it("should coalesce concurrent ticks and await the tracked tick before queue close", async () => {
    const f = fixture();
    await f.store.create(f.run);
    let release!: () => void;
    f.enqueue.mockImplementationOnce(() => new Promise<void>(resolve => { release = resolve; }));
    const worker = await f.start();
    const first = worker.tick();
    expect(worker.tick()).toBe(first);
    await vi.waitFor(() => expect(f.enqueue).toHaveBeenCalledTimes(1));
    const closing = worker.close();
    expect(f.close).not.toHaveBeenCalled();
    release();
    await first;
    await closing;
    expect(f.close).toHaveBeenCalledTimes(1);
    await expect(worker.tick()).rejects.toThrow("worker unavailable");
  });
  it("should refuse new ticks and deliveries after lifecycle stop", async () => {
    const f = fixture();
    const worker = await f.start();
    f.lifecycle.beginDrain();
    await expect(worker.tick()).rejects.toThrow("worker unavailable");
    await expect(f.handler()({ name: "late", data: { organizationId: 42, runId: "run-1" }, attempt: 1 })).rejects.toThrow("worker unavailable");
    expect(f.processOne).not.toHaveBeenCalled();
    await worker.close();
  });
});

describe("when the service asks whether a worker is running", () => {
  it("should say so from the worker's start until the lifecycle stops it", async () => {
    const f = fixture();
    expect(executionWorkerRunning()).toBe(false);
    const worker = await f.start();
    expect(executionWorkerRunning()).toBe(true);
    f.lifecycle.beginDrain();
    expect(executionWorkerRunning()).toBe(false);
    await worker.close();
    expect(executionWorkerRunning()).toBe(false);
  });
  it("should stop saying so once the worker closes", async () => {
    const f = fixture();
    const worker = await f.start();
    await worker.close();
    expect(executionWorkerRunning()).toBe(false);
  });
  it("should never say so for a worker that could not start", async () => {
    const f = fixture();
    const memory: JobQueue<ExecutionWake> = { backend: "in-process", enqueue: f.enqueue, close: f.close, stats: async () => ({ backend: "in-process", durable: false }) };
    await expect(createExecutionWorker({ store: f.store, service: { processOne: f.processOne }, enrollment, queueFactory: async () => memory })).rejects.toThrow("worker unavailable");
    expect(executionWorkerRunning()).toBe(false);
  });
  it("should never say so for a worker the application stopped while it was starting", async () => {
    const f = fixture();
    f.queueFactory.mockImplementationOnce(async () => {
      f.lifecycle.beginDrain();
      return { backend: "bullmq", enqueue: f.enqueue, close: f.close, stats: async () => ({ backend: "bullmq", durable: true }) };
    });
    const worker = await f.start();
    expect(executionWorkerRunning()).toBe(false);
    await worker.close();
  });
  it("should keep saying so while another worker in the process still runs", async () => {
    const a = fixture(), b = fixture();
    const first = await a.start();
    const second = await b.start();
    await first.close();
    expect(executionWorkerRunning()).toBe(true);
    await second.close();
    expect(executionWorkerRunning()).toBe(false);
  });
});
