import type { Pool } from "mysql2/promise";
import { readExecutionEnrollment } from "./access";
import { createApplicationExecutionSource } from "./source";
import { ExecutionService, ExecutionServiceError } from "./service";
import { createSqlExecutionStore } from "./store";
import { executionWorkerRunning } from "./workerRegistry";

const promisePools = new WeakMap<object, Pool>();
/**
 * The pool the rest of the server uses (`getDb()`), never a second one: the
 * feature's queries share the server's connections rather than adding their
 * own. Looked up on each use, so after `resetDb()` the store follows the server
 * to its new pool. The source adapter reads through the same `getDb()`.
 */
async function applicationPool(): Promise<Pool> {
  const { getDb } = await import("../db");
  const db = await getDb();
  if (!db) throw new ExecutionServiceError("UNAVAILABLE");
  let pool = promisePools.get(db.$client);
  if (!pool) {
    pool = db.$client.promise();
    promisePools.set(db.$client, pool);
  }
  return pool;
}

let cached: ExecutionService | undefined;
export function getExecutionService(): ExecutionService | null {
  if (!readExecutionEnrollment(process.env).enabled) return null;
  if (cached) return cached;
  // Normal runtime secret use only; never log the URI or connection errors.
  // No connection or schema work here or on import: the first query opens one.
  if (!process.env.DATABASE_URL) throw new ExecutionServiceError("UNAVAILABLE");
  cached = new ExecutionService({ store: createSqlExecutionStore(applicationPool), source: createApplicationExecutionSource(), enrollment: () => readExecutionEnrollment(process.env), workerRunning: executionWorkerRunning });
  return cached;
}
