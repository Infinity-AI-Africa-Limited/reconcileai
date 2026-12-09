import { readExecutionEnrollment } from "./access";
import { createApplicationExecutionSource } from "./source";
import { ExecutionService, ExecutionServiceError } from "./service";
import { createSqlExecutionStore } from "./store";
import { createAppPool } from "../dbSession";

let cached: ExecutionService | undefined;
export function getExecutionService(): ExecutionService | null {
  if (!readExecutionEnrollment(process.env).enabled) return null;
  if (cached) return cached;
  const uri = process.env.DATABASE_URL;
  if (!uri) throw new ExecutionServiceError("UNAVAILABLE");
  // Normal runtime secret use only; never log the URI or connection errors.
  // The existing pool registry owns shutdown. No connection/schema work on import.
  const pool = createAppPool(uri).promise();
  cached = new ExecutionService({ store: createSqlExecutionStore(pool), source: createApplicationExecutionSource(), enrollment: () => readExecutionEnrollment(process.env) });
  return cached;
}
