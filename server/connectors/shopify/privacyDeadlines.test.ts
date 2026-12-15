import { MySqlDialect } from "drizzle-orm/mysql-core";
import { sql, type SQL } from "drizzle-orm";
import { shopifyPrivacyRequests } from "../../../drizzle/shopify_schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkShopifyPrivacyDeadlinesOncePerDay,
  SHOPIFY_PRIVACY_STATUS_CLASSES,
  describeShopifyPrivacyAttention,
  type ShopifyPrivacyAttentionGroup,
} from "./privacyDeadlines";
import { rowOf, scriptedDb } from "./scriptedDb.testkit";

const REQUESTS = "shopify_privacy_requests";
const LEASES = "scheduled_work_leases";
const NOW = new Date("2026-10-05T12:00:00.000Z");
const DAY = 24 * 60 * 60_000;

function group(overrides: Partial<ShopifyPrivacyAttentionGroup> = {}): ShopifyPrivacyAttentionGroup {
  return {
    topic: "shop/redact",
    status: "manual_review",
    requests: 1,
    oldestReceivedAt: new Date(NOW.getTime() - 5 * DAY),
    overdue: 0,
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("when the privacy requests are counted", () => {
  it("should ask for those needing a person, and those stuck for over three days, with Shopify's 30-day cutoff", async () => {
    const fake = scriptedDb({ select: { [REQUESTS]: [[]] } });
    await checkShopifyPrivacyDeadlinesOncePerDay({ db: fake.db as never, now: () => NOW });

    const where = fake.ops.find((op) => op.kind === "select" && op.table === REQUESTS)?.where;
    expect(where?.params).toEqual([
      "manual_review", "blocked_dependency", "blocked_legal_retention", "failed_terminal", "failed",
      "received", "processing", "failed_retryable", "awaiting_delivery",
      // Received before this, encoded by the column (UTC), not by the process's timezone.
      "2026-10-02 12:00:00.000",
    ]);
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
    expect(message?.title).toBe("Shopify privacy requests OVERDUE: 1 past Shopify's 30-day deadline");
    expect(message?.requests).toBe(5);
    expect(message?.content).toContain("- customers/redact · failed_terminal: 2 request(s); oldest received 2026-08-26, OVERDUE since 2026-09-25");
    expect(message?.content).toContain("- shop/redact · manual_review: 3 request(s); oldest received 2026-09-30, due by 2026-10-30 (25 days left)");
    expect(message?.content).toContain("Shop redaction completes through a guarded durable worker; jobs that cannot pass its safety checks need manual review.");
  });

  it("should carry counts and dates only — no field from any request", () => {
    const message = describeShopifyPrivacyAttention([group()], NOW);
    expect(message?.title).toBe("Shopify privacy requests need action: 1");
    expect(Object.keys(group()).sort()).toEqual(["oldestReceivedAt", "overdue", "requests", "status", "topic"]);
  });
});

describe("when the deadline check finds requests needing attention", () => {
  // The claim's own module runs for real here, over the scripted database, so
  // these assert what each step of the claim sends. The branches where a step
  // fails are in privacyReminderClaim.test.ts; the race the claim exists for is
  // proven on real MySQL in privacyReminderOncePerDay.db.test.ts.
  function due(rows: ShopifyPrivacyAttentionGroup[]) {
    return scriptedDb({ select: { [REQUESTS]: [rows] } });
  }

  it("should log the counts, claim today's UTC date for 30 minutes, email, then keep the claim for two days", async () => {
    const fake = due([group({ overdue: 1 })]);
    const notify = vi.fn(async () => true);

    const result = await checkShopifyPrivacyDeadlinesOncePerDay({ db: fake.db as never, now: () => NOW, notify });

    expect(result).toEqual({ claimed: true, requests: 1, overdue: 1, notified: true });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.any(String), { code: "shopify_privacy_overdue", requests: 1, overdue: 1 });
    const [claim] = fake.writes("insert", LEASES);
    expect(rowOf(claim)).toMatchObject({
      workKey: "shopify:privacy-reminder:2026-10-05",
      expiresAt: new Date(NOW.getTime() + 30 * 60_000),
    });
    const [kept] = fake.writes("update", LEASES);
    expect(rowOf(kept)).toEqual({ expiresAt: new Date(NOW.getTime() + 2 * DAY) });
    // Kept only while it is still this run's claim.
    expect(kept?.where?.params).toEqual(["shopify:privacy-reminder:2026-10-05", rowOf(claim)?.leaseId]);
  });

  it("should then delete only this reminder's claims that expired over a day ago", async () => {
    const fake = due([group()]);

    await checkShopifyPrivacyDeadlinesOncePerDay({ db: fake.db as never, now: () => NOW, notify: async () => true });

    const [cleanup] = fake.writes("delete", LEASES);
    expect(cleanup?.where?.sql).toContain(" like ");
    expect(cleanup?.where?.params).toEqual(["2026-10-04 12:00:00.000", "shopify:privacy-reminder:%"]);
  });

  it("should give the day back, by this run's claim only, when the email cannot be sent", async () => {
    const fake = due([group()]);
    const notify = vi.fn(async () => { throw new Error("resend down"); });

    const result = await checkShopifyPrivacyDeadlinesOncePerDay({ db: fake.db as never, now: () => NOW, notify });

    expect(result).toEqual({ claimed: true, requests: 1, overdue: 0, notified: false });
    const [claim] = fake.writes("insert", LEASES);
    const deletes = fake.writes("delete", LEASES);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.where?.params).toEqual(["shopify:privacy-reminder:2026-10-05", rowOf(claim)?.leaseId]);
    expect(fake.writes("update", LEASES)).toEqual([]);
    expect(console.error).toHaveBeenCalledWith(expect.any(String), { code: "shopify_privacy_reminder_not_sent", requests: 1 });
  });
});

describe("when the deadline check finds nothing needing attention", () => {
  it("should neither claim the day nor email, so a request that needs a person later today is still emailed", async () => {
    const fake = scriptedDb({ select: { [REQUESTS]: [[]] } });
    const notify = vi.fn(async () => true);

    const result = await checkShopifyPrivacyDeadlinesOncePerDay({ db: fake.db as never, now: () => NOW, notify });

    expect(result).toEqual({ claimed: false, requests: 0, overdue: 0, notified: false });
    expect(notify).not.toHaveBeenCalled();
    expect(fake.ops.filter((op) => op.table === LEASES)).toEqual([]);
  });
});
