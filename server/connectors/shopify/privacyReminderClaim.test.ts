/**
 * The claim on a day's Shopify privacy-deadline email, where one of its steps
 * fails, and the hourly check that asks for it.
 *
 * Keeping the claim can fail after the email has gone. Nothing the run did is
 * undone by that, so the failure is logged under its own code and the run
 * answers normally. Thrown, it would reach the privacy sweep's "deadline check
 * unavailable" log, which says the opposite of what happened. A later check that
 * day may then send the email again; privacyDeadlines.ts names this case.
 *
 * The lease module is mocked here, so each step can be made to fail or refuse.
 * What each step sends is asserted in privacyDeadlines.test.ts, and the race the
 * claim exists for is proven on real MySQL in
 * privacyReminderOncePerDay.db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { scriptedDb } from "./scriptedDb.testkit";

const lease = vi.hoisted(() => ({
  acquireWorkLease: vi.fn(),
  renewWorkLease: vi.fn(),
  releaseWorkLease: vi.fn(),
  deleteExpiredWorkLeases: vi.fn(),
}));
vi.mock("../../scheduledWorkLease", () => lease);

import {
  checkShopifyPrivacyDeadlinesOncePerDay,
  resetShopifyPrivacyDeadlineThrottle,
  runShopifyPrivacyDeadlineCheck,
  SHOPIFY_PRIVACY_DEADLINE_CHECK_MS,
  type ShopifyPrivacyAttentionGroup,
} from "./privacyDeadlines";

const REQUESTS = "shopify_privacy_requests";
const NOW = new Date("2026-11-04T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const DUE: ShopifyPrivacyAttentionGroup = {
  topic: "shop/redact",
  status: "manual_review",
  requests: 2,
  oldestReceivedAt: new Date(NOW.getTime() - 31 * DAY),
  overdue: 1,
};
const HELD = { workKey: "shopify:privacy-reminder:2026-11-04", leaseId: "lease-1" };

/** A database whose count always finds DUE. */
const dueDb = () => scriptedDb({ standing: { [REQUESTS]: [DUE] } });

function runOnce(notify = vi.fn().mockResolvedValue(true)) {
  return checkShopifyPrivacyDeadlinesOncePerDay({ db: dueDb().db as never, now: () => NOW, notify });
}

const warned = () => vi.mocked(console.warn).mock.calls;
const loggedCodes = (method: "error" | "info") =>
  vi.mocked(console[method]).mock.calls.map((call) => (call[1] as { code?: string } | undefined)?.code);

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  resetShopifyPrivacyDeadlineThrottle();
  lease.acquireWorkLease.mockReset().mockResolvedValue(HELD);
  lease.renewWorkLease.mockReset().mockResolvedValue(true);
  lease.releaseWorkLease.mockReset().mockResolvedValue(undefined);
  lease.deleteExpiredWorkLeases.mockReset().mockResolvedValue(0);
});
afterEach(() => vi.restoreAllMocks());

describe("when the email was sent and the claim is kept", () => {
  it("should answer normally, warn about nothing, and clean up only this reminder's expired claims", async () => {
    await expect(runOnce()).resolves.toEqual({ claimed: true, requests: 2, overdue: 1, notified: true });
    expect(warned()).toEqual([]);
    expect(lease.releaseWorkLease).not.toHaveBeenCalled();
    expect(lease.deleteExpiredWorkLeases).toHaveBeenCalledWith(
      expect.anything(),
      new Date(NOW.getTime() - DAY),
      "shopify:privacy-reminder:",
    );
  });
});

describe("when the email was sent and the database is lost before the claim is kept", () => {
  it("should log that under its own code and answer normally, not throw", async () => {
    lease.renewWorkLease.mockRejectedValue(new Error("connection lost"));

    await expect(runOnce()).resolves.toEqual({ claimed: true, requests: 2, overdue: 1, notified: true });
    expect(warned()).toEqual([
      [
        expect.stringContaining("could not be recorded"),
        expect.objectContaining({ code: "shopify_privacy_reminder_keep_failed" }),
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
  it("should log that another email may have gone out, and answer normally", async () => {
    lease.renewWorkLease.mockResolvedValue(false);

    await expect(runOnce()).resolves.toEqual({ claimed: true, requests: 2, overdue: 1, notified: true });
    expect(warned()).toEqual([
      [expect.stringContaining("outlasted its claim"), { code: "shopify_privacy_reminder_claim_lost" }],
    ]);
  });
});

describe("when another process already holds the day's claim", () => {
  it("should still count and log the requests, but not email", async () => {
    lease.acquireWorkLease.mockResolvedValue(null);
    const notify = vi.fn().mockResolvedValue(true);

    await expect(runOnce(notify)).resolves.toEqual({ claimed: false, requests: 2, overdue: 1, notified: false });
    expect(notify).not.toHaveBeenCalled();
    // The log line is half of what the check reports, and it is not once a day.
    expect(loggedCodes("error")).toEqual(["shopify_privacy_overdue"]);
    expect(loggedCodes("info")).toEqual(["shopify_privacy_reminder_claimed_elsewhere"]);
  });
});

describe("when the email is not sent and the day cannot be given back", () => {
  it("should log both and answer normally, leaving the claim to lapse", async () => {
    lease.releaseWorkLease.mockRejectedValue(new Error("connection lost"));

    await expect(runOnce(vi.fn().mockResolvedValue(false))).resolves.toEqual({
      claimed: true,
      requests: 2,
      overdue: 1,
      notified: false,
    });
    expect(warned()).toEqual([
      [expect.stringContaining("lapses within 30 minutes"), expect.objectContaining({ code: "shopify_privacy_reminder_release_failed" })],
    ]);
    expect(loggedCodes("error")).toContain("shopify_privacy_reminder_not_sent");
    expect(lease.renewWorkLease).not.toHaveBeenCalled();
  });
});

describe("when the claim itself fails", () => {
  it("should throw without emailing, so the privacy sweep tries again at its next pass", async () => {
    lease.acquireWorkLease.mockRejectedValue(new Error("connection lost"));
    const notify = vi.fn().mockResolvedValue(true);

    await expect(runOnce(notify)).rejects.toThrow("connection lost");
    expect(notify).not.toHaveBeenCalled();
  });
});

describe("when the privacy sweep runs the check every 30 seconds", () => {
  let clock: number;
  const notify = vi.fn();
  const counts = (fake: ReturnType<typeof dueDb>) => fake.ops.filter((op) => op.table === REQUESTS).length;

  beforeEach(() => {
    clock = NOW.getTime();
    notify.mockReset().mockResolvedValue(true);
  });

  it("should count at most hourly in each process, and ask for the day's claim at every count", async () => {
    const fake = dueDb();
    const deps = { db: fake.db as never, now: () => new Date(clock), notify };

    await runShopifyPrivacyDeadlineCheck(deps);
    clock += SHOPIFY_PRIVACY_DEADLINE_CHECK_MS - 1;
    await runShopifyPrivacyDeadlineCheck(deps); // inside the hour: not even counted
    expect(counts(fake)).toBe(1);

    lease.acquireWorkLease.mockResolvedValue(null); // the claim from the first check is held
    clock += 1;
    await runShopifyPrivacyDeadlineCheck(deps); // counted again; the claim refuses a second email
    expect(counts(fake)).toBe(2);
    expect(lease.acquireWorkLease).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("should ask for the claim again after a restart, rather than trusting its own memory", async () => {
    const deps = { db: dueDb().db as never, now: () => new Date(clock), notify };
    await runShopifyPrivacyDeadlineCheck(deps);

    resetShopifyPrivacyDeadlineThrottle(); // a restart: the process forgets, the database does not
    lease.acquireWorkLease.mockResolvedValue(null);
    clock += 60_000;
    await runShopifyPrivacyDeadlineCheck(deps);

    expect(lease.acquireWorkLease).toHaveBeenLastCalledWith(
      expect.anything(),
      "shopify:privacy-reminder:2026-11-04",
      30 * 60_000,
      new Date(clock),
    );
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("should retry an email that was not sent at the next hourly check, not a day later", async () => {
    const deps = { db: dueDb().db as never, now: () => new Date(clock), notify };
    notify.mockResolvedValueOnce(false);

    await runShopifyPrivacyDeadlineCheck(deps);
    expect(lease.releaseWorkLease).toHaveBeenCalledWith(expect.anything(), HELD);

    clock += SHOPIFY_PRIVACY_DEADLINE_CHECK_MS;
    await runShopifyPrivacyDeadlineCheck(deps);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(lease.renewWorkLease).toHaveBeenCalledTimes(1);
  });

  it("should claim the next UTC day's email under that day's key", async () => {
    const deps = { db: dueDb().db as never, now: () => new Date(clock), notify };
    await runShopifyPrivacyDeadlineCheck(deps);

    clock = Date.parse("2026-11-05T00:30:00.000Z");
    await runShopifyPrivacyDeadlineCheck(deps);
    expect(lease.acquireWorkLease.mock.calls.map((call) => call[1])).toEqual([
      "shopify:privacy-reminder:2026-11-04",
      "shopify:privacy-reminder:2026-11-05",
    ]);
  });

  it("should count again at the next sweep when a count fails, not an hour later", async () => {
    await expect(runShopifyPrivacyDeadlineCheck({ db: null, now: () => new Date(clock), notify })).rejects.toThrow(
      "Database unavailable",
    );

    clock += 30_000; // the privacy sweep's next pass
    const fake = dueDb();
    await runShopifyPrivacyDeadlineCheck({ db: fake.db as never, now: () => new Date(clock), notify });
    expect(counts(fake)).toBe(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("should ask again at the next sweep when the claim fails, not an hour later", async () => {
    lease.acquireWorkLease.mockRejectedValueOnce(new Error("connection lost"));
    const deps = { db: dueDb().db as never, now: () => new Date(clock), notify };
    await expect(runShopifyPrivacyDeadlineCheck(deps)).rejects.toThrow("connection lost");

    clock += 30_000;
    await runShopifyPrivacyDeadlineCheck(deps);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
