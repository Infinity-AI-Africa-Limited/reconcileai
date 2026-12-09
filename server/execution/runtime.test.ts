import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const factories = vi.hoisted(() => ({ pool: vi.fn(), source: vi.fn(), store: vi.fn() }));
vi.mock("../dbSession", () => ({ createAppPool: factories.pool }));
vi.mock("./source", () => ({ createApplicationExecutionSource: factories.source }));
vi.mock("./store", () => ({ createSqlExecutionStore: factories.store }));

beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); });
afterEach(() => vi.unstubAllEnvs());

describe("when the durable investigation runtime is imported", () => {
  it("should neither open a pool nor construct a source on import", async () => {
    vi.stubEnv("RECONCILE_EXECUTION_ENABLED", "false");
    await import("./runtime");
    expect(factories.pool).not.toHaveBeenCalled();
    expect(factories.source).not.toHaveBeenCalled();
    expect(factories.store).not.toHaveBeenCalled();
  });
  it("should return disabled before using any runtime dependency", async () => {
    vi.stubEnv("RECONCILE_EXECUTION_ENABLED", "false");
    const { getExecutionService } = await import("./runtime");
    expect(getExecutionService()).toBeNull();
    expect(factories.pool).not.toHaveBeenCalled();
    expect(factories.source).not.toHaveBeenCalled();
  });
  it("should refuse invalid enrollment before opening a pool", async () => {
    vi.stubEnv("RECONCILE_EXECUTION_ENABLED", "true");
    vi.stubEnv("RECONCILE_EXECUTION_TENANTS", "invalid");
    const { getExecutionService } = await import("./runtime");
    expect(getExecutionService()).toBeNull();
    expect(factories.pool).not.toHaveBeenCalled();
  });
  it("should fail closed for enabled enrollment without database configuration", async () => {
    vi.stubEnv("RECONCILE_EXECUTION_ENABLED", "true");
    vi.stubEnv("RECONCILE_EXECUTION_TENANTS", "42");
    vi.stubEnv("RECONCILE_EXECUTION_OPERATORS", "42:7");
    vi.stubEnv("DATABASE_URL", "");
    const { getExecutionService } = await import("./runtime");
    expect(getExecutionService).toThrow("UNAVAILABLE");
    expect(factories.pool).not.toHaveBeenCalled();
    expect(factories.source).not.toHaveBeenCalled();
  });
});
