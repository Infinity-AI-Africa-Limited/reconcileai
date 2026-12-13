import { describe, expect, it } from "vitest";
import { assessShopifyPrivacyDeadline } from "./privacyDeadlineContract";

const receivedAt = "2026-12-03T00:00:00.000Z";
const uninstalledAt = "2026-12-01T00:00:00.000Z";
describe("Shopify original obligation deadline", () => {
  it("does not add a 48-hour shop/redact delivery delay to uninstall + 30 days", () => {
    const result = assessShopifyPrivacyDeadline({ topic: "shop/redact", receivedAt, uninstalledAt }, "2027-01-01T00:00:00.000Z");
    expect(result).toEqual({ status: "overdue", dueAt: "2026-12-31T00:00:00.000Z" });
  });
  it.each(["customers/data_request", "customers/redact"] as const)("uses receipt + 30 days for %s", topic => {
    expect(assessShopifyPrivacyDeadline({ topic, receivedAt, uninstalledAt: null }, "2027-01-02T00:00:00.000Z"))
      .toEqual({ status: "within_deadline", dueAt: "2027-01-02T00:00:00.000Z" });
    expect(assessShopifyPrivacyDeadline({ topic, receivedAt, uninstalledAt: null }, "2027-01-02T00:00:00.001Z").status).toBe("overdue");
  });
  it("never upgrades a legacy unknown uninstall to a later PASS", () => {
    for (const at of ["2026-12-03T00:00:00.000Z", "2027-01-01T00:00:00.000Z", "2027-02-01T00:00:00.000Z"]) {
      expect(assessShopifyPrivacyDeadline({ topic: "shop/redact", receivedAt, uninstalledAt: null }, at))
        .toEqual({ status: "unknown_uninstall", dueAt: null });
    }
  });
  it("refuses invalid and future or contradictory origin times", () => {
    expect(assessShopifyPrivacyDeadline({ topic: "shop/redact", receivedAt, uninstalledAt: "2026-12-04T00:00:00.000Z" }, "2026-12-05T00:00:00.000Z").status).toBe("invalid_time");
    expect(assessShopifyPrivacyDeadline({ topic: "customers/redact", receivedAt, uninstalledAt: null }, uninstalledAt).status).toBe("invalid_time");
    expect(assessShopifyPrivacyDeadline({ topic: "shop/redact", receivedAt, uninstalledAt: "not-a-time" }, receivedAt).status).toBe("invalid_time");
  });
});
