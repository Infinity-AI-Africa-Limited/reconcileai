/**
 * The execution workers running in this process. Until one runs, the service
 * reports the feature off to people (`ExecutionService.access`), so switching
 * the flags on before a worker exists cannot admit a review nothing will run.
 *
 * In-process on purpose. A deployment that runs its worker in another process
 * must give the web process a shared signal before activation; until then the
 * feature stays off there, which is the safe direction.
 */
const running = new Set<symbol>();

/** Marks a worker running; the returned function marks it stopped (twice is harmless). */
export function registerExecutionWorker(): () => void {
  const registration = Symbol("execution-worker");
  running.add(registration);
  return () => {
    running.delete(registration);
  };
}

export function executionWorkerRunning(): boolean {
  return running.size > 0;
}
