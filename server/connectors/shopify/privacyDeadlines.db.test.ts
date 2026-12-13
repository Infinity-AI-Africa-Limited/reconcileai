/**
 * The privacy-deadline count against a REAL MySQL — CI's database only, gated
 * like syncCursor.db.test.ts (the local .env names production).
 *
 * The overdue count compares in SQL against a cutoff the query sends, so only a
 * real engine can show the cutoff is encoded in the column's UTC terms and the
 * grouping counts what it should. Measured as deltas around this test's own
 * rows, so other rows in the table cannot disturb it.
 */
import { eq, inArray } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shopifyConnectorStores, shopifyPrivacyRequests } from "../../../drizzle/shopify_schema";
import { createAppPool } from "../../dbSession";
import { classifyDatabaseTarget } from "../../dbTarget";
import { findShopifyPrivacyRequestsNeedingAttention, type ShopifyPrivacyAttentionGroup } from "./privacyDeadlines";
import { recordedUninstallTime } from "./uninstallTime";

const url = process.env.DATABASE_URL;
const localDatabase = Boolean(url) && classifyDatabaseTarget(url).local;
const DAY = 24 * 60 * 60_000;
const NOW = new Date("2026-10-05T12:00:00.000Z");

function tally(groups: ShopifyPrivacyAttentionGroup[]) {
  return new Map(groups.map((group) => [`${group.topic}|${group.status}`, group]));
}

describe.runIf(localDatabase)("when privacy requests are counted in MySQL", () => {
  let pool: Pool;
  let db: MySql2Database;
  const ids: number[] = [];
  const storeIds: number[] = [];
  const hash = (n: number) => `${"d".repeat(56)}${String(Math.floor(Math.random() * 1e8) + n).padStart(8, "0")}`;

  beforeAll(async () => {
    // Built as production builds its pools: every session in UTC (CLAUDE.md §12).
    pool = createAppPool(url!).promise();
    db = drizzle(pool);
  });

  afterAll(async () => {
    if (!db) return;
    if (ids.length) await db.delete(shopifyPrivacyRequests).where(inArray(shopifyPrivacyRequests.id, ids));
    if (storeIds.length) await db.delete(shopifyConnectorStores).where(inArray(shopifyConnectorStores.id, storeIds));
    await pool.end();
  });

  it("should count those needing a person and those stuck, and which are overdue", async () => {
    const before = tally(await findShopifyPrivacyRequestsNeedingAttention(db as never, NOW));
    const rows = [
      // Needs a person: one overdue (31 days), one not (29 days).
      { topic: "shop/redact" as const, status: "manual_review" as const, receivedAt: new Date(NOW.getTime() - 31 * DAY) },
      { topic: "shop/redact" as const, status: "manual_review" as const, receivedAt: new Date(NOW.getTime() - 29 * DAY) },
      // In flight 4 days: stuck. In flight 1 day: not yet.
      { topic: "customers/redact" as const, status: "received" as const, receivedAt: new Date(NOW.getTime() - 4 * DAY) },
      { topic: "customers/redact" as const, status: "received" as const, receivedAt: new Date(NOW.getTime() - 1 * DAY) },
      // An export not downloaded after 4 days: stuck. After 1 day: not yet.
      { topic: "customers/data_request" as const, status: "awaiting_delivery" as const, receivedAt: new Date(NOW.getTime() - 4 * DAY) },
      { topic: "customers/data_request" as const, status: "awaiting_delivery" as const, receivedAt: new Date(NOW.getTime() - 1 * DAY) },
      // Done: never counted.
      { topic: "customers/data_request" as const, status: "completed" as const, receivedAt: new Date(NOW.getTime() - 40 * DAY) },
    ];
    for (const [index, row] of rows.entries()) {
      const [result] = await db.insert(shopifyPrivacyRequests).values({
        storeId: 900_000_000 + index,
        organizationId: 900_000_000,
        requestHash: hash(index),
        ...row,
      });
      ids.push(Number((result as { insertId: number }).insertId));
    }

    const after = tally(await findShopifyPrivacyRequestsNeedingAttention(db as never, NOW));
    const delta = (key: string, field: "requests" | "overdue") =>
      (after.get(key)?.[field] ?? 0) - (before.get(key)?.[field] ?? 0);

    expect(delta("shop/redact|manual_review", "requests")).toBe(2);
    expect(delta("shop/redact|manual_review", "overdue")).toBe(1);
    expect(delta("customers/redact|received", "requests")).toBe(1);
    expect(delta("customers/redact|received", "overdue")).toBe(0);
    expect(delta("customers/data_request|awaiting_delivery", "requests")).toBe(1);
    expect(after.get("customers/data_request|completed")).toBeUndefined();
    expect(after.get("shop/redact|manual_review")?.oldestReceivedAt).toBeInstanceOf(Date);
  });

  // An organisation id no tenant uses, for rows this test owns.
  const ORG = 900_000_100;
  async function store(organizationId = ORG): Promise<number> {
    const tag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`;
    const [result] = await db.insert(shopifyConnectorStores).values({
      organizationId,
      shopDomain: `deadline-test-${tag}.myshopify.com`,
      shopId: `gid://shopify/Shop/deadline-test-${tag}`,
      displayName: "Deadline test store",
      grantedScopes: "read_orders",
      requestedScopes: "read_orders",
      status: "uninstalled",
    });
    const id = Number((result as { insertId: number }).insertId);
    storeIds.push(id);
    return id;
  }
  // Through the expression the uninstall handler writes, on a real engine.
  async function uninstall(storeId: number, triggeredAt: Date | null) {
    await db.update(shopifyConnectorStores).set({ uninstalledAt: recordedUninstallTime(triggeredAt) }).where(eq(shopifyConnectorStores.id, storeId));
  }
  async function uninstalledAt(storeId: number): Promise<Date | null> {
    const [row] = await db.select({ at: shopifyConnectorStores.uninstalledAt }).from(shopifyConnectorStores).where(eq(shopifyConnectorStores.id, storeId));
    return row.at;
  }

  it("should keep the first uninstall time recorded for an installation, and leave an unknown one empty", async () => {
    const first = new Date("2026-09-21T08:00:00.000Z");
    const kept = await store();
    await uninstall(kept, first);
    expect(await uninstalledAt(kept)).toEqual(first); // read back in UTC
    await uninstall(kept, new Date("2026-09-23T08:00:00.000Z")); // a later delivery
    expect(await uninstalledAt(kept)).toEqual(first);

    const unknown = await store();
    await uninstall(unknown, null);
    expect(await uninstalledAt(unknown)).toBeNull();
  });

  it("should count a shop deletion from its uninstall, and list one with no usable uninstall time at once", async () => {
    const before = tally(await findShopifyPrivacyRequestsNeedingAttention(db as never, NOW));
    const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
    // Whole seconds: the columns keep no fraction.
    const longUninstalled = await store();
    await uninstall(longUninstalled, ago(31));
    const recentlyUninstalled = await store();
    await uninstall(recentlyUninstalled, ago(3));
    const neverRecorded = await store();
    const uninstalledAfterReceipt = await store();
    await uninstall(uninstalledAfterReceipt, ago(0.5));
    const otherTenants = await store(ORG + 1);
    await uninstall(otherTenants, ago(3));
    const uninstalledLongAfterReceipt = await store();
    await uninstall(uninstalledLongAfterReceipt, ago(20));

    // The rows needing a person use a status the first test does not, so its
    // older rows cannot hide this group's earliest deadline.
    const rows = [
      // Waiting for a person 29 days after receipt but 31 after the uninstall: overdue by our rule only.
      { storeId: longUninstalled, organizationId: ORG, status: "blocked_dependency" as const, receivedAt: ago(29) },
      // An uninstall recorded after receipt belongs to a later installation: counted from receipt, so overdue.
      { storeId: uninstalledLongAfterReceipt, organizationId: ORG, status: "blocked_dependency" as const, receivedAt: ago(30.5) },
      // In flight one day, uninstall known and on time: not listed yet.
      { storeId: recentlyUninstalled, organizationId: ORG, status: "received" as const, receivedAt: ago(1) },
      // In flight one day with no usable uninstall time: listed at once.
      { storeId: neverRecorded, organizationId: ORG, status: "received" as const, receivedAt: ago(1) },
      { storeId: uninstalledAfterReceipt, organizationId: ORG, status: "received" as const, receivedAt: ago(1) },
      // Another organisation's store with the same id is never this request's store.
      { storeId: otherTenants, organizationId: ORG, status: "received" as const, receivedAt: ago(1) },
    ];
    for (const [index, row] of rows.entries()) {
      const [result] = await db.insert(shopifyPrivacyRequests).values({ topic: "shop/redact", requestHash: hash(100 + index), ...row });
      ids.push(Number((result as { insertId: number }).insertId));
    }

    const after = tally(await findShopifyPrivacyRequestsNeedingAttention(db as never, NOW));
    const delta = (key: string, field: "requests" | "overdue" | "unknownUninstall") =>
      (after.get(key)?.[field] ?? 0) - (before.get(key)?.[field] ?? 0);

    expect(delta("shop/redact|blocked_dependency", "requests")).toBe(2);
    expect(delta("shop/redact|blocked_dependency", "overdue")).toBe(2);
    expect(delta("shop/redact|blocked_dependency", "unknownUninstall")).toBe(1);
    // The uninstall 31 days ago, not the receipt 30.5 days ago, sets the earliest deadline.
    expect(after.get("shop/redact|blocked_dependency")!.earliestDeadlineFrom.getTime()).toBeLessThanOrEqual(ago(31).getTime());

    expect(delta("shop/redact|received", "requests")).toBe(3);
    expect(delta("shop/redact|received", "unknownUninstall")).toBe(3);
    expect(delta("shop/redact|received", "overdue")).toBe(0);
  });
});
