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
const key = {
  organizationId: 201,
  invocationKey: "call-1",
  dispatchDigest: "d".repeat(64),
  now: 1000,
};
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
      runId: "run-1",
      limits: limits(),
    });
  });
  it("when provisioning is repeated should preserve counters and reject replacement limits", async () => {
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
    expect((await store.markUnknown(key)).reservation.state).toBe("unknown");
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
  it("when a run survives period rollover should preserve its lifetime limits held and consumed counters on reprovision", async () => {
    await store.reserve(request());
    await store.dispatch(key);
    await store.settle(settlement);
    await store.reserve(request("still-held"));
    const before = await store.getRun(201, "run-1");
    await store.provisionTenant({
      organizationId: 201,
      periodId: "period-2",
      startsAt: 2000,
      endsAt: 3000,
      limits: limits(),
    });
    expect(
      await store.provisionRun({
        organizationId: 201,
        runId: "run-1",
        limits: limits(),
      })
    ).toEqual(before);
    expect(before).not.toHaveProperty("periodId");
    await expect(
      store.provisionRun({
        organizationId: 201,
        runId: "run-1",
        limits: limits(101),
      })
    ).rejects.toMatchObject({ code: "PROVISION_CONFLICT" });
    await store.reserve(
      request("new-period", "run-1", { periodId: "period-2", now: 2100 })
    );
    expect((await store.getRun(201, "run-1"))!.held.costMicros).toBe(20);
    expect((await store.getRun(201, "run-1"))!.consumed).toEqual(
      settlement.actual
    );
    expect((await store.getTenant(201, "period-1"))!.held.costMicros).toBe(10);
    expect((await store.getTenant(201, "period-2"))!.held.costMicros).toBe(10);
  });
  it("when old consumption and holds leave only one lifetime slot should admit at most one raced new-period call without resetting the cap", async () => {
    await store.provisionRun({
      organizationId: 201,
      runId: "bounded-run",
      limits: { ...limits(), costMicros: 30, calls: 3 },
    });
    await store.reserve(request("measured", "bounded-run"));
    await store.dispatch({ ...key, invocationKey: "measured" });
    await store.settle({ ...settlement, invocationKey: "measured" });
    await store.reserve(request("old-held", "bounded-run"));
    await store.provisionTenant({
      organizationId: 201,
      periodId: "period-2",
      startsAt: 2000,
      endsAt: 3000,
      limits: limits(),
    });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) =>
        store.reserve(
          request(`new-${index}`, "bounded-run", {
            periodId: "period-2",
            now: 2100,
          })
        )
      )
    );
    expect(
      results.filter(result => result.status === "fulfilled")
    ).toHaveLength(1);
    expect(
      results.filter(
        result =>
          result.status === "rejected" &&
          result.reason.code === "BUDGET_EXCEEDED"
      )
    ).toHaveLength(19);
    const run = await store.getRun(201, "bounded-run");
    expect(run!.consumed).toEqual(settlement.actual);
    expect(run!.held.costMicros).toBe(20);
    expect(run!.held.calls + run!.consumed.calls).toBe(3);
    expect((await store.getTenant(201, "period-2"))!.held).toEqual(
      request().requested
    );
  });
  it("when calls in distinct tenant periods compete for one lifetime run slot should serialize admission across periods", async () => {
    await store.provisionRun({
      organizationId: 201,
      runId: "one-slot",
      limits: request().requested,
    });
    await store.provisionTenant({
      organizationId: 201,
      periodId: "period-2",
      startsAt: 2000,
      endsAt: 3000,
      limits: limits(),
    });
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) =>
        store.reserve(
          request(
            `competing-${index}`,
            "one-slot",
            index % 2 ? { periodId: "period-2", now: 2100 } : {}
          )
        )
      )
    );
    expect(
      results.filter(result => result.status === "fulfilled")
    ).toHaveLength(1);
    expect(
      results.filter(
        result =>
          result.status === "rejected" &&
          result.reason.code === "BUDGET_EXCEEDED"
      )
    ).toHaveLength(19);
    expect((await store.getRun(201, "one-slot"))!.held).toEqual(
      request().requested
    );
    expect(
      (await store.getTenant(201, "period-1"))!.held.costMicros +
        (await store.getTenant(201, "period-2"))!.held.costMicros
    ).toBe(10);
  });
  it.each(["held", "consumed"] as const)(
    "when prior-period %s exhausts a lifetime run dimension should reject raced admissions in the fresh tenant period without partial holds",
    async counter => {
      for (const dimension of [
        "costMicros",
        "inputTokens",
        "outputTokens",
        "calls",
      ] as const) {
        const runId = `${counter}-${dimension}`;
        const invocationKey = `${runId}-old`;
        await store.provisionRun({
          organizationId: 201,
          runId,
          limits: { ...limits(), [dimension]: request().requested[dimension] },
        });
        await store.reserve(request(invocationKey, runId));
        if (counter === "consumed") {
          await store.dispatch({ ...key, invocationKey });
          await store.settle({
            ...settlement,
            invocationKey,
            actual: request().requested,
          });
        }
        const periodId = `next-${runId}`;
        await store.provisionTenant({
          organizationId: 201,
          periodId,
          startsAt: 2000,
          endsAt: 3000,
          limits: limits(),
        });
        const attempts = await Promise.allSettled(
          Array.from({ length: 10 }, (_, index) =>
            store.reserve(
              request(`${runId}-${index}`, runId, { periodId, now: 2100 })
            )
          )
        );
        expect(
          attempts.every(
            result =>
              result.status === "rejected" &&
              result.reason.code === "BUDGET_EXCEEDED"
          )
        ).toBe(true);
        expect((await store.getTenant(201, periodId))!.held).toEqual(
          zeroBudget()
        );
        expect((await store.getRun(201, runId))![counter]).toEqual(
          request().requested
        );
      }
    }
  );
  it.each([
    "reserved",
    "dispatched",
    "unknown",
    "settled",
    "released",
  ] as const)(
    "when a %s reservation is replayed with the current period should return original admission scope without moving counters",
    async state => {
      await store.reserve(request());
      if (state === "released") await store.release(key);
      else if (state !== "reserved") {
        await store.dispatch({ ...key, dispatchDigest: "d".repeat(64) });
        if (state === "unknown") await store.markUnknown(key);
        if (state === "settled") await store.settle(settlement);
      }
      await store.provisionTenant({
        organizationId: 201,
        periodId: "period-2",
        startsAt: 2000,
        endsAt: 3000,
        limits: zeroBudget(),
      });
      const original = await store.get(201, key.invocationKey);
      const before = await store.getRun(201, "run-1");
      const replays = await Promise.all(
        Array.from({ length: 20 }, () =>
          store.reserve(
            request("call-1", "run-1", { periodId: "period-2", now: 2100 })
          )
        )
      );
      expect(
        replays.every(
          replay => JSON.stringify(replay) === JSON.stringify(original)
        )
      ).toBe(true);
      expect(replays[0].periodId).toBe("period-1");
      expect(replays[0].state).toBe(state);
      expect(await store.getRun(201, "run-1")).toEqual(before);
      expect((await store.getTenant(201, "period-2"))!.held).toEqual(
        zeroBudget()
      );
      await expect(
        store.reserve(
          request("call-1", "missing-run", { periodId: "period-2", now: 2100 })
        )
      ).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
    }
  );
  it("when old-period release and delayed settlement race new-period admission should charge only original tenants and the same lifetime run", async () => {
    await store.reserve(request("old-release"));
    await store.reserve(request());
    await store.dispatch({ ...key, dispatchDigest: "d".repeat(64) });
    await store.markUnknown(key);
    await store.provisionTenant({
      organizationId: 201,
      periodId: "period-2",
      startsAt: 2000,
      endsAt: 3000,
      limits: limits(),
    });
    await Promise.all([
      store.release({ ...key, invocationKey: "old-release" }),
      store.settle(settlement),
      store.reserve(
        request("new-period", "run-1", { periodId: "period-2", now: 2100 })
      ),
    ]);
    expect((await store.getTenant(201, "period-1"))!.held).toEqual(
      zeroBudget()
    );
    expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(
      settlement.actual
    );
    expect((await store.getTenant(201, "period-2"))!.held).toEqual(
      request().requested
    );
    expect((await store.getTenant(201, "period-2"))!.consumed).toEqual(
      zeroBudget()
    );
    expect((await store.getRun(201, "run-1"))!.held).toEqual(
      request().requested
    );
    expect((await store.getRun(201, "run-1"))!.consumed).toEqual(
      settlement.actual
    );
    expect((await store.get(201, "call-1"))!.dispatchDigest).toBe(
      "d".repeat(64)
    );
  });
  it("when different-period admissions race for the same logical identity should reserve once in the first admission period", async () => {
    await store.provisionTenant({
      organizationId: 201,
      periodId: "period-2",
      startsAt: 2000,
      endsAt: 3000,
      limits: limits(),
    });
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        store.reserve(
          request(
            "call-1",
            "run-1",
            index % 2 ? { periodId: "period-2", now: 2100 } : {}
          )
        )
      )
    );
    expect(results.every(result => result.periodId === "period-1")).toBe(true);
    expect((await store.getRun(201, "run-1"))!.held).toEqual(
      request().requested
    );
    expect((await store.getTenant(201, "period-1"))!.held).toEqual(
      request().requested
    );
    expect((await store.getTenant(201, "period-2"))!.held).toEqual(
      zeroBudget()
    );
  });
  it("when a reserved call is marked unknown should refuse without changing its state provenance or holds", async () => {
    await store.reserve(request());
    await expect(store.markUnknown(key)).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    expect(await store.get(201, "call-1")).toMatchObject({
      state: "reserved",
      dispatchDigest: null,
    });
    expect((await store.getRun(201, "run-1"))!.held).toEqual(
      request().requested
    );
    expect((await store.getTenant(201, "period-1"))!.held).toEqual(
      request().requested
    );
  });
  it("when dispatches race with conflicting full-input digests should retain the first digest and reject every conflicting replay", async () => {
    await store.reserve(request());
    const first = "d".repeat(64);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, index) =>
        store.dispatch({
          ...key,
          dispatchDigest: index % 2 ? "e".repeat(64) : first,
        })
      )
    );
    expect(
      results.filter(
        result => result.status === "fulfilled" && result.value.dispatchGranted
      )
    ).toHaveLength(1);
    expect(
      results.filter(
        result =>
          result.status === "rejected" &&
          result.reason.code === "REQUEST_CONFLICT"
      )
    ).toHaveLength(10);
    expect((await store.get(201, "call-1"))!.dispatchDigest).toBe(first);
    for (const transition of [
      async () => undefined,
      () => store.markUnknown(key),
      () => store.settle(settlement),
    ]) {
      await transition();
      expect(
        (await store.dispatch({ ...key, dispatchDigest: first }))
          .dispatchGranted
      ).toBe(false);
      expect((await store.dispatch(key)).reservation.dispatchDigest).toBe(
        first
      );
      await expect(
        store.dispatch({ ...key, dispatchDigest: "e".repeat(64) })
      ).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
      expect((await store.get(201, "call-1"))!.dispatchDigest).toBe(first);
    }
  });
  it("when dispatch omits provenance should refuse before changing a reserved hold", async () => {
    await store.reserve(request());
    await expect(store.dispatch({ organizationId: 201, invocationKey: "call-1" } as Parameters<BudgetStore["dispatch"]>[0]))
      .rejects.toMatchObject({ code: "INVALID_BUDGET" });
    expect(await store.get(201, "call-1")).toMatchObject({ state: "reserved", dispatchDigest: null });
    expect((await store.getRun(201, "run-1"))!.held).toEqual(request().requested);
    expect((await store.dispatch(key)).dispatchGranted).toBe(true);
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
    expect((await store.markUnknown(proxy({ ...key }))).reservation.state).toBe(
      "unknown"
    );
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
      runId: "run-1",
      limits: limits(),
    };
    const provisionRun = store.provisionRun(run);
    run.organizationId = 202;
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
    expect((await unknown).reservation.state).toBe("unknown");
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
  it("when a dispatch Proxy or caller mutation changes its apparent digest should atomically capture only the first detached descriptor value", async () => {
    const store = createMemoryBudgetStore();
    await store.provisionTenant({
      organizationId: 201,
      periodId: "period-1",
      startsAt: 1000,
      endsAt: 2000,
      limits: limits(),
    });
    await store.provisionRun({
      organizationId: 201,
      runId: "run-1",
      limits: limits(),
    });
    await store.reserve(request());
    let reads = 0;
    const source = { ...key, dispatchDigest: "d".repeat(64) };
    const pending = store.dispatch(
      new Proxy(source, {
        get() {
          reads++;
          throw new Error("private read");
        },
      })
    );
    source.dispatchDigest = "e".repeat(64);
    expect((await pending).reservation.dispatchDigest).toBe("d".repeat(64));
    expect((await store.get(201, "call-1"))!.dispatchDigest).toBe(
      "d".repeat(64)
    );
    expect(reads).toBe(0);
  });
  it.each(["memory", "sql"] as const)(
    "when %s receives malformed supplied dispatch provenance should reject before any I/O or accessor read",
    async backend => {
      const getConnection = vi.fn(async () => {
        throw new Error("unexpected SQL I/O");
      });
      const store =
        backend === "memory"
          ? createMemoryBudgetStore()
          : createSqlBudgetStore({ getConnection } as unknown as Pool);
      for (const dispatchDigest of [
        undefined,
        null,
        "",
        "d".repeat(63),
        "d".repeat(65),
        "g".repeat(64),
        "D".repeat(64),
        1,
        {},
        [],
      ])
        await expect(
          store.dispatch({ ...key, dispatchDigest } as unknown as Parameters<
            BudgetStore["dispatch"]
          >[0])
        ).rejects.toMatchObject({ code: "INVALID_BUDGET" });
      let reads = 0;
      const accessor = Object.defineProperty({ ...key }, "dispatchDigest", {
        enumerable: true,
        get() {
          reads++;
          throw new Error("private accessor");
        },
      });
      await expect(store.dispatch(accessor)).rejects.toMatchObject({
        code: "INVALID_BUDGET",
      });
      expect(reads).toBe(0);
      expect(getConnection).not.toHaveBeenCalled();
    }
  );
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
      runId: "run-1",
      limits: limits(),
    };
    const hostileTenant = getter(tenant, "organizationId") as typeof tenant;
    const hostileRun = getter(run, "runId") as typeof run;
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
    dispatch_digest: null,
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
      execute: vi.fn(async (sql: string): Promise<[unknown, unknown[]]> => {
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
  it("when the shared pool source changes should look it up lazily for both reads and writes without opening a pool", async () => {
    const first = mock();
    const second = mock();
    let current = { getConnection: first.getConnection } as unknown as Pool;
    const source = vi.fn(async () => current);
    const store = createSqlBudgetStore(source);
    expect(source).not.toHaveBeenCalled();
    expect((await store.get(201, "call-1"))!.state).toBe("reserved");
    current = { getConnection: second.getConnection } as unknown as Pool;
    expect((await store.dispatch(key)).dispatchGranted).toBe(true);
    expect(source).toHaveBeenCalledTimes(2);
    expect(first.getConnection).toHaveBeenCalledOnce();
    expect(second.getConnection).toHaveBeenCalledOnce();
    expect(first.connection.beginTransaction).not.toHaveBeenCalled();
    expect(second.connection.beginTransaction).toHaveBeenCalledOnce();
    expect(second.connection.commit).toHaveBeenCalledOnce();
  });
  it("when shared pool lookup fails should sanitize once and validate malformed dispatch before lookup", async () => {
    const source = vi.fn(async (): Promise<Pool> => { throw new Error("private source payload"); });
    const store = createSqlBudgetStore(source);
    await expect(store.dispatch({ organizationId: 201, invocationKey: "call-1" } as Parameters<BudgetStore["dispatch"]>[0]))
      .rejects.toMatchObject({ code: "INVALID_BUDGET" });
    expect(source).not.toHaveBeenCalled();
    await expect(store.get(201, "call-1")).rejects.toMatchObject({ code: "STORE_UNAVAILABLE", message: "STORE_UNAVAILABLE" });
    expect(source).toHaveBeenCalledOnce();
  });
  it.each(["dispatch", "markUnknown", "release", "settle", "reserve"] as const)(
    "when SQL %s locates an original-period reservation should lock tenant then lifetime run then reservation after a plain locator",
    async operation => {
      const { connection, store } = mock();
      if (operation === "settle" || operation === "markUnknown")
        connection.execute.mockImplementation(async (sql: string) => {
          if (sql.startsWith("SELECT"))
            return [
              [
                sql.includes("model_budget_tenants")
                  ? tenant
                  : sql.includes("model_budget_runs")
                    ? { ...tenant, run_id: "run-1" }
                    : {
                        ...reserved,
                        state: "dispatched",
                        dispatch_digest: "d".repeat(64),
                        dispatched_at: 1000,
                      },
              ],
              [],
            ];
          return [{ affectedRows: 1 }, []];
        });
      if (operation === "settle") await store.settle(settlement);
      else if (operation === "reserve")
        expect(
          (
            await store.reserve(
              request("call-1", "run-1", { periodId: "period-2", now: 2100 })
            )
          ).periodId
        ).toBe("period-1");
      else await store[operation](key);
      const calls = connection.execute.mock.calls as unknown as [
        string,
        unknown[],
      ][];
      expect(calls[0]).toEqual([
        "SELECT * FROM model_budget_reservations WHERE organization_id=? AND invocation_key=?",
        [201, "call-1"],
      ]);
      expect(calls[1]).toEqual([
        "SELECT * FROM model_budget_tenants WHERE organization_id=? AND period_id=? FOR UPDATE",
        [201, "period-1"],
      ]);
      expect(calls[2]).toEqual([
        "SELECT * FROM model_budget_runs WHERE organization_id=? AND run_id=? FOR UPDATE",
        [201, "run-1"],
      ]);
      expect(calls[3]).toEqual([
        "SELECT * FROM model_budget_reservations WHERE organization_id=? AND invocation_key=? FOR UPDATE",
        [201, "call-1"],
      ]);
      for (const [sql, values] of calls.filter(([sql]) =>
        sql.startsWith("UPDATE model_budget_runs")
      )) {
        expect(sql).not.toContain("period_id");
        expect(values.slice(-2)).toEqual([201, "run-1"]);
      }
      for (const [, values] of calls.filter(([sql]) =>
        sql.startsWith("UPDATE model_budget_tenants")
      ))
        expect(values.slice(-2)).toEqual([201, "period-1"]);
      for (const [, values] of calls.filter(([sql]) =>
        sql.startsWith("UPDATE model_budget_reservations")
      ))
        expect(values.slice(-4)).toEqual([201, "period-1", "run-1", "call-1"]);
    }
  );
  it("when SQL markUnknown encounters a reserved call should refuse after ordered locks without any state or accounting write", async () => {
    const { connection, store } = mock();
    await expect(store.markUnknown(key)).rejects.toMatchObject({
      code: "INVALID_STATE",
    });
    const calls = connection.execute.mock.calls as unknown as [
      string,
      unknown[],
    ][];
    expect(calls).toHaveLength(4);
    expect(calls.every(([sql]) => sql.startsWith("SELECT"))).toBe(true);
    expect(connection.rollback).toHaveBeenCalledOnce();
    expect(connection.commit).not.toHaveBeenCalled();
  });
  it("when SQL admission observes a stale empty locator should lock the lifetime run before detecting and returning the other-period admission", async () => {
    const { connection, store } = mock();
    connection.execute.mockResolvedValueOnce([[], []]);
    connection.execute.mockResolvedValueOnce([
      [{ ...tenant, period_id: "period-2", starts_at: 2000, ends_at: 3000 }],
      [],
    ]);
    const result = await store.reserve(
      request("call-1", "run-1", { periodId: "period-2", now: 2100 })
    );
    expect(result.periodId).toBe("period-1");
    const calls = connection.execute.mock.calls as unknown as [
      string,
      unknown[],
    ][];
    expect(calls.map(([sql]) => sql)).toEqual([
      "SELECT * FROM model_budget_reservations WHERE organization_id=? AND invocation_key=?",
      "SELECT * FROM model_budget_tenants WHERE organization_id=? AND period_id=? FOR UPDATE",
      "SELECT * FROM model_budget_runs WHERE organization_id=? AND run_id=? FOR UPDATE",
      "SELECT * FROM model_budget_reservations WHERE organization_id=? AND invocation_key=? FOR UPDATE",
    ]);
    expect(calls[1][1]).toEqual([201, "period-2"]);
    expect(connection.commit).toHaveBeenCalledOnce();
  });
  it("when SQL provisions a lifetime run without a tenant period should never reset counters or query period-scoped run rows", async () => {
    const { connection, store } = mock();
    const result = await store.provisionRun({
      organizationId: 201,
      runId: "run-1",
      limits: limits(),
    });
    expect(result.held).toEqual(request().requested);
    expect(result).not.toHaveProperty("periodId");
    const calls = connection.execute.mock.calls as unknown as [
      string,
      unknown[],
    ][];
    expect(calls).toHaveLength(2);
    expect(calls[0][0]).toContain(
      "INSERT INTO model_budget_runs (organization_id,run_id,"
    );
    expect(calls[0][0]).not.toContain("period_id");
    expect(calls[0][1]).toHaveLength(14);
    expect(calls[0][0].match(/\?/g) ?? []).toHaveLength(14);
    expect(calls[1]).toEqual([
      "SELECT * FROM model_budget_runs WHERE organization_id=? AND run_id=? FOR UPDATE",
      [201, "run-1"],
    ]);
  });
  it("when SQL admits a new call should persist null dispatch provenance and original period with lifetime run holds", async () => {
    const { connection, store } = mock();
    connection.execute.mockResolvedValueOnce([[], []]);
    connection.execute.mockResolvedValueOnce([
      [
        {
          ...tenant,
          held_cost_micros: 0,
          held_input_tokens: 0,
          held_output_tokens: 0,
          held_calls: 0,
        },
      ],
      [],
    ]);
    connection.execute.mockResolvedValueOnce([
      [
        {
          ...tenant,
          run_id: "run-1",
          held_cost_micros: 0,
          held_input_tokens: 0,
          held_output_tokens: 0,
          held_calls: 0,
        },
      ],
      [],
    ]);
    connection.execute.mockResolvedValueOnce([[], []]);
    const result = await store.reserve(request());
    expect(result).toMatchObject({
      periodId: "period-1",
      dispatchDigest: null,
    });
    const calls = connection.execute.mock.calls as unknown as [
      string,
      unknown[],
    ][];
    // The platform-wide pause check reads after every lock, before any write.
    expect(calls[4]).toEqual([
      "SELECT COUNT(*) AS unconfirmed FROM model_budget_reservations WHERE unconfirmed_at>=?",
      [0],
    ]);
    expect(calls[6][0]).toContain("WHERE organization_id=? AND run_id=?");
    expect(calls[6][0]).not.toContain("period_id");
    expect(calls[7][0]).toContain("dispatch_digest,dispatched_at,unconfirmed_at");
    expect(calls[7][1]).toHaveLength(19);
    expect(calls[7][0].match(/\?/g) ?? []).toHaveLength(19);
    expect(calls[7][1].slice(10, 13)).toEqual([null, null, null]);
  });
  it("when SQL dispatch captures provenance should write digest and state together before commit and refuse a contradictory durable replay", async () => {
    const { connection, store } = mock();
    const dispatchDigest = "d".repeat(64);
    expect(
      (await store.dispatch({ ...key, dispatchDigest })).reservation
        .dispatchDigest
    ).toBe(dispatchDigest);
    const calls = connection.execute.mock.calls as unknown as [
      string,
      unknown[],
    ][];
    expect(calls[4][0]).toContain(
      "state=?,dispatch_digest=?,dispatched_at=?,unconfirmed_at=?"
    );
    expect(calls[4][1].slice(4, 8)).toEqual([
      "dispatched",
      dispatchDigest,
      1000,
      null,
    ]);
    const writes = calls.filter(([sql]) => sql.startsWith("UPDATE")).length;
    connection.execute.mockImplementation(async (sql: string) => {
      if (sql.startsWith("SELECT"))
        return [
          [
            sql.includes("model_budget_tenants")
              ? tenant
              : sql.includes("model_budget_runs")
                ? { ...tenant, run_id: "run-1" }
                : {
                    ...reserved,
                    state: "dispatched",
                    dispatch_digest: dispatchDigest,
                    dispatched_at: 1000,
                  },
          ],
          [],
        ];
      return [{ affectedRows: 1 }, []];
    });
    expect(
      (await store.dispatch({ ...key, dispatchDigest })).dispatchGranted
    ).toBe(false);
    await expect(
      store.dispatch({ ...key, dispatchDigest: "e".repeat(64) })
    ).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
    expect(
      (
        connection.execute.mock.calls as unknown as [string, unknown[]][]
      ).filter(([sql]) => sql.startsWith("UPDATE"))
    ).toHaveLength(writes);
  });
  it("when SQL decodes malformed provenance or reserved provenance should reject corrupt rows rather than normalize them", async () => {
    for (const row of [
      { ...reserved, dispatch_digest: "d".repeat(63) },
      { ...reserved, dispatch_digest: "d".repeat(64) },
      { ...reserved, state: "dispatched", dispatch_digest: undefined },
      ...["dispatched", "unknown", "settled"].map(state => ({ ...reserved, state, dispatch_digest: null })),
      // Provenance and its time travel together.
      { ...reserved, dispatched_at: 1000 },
      { ...reserved, state: "dispatched", dispatch_digest: "d".repeat(64) },
      // Only an unconfirmed hold, or one a receipt settled afterwards, has unconfirmed_at.
      { ...reserved, state: "dispatched", dispatch_digest: "d".repeat(64), dispatched_at: 1000, unconfirmed_at: 1000 },
      { ...reserved, state: "unknown", dispatch_digest: "d".repeat(64), dispatched_at: 1000 },
      { ...reserved, state: "unknown", dispatch_digest: "d".repeat(64), dispatched_at: 1000, unconfirmed_at: 999 },
      // A close counts exactly the reserved maximum and carries no receipt.
      { ...reserved, state: "closed_unconfirmed", dispatch_digest: "d".repeat(64), dispatched_at: 1000, unconfirmed_at: 1000 },
      { ...reserved, state: "closed_unconfirmed", dispatch_digest: "d".repeat(64), dispatched_at: 1000, unconfirmed_at: 1000,
        actual_cost_micros: 9, actual_input_tokens: 10, actual_output_tokens: 10, actual_calls: 1 },
      { ...reserved, state: "closed_unconfirmed", dispatch_digest: "d".repeat(64), dispatched_at: 1000, unconfirmed_at: 1000,
        actual_cost_micros: 10, actual_input_tokens: 10, actual_output_tokens: 10, actual_calls: 1, receipt_digest: "b".repeat(64) },
      { ...reserved, state: "a_state_this_code_does_not_know" },
    ]) {
      const { connection, store } = mock();
      connection.execute.mockResolvedValueOnce([[row], []]);
      await expect(store.get(201, "call-1")).rejects.toMatchObject({
        code: "INVALID_BUDGET",
      });
    }
  });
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
