import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const factories = vi.hoisted(() => ({ pool: vi.fn(), source: vi.fn(), store: vi.fn(), getDb: vi.fn() }));
vi.mock("../dbSession", () => ({ createAppPool: factories.pool }));
vi.mock("../db", () => ({ getDb: factories.getDb }));
vi.mock("./source", () => ({ createApplicationExecutionSource: factories.source }));
vi.mock("./store", () => ({ createSqlExecutionStore: factories.store }));

beforeEach(() => { vi.resetModules(); vi.clearAllMocks(); });
afterEach(() => vi.unstubAllEnvs());

describe("when the durable investigation runtime is imported", () => {
  it("should neither open a pool nor construct a source on import", async () => {
    vi.stubEnv("RECONCILE_EXECUTION_ENABLED", "false");
    await import("./runtime");
    expect(factories.pool).not.toHaveBeenCalled();
    expect(factories.getDb).not.toHaveBeenCalled();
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

describe("when the durable investigation runtime is enabled", () => {
  beforeEach(() => {
    factories.getDb.mockReset();
    vi.stubEnv("RECONCILE_EXECUTION_ENABLED", "true");
    vi.stubEnv("RECONCILE_EXECUTION_TENANTS", "42");
    vi.stubEnv("RECONCILE_EXECUTION_OPERATORS", "42:7");
    // Never connected to: the server's database handle is mocked.
    vi.stubEnv("DATABASE_URL", "mysql://unused.invalid/test");
  });
  /** What getDb() hands back: a drizzle handle whose $client is the server's pool. */
  function serverDatabase() {
    const promisePool = { name: "the server's pool" };
    return { promisePool, $client: { promise: vi.fn(() => promisePool) } };
  }
  async function storePool(): Promise<() => Promise<unknown>> {
    const { getExecutionService } = await import("./runtime");
    expect(getExecutionService()).not.toBeNull();
    expect(factories.store).toHaveBeenCalledTimes(1);
    return factories.store.mock.calls[0][0];
  }

  it("should run on the server's own pool and never open one of its own", async () => {
    const server = serverDatabase();
    factories.getDb.mockResolvedValue(server);
    const pool = await storePool();
    // Nothing is looked up, let alone connected, until a query needs it.
    expect(factories.getDb).not.toHaveBeenCalled();
    await expect(pool()).resolves.toBe(server.promisePool);
    await expect(pool()).resolves.toBe(server.promisePool);
    expect(server.$client.promise).toHaveBeenCalledTimes(1);
    expect(factories.pool).not.toHaveBeenCalled();
  });
  it("should follow the server to its new pool after the server resets its connection", async () => {
    const before = serverDatabase(), after = serverDatabase();
    factories.getDb.mockResolvedValueOnce(before).mockResolvedValueOnce(after);
    const pool = await storePool();
    await expect(pool()).resolves.toBe(before.promisePool);
    await expect(pool()).resolves.toBe(after.promisePool);
  });
  it("should report the store unavailable while the server has no database", async () => {
    factories.getDb.mockResolvedValue(null);
    const pool = await storePool();
    await expect(pool()).rejects.toThrow("UNAVAILABLE");
  });
  it("should stay off for people until a worker in this process has started", async () => {
    const actor = vi.fn(async () => ({ id: 7, organizationId: 42, role: "operations", isActive: true, isGuest: false, isReadOnly: false }));
    factories.source.mockReturnValueOnce({ actor });
    const { getExecutionService } = await import("./runtime");
    const { registerExecutionWorker } = await import("./workerRegistry");
    const service = getExecutionService()!;
    const notRunning = { enabled: false, canOperate: false, reason: "Durable investigations are not running: no worker has started." };
    await expect(service.access(7, 42)).resolves.toMatchObject(notRunning);
    expect(actor).not.toHaveBeenCalled();
    const stop = registerExecutionWorker();
    await expect(service.access(7, 42)).resolves.toMatchObject({ enabled: true, canOperate: true, reason: null });
    stop();
    await expect(service.access(7, 42)).resolves.toMatchObject(notRunning);
  });
});
