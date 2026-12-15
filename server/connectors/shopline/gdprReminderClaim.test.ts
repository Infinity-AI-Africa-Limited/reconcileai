/**
 * Keeping the daily GDPR reminder's claim once the day's check is done.
 *
 * Keeping it can fail after the email has gone. Nothing the run did is undone
 * by that, so the failure is logged under its own code and the run answers
 * normally. Thrown, it would reach the batch's "could not check open GDPR
 * requests" log, which says the opposite of what happened. A later trigger
 * that day may then send the reminder again; gdprDeadlines.ts names this case.
 *
 * The lease module is mocked here, so the keep can be made to fail. The race
 * the claim exists for is proven on real MySQL in
 * gdprReminderOncePerDay.db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../shopify/scriptedDb.testkit";

const lease = vi.hoisted(() => ({
  acquireWorkLease: vi.fn(),
  renewWorkLease: vi.fn(),
  releaseWorkLease: vi.fn(),
  deleteExpiredWorkLeases: vi.fn(),
}));
vi.mock("../../scheduledWorkLease", () => lease);

import { checkShoplineGdprDeadlinesOncePerDay } from "./gdprDeadlines";

const REQUESTS = "sl_connector_gdpr_requests";
const NOW = new Date("2026-11-04T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const OPEN = { requests: 2, oldestReceivedAt: new Date(NOW.getTime() - 31 * DAY), overdue: 1 };
const HELD = { workKey: "shopline:gdpr-reminder:2026-11-04", leaseId: "lease-1" };

function runOnce() {
  const fake = scriptedDb({ select: { [REQUESTS]: [[OPEN]] } });
  const notify = vi.fn().mockResolvedValue(true);
  return checkShoplineGdprDeadlinesOncePerDay({ db: fake.db as never, now: () => NOW, notify });
}

const warned = () => vi.mocked(console.warn).mock.calls;

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  lease.acquireWorkLease.mockResolvedValue(HELD);
  lease.releaseWorkLease.mockResolvedValue(undefined);
  lease.deleteExpiredWorkLeases.mockResolvedValue(0);
});
afterEach(() => vi.restoreAllMocks());

describe("when the reminder was sent and the claim is kept", () => {
  it("should answer normally and warn about nothing", async () => {
    lease.renewWorkLease.mockResolvedValue(true);

    await expect(runOnce()).resolves.toEqual({ claimed: true, requests: 2, overdue: 1, notified: true });
    expect(warned()).toEqual([]);
    expect(lease.releaseWorkLease).not.toHaveBeenCalled();
  });

  it("should clean up only this reminder's own expired claims", async () => {
    lease.renewWorkLease.mockResolvedValue(true);

    await runOnce();
    expect(lease.deleteExpiredWorkLeases).toHaveBeenCalledWith(
      expect.anything(),
      new Date(NOW.getTime() - DAY),
      "shopline:gdpr-reminder:",
    );
  });
});

describe("when the reminder was sent and the database is lost before the claim is kept", () => {
  it("should log that under its own code and answer normally, not throw", async () => {
    lease.renewWorkLease.mockRejectedValue(new Error("connection lost"));

    await expect(runOnce()).resolves.toEqual({ claimed: true, requests: 2, overdue: 1, notified: true });
    expect(warned()).toEqual([
      [
        expect.stringContaining("could not be recorded"),
        expect.objectContaining({ code: "shopline_gdpr_reminder_keep_failed", notified: true }),
      ],
    ]);
  });

  it("should not give the day back, which would invite a repeat at once", async () => {
    lease.renewWorkLease.mockRejectedValue(new Error("connection lost"));

    await runOnce();
    expect(lease.releaseWorkLease).not.toHaveBeenCalled();
  });
});

describe("when the send outlasted the claim and another process took the day over", () => {
  it("should log that another reminder may have gone out, and answer normally", async () => {
    lease.renewWorkLease.mockResolvedValue(false);

    await expect(runOnce()).resolves.toEqual({ claimed: true, requests: 2, overdue: 1, notified: true });
    expect(warned()).toEqual([
      [expect.stringContaining("outlasted its claim"), { code: "shopline_gdpr_reminder_claim_lost" }],
    ]);
  });
});
