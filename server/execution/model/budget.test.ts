import { describe, expect, it } from "vitest";
import {
  BudgetError,
  UNCONFIRMED_CLOSE_AFTER_MS,
  addBudget,
  assertBudgetCapacity,
  closeUnconfirmedReservation,
  validateRaiseTenantLimits,
  assertSameReservation,
  budgetInputSnapshot,
  normalizedBudgetReceipt,
  settleBudgetReservation,
  validateBudgetVector,
  zeroBudget,
  type BudgetReservation,
  type BudgetVector,
} from "./budget";
const vector = (costMicros = 10): BudgetVector => ({
  costMicros,
  inputTokens: 20,
  outputTokens: 30,
  calls: 1,
});
const reservation = (): BudgetReservation => ({
  organizationId: 201,
  periodId: "period-1",
  runId: "run-1",
  invocationKey: "call-1",
  requestDigest: "a".repeat(64),
  dispatchDigest: null,
  dispatchedAt: 1000,
  unconfirmedAt: null,
  requested: vector(),
  state: "dispatched",
  actual: null,
  receiptDigest: null,
  receipt: null,
});
describe("model budget arithmetic and bounded receipts", () => {
  it("when a logical reservation is replayed in another period should ignore only period and time while preserving immutable request identity", () => {
    const existing = reservation();
    const replay = {
      organizationId: existing.organizationId,
      periodId: "period-2",
      runId: existing.runId,
      invocationKey: existing.invocationKey,
      requestDigest: existing.requestDigest,
      requested: existing.requested,
      now: 5000,
    };
    expect(() => assertSameReservation(existing, replay)).not.toThrow();
    for (const change of [
      { organizationId: 202 },
      { runId: "run-2" },
      { invocationKey: "call-2" },
      { requestDigest: "b".repeat(64) },
      { requested: vector(11) },
    ])
      expect(() =>
        assertSameReservation(existing, { ...replay, ...change })
      ).toThrowError("REQUEST_CONFLICT");
    expect(existing.periodId).toBe("period-1");
  });
  it("when each vector dimension is malformed should reject unsafe fractional negative or extra counters", () => {
    for (const dimension of [
      "costMicros",
      "inputTokens",
      "outputTokens",
      "calls",
    ] as const)
      for (const value of [
        -1,
        0.5,
        Infinity,
        NaN,
        Number.MAX_SAFE_INTEGER + 1,
        "1",
      ])
        expect(() =>
          validateBudgetVector({
            ...vector(),
            [dimension]: value,
          } as BudgetVector)
        ).toThrow(BudgetError);
    expect(() =>
      validateBudgetVector({ ...vector(), extra: 1 } as BudgetVector)
    ).toThrow(BudgetError);
    for (const calls of [0, 2])
      expect(() => validateBudgetVector({ ...vector(), calls }, true)).toThrow(
        BudgetError
      );
  });
  it("when integer arithmetic overflows should reject rather than silently round", () => {
    expect(() =>
      addBudget(
        { ...zeroBudget(), costMicros: Number.MAX_SAFE_INTEGER },
        { ...zeroBudget(), costMicros: 1 }
      )
    ).toThrowError("BUDGET_OVERFLOW");
  });
  it("when any held plus consumed dimension exceeds its limit should block even zero extra usage", () => {
    for (const dimension of [
      "costMicros",
      "inputTokens",
      "outputTokens",
      "calls",
    ] as const) {
      const limits = {
        costMicros: 100,
        inputTokens: 100,
        outputTokens: 100,
        calls: 100,
      };
      expect(() =>
        assertBudgetCapacity(
          {
            limits,
            held: zeroBudget(),
            consumed: { ...zeroBudget(), [dimension]: 101 },
          },
          zeroBudget()
        )
      ).toThrowError("BUDGET_EXCEEDED");
    }
  });
  it("when settling a repeated receipt should accept canonical equality but reject any contradictory field", () => {
    const input = {
      organizationId: 201,
      invocationKey: "call-1",
      actual: vector(12),
      receiptDigest: "b".repeat(64),
      receipt: { version: 1, nested: { b: 2, a: 1 } },
    };
    const settled = settleBudgetReservation(reservation(), input);
    expect(
      settleBudgetReservation(settled, {
        ...input,
        receipt: { nested: { a: 1, b: 2 }, version: 1 },
      })
    ).toEqual(settled);
    for (const change of [
      { actual: vector(13) },
      { receiptDigest: "c".repeat(64) },
      { receipt: { version: 2 } },
      { receipt: undefined },
    ])
      expect(() =>
        settleBudgetReservation(settled, { ...input, ...change })
      ).toThrowError("SETTLEMENT_CONFLICT");
    expect(() =>
      settleBudgetReservation({ ...reservation(), state: "reserved" }, input)
    ).toThrowError("INVALID_STATE");
  });
  it("when delayed settlement finalizes a dispatched reservation should retain original period and dispatch provenance on every replay", () => {
    const dispatchDigest = "d".repeat(64);
    const original = {
      ...reservation(),
      dispatchDigest,
      state: "unknown" as const,
    };
    const input = {
      organizationId: 201,
      invocationKey: "call-1",
      actual: vector(7),
      receiptDigest: "b".repeat(64),
    };
    const settled = settleBudgetReservation(original, input);
    expect(settled).toMatchObject({
      state: "settled",
      periodId: "period-1",
      dispatchDigest,
    });
    expect(settleBudgetReservation(settled, input)).toEqual(settled);
    expect(original.state).toBe("unknown");
  });
  it("when a receipt is non-plain cyclic deep excessive or has accessors should reject without reading an accessor", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    let getterRead = false;
    const getter = Object.defineProperty({}, "payload", {
      enumerable: true,
      get() {
        getterRead = true;
        throw new Error("private upstream text");
      },
    });
    let deep: unknown = {};
    for (let depth = 0; depth < 20; depth++) deep = { nested: deep };
    const sparse = Array(2);
    for (const value of [
      new Date(),
      cyclic,
      deep,
      getter,
      { text: "x".repeat(32769) },
      { list: Array(257).fill(1) },
      { list: sparse },
      { n: NaN },
      { missing: undefined },
      { bigint: 1n },
      { text: Array(10).fill("x".repeat(8192)) },
    ])
      expect(() => normalizedBudgetReceipt(value)).toThrowError(
        "INVALID_BUDGET"
      );
    expect(getterRead).toBe(false);
    expect(normalizedBudgetReceipt(undefined)).toBeNull();
    expect(
      normalizedBudgetReceipt({ schema: 1, safe: ["synthetic", null, true] })
    ).toEqual({ schema: 1, safe: ["synthetic", null, true] });
  });
});

describe("budget descriptor hardening", () => {
  it("when receipt objects and arrays are Proxies should normalize only detached descriptor values without reads", () => {
    let reads = 0;
    const proxy = <T extends object>(value: T): T =>
      new Proxy(value, {
        get() {
          reads++;
          throw new Error("private read trap");
        },
      });
    const nested = { measured: 7 };
    const list = [proxy(nested), "synthetic"];
    const receipt = proxy({ list: proxy(list), usage: proxy(vector()) });
    const captured = normalizedBudgetReceipt(receipt);
    nested.measured = 0;
    list[1] = "changed";
    expect(captured).toEqual({
      list: [{ measured: 7 }, "synthetic"],
      usage: vector(),
    });
    expect(reads).toBe(0);
  });
  it("when a captured vector differs from Proxy reads should validate the descriptor snapshot including one-call bounds", () => {
    let reads = 0;
    const source = { actual: { ...vector(), calls: 0 } };
    const proxy = new Proxy(source, {
      get() {
        reads++;
        return vector();
      },
    });
    const captured = budgetInputSnapshot(proxy, ["actual"]);
    expect(() => validateBudgetVector(captured.actual, true)).toThrowError(
      "INVALID_BUDGET"
    );
    expect(reads).toBe(0);
    expect(() =>
      settleBudgetReservation(reservation(), {
        organizationId: 201,
        invocationKey: "call-1",
        actual: new Proxy({ ...vector(), calls: 0 }, { get: () => 1 }),
        receiptDigest: "b".repeat(64),
      })
    ).toThrowError("INVALID_BUDGET");
  });
  it("when settlement is passed a Proxy should preserve descriptor-derived actual and receipt fields", () => {
    const input = {
      organizationId: 201,
      invocationKey: "call-1",
      actual: vector(12),
      receiptDigest: "b".repeat(64),
      receipt: new Proxy({ measured: 12 }, { get: () => 0 }),
    };
    const settled = settleBudgetReservation(
      reservation(),
      new Proxy(input, {
        get() {
          throw new Error("private source read");
        },
      })
    );
    input.actual.costMicros = 0;
    expect(settled.actual).toEqual(vector(12));
    expect(settled.receipt).toEqual({ measured: 12 });
  });
  it("when snapshot descriptor traps throw or records contain nested getters should return static errors without reads", () => {
    let reads = 0;
    const nested = Object.defineProperty({}, "value", {
      enumerable: true,
      get() {
        reads++;
        throw new Error("private nested getter");
      },
    });
    for (const source of [
      { nested },
      new Proxy(
        { nested: {} },
        {
          ownKeys() {
            throw new Error("private trap");
          },
        }
      ),
    ])
      expect(() => budgetInputSnapshot(source, ["nested"])).toThrowError(
        "INVALID_BUDGET"
      );
    expect(reads).toBe(0);
    const receipt = JSON.parse(
      '{"__proto__":{"safe":true},"constructor":"synthetic"}'
    );
    expect(normalizedBudgetReceipt(receipt)).toEqual(receipt);
    expect(Object.getPrototypeOf(normalizedBudgetReceipt(receipt))).toBe(
      Object.prototype
    );
  });
  it("when receipt arrays contain getters symbols custom fields or hidden entries should reject without executing getters", () => {
    let reads = 0;
    const accessor = [1];
    Object.defineProperty(accessor, "0", {
      enumerable: true,
      get() {
        reads++;
        throw new Error("private getter");
      },
    });
    const hidden = [1];
    Object.defineProperty(hidden, "0", { value: 1, enumerable: false });
    const symbolic = [1];
    Object.defineProperty(symbolic, Symbol("private"), { value: 1 });
    const custom = Object.assign([1], { extra: 1 });
    for (const list of [accessor, hidden, symbolic, custom])
      expect(() => normalizedBudgetReceipt({ list })).toThrowError(
        "INVALID_BUDGET"
      );
    expect(reads).toBe(0);
  });
  it("when vectors contain getters symbols or hidden fields should reject before reads", () => {
    let reads = 0;
    const accessor = vector();
    Object.defineProperty(accessor, "costMicros", {
      enumerable: true,
      get() {
        reads++;
        throw new Error("private getter");
      },
    });
    const hidden = vector();
    Object.defineProperty(hidden, "calls", { value: 1, enumerable: false });
    const symbolic = vector();
    Object.defineProperty(symbolic, Symbol("private"), { value: 1 });
    for (const candidate of [accessor, hidden, symbolic])
      expect(() => validateBudgetVector(candidate)).toThrowError(
        "INVALID_BUDGET"
      );
    expect(reads).toBe(0);
    expect(() =>
      addBudget({ ...vector(), costMicros: -1 }, vector())
    ).toThrowError("INVALID_BUDGET");
  });
});

describe("calls whose cost no receipt confirmed", () => {
  const day = UNCONFIRMED_CLOSE_AFTER_MS;
  const dispatched = (): BudgetReservation => ({
    ...reservation(),
    dispatchDigest: "d".repeat(64),
    dispatchedAt: 1000,
  });
  const receipt = {
    organizationId: 201,
    invocationKey: "call-1",
    actual: { costMicros: 4, inputTokens: 5, outputTokens: 6, calls: 1 },
    receiptDigest: "b".repeat(64),
  };
  describe("when a dispatched call has had no receipt for a day", () => {
    it("should stay open one millisecond before the day is up", () => {
      const result = closeUnconfirmedReservation(dispatched(), 1000 + day - 1);
      expect(result).toMatchObject({ closed: false, becameUnconfirmed: false });
      expect(result.reservation).toEqual(dispatched());
    });
    it("should close at its full reserved amount, with no receipt, once the day is up", () => {
      const result = closeUnconfirmedReservation(dispatched(), 1000 + day);
      expect(result).toMatchObject({ closed: true, becameUnconfirmed: true });
      expect(result.reservation).toEqual({
        ...dispatched(),
        state: "closed_unconfirmed",
        actual: vector(),
        receiptDigest: null,
        receipt: null,
        unconfirmedAt: 1000 + day,
      });
      // Never zero: a lost response may already have been charged.
      expect(result.reservation.actual!.costMicros).toBe(10);
    });
  });
  describe("when an unknown call is closed", () => {
    it("should keep the time it first became unconfirmed and not report it again", () => {
      const unknown: BudgetReservation = {
        ...dispatched(),
        state: "unknown",
        unconfirmedAt: 1500,
      };
      const result = closeUnconfirmedReservation(unknown, 1000 + day);
      expect(result).toMatchObject({ closed: true, becameUnconfirmed: false });
      expect(result.reservation.unconfirmedAt).toBe(1500);
      expect(result.reservation.actual).toEqual(unknown.requested);
    });
  });
  describe("when the call is not open", () => {
    it("should refuse to close a call that was never dispatched", () => {
      expect(() =>
        closeUnconfirmedReservation({ ...reservation(), state: "reserved", dispatchedAt: null }, 1000 + day)
      ).toThrowError("INVALID_STATE");
    });
    it.each(["settled", "released", "closed_unconfirmed"] as const)(
      "should leave a %s call unchanged",
      state => {
        const final = { ...dispatched(), state };
        expect(closeUnconfirmedReservation(final, 1000 + 10 * day)).toEqual({
          reservation: final,
          closed: false,
          becameUnconfirmed: false,
        });
      }
    );
    it("should refuse an open call with no dispatch time rather than guess one", () => {
      expect(() =>
        closeUnconfirmedReservation({ ...dispatched(), dispatchedAt: null }, 1000 + day)
      ).toThrowError("INVALID_BUDGET");
    });
  });
  describe("when a receipt arrives after the close", () => {
    it("should replace the counted maximum with the measured cost and keep the unconfirmed time", () => {
      const closed = closeUnconfirmedReservation(dispatched(), 1000 + day).reservation;
      const settled = settleBudgetReservation(closed, receipt);
      expect(settled).toMatchObject({
        state: "settled",
        actual: receipt.actual,
        receiptDigest: receipt.receiptDigest,
        unconfirmedAt: 1000 + day,
      });
      // The same receipt again replays; a different one is refused.
      expect(settleBudgetReservation(settled, receipt)).toEqual(settled);
      expect(() =>
        settleBudgetReservation(settled, { ...receipt, receiptDigest: "c".repeat(64) })
      ).toThrowError("SETTLEMENT_CONFLICT");
    });
  });
});

describe("an operator's top-up of one tenant period", () => {
  const all = (n: number): BudgetVector => ({
    costMicros: n,
    inputTokens: n,
    outputTokens: n,
    calls: n,
  });
  const top = (limits: BudgetVector) => ({
    organizationId: 201,
    periodId: "period-1",
    expectedLimits: all(100),
    limits,
  });
  describe("when every limit stays the same or rises and at least one rises", () => {
    it("should accept it", () => {
      expect(() => validateRaiseTenantLimits(top({ ...all(100), costMicros: 150 }))).not.toThrow();
    });
  });
  describe("when the request would lower any limit or change nothing", () => {
    it.each(["costMicros", "inputTokens", "outputTokens", "calls"] as const)(
      "should refuse a lower %s even when the others rise",
      dimension => {
        expect(() => validateRaiseTenantLimits(top({ ...all(200), [dimension]: 99 }))).toThrowError(
          "INVALID_BUDGET"
        );
      }
    );
    it("should refuse identical limits", () => {
      expect(() => validateRaiseTenantLimits(top(all(100)))).toThrowError("INVALID_BUDGET");
    });
  });
});
