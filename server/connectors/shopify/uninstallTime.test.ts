import { MySqlDialect } from "drizzle-orm/mysql-core";
import { describe, expect, it } from "vitest";
import { recordedUninstallTime, shopifyTriggeredAt } from "./uninstallTime";

describe("when Shopify's trigger time is read from a delivery", () => {
  const now = new Date("2026-09-21T08:00:05.000Z");

  it("should read Shopify's time, to the millisecond", () => {
    // Shopify sends nanoseconds; a Date keeps milliseconds.
    expect(shopifyTriggeredAt("2026-09-21T08:00:00.877041743Z", now)).toEqual(new Date("2026-09-21T08:00:00.877Z"));
  });

  it("should say nothing when the header is missing or unreadable", () => {
    expect(shopifyTriggeredAt(undefined, now)).toBeNull();
    expect(shopifyTriggeredAt("", now)).toBeNull();
    expect(shopifyTriggeredAt("not a date", now)).toBeNull();
  });

  it("should take a time ahead of our clock as now", () => {
    expect(shopifyTriggeredAt("2026-09-21T08:00:09.000Z", now)).toEqual(now);
  });
});

describe("when the uninstall time to record is written", () => {
  const render = (value: Date | null) => {
    const { sql, params } = new MySqlDialect().sqlToQuery(recordedUninstallTime(value));
    return { sql, params };
  };

  it("should keep a time already recorded, and encode a new one in UTC", () => {
    expect(render(new Date("2026-09-21T08:00:00.877Z"))).toEqual({
      sql: "COALESCE(`shopify_connector_stores`.`uninstalledAt`, ?)",
      params: ["2026-09-21 08:00:00.877"],
    });
  });

  it("should write nothing new when Shopify's time is unknown", () => {
    expect(render(null)).toEqual({ sql: "COALESCE(`shopify_connector_stores`.`uninstalledAt`, NULL)", params: [] });
  });
});
