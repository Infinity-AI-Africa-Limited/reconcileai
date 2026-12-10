import { describe, it, expect } from "vitest";
import { executionAccess, readExecutionEnrollment, type ExecutionActor } from "./access";
const actor: ExecutionActor = { id: 17, organizationId: 4, role: "operations", isActive: true, isGuest: false, isReadOnly: false };
const config = () => readExecutionEnrollment({ RECONCILE_EXECUTION_ENABLED: "true", RECONCILE_EXECUTION_TENANTS: "4", RECONCILE_EXECUTION_OPERATORS: "4:17" });
describe("when execution enrollment is evaluated", () => {
  it("should remain disabled by default and reject malformed controls", () => {
    expect(executionAccess(actor, readExecutionEnrollment({})).enabled).toBe(false);
    expect(readExecutionEnrollment({ RECONCILE_EXECUTION_ENABLED: "true", RECONCILE_EXECUTION_TENANTS: "4,0" }).enabled).toBe(false);
    expect(readExecutionEnrollment({ RECONCILE_EXECUTION_ENABLED: "true", RECONCILE_EXECUTION_TENANTS: "4", RECONCILE_EXECUTION_OPERATORS: "*" }).enabled).toBe(false);
  });
  it("should require a named enrolled operator rather than a role", () => {
    expect(executionAccess(actor, config()).canOperate).toBe(true);
    expect(executionAccess({ ...actor, id: 18, role: "admin" }, config()).canOperate).toBe(false);
    expect(executionAccess({ ...actor, role: "super_admin" }, config()).canOperate).toBe(false);
  });
  it("should reject missing, inactive, guest, cross-tenant and unenrolled accounts", () => {
    expect(executionAccess(null, config()).enabled).toBe(false);
    expect(executionAccess({ ...actor, isActive: false }, config()).enabled).toBe(false);
    expect(executionAccess({ ...actor, isGuest: true }, config()).enabled).toBe(false);
    expect(executionAccess({ ...actor, organizationId: null }, config()).enabled).toBe(false);
    expect(executionAccess(actor, config(), 5).enabled).toBe(false);
    expect(executionAccess({ ...actor, organizationId: 5 }, config()).enabled).toBe(false);
  });
  it("should permit read-only viewing without mutation or implicit checking authority", () => {
    const access = executionAccess({ ...actor, isReadOnly: true }, config());
    expect(access.enabled).toBe(true); expect(access.canOperate).toBe(false);
    expect(executionAccess({ ...actor, role: "cfo" }, config()).canOperate).toBe(false);
    expect(executionAccess({ ...actor, role: "compliance" }, config()).canOperate).toBe(false);
  });
});
