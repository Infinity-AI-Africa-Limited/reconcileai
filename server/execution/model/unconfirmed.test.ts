import { describe, expect, it, vi } from "vitest";
import { readdir, readFile } from "node:fs/promises";
import { createMemoryBudgetStore } from "./budgetStore";
import {
  UNCONFIRMED_CLOSE_AFTER_MS,
  UNCONFIRMED_PAUSE_THRESHOLD,
  UNCONFIRMED_PAUSE_WINDOW_MS,
  type BudgetStore,
  type BudgetVector,
  type ReservationKey,
} from "./budget";
import {
  createUnconfirmedMonitor,
  raiseTenantModelBudget,
  type OwnerAlert,
  type PlatformAuditEntry,
  type UnconfirmedLogLine,
} from "./unconfirmed";

const HOUR = UNCONFIRMED_PAUSE_WINDOW_MS;
const DAY = UNCONFIRMED_CLOSE_AFTER_MS;
/** 09:00 UTC on 12 December 2026: a fixed instant, well inside a clock hour and a UTC day. */
const T0 = Date.UTC(2026, 11, 12, 9);
const requested = { costMicros: 10, inputTokens: 10, outputTokens: 10, calls: 1 };
const all = (n: number): BudgetVector => ({
  costMicros: n,
  inputTokens: n,
  outputTokens: n,
  calls: n,
});

async function ledger(store: BudgetStore = createMemoryBudgetStore()) {
  for (const organizationId of [201, 202]) {
    await store.provisionTenant({
      organizationId,
      periodId: "period-1",
      startsAt: 0,
      endsAt: T0 + 30 * DAY,
      limits: all(1000),
    });
    await store.provisionRun({ organizationId, runId: "run-1", limits: all(1000) });
  }
  return store;
}
async function reserveCall(
  store: BudgetStore,
  invocationKey: string,
  at: number,
  organizationId = 201
): Promise<ReservationKey> {
  await store.reserve({
    organizationId,
    periodId: "period-1",
    runId: "run-1",
    invocationKey,
    requestDigest: "a".repeat(64),
    requested,
    now: at,
  });
  return { organizationId, invocationKey };
}
async function dispatchCall(
  store: BudgetStore,
  invocationKey: string,
  at: number,
  organizationId = 201
): Promise<ReservationKey> {
  const key = await reserveCall(store, invocationKey, at, organizationId);
  await store.dispatch({ ...key, dispatchDigest: "d".repeat(64), now: at });
  return key;
}
async function unconfirmedCall(
  store: BudgetStore,
  invocationKey: string,
  at: number,
  organizationId = 201
): Promise<ReservationKey> {
  const key = await dispatchCall(store, invocationKey, at, organizationId);
  expect((await store.markUnknown({ ...key, now: at })).becameUnconfirmed).toBe(true);
  return key;
}
function monitor(
  store: BudgetStore,
  now: () => number,
  notifyOwner: (alert: OwnerAlert) => Promise<void> = async () => undefined
) {
  const lines: UnconfirmedLogLine[] = [];
  const notify = vi.fn(notifyOwner);
  const instance = createUnconfirmedMonitor({
    store,
    notifyOwner: notify,
    log: line => lines.push(line),
    now,
  });
  return { ...instance, lines, notify };
}
const measured = {
  actual: { costMicros: 4, inputTokens: 5, outputTokens: 6, calls: 1 },
  receiptDigest: "b".repeat(64),
};

describe("closing calls whose cost no receipt confirmed", () => {
  describe("when a dispatched call has had no receipt for one millisecond short of a day", () => {
    it("should stay open and keep its full hold", async () => {
      const store = await ledger();
      const key = await dispatchCall(store, "call-1", T0);
      const watch = monitor(store, () => T0 + DAY - 1);
      expect(await watch.closeDue()).toEqual({ due: 0, closed: 0, becameUnconfirmed: 0 });
      expect(await store.closeUnconfirmed({ ...key, now: T0 + DAY - 1 })).toMatchObject({
        closed: false,
        reservation: { state: "dispatched" },
      });
      expect((await store.getTenant(201, "period-1"))!.held).toEqual(requested);
      expect(watch.lines).toEqual([]);
    });
  });
  describe("when a dispatched call has had no receipt for a day", () => {
    it("should count it at the full reserved amount, never zero, on the tenant and the run", async () => {
      const store = await ledger();
      await dispatchCall(store, "call-1", T0);
      const watch = monitor(store, () => T0 + DAY);
      expect(await watch.closeDue()).toEqual({ due: 1, closed: 1, becameUnconfirmed: 1 });
      expect(await store.get(201, "call-1")).toMatchObject({
        state: "closed_unconfirmed",
        actual: requested,
        receiptDigest: null,
        receipt: null,
        dispatchedAt: T0,
        unconfirmedAt: T0 + DAY,
      });
      for (const account of [
        await store.getTenant(201, "period-1"),
        await store.getRun(201, "run-1"),
      ]) {
        expect(account!.held).toEqual(all(0));
        expect(account!.consumed).toEqual(requested);
      }
      expect(watch.lines).toEqual([
        {
          event: "model_call_unconfirmed",
          organizationId: 201,
          runId: "run-1",
          invocationKey: "call-1",
          reservedCostMicros: 10,
          reservedInputTokens: 10,
          reservedOutputTokens: 10,
          cause: "no_receipt_24h",
          unconfirmedAt: T0 + DAY,
        },
        {
          event: "model_call_closed_at_maximum",
          organizationId: 201,
          runId: "run-1",
          invocationKey: "call-1",
          reservedCostMicros: 10,
          reservedInputTokens: 10,
          reservedOutputTokens: 10,
          dispatchedAt: T0,
          closedAt: T0 + DAY,
        },
      ]);
    });
  });
  describe("when an unknown call is due", () => {
    it("should close it a day after dispatch, not a day after it became unknown, and not report it twice", async () => {
      const store = await ledger();
      const key = await dispatchCall(store, "call-1", T0);
      await store.markUnknown({ ...key, now: T0 + 2 * HOUR });
      const watch = monitor(store, () => T0 + DAY);
      expect(await watch.closeDue()).toEqual({ due: 1, closed: 1, becameUnconfirmed: 0 });
      expect(await store.get(201, "call-1")).toMatchObject({
        state: "closed_unconfirmed",
        unconfirmedAt: T0 + 2 * HOUR,
      });
      expect(watch.lines.map(line => line.event)).toEqual(["model_call_closed_at_maximum"]);
    });
  });
  describe("when a call was reserved but never dispatched", () => {
    it("should never close it: it cost nothing and attempt closure releases it", async () => {
      const store = await ledger();
      const key = await reserveCall(store, "call-1", T0);
      expect(await monitor(store, () => T0 + 30 * DAY).closeDue()).toMatchObject({ due: 0 });
      await expect(store.closeUnconfirmed({ ...key, now: T0 + 30 * DAY })).rejects.toMatchObject({
        code: "INVALID_STATE",
      });
      expect((await store.get(201, "call-1"))!.state).toBe("reserved");
    });
  });
  describe("when two monitors close the same calls at once", () => {
    it("should count each call once", async () => {
      const store = await ledger();
      await dispatchCall(store, "call-1", T0);
      await dispatchCall(store, "call-2", T0 + 1, 202);
      const first = monitor(store, () => T0 + 2 * DAY);
      const second = monitor(store, () => T0 + 2 * DAY);
      const results = await Promise.all([first.closeDue(), second.closeDue()]);
      expect(results.reduce((sum, result) => sum + result.closed, 0)).toBe(2);
      expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(requested);
      expect((await store.getTenant(202, "period-1"))!.consumed).toEqual(requested);
    });
  });
  describe("when a receipt arrives after the close", () => {
    it("should replace the counted maximum with the measured cost exactly once", async () => {
      const store = await ledger();
      const key = await dispatchCall(store, "call-1", T0);
      await store.closeUnconfirmed({ ...key, now: T0 + DAY });
      const settled = await store.settle({ ...key, ...measured });
      expect(settled).toMatchObject({ state: "settled", actual: measured.actual, unconfirmedAt: T0 + DAY });
      for (const account of [
        await store.getTenant(201, "period-1"),
        await store.getRun(201, "run-1"),
      ]) {
        expect(account!.consumed).toEqual(measured.actual);
        expect(account!.held).toEqual(all(0));
      }
      // The same receipt again changes nothing; a different one is refused.
      expect(await store.settle({ ...key, ...measured })).toEqual(settled);
      await expect(
        store.settle({ ...key, ...measured, receiptDigest: "c".repeat(64) })
      ).rejects.toMatchObject({ code: "SETTLEMENT_CONFLICT" });
      expect((await store.getTenant(201, "period-1"))!.consumed).toEqual(measured.actual);
      // And a settled call is never closed again.
      expect(await store.closeUnconfirmed({ ...key, now: T0 + 3 * DAY })).toMatchObject({ closed: false });
    });
  });
});

describe("the platform-wide pause", () => {
  const nextReservation = (store: BudgetStore, at: number, organizationId = 201) =>
    reserveCall(store, `next-${at}`, at, organizationId);

  describe("when calls become unconfirmed across tenants", () => {
    it("should refuse new reservations at the fifth in an hour and lift exactly when the first leaves the hour", async () => {
      const store = await ledger();
      for (let index = 0; index < UNCONFIRMED_PAUSE_THRESHOLD - 1; index++)
        await unconfirmedCall(store, `call-${index}`, T0 + index, index % 2 === 0 ? 201 : 202);
      await expect(nextReservation(store, T0 + 10)).resolves.toBeDefined();
      await unconfirmedCall(store, "call-fifth", T0 + 20, 202);
      for (const organizationId of [201, 202])
        await expect(nextReservation(store, T0 + 30, organizationId)).rejects.toMatchObject({
          code: "PAUSED_FOR_UNCONFIRMED_CALLS",
        });
      await expect(nextReservation(store, T0 + HOUR - 1)).rejects.toMatchObject({
        code: "PAUSED_FOR_UNCONFIRMED_CALLS",
      });
      // The call at T0 leaves the window; four remain.
      await expect(nextReservation(store, T0 + HOUR)).resolves.toBeDefined();
    });
  });
  describe("when the pause holds", () => {
    it("should still replay a reservation it had already admitted, which adds no spend", async () => {
      const store = await ledger();
      const admitted = await reserveCall(store, "admitted", T0);
      for (let index = 0; index < UNCONFIRMED_PAUSE_THRESHOLD; index++)
        await unconfirmedCall(store, `call-${index}`, T0 + 1 + index);
      const replay = await store.reserve({
        ...admitted,
        periodId: "period-1",
        runId: "run-1",
        requestDigest: "a".repeat(64),
        requested,
        now: T0 + 100,
      });
      expect(replay).toMatchObject({ invocationKey: "admitted", state: "reserved" });
      await expect(nextReservation(store, T0 + 100)).rejects.toMatchObject({
        code: "PAUSED_FOR_UNCONFIRMED_CALLS",
      });
    });
    it("should keep counting calls whose receipts arrived late, for the rest of the hour", async () => {
      const store = await ledger();
      for (let index = 0; index < UNCONFIRMED_PAUSE_THRESHOLD; index++) {
        const key = await unconfirmedCall(store, `call-${index}`, T0 + index);
        await store.settle({ ...key, ...measured });
      }
      expect(await store.countUnconfirmedSince(T0)).toBe(UNCONFIRMED_PAUSE_THRESHOLD);
      await expect(nextReservation(store, T0 + 100)).rejects.toMatchObject({
        code: "PAUSED_FOR_UNCONFIRMED_CALLS",
      });
    });
  });
  describe("when the pause trips", () => {
    it("should email the owner once per clock hour, however many monitors check", async () => {
      const store = await ledger();
      for (let index = 0; index < UNCONFIRMED_PAUSE_THRESHOLD; index++)
        await unconfirmedCall(store, `call-${index}`, T0 + index);
      const at = T0 + 10;
      const first = monitor(store, () => at);
      const second = monitor(store, () => at);
      const checks = await Promise.all([
        first.checkPause(),
        second.checkPause(),
        first.checkPause(),
        second.checkPause(),
      ]);
      expect(checks.every(check => check.paused && check.recent === 5)).toBe(true);
      expect(checks.filter(check => check.alerted)).toHaveLength(1);
      expect([...first.notify.mock.calls, ...second.notify.mock.calls]).toEqual([
        [{ kind: "pause", unconfirmedLastHour: 5, threshold: 5, at }],
      ]);
    });
    it("should email again in the next clock hour while the pause still holds", async () => {
      const store = await ledger();
      // Five calls in the last minutes of the 09:00 hour stay in the window past 10:00.
      for (let index = 0; index < UNCONFIRMED_PAUSE_THRESHOLD; index++)
        await unconfirmedCall(store, `call-${index}`, T0 + HOUR - 60_000 + index);
      let now = T0 + HOUR - 1000;
      const watch = monitor(store, () => now);
      expect((await watch.checkPause()).alerted).toBe(true);
      expect((await watch.checkPause()).alerted).toBe(false);
      now = T0 + HOUR + 1000;
      expect((await watch.checkPause()).alerted).toBe(true);
      expect(watch.notify).toHaveBeenCalledTimes(2);
    });
    it("should not email below the threshold", async () => {
      const store = await ledger();
      for (let index = 0; index < UNCONFIRMED_PAUSE_THRESHOLD - 1; index++)
        await unconfirmedCall(store, `call-${index}`, T0 + index);
      const watch = monitor(store, () => T0 + 10);
      expect(await watch.checkPause()).toEqual({ paused: false, alerted: false, recent: 4 });
      expect(watch.notify).not.toHaveBeenCalled();
    });
    it("should log each call as it becomes unconfirmed and email when that call trips the pause", async () => {
      const store = await ledger();
      const watch = monitor(store, () => T0 + 10);
      for (let index = 0; index < UNCONFIRMED_PAUSE_THRESHOLD; index++) {
        const key = await dispatchCall(store, `call-${index}`, T0 + index);
        const { reservation } = await store.markUnknown({ ...key, now: T0 + index });
        await watch.onUnconfirmed({
          organizationId: 201,
          runId: "run-1",
          invocationKey: key.invocationKey,
          requested: reservation.requested,
          unconfirmedAt: reservation.unconfirmedAt!,
          cause: "unknown_outcome",
        });
        expect(watch.notify).toHaveBeenCalledTimes(index === UNCONFIRMED_PAUSE_THRESHOLD - 1 ? 1 : 0);
      }
      expect(watch.lines).toHaveLength(UNCONFIRMED_PAUSE_THRESHOLD);
      expect(watch.lines[0]).toEqual({
        event: "model_call_unconfirmed",
        organizationId: 201,
        runId: "run-1",
        invocationKey: "call-0",
        reservedCostMicros: 10,
        reservedInputTokens: 10,
        reservedOutputTokens: 10,
        cause: "unknown_outcome",
        unconfirmedAt: T0,
      });
    });
  });
});

describe("the owner's daily email", () => {
  /** Calls that became unconfirmed yesterday (12 December): two tenants, three calls. */
  async function yesterday(store: BudgetStore) {
    await unconfirmedCall(store, "call-1", T0, 201);
    await unconfirmedCall(store, "call-2", T0 + 2 * HOUR, 202);
    await unconfirmedCall(store, "call-3", T0 + 4 * HOUR, 201);
  }
  const today = T0 + DAY; // 09:00 UTC on 13 December
  const summary: OwnerAlert = {
    kind: "daily_summary",
    day: "2026-12-12",
    holds: 3,
    maximumCostMicros: 30,
    tenants: [
      { organizationId: 201, holds: 2, maximumCostMicros: 20 },
      { organizationId: 202, holds: 1, maximumCostMicros: 10 },
    ],
    moreTenants: false,
  };

  describe("when no call became unconfirmed yesterday", () => {
    it("should send nothing", async () => {
      const store = await ledger();
      await unconfirmedCall(store, "today", today - 1000);
      const watch = monitor(store, () => today);
      expect(await watch.sendDailySummary()).toEqual({ day: "2026-12-12", holds: 0, sent: false });
      expect(watch.notify).not.toHaveBeenCalled();
    });
  });
  describe("when calls became unconfirmed yesterday", () => {
    it("should send one email for the day across every monitor and every run", async () => {
      const store = await ledger();
      await yesterday(store);
      // Two instances whose clocks differ by seconds run at the same moment...
      const first = monitor(store, () => today);
      const second = monitor(store, () => today + 5000);
      await Promise.all([first.sendDailySummary(), second.sendDailySummary()]);
      // ...and later runs that day, on either, find the email already sent.
      const later = monitor(store, () => today + 6 * HOUR);
      await later.sendDailySummary();
      await later.run();
      await first.sendDailySummary();
      const sent = [...first.notify.mock.calls, ...second.notify.mock.calls, ...later.notify.mock.calls];
      expect(sent).toEqual([[summary]]);
    });
    it("should count only calls that became unconfirmed during that UTC day", async () => {
      const store = await ledger();
      const midnight = Date.UTC(2026, 11, 12);
      await unconfirmedCall(store, "before", midnight - 1);
      await unconfirmedCall(store, "first", midnight);
      await unconfirmedCall(store, "last", midnight + DAY - 1, 202);
      await unconfirmedCall(store, "after", midnight + DAY);
      const watch = monitor(store, () => midnight + DAY + 1);
      expect(await watch.sendDailySummary()).toEqual({ day: "2026-12-12", holds: 2, sent: true });
      expect(watch.notify.mock.calls[0][0]).toMatchObject({
        holds: 2,
        tenants: [
          { organizationId: 201, holds: 1 },
          { organizationId: 202, holds: 1 },
        ],
      });
    });
    it("should retry on the next run when sending fails, rather than lose the email", async () => {
      const store = await ledger();
      await yesterday(store);
      let fail = true;
      const watch = monitor(store, () => today, async () => {
        if (fail) throw new Error("mail provider down");
      });
      expect((await watch.sendDailySummary()).sent).toBe(false);
      expect(watch.lines).toEqual([
        { event: "model_call_alert_failed", alert: "daily_summary", step: "send" },
      ]);
      fail = false;
      expect((await watch.sendDailySummary()).sent).toBe(true);
      expect((await watch.sendDailySummary()).sent).toBe(false);
      expect(watch.notify).toHaveBeenCalledTimes(2);
    });
    it("should retry after a sender that died mid-send lets its claim lapse", async () => {
      const store = await ledger();
      await yesterday(store);
      // A process claims the email, then dies before sending or giving the claim back.
      expect(await store.acquireAlert("daily:2026-12-12", 30 * 60 * 1000, today)).not.toBeNull();
      let now = today + 60_000;
      const watch = monitor(store, () => now);
      expect((await watch.sendDailySummary()).sent).toBe(false);
      now = today + 30 * 60 * 1000;
      expect((await watch.sendDailySummary()).sent).toBe(true);
      expect(watch.notify).toHaveBeenCalledTimes(1);
    });
  });
  describe("when more tenants were affected than the email lists", () => {
    it("should list the first hundred and say there were more", async () => {
      const store = await ledger();
      const tenants = Array.from({ length: 101 }, (_, index) => ({
        organizationId: 1000 + index,
        holds: 1,
        maximumCostMicros: 10,
      }));
      const watch = monitor(
        { ...store, summarizeUnconfirmed: async () => tenants } as BudgetStore,
        () => today
      );
      expect((await watch.sendDailySummary()).holds).toBe(100);
      expect(watch.notify.mock.calls[0][0]).toMatchObject({
        holds: 100,
        maximumCostMicros: 1000,
        moreTenants: true,
      });
      expect((watch.notify.mock.calls[0][0] as { tenants: unknown[] }).tenants).toHaveLength(100);
    });
  });
});

describe("an operator's top-up after an outage", () => {
  function auditor(fail = false) {
    const entries: PlatformAuditEntry[] = [];
    const audit = vi.fn(async (entry: PlatformAuditEntry) => {
      entries.push(entry);
      if (fail) throw new Error("audit chain unavailable");
    });
    return { entries, audit };
  }
  const topUp = {
    organizationId: 201,
    periodId: "period-1",
    expectedLimits: all(1000),
    limits: { ...all(1000), costMicros: 2000 },
    actorId: 3,
    reason: "Provider outage on 12 December counted calls at their maximum.",
  };

  describe("when the operator raises a tenant's limit", () => {
    it("should raise it, leave every reservation untouched and record it in the platform's own audit chain", async () => {
      const store = await ledger();
      const key = await dispatchCall(store, "call-1", T0);
      await store.closeUnconfirmed({ ...key, now: T0 + DAY });
      const before = await store.get(201, "call-1");
      const { entries, audit } = auditor();
      const result = await raiseTenantModelBudget({ store, audit }, topUp);
      expect(result.raised).toBe(true);
      expect(result.account.limits).toEqual(topUp.limits);
      expect(await store.get(201, "call-1")).toEqual(before);
      expect(entries).toEqual([
        {
          userId: 3,
          // Never a tenant's Audit Trail: tenants can read and export theirs.
          organizationId: null,
          action: "model_budget.limits_raised",
          entityType: "model_budget_tenant_period",
          details: {
            tenantOrganizationId: 201,
            periodId: "period-1",
            previousLimits: all(1000),
            limits: topUp.limits,
            reason: topUp.reason,
            replayed: false,
          },
        },
      ]);
    });
    it("should let through a reservation the closed calls had crowded out", async () => {
      const store = createMemoryBudgetStore();
      await store.provisionTenant({
        organizationId: 201,
        periodId: "period-1",
        startsAt: 0,
        endsAt: T0 + 2 * DAY,
        limits: requested,
      });
      await store.provisionRun({ organizationId: 201, runId: "run-1", limits: all(1000) });
      const key = await dispatchCall(store, "call-1", T0);
      await store.closeUnconfirmed({ ...key, now: T0 + DAY });
      await expect(reserveCall(store, "call-2", T0 + DAY)).rejects.toMatchObject({
        code: "BUDGET_EXCEEDED",
      });
      await raiseTenantModelBudget(
        { store, audit: auditor().audit },
        { ...topUp, expectedLimits: requested, limits: { costMicros: 20, inputTokens: 20, outputTokens: 20, calls: 2 } }
      );
      await expect(reserveCall(store, "call-2", T0 + DAY)).resolves.toBeDefined();
    });
  });
  describe("when the limits changed since the operator looked", () => {
    it("should refuse rather than overwrite, and record nothing", async () => {
      const store = await ledger();
      const { entries, audit } = auditor();
      await expect(
        raiseTenantModelBudget({ store, audit }, { ...topUp, expectedLimits: all(999) })
      ).rejects.toMatchObject({ code: "REQUEST_CONFLICT" });
      expect((await store.getTenant(201, "period-1"))!.limits).toEqual(all(1000));
      expect(entries).toEqual([]);
    });
  });
  describe("when a top-up that already landed is retried", () => {
    it("should change nothing and record the retry as a replay", async () => {
      const store = await ledger();
      const { entries, audit } = auditor();
      await raiseTenantModelBudget({ store, audit }, topUp);
      expect((await raiseTenantModelBudget({ store, audit }, topUp)).raised).toBe(false);
      expect(entries.map(entry => entry.details.replayed)).toEqual([false, true]);
    });
  });
  describe("when the audit record cannot be written", () => {
    it("should fail loudly after the raise, so a retry records it", async () => {
      const store = await ledger();
      await expect(raiseTenantModelBudget({ store, audit: auditor(true).audit }, topUp)).rejects.toThrow(
        "audit chain unavailable"
      );
      expect((await store.getTenant(201, "period-1"))!.limits).toEqual(topUp.limits);
      const { entries, audit } = auditor();
      await raiseTenantModelBudget({ store, audit }, topUp);
      expect(entries).toMatchObject([{ organizationId: null, details: { replayed: true } }]);
    });
  });
  describe("when the request has no usable reason or operator", () => {
    it.each([
      ["an empty reason", { reason: "" }],
      ["a blank reason", { reason: "   " }],
      ["an over-long reason", { reason: "x".repeat(501) }],
      ["a reason with a line break", { reason: "outage\nrefund" }],
      ["no operator", { actorId: 0 }],
      ["a fractional operator", { actorId: 1.5 }],
    ])("should refuse %s before touching the ledger", async (_name, change) => {
      const store = await ledger();
      const raise = vi.spyOn(store, "raiseTenantLimits");
      const { audit } = auditor();
      await expect(
        raiseTenantModelBudget({ store, audit }, { ...topUp, ...change })
      ).rejects.toMatchObject({ code: "INVALID_BUDGET" });
      expect(raise).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    });
  });
});

describe("keeping unconfirmed costs out of tenants' Audit Trail", () => {
  it("should give the model accounting code no way to write a tenant audit record", async () => {
    const directory = new URL("./", import.meta.url);
    const sources = (await readdir(directory)).filter(
      name => name.endsWith(".ts") && !name.endsWith(".test.ts")
    );
    expect(sources).toContain("unconfirmed.ts");
    for (const name of sources) {
      const text = await readFile(new URL(name, directory), "utf8");
      const imports = [...text.matchAll(/from\s+["']([^"']+)["']/g)].map(match => match[1]);
      // Alerts, logs and top-up audits reach people only through injected functions.
      for (const path of imports) {
        expect(path, `${name} imports ${path}`).not.toMatch(/routers|audit|_core|drizzle|email/i);
        expect(path.startsWith("./") || path.startsWith("../") || path.startsWith("node:") || path === "mysql2/promise", `${name} imports ${path}`).toBe(true);
      }
    }
  });
});
