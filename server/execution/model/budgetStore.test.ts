import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryBudgetStore, createSqlBudgetStore } from "./budgetStore";
import {
  BudgetError,
  zeroBudget,
  type BudgetStore,
  type BudgetVector,
  type ReserveBudget,
} from "./budget";
import type { Pool } from "mysql2/promise";
const limits = (n = 100): BudgetVector => ({
  costMicros: n,
  inputTokens: n,
  outputTokens: n,
  calls: n,
});
const request = (
  invocationKey = "call-1",
  runId = "run-1",
  overrides: Partial<ReserveBudget> = {}
): ReserveBudget => ({
  organizationId: 201,
  periodId: "period-1",
  runId,
  invocationKey,
  requestDigest: "a".repeat(64),
  requested: { costMicros: 10, inputTokens: 10, outputTokens: 10, calls: 1 },
  now: 1000,
  ...overrides,
});
const key = { organizationId: 201, invocationKey: "call-1" };
const settlement = {
  ...key,
  actual: { costMicros: 7, inputTokens: 6, outputTokens: 5, calls: 1 },
  receiptDigest: "b".repeat(64),
  receipt: { schemaVersion: 1, disposition: "synthetic" },
};
describe("test-only memory model budget store", () => {
  let store: BudgetStore;
  beforeEach(async () => {
    store = createMemoryBudgetStore();
    await store.provisionTenant({
      organizationId: 201,
      periodId: "period-1",
      startsAt: 1000,
      endsAt: 2000,
      limits: limits(),
    });
    await store.provisionRun({
      organizationId: 201,
      periodId: "period-1",
      runId: "run-1",
      limits: limits(),
    });
  });
  it("when provisioning is repeated should preserve counters and reject replacement limits or periods", async () => {
    await store.reserve(request());
    const input = {
      organizationId: 201,
      periodId: "period-1",
      startsAt: 1000,
      endsAt: 2000,
      limits: limits(),
    };
    expect((await store.provisionTenant(input)).held.costMicros).toBe(10);
    await expect(
      store.provisionTenant({ ...input, limits: limits(101) })
    ).rejects.toMatchObject({ code: "PROVISION_CONFLICT" });
    await expect(
      store.provisionRun({
        organizationId: 201,
        periodId: "period-1",
        runId: "run-1",
        limits: limits(101),
      })
    ).rejects.toMatchObject({ code: "PROVISION_CONFLICT" });
  });
  it("when many requests compete across runs should enforce every shared dimension", async () => {
    for (const dimension of [
      "costMicros",
      "inputTokens",
      "outputTokens",
      "calls",
    ] as const) {
      const periodId = `period-${dimension}`;
      const tenantLimits = {
        ...limits(),
        [dimension]: dimension === "calls" ? 5 : 50,
      };
      await store.provisionTenant({
        organizationId: 201,
        periodId,
        startsAt: 1000,
        endsAt: 2000,
        limits: tenantLimits,
      });
      for (let index = 0; index < 20; index++)
        await store.provisionRun({
          organizationId: 201,
          periodId,
          runId: `${dimension}-${index}`,
          limits: limits(),
        });
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, index) =>
          store.reserve(
            request(`${dimension}-call-${index}`, `${dimension}-${index}`, {
              periodId,
            })
          )
        )
      );
      expect(
        results.filter(result => result.status === "fulfilled")
      ).toHaveLength(5);
      expect(
        results
          .filter(result => result.status === "rejected")
          .every(
            result =>
              result.status === "rejected" &&
              result.reason.code === "BUDGET_EXCEEDED"
          )
      ).toBe(true);
      expect((await store.getTenant(201, periodId))!.held[dimension]).toBe(
        tenantLimits[dimension]
      );
    }
  });
  it("when many requests compete within one run should enforce every run dimension without partial tenant holds", async () => {
    for (const dimension of [
      "costMicros",
      "inputTokens",
      "outputTokens",
      "calls",
    ] as const) {
      const runId = `run-${dimension}`;
      await store.provisionRun({
        organizationId: 201,
        periodId: "period-1",
        runId,
        limits: { ...limits(), [dimension]: dimension === "calls" ? 1 : 10 },
      });
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, (_, index) =>
          store.reserve(request(`${dimension}-${index}`, runId))
        )
      );
      expect(
        results.filter(result => result.status === "fulfilled")
      ).toHaveLength(1);
      expect((await store.getRun(201, runId))!.held).toEqual(
        request().requested
      );
    }
    expect((await store.getTenant(201, "period-1"))!.held.costMicros).toBe(40);
  });
  it("when the same invocation is raced should reserve exactly once and reject changed digest limits or run", async () => {
    const admitted = await Promise.all(
      Array.from({ length: 20 }, () => store.reserve(request()))
    );
    expect(admitted.every(item => item.state === "reserved")).toBe(true);
    expect((await store.getTenant(201, "period-1"))!.held).toEqual(
      request().requested
    );
    await store.provisionRun({
      organizationId: 201,
      periodId: "period-1",
      runId: "run-2",
      limits: limits(),
    });
    for (const input of [
      request("call-1", "run-1", { requestDigest: "c".repeat(64) }),
      request("call-1", "run-1", {
        requested: { ...request().requested, costMicros: 11 },
      }),
      request("call-1", "run-2"),
    ])
      await expect(store.reserve(input)).rejects.toMatchObject({
        code: "REQUEST_CONFLICT",
      });
    expect((await store.getRun(201, "run-2"))!.held).toEqual(zeroBudget());
  });
  it("when dispatch is raced or replayed after uncertainty should grant invocation permission only once", async () => {
    await store.reserve(request());
    const results = await Promise.all(
      Array.from({ length: 20 }, () => store.dispatch(key))
    );
    expect(results.filter(result => result.dispatchGranted)).toHaveLength(1);
    await store.markUnknown(key);
    expect((await store.dispatch(key)).dispatchGranted).toBe(false);
    await expect(store.release(key)).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    expect((await store.getTenant(201, "period-1"))!.held).toEqual(
      request().requested
    );
    expect((await store.markUnknown(key)).state).toBe("unknown");
  });
  it("when a reserved invocation is released should remove both holds without making its identity reusable", async () => {
    await store.reserve(request());
    expect((await store.release(key)).state).toBe("released");
    await store.release(key);
    expect((await store.getTenant(201, "period-1"))!.held).toEqual(
      zeroBudget()
    );
    expect((await store.getRun(201, "run-1"))!.held).toEqual(zeroBudget());
    expect((await store.reserve(request())).state).toBe("released");
    await expect(store.dispatch(key)).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
  });
  it("when an unknown call settles later should atomically preserve its receipt and reject conflicting repeats", async () => {
    await store.reserve(request());
    await store.dispatch(key);
    await store.markUnknown(key);
    const settled = await store.settle(settlement);
    expect(settled.state).toBe("settled");
    expect(settled.receipt).toEqual(settlement.receipt);
    expect(await store.settle(settlement)).toEqual(settled);
    for (const change of [
      { actual: { ...settlement.actual, outputTokens: 6 } },
      { receiptDigest: "c".repeat(64) },
      { receipt: { disposition: "changed" } },
    ])
      await expect(
        store.settle({ ...settlement, ...change })
      ).rejects.toMatchObject({ code: "SETTLEMENT_CONFLICT" });
    expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
      settlement.actual
    );
    expect((await store.getRun(201, "run-1"))!.held).toEqual(zeroBudget());
    expect(await store.get(201, "call-1")).toEqual(settled);
    expect((await store.dispatch(key)).dispatchGranted).toBe(false);
  });
  it("when observed consumption exceeds an estimate and limits should persist overage and block new admission", async () => {
    await store.reserve(request());
    await store.dispatch(key);
    const actual = { ...settlement.actual, costMicros: 101 };
    await store.settle({ ...settlement, actual });
    expect((await store.getTenant(201, "period-1"))!.consumed.costMicros).toBe(
      101
    );
    expect((await store.getRun(201, "run-1"))!.consumed.costMicros).toBe(101);
    await expect(store.reserve(request("call-2"))).rejects.toMatchObject({
      code: "BUDGET_EXCEEDED",
    });
  });
  it("when settlement cannot safely represent consumed plus other holds should roll back with full hold retained", async () => {
    await store.reserve(request());
    await store.reserve(request("call-2"));
    await store.dispatch(key);
    await expect(
      store.settle({
        ...settlement,
        actual: { ...settlement.actual, costMicros: Number.MAX_SAFE_INTEGER },
      })
    ).rejects.toMatchObject({ code: "BUDGET_OVERFLOW" });
    expect((await store.get(201, "call-1"))!.state).toBe("dispatched");
    expect((await store.getTenant(201, "period-1"))!.held.costMicros).toBe(20);
    expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
      zeroBudget()
    );
    expect((await store.getRun(201, "run-1"))!.held.costMicros).toBe(20);
  });
  it("when admission crosses a period boundary should reject new work but settle against the pinned original period", async () => {
    await expect(
      store.reserve(request("early", "run-1", { now: 999 }))
    ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    await store.reserve(request("call-1", "run-1", { now: 1999 }));
    await expect(
      store.reserve(request("late", "run-1", { now: 2000 }))
    ).rejects.toMatchObject({ code: "PERIOD_CLOSED" });
    expect(
      (await store.reserve(request("call-1", "run-1", { now: 5000 }))).state
    ).toBe("reserved");
    await store.provisionTenant({
      organizationId: 201,
      periodId: "period-2",
      startsAt: 2000,
      endsAt: 3000,
      limits: limits(),
    });
    await store.provisionRun({
      organizationId: 201,
      periodId: "period-2",
      runId: "run-2",
      limits: limits(),
    });
    await store.dispatch(key);
    await store.settle(settlement);
    expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
      settlement.actual
    );
    expect((await store.getTenant(201, "period-2"))!.consumed).toEqual(
      zeroBudget()
    );
    await expect(
      store.reserve(
        request("call-1", "run-2", { periodId: "period-2", now: 2100 })
      )
    ).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
  });
  it("when tenants share synthetic identities should remain independent and never expose neighboring rows", async () => {
    await store.reserve(request());
    expect(await store.get(202, "call-1")).toBeNull();
    expect(await store.getTenant(202, "period-1")).toBeNull();
    expect(await store.getRun(202, "run-1")).toBeNull();
    await expect(
      store.dispatch({ ...key, organizationId: 202 })
    ).rejects.toMatchObject({ code: "RESERVATION_NOT_FOUND" });
    await store.provisionTenant({
      organizationId: 202,
      periodId: "period-1",
      startsAt: 1000,
      endsAt: 2000,
      limits: limits(),
    });
    await store.provisionRun({
      organizationId: 202,
      periodId: "period-1",
      runId: "run-1",
      limits: limits(),
    });
    await store.reserve(request("call-1", "run-1", { organizationId: 202 }));
    await store.release({ ...key, organizationId: 202 });
    expect((await store.get(201, "call-1"))!.state).toBe("reserved");
  });
  it("when supplied counters state or mutable objects attempt to alter accounting should ignore caller totals and return detached records", async () => {
    const admitted = await store.reserve({
      ...request(),
      state: "settled",
      consumed: limits(999),
    } as ReserveBudget);
    admitted.requested.costMicros = 999;
    expect((await store.get(201, "call-1"))!.requested.costMicros).toBe(10);
    expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
      zeroBudget()
    );
    await expect(
      store.reserve(request("bad", "run-1", { invocationKey: "x".repeat(192) }))
    ).rejects.toBeInstanceOf(BudgetError);
    await expect(
      store.reserve(request("bad", "run-1", { now: -1 }))
    ).rejects.toBeInstanceOf(BudgetError);
    await expect(
      store.reserve(
        request("bad", "run-1", {
          requested: { ...request().requested, calls: 2 },
        })
      )
    ).rejects.toBeInstanceOf(BudgetError);
  });
});
describe("SQL model budget failure sanitization", () => {
  it("when connection acquisition fails should not retry or expose upstream errors", async () => {
    let attempts = 0;
    const pool = {
      async getConnection() {
        attempts++;
        throw new Error("synthetic secret driver payload");
      },
    } as unknown as Pool;
    const store = createSqlBudgetStore(pool);
    await expect(store.get(201, "call-1")).rejects.toMatchObject({
      code: "STORE_UNAVAILABLE",
      message: "STORE_UNAVAILABLE",
    });
    expect(attempts).toBe(1);
  });
});

describe("public budget store descriptor hardening", () => {
  it("when a Proxy switches requested between reads should reject admission under zero-call limits without reading it", async () => {
    const store = createMemoryBudgetStore();
    await store.provisionTenant({
      organizationId: 201,
      periodId: "period-1",
      startsAt: 1000,
      endsAt: 2000,
      limits: zeroBudget(),
    });
    await store.provisionRun({
      organizationId: 201,
      periodId: "period-1",
      runId: "run-1",
      limits: zeroBudget(),
    });
    let reads = 0;
    const base = request("call-1", "run-1", {
      requested: { ...zeroBudget(), calls: 1 },
    });
    const source = new Proxy(base, {
      get(target, field, receiver) {
        if (field === "requested")
          return ++reads === 1 ? target.requested : zeroBudget();
        return Reflect.get(target, field, receiver);
      },
    });
    await expect(store.reserve(source)).rejects.toMatchObject({
      code: "BUDGET_EXCEEDED",
    });
    expect(reads).toBe(0);
    expect(await store.get(201, "call-1")).toBeNull();
    await expect(store.dispatch(key)).rejects.toMatchObject({
      code: "RESERVATION_NOT_FOUND",
    });
    expect((await store.getTenant(201, "period-1"))!.held).toEqual(
      zeroBudget()
    );
  });
  it("when all public operations receive Proxies should use recursively captured data descriptors and never property reads", async () => {
    const store = createMemoryBudgetStore();
    let reads = 0;
    const proxy = <T extends object>(value: T): T =>
      new Proxy(value, {
        get() {
          reads++;
          throw new Error("private property read");
        },
      });
    const tenant = await store.provisionTenant(
      proxy({
        organizationId: 201,
        periodId: "period-1",
        startsAt: 1000,
        endsAt: 2000,
        limits: proxy(limits()),
      })
    );
    const run = await store.provisionRun(
      proxy({
        organizationId: 201,
        periodId: "period-1",
        runId: "run-1",
        limits: proxy(limits()),
      })
    );
    expect(tenant.limits).toEqual(limits());
    expect(run.limits).toEqual(limits());
    expect(
      (
        await store.reserve(
          proxy(
            request("call-1", "run-1", {
              requested: proxy(request().requested),
            })
          )
        )
      ).requested
    ).toEqual(request().requested);
    expect((await store.dispatch(proxy({ ...key }))).dispatchGranted).toBe(
      true
    );
    expect((await store.markUnknown(proxy({ ...key }))).state).toBe("unknown");
    const settled = await store.settle(
      proxy({
        ...settlement,
        actual: proxy({ ...settlement.actual }),
        receipt: proxy({
          nested: proxy({ measured: 7 }),
          list: proxy([proxy({ safe: true })]),
        }),
      })
    );
    expect(settled.actual).toEqual(settlement.actual);
    expect(settled.receipt).toEqual({
      nested: { measured: 7 },
      list: [{ safe: true }],
    });
    await store.reserve(proxy(request("call-2")));
    expect(
      (await store.release(proxy({ ...key, invocationKey: "call-2" }))).state
    ).toBe("released");
    expect(reads).toBe(0);
    expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
      settlement.actual
    );
    expect((await store.getRun(201, "run-1"))!.held).toEqual(zeroBudget());
  });
  it("when caller-owned inputs mutate immediately after operations begin should preserve all captured identities vectors and receipts", async () => {
    const store = createMemoryBudgetStore();
    const tenant = {
      organizationId: 201,
      periodId: "period-1",
      startsAt: 1000,
      endsAt: 2000,
      limits: limits(),
    };
    const provisionTenant = store.provisionTenant(tenant);
    tenant.organizationId = 202;
    tenant.periodId = "changed";
    tenant.startsAt = 2000;
    tenant.endsAt = 1000;
    tenant.limits.calls = 0;
    expect((await provisionTenant).limits).toEqual(limits());
    const run = {
      organizationId: 201,
      periodId: "period-1",
      runId: "run-1",
      limits: limits(),
    };
    const provisionRun = store.provisionRun(run);
    run.organizationId = 202;
    run.periodId = "changed";
    run.runId = "changed";
    run.limits.calls = 0;
    expect((await provisionRun).limits).toEqual(limits());
    const admission = request();
    const reserve = store.reserve(admission);
    admission.organizationId = 202;
    admission.periodId = "changed";
    admission.runId = "changed";
    admission.invocationKey = "changed";
    admission.requestDigest = "c".repeat(64);
    admission.now = 2000;
    admission.requested.calls = 0;
    expect((await reserve).requested).toEqual(request().requested);
    const dispatchKey = { ...key };
    const dispatch = store.dispatch(dispatchKey);
    dispatchKey.organizationId = 202;
    dispatchKey.invocationKey = "changed";
    expect((await dispatch).dispatchGranted).toBe(true);
    const unknownKey = { ...key };
    const unknown = store.markUnknown(unknownKey);
    unknownKey.organizationId = 202;
    unknownKey.invocationKey = "changed";
    expect((await unknown).state).toBe("unknown");
    const measured = {
      ...settlement,
      actual: { ...settlement.actual },
      receipt: { nested: { measured: 7 }, list: [{ safe: true }] },
    };
    const settle = store.settle(measured);
    measured.organizationId = 202;
    measured.invocationKey = "changed";
    measured.receiptDigest = "c".repeat(64);
    measured.actual.costMicros = 0;
    measured.actual.calls = 0;
    measured.receipt.nested.measured = 0;
    measured.receipt.list[0].safe = false;
    expect(await settle).toMatchObject({
      actual: settlement.actual,
      receiptDigest: settlement.receiptDigest,
      receipt: { nested: { measured: 7 }, list: [{ safe: true }] },
    });
    await store.reserve(request("call-2"));
    const releaseKey = { ...key, invocationKey: "call-2" };
    const release = store.release(releaseKey);
    releaseKey.organizationId = 202;
    releaseKey.invocationKey = "changed";
    expect((await release).state).toBe("released");
    expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
      settlement.actual
    );
    expect((await store.getRun(201, "run-1"))!.held).toEqual(zeroBudget());
    expect(await store.getTenant(202, "changed")).toBeNull();
  });
  it.each(["memory", "sql"] as const)(
    "when %s captures invalid descriptors should validate each captured operation before any I/O",
    async backend => {
      const getConnection = vi.fn(async () => {
        throw new Error("unexpected SQL I/O");
      });
      const store =
        backend === "memory"
          ? createMemoryBudgetStore()
          : createSqlBudgetStore({ getConnection } as unknown as Pool);
      let reads = 0;
      const misleading = <T extends object>(value: T): T =>
        new Proxy(value, {
          get() {
            reads++;
            return 1;
          },
        });
      const invalidKey = misleading({ ...key, organizationId: 0 });
      for (const operation of [
        () =>
          store.provisionTenant(
            misleading({
              organizationId: 201,
              periodId: "period-1",
              startsAt: 1000,
              endsAt: 1000,
              limits: limits(),
            })
          ),
        () =>
          store.provisionRun(
            misleading({
              organizationId: 201,
              periodId: "period-1",
              runId: "run-1",
              limits: misleading({ ...limits(), calls: -1 }),
            })
          ),
        () =>
          store.reserve(
            misleading(
              request("call-1", "run-1", {
                requested: misleading({ ...request().requested, calls: 0 }),
              })
            )
          ),
        () => store.dispatch(invalidKey),
        () => store.markUnknown(invalidKey),
        () => store.release(invalidKey),
        () =>
          store.settle(
            misleading({
              ...settlement,
              actual: misleading({ ...settlement.actual, calls: 0 }),
            })
          ),
        () =>
          store.settle(
            misleading({
              ...settlement,
              receipt: misleading({ bad: undefined }),
            })
          ),
      ])
        await expect(operation()).rejects.toMatchObject({
          code: "INVALID_BUDGET",
          message: "INVALID_BUDGET",
        });
      expect(reads).toBe(0);
      expect(getConnection).not.toHaveBeenCalled();
    }
  );
  it("when any request has a top-level accessor symbol hidden field or custom prototype should fail statically before reading it", async () => {
    const store = createMemoryBudgetStore();
    let reads = 0;
    const getter = (base: object, field: string) =>
      Object.defineProperty({ ...base }, field, {
        enumerable: true,
        get() {
          reads++;
          throw new Error("private accessor payload");
        },
      });
    const tenant = {
      organizationId: 201,
      periodId: "period-1",
      startsAt: 1000,
      endsAt: 2000,
      limits: limits(),
    };
    const run = {
      organizationId: 201,
      periodId: "period-1",
      runId: "run-1",
      limits: limits(),
    };
    const hostileTenant = getter(tenant, "organizationId") as typeof tenant;
    const hostileRun = getter(run, "periodId") as typeof run;
    const hostileReserve = getter(request(), "now") as ReserveBudget;
    const hostileKey = getter(key, "invocationKey") as typeof key;
    const hostileSettlement = getter(
      settlement,
      "receipt"
    ) as typeof settlement;
    for (const operation of [
      () => store.provisionTenant(hostileTenant),
      () => store.provisionRun(hostileRun),
      () => store.reserve(hostileReserve),
      () => store.dispatch(hostileKey),
      () => store.markUnknown(hostileKey),
      () => store.release(hostileKey),
      () => store.settle(hostileSettlement),
    ])
      await expect(operation()).rejects.toMatchObject({
        code: "INVALID_BUDGET",
        message: "INVALID_BUDGET",
      });
    const symbolic = request();
    Object.defineProperty(symbolic, Symbol("private"), { value: "hidden" });
    const hidden = request();
    Object.defineProperty(hidden, "now", { value: 1000, enumerable: false });
    const nonplain = Object.assign(
      Object.create({ inherited: true }),
      request()
    );
    for (const candidate of [symbolic, hidden, nonplain])
      await expect(store.reserve(candidate)).rejects.toMatchObject({
        code: "INVALID_BUDGET",
      });
    expect(reads).toBe(0);
  });
});

describe("SQL budget connection cleanup with injected mocks only", () => {
  const tenant = {
    organization_id: 201,
    period_id: "period-1",
    starts_at: 1000,
    ends_at: 2000,
    limit_cost_micros: 100,
    limit_input_tokens: 100,
    limit_output_tokens: 100,
    limit_calls: 100,
    held_cost_micros: 10,
    held_input_tokens: 10,
    held_output_tokens: 10,
    held_calls: 1,
    consumed_cost_micros: 0,
    consumed_input_tokens: 0,
    consumed_output_tokens: 0,
    consumed_calls: 0,
  };
  const reserved = {
    organization_id: 201,
    period_id: "period-1",
    run_id: "run-1",
    invocation_key: "call-1",
    request_digest: "a".repeat(64),
    requested_cost_micros: 10,
    requested_input_tokens: 10,
    requested_output_tokens: 10,
    requested_calls: 1,
    state: "reserved",
    actual_cost_micros: null,
    actual_input_tokens: null,
    actual_output_tokens: null,
    actual_calls: null,
    receipt_digest: null,
    receipt_json: null,
  };
  function mock() {
    const connection = {
      beginTransaction: vi.fn(async () => undefined),
      execute: vi.fn(async (sql: string) => {
        if (sql.startsWith("SELECT"))
          return [
            [
              sql.includes("model_budget_tenants")
                ? tenant
                : sql.includes("model_budget_runs")
                  ? { ...tenant, run_id: "run-1" }
                  : reserved,
            ],
            [],
          ];
        return [{ affectedRows: 1 }, []];
      }),
      commit: vi.fn(async () => undefined),
      rollback: vi.fn(async () => undefined),
      release: vi.fn(),
      destroy: vi.fn(),
    };
    const getConnection = vi.fn(async () => connection);
    return {
      connection,
      getConnection,
      store: createSqlBudgetStore({ getConnection } as unknown as Pool),
    };
  }
  it("when dispatch commits successfully should release once and grant only after commit", async () => {
    const { connection, getConnection, store } = mock();
    let finish!: () => void;
    let entered!: () => void;
    const committing = new Promise<void>(resolve => {
      entered = resolve;
    });
    connection.commit.mockImplementationOnce(async () => {
      entered();
      await new Promise<void>(resolve => {
        finish = resolve;
      });
    });
    let granted = false;
    const dispatch = store.dispatch(key).then(result => {
      granted = result.dispatchGranted;
      return result;
    });
    await committing;
    expect(granted).toBe(false);
    expect(connection.release).not.toHaveBeenCalled();
    finish();
    expect((await dispatch).dispatchGranted).toBe(true);
    expect(getConnection).toHaveBeenCalledOnce();
    expect(connection.beginTransaction).toHaveBeenCalledOnce();
    expect(connection.commit).toHaveBeenCalledOnce();
    expect(connection.rollback).not.toHaveBeenCalled();
    expect(connection.release).toHaveBeenCalledOnce();
    expect(connection.destroy).not.toHaveBeenCalled();
  });
  it.each([
    ["beginTransaction", false, false],
    ["beginTransaction", true, true],
    ["execute", false, false],
    ["execute", true, true],
    ["commit", false, true],
    ["commit", true, true],
  ] as const)(
    "when %s fails and rollback fails=%s should discard=%s sanitize and never retry or grant dispatch",
    async (phase, rollbackFails, discard) => {
      const { connection, getConnection, store } = mock();
      connection[phase].mockRejectedValueOnce(
        new Error("private driver payload")
      );
      if (rollbackFails)
        connection.rollback.mockRejectedValueOnce(
          new Error("private rollback payload")
        );
      await expect(store.dispatch(key)).rejects.toMatchObject({
        code: "STORE_UNAVAILABLE",
        message: "STORE_UNAVAILABLE",
      });
      expect(getConnection).toHaveBeenCalledOnce();
      expect(connection.beginTransaction).toHaveBeenCalledOnce();
      expect(connection.rollback).toHaveBeenCalledOnce();
      expect(connection.commit).toHaveBeenCalledTimes(
        phase === "commit" ? 1 : 0
      );
      expect(connection.execute).toHaveBeenCalledTimes(
        phase === "beginTransaction" ? 0 : phase === "execute" ? 1 : 5
      );
      expect(connection.destroy).toHaveBeenCalledTimes(discard ? 1 : 0);
      expect(connection.release).toHaveBeenCalledTimes(discard ? 0 : 1);
    }
  );
  it.each([false, true])(
    "when a read query fails=%s should release the acquired nontransactional session without rollback",
    async fails => {
      const { connection, getConnection, store } = mock();
      if (fails)
        connection.execute.mockRejectedValueOnce(
          new Error("private query payload")
        );
      if (fails)
        await expect(store.get(201, "call-1")).rejects.toMatchObject({
          code: "STORE_UNAVAILABLE",
          message: "STORE_UNAVAILABLE",
        });
      else expect((await store.get(201, "call-1"))!.state).toBe("reserved");
      expect(getConnection).toHaveBeenCalledOnce();
      expect(connection.execute).toHaveBeenCalledOnce();
      expect(connection.beginTransaction).not.toHaveBeenCalled();
      expect(connection.commit).not.toHaveBeenCalled();
      expect(connection.rollback).not.toHaveBeenCalled();
      expect(connection.release).toHaveBeenCalledOnce();
      expect(connection.destroy).not.toHaveBeenCalled();
    }
  );
  it("when a domain operation fails should preserve only its static code after confirmed rollback", async () => {
    const { connection, store } = mock();
    connection.execute.mockResolvedValueOnce([[], []]);
    await expect(store.dispatch(key)).rejects.toMatchObject({
      code: "RESERVATION_NOT_FOUND",
      message: "RESERVATION_NOT_FOUND",
    });
    expect(connection.rollback).toHaveBeenCalledOnce();
    expect(connection.release).toHaveBeenCalledOnce();
    expect(connection.commit).not.toHaveBeenCalled();
    expect(connection.destroy).not.toHaveBeenCalled();
  });
});
