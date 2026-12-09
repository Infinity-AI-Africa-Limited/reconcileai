import { EXECUTION_VERSION, type ExecutionAccess } from "../../shared/durableExecution";

export interface ExecutionActor {
  id: number;
  organizationId: number | null;
  role: string;
  isActive: boolean;
  isGuest: boolean;
  isReadOnly: boolean;
}
export interface ExecutionEnrollment {
  enabled: boolean;
  tenants: ReadonlySet<number>;
  operators: ReadonlySet<string>;
}
// Non-secret deployment controls. Invalid configuration disables all access.
export function readExecutionEnrollment(env: Record<string, string | undefined>): ExecutionEnrollment {
  const denied = { enabled: false, tenants: new Set<number>(), operators: new Set<string>() };
  if (env.RECONCILE_EXECUTION_ENABLED !== "true") return denied;
  const tenantTokens = (env.RECONCILE_EXECUTION_TENANTS ?? "").split(",").map(x => x.trim()).filter(Boolean);
  const operatorTokens = (env.RECONCILE_EXECUTION_OPERATORS ?? "").split(",").map(x => x.trim()).filter(Boolean);
  const id = /^[1-9]\d{0,8}$/;
  if (!tenantTokens.length || tenantTokens.some(x => !id.test(x)) || operatorTokens.some(x => !/^[1-9]\d{0,8}:[1-9]\d{0,8}$/.test(x))) return denied;
  return { enabled: true, tenants: new Set(tenantTokens.map(Number)), operators: new Set(operatorTokens) };
}
export function executionAccess(actor: ExecutionActor | null, enrollment: ExecutionEnrollment, requestedOrg?: number): ExecutionAccess {
  const result = (enabled: boolean, canOperate: boolean, reason: string | null): ExecutionAccess => ({ enabled, canOperate, reason, workflowVersion: EXECUTION_VERSION });
  if (!enrollment.enabled) return result(false, false, "Durable investigations are not activated.");
  if (!actor || !actor.isActive || actor.isGuest || !actor.organizationId || (requestedOrg !== undefined && requestedOrg !== actor.organizationId)) return result(false, false, "An active tenant account is required.");
  if (!enrollment.tenants.has(actor.organizationId)) return result(false, false, "This tenant is not enrolled in durable investigations.");
  const writer = !actor.isReadOnly && ["admin", "operations"].includes(actor.role) && enrollment.operators.has(`${actor.organizationId}:${actor.id}`);
  return result(true, writer, writer ? null : "Viewing only. A named enrolled operations owner is required to make changes.");
}
