import { MySqlDialect } from "drizzle-orm/mysql-core";
import { sql, type SQL } from "drizzle-orm";
import { shopifyPrivacyRequests } from "../../../drizzle/shopify_schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkShopifyPrivacyDeadlines,
  SHOPIFY_PRIVACY_STATUS_CLASSES,
  describeShopifyPrivacyAttention,
  resetShopifyPrivacyDeadlineThrottle,
  runShopifyPrivacyDeadlineCheck,
  SHOPIFY_PRIVACY_DEADLINE_CHECK_MS,
  SHOPIFY_PRIVACY_DEADLINE_NOTIFY_MS,
  type ShopifyPrivacyAttentionGroup,
} from "./privacyDeadlines";
import { scriptedDb } from "./scriptedDb.testkit";

const REQUESTS = "shopify_privacy_requests";
const NOW = new Date("2026-10-05T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;

function group(overrides: Partial<ShopifyPrivacyAttentionGroup> = {}): ShopifyPrivacyAttentionGroup {
  const oldestReceivedAt = overrides.oldestReceivedAt ?? new Date(NOW.getTime() - 5 * DAY);
  return {
    topic: "shop/redact",
    status: "manual_review",
    requests: 1,
    oldestReceivedAt,
    // Counted from receipt unless a test gives an earlier uninstall.
    earliestDeadlineFrom: oldestReceivedAt,
    overdue: 0,
    unknownUninstall: 0,
    ...overrides,
  };
}

beforeEach(() => {
  resetShopifyPrivacyDeadlineThrottle();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("when the privacy requests are counted", () => {
  it("should ask for those needing a person, those stuck for over three days, and shop deletions with no usable uninstall time", async () => {
    const fake = scriptedDb({ select: { [REQUESTS]: [[]] } });
    await checkShopifyPrivacyDeadlines({ email: false }, { db: fake.db as never, now: () => NOW });

    const select = fake.ops.find((op) => op.kind === "select" && op.table === REQUESTS);
    expect(select?.where?.params).toEqual([
      "manual_review", "blocked_dependency", "blocked_legal_retention", "failed_terminal", "failed",
      "received", "processing", "failed_retryable", "awaiting_delivery",
      // Received before this, encoded by the column (UTC), not by the process's timezone.
      "2026-10-02 12:00:00.000",
      "received", "processing", "failed_retryable", "awaiting_delivery",
    ]);
    // In flight with no usable uninstall time: listed at once, not when stuck.
    expect(select?.where?.sql).toContain(
      "(`shopify_privacy_requests`.`topic` = 'shop/redact' AND (`shopify_connector_stores`.`uninstalledAt` IS NULL OR `shopify_connector_stores`.`uninstalledAt` > `shopify_privacy_requests`.`receivedAt`))",
    );
    expect(select?.fields).toEqual(["topic", "status", "requests", "oldestReceivedAt", "earliestDeadlineFrom", "overdue", "unknownUninstall"]);
  });

  it("should encode the overdue cutoff in the column's UTC form", () => {
    // The SUM(CASE…) fragment's parameter, rendered as the query would send it.
    const cutoff = new Date(NOW.getTime() - 30 * DAY);
    const rendered = new MySqlDialect().sqlToQuery(sql`${sql.param(cutoff, shopifyPrivacyRequests.receivedAt)}` as SQL);
    expect(rendered.params).toEqual(["2026-09-05 12:00:00.000"]);
  });
});

describe("when a privacy request's status is classified", () => {
  it("should place every status the column allows in exactly one class", () => {
    const classified = Object.values(SHOPIFY_PRIVACY_STATUS_CLASSES).flat();
    // A status in no class would never be reported, however long it sat there.
    expect([...classified].sort()).toEqual([...shopifyPrivacyRequests.status.enumValues].sort());
    expect(new Set(classified).size).toBe(classified.length);
  });

  it("should count an export the merchant has not downloaded as not yet complete", () => {
    // The request completes only on download; until then Shopify's clock runs.
    expect(SHOPIFY_PRIVACY_STATUS_CLASSES.expectedToMove).toContain("awaiting_delivery");
  });
});

describe("when the owner's message is written", () => {
  it("should say nothing when no request needs attention", () => {
    expect(describeShopifyPrivacyAttention([], NOW)).toBeNull();
  });

  it("should give each group's count, oldest receipt and deadline, and lead with anything overdue", () => {
    const message = describeShopifyPrivacyAttention(
      [
        group({ topic: "customers/redact", status: "failed_terminal", requests: 2, oldestReceivedAt: new Date(NOW.getTime() - 40 * DAY), overdue: 1 }),
        group({ requests: 3 }),
      ],
      NOW,
    );
    expect(message?.title).toBe("Shopify privacy requests OVERDUE: 1 past the 30-day deadline");
    expect(message?.requests).toBe(5);
    expect(message?.content).toContain("- customers/redact · failed_terminal: 2 request(s); oldest received 2026-08-26, OVERDUE since 2026-09-25");
    expect(message?.content).toContain("- shop/redact · manual_review: 3 request(s); oldest received 2026-09-30, due by 2026-10-30 (25 days left)");
    // Which count is Shopify's and which is ours.
    expect(message?.content).toContain("Shopify requires each request to be completed within 30 days of receipt.");
    expect(message?.content).toContain("we also count 30 days from the uninstall, our own stricter rule, and the earlier date applies");
    expect(message?.content).toContain("48-hour webhook delay or retry does not extend");
    expect(message?.content).toContain("Shop redaction completes through a guarded durable worker; jobs that cannot pass its safety checks need manual review.");
  });

  it("should carry counts and dates only — no field from any request", () => {
    const message = describeShopifyPrivacyAttention([group()], NOW);
    expect(message?.title).toBe("Shopify privacy requests need action: 1");
    expect(Object.keys(group()).sort()).toEqual([
      "earliestDeadlineFrom", "oldestReceivedAt", "overdue", "requests", "status", "topic", "unknownUninstall",
    ]);
  });

  it("should count a shop deletion with a recorded uninstall from the uninstall", () => {
    // Received five days ago, uninstalled seven days ago: due two days sooner than by receipt.
    const message = describeShopifyPrivacyAttention([group({ earliestDeadlineFrom: new Date(NOW.getTime() - 7 * DAY) })], NOW);
    expect(message?.content).toContain("- shop/redact · manual_review: 1 request(s); oldest received 2026-09-30, due by 2026-10-28 (23 days left)");
    expect(message?.content).not.toContain("no recorded uninstall time");
  });

  it("should say when a shop deletion's uninstall time is unknown, and that it may be due sooner", () => {
    const message = describeShopifyPrivacyAttention([group({ requests: 2, unknownUninstall: 2 })], NOW);
    expect(message?.content).toContain(
      "- shop/redact · manual_review: 2 request(s); oldest received 2026-09-30, due by 2026-10-30 (25 days left); 2 with no recorded uninstall time, so counted here from receipt and possibly due sooner: check when the app was uninstalled",
    );
  });
});

describe("when the deadline check runs", () => {
  function due(rows: ShopifyPrivacyAttentionGroup[]) {
    return scriptedDb({ select: { [REQUESTS]: [rows, rows, rows, rows, rows] } });
  }

  it("should log the counts and email the owner when asked to", async () => {
    const notify = vi.fn(async () => true);
    const result = await checkShopifyPrivacyDeadlines({ email: true }, { db: due([group({ overdue: 1 })]).db as never, now: () => NOW, notify });
    expect(result).toEqual({ requests: 1, overdue: 1, notified: true });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.any(String), { code: "shopify_privacy_overdue", requests: 1, overdue: 1 });
  });

  it("should not fail when the email cannot be sent", async () => {
    const notify = vi.fn(async () => { throw new Error("resend down"); });
    const result = await checkShopifyPrivacyDeadlines({ email: true }, { db: due([group()]).db as never, now: () => NOW, notify });
    expect(result.notified).toBe(false);
  });

  it("should count at most hourly and email at most daily, retrying an email that was not sent", async () => {
    const fake = due([group()]);
    const notify = vi.fn(async () => true);
    let clock = NOW.getTime();
    const deps = { db: fake.db as never, now: () => new Date(clock), notify };

    await runShopifyPrivacyDeadlineCheck(deps);
    expect(notify).toHaveBeenCalledTimes(1);

    clock += SHOPIFY_PRIVACY_DEADLINE_CHECK_MS - 1;
    await runShopifyPrivacyDeadlineCheck(deps); // inside the hour: not even counted
    expect(fake.ops.filter((op) => op.table === REQUESTS)).toHaveLength(1);

    clock += 1;
    await runShopifyPrivacyDeadlineCheck(deps); // counted again, but no second email today
    expect(fake.ops.filter((op) => op.table === REQUESTS)).toHaveLength(2);
    expect(notify).toHaveBeenCalledTimes(1);

    clock = NOW.getTime() + SHOPIFY_PRIVACY_DEADLINE_NOTIFY_MS;
    notify.mockResolvedValueOnce(false); // the day's email fails…
    await runShopifyPrivacyDeadlineCheck(deps);
    clock += SHOPIFY_PRIVACY_DEADLINE_CHECK_MS;
    await runShopifyPrivacyDeadlineCheck(deps); // …and is retried at the next hourly check
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it("should count again at the next sweep when a count fails, not an hour later", async () => {
    const fake = due([group()]);
    const notify = vi.fn(async () => true);
    let clock = NOW.getTime();
    await expect(runShopifyPrivacyDeadlineCheck({ db: null, now: () => new Date(clock), notify })).rejects.toThrow(
      "Database unavailable",
    );

    clock += 30_000; // the privacy sweep's next pass
    await runShopifyPrivacyDeadlineCheck({ db: fake.db as never, now: () => new Date(clock), notify });
    expect(fake.ops.filter((op) => op.table === REQUESTS)).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

describe("when customer suppression is recorded but scope review is unresolved", () => {
  it("should keep manual-review redaction visible and overdue instead of classifying it done", async () => {
    const review = group({
      topic: "customers/redact", status: "manual_review", requests: 1,
      oldestReceivedAt: new Date(NOW.getTime() - 40 * DAY), overdue: 1,
    });
    const fake = scriptedDb({ select: { [REQUESTS]: [[review]] } });
    const notify = vi.fn(async () => true);

    const result = await checkShopifyPrivacyDeadlines({ email: true }, { db: fake.db as never, now: () => NOW, notify });

    expect(result).toEqual({ requests: 1, overdue: 1, notified: true });
    expect(SHOPIFY_PRIVACY_STATUS_CLASSES.needsAPerson).toContain("manual_review");
    expect(SHOPIFY_PRIVACY_STATUS_CLASSES.done).not.toContain("manual_review");
    expect(fake.ops.find((op) => op.table === REQUESTS)?.where?.params).not.toContain("completed");
    expect(describeShopifyPrivacyAttention([review], NOW)?.content)
      .toContain("customers/redact · manual_review: 1 request(s); oldest received 2026-08-26, OVERDUE since 2026-09-25");
    expect(notify).toHaveBeenCalledTimes(1);
  });
});
