import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SHOPIFY_PRIVACY_CLOSE_OUTCOMES,
  SHOPIFY_PRIVACY_CLOSE_REFERENCE_RULE,
  SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE,
  SHOPIFY_PRIVACY_REFUSALS,
  SHOPIFY_PRIVACY_STAFF_PAGE_PATH,
  shopifyPrivacyCloseConsequence,
} from "@shared/shopifyPrivacyResolution";
import { NAV_ITEMS } from "./navItems";
import { canReachPath } from "./routeAccess";
import {
  PRIVACY_DESK_CLOSE_OUTCOMES,
  PRIVACY_DESK_REFRESH_MS,
  asCloseOutcome,
  canActOnPrivacyDesk,
  closeReferenceCheck,
  closeToSend,
  closedMessage,
  describePrivacyDeskRequest,
  privacyDeadlineLabel,
  privacyDeskQueryOptions,
  privacyDeskSummaryText,
  retryOutcomeMessage,
  withRequestInFlight,
  withoutRequest,
  type PrivacyDeskRow,
} from "./shopifyPrivacyDesk";

const GUIDANCE = { meaning: "No merchant administrator could receive the export.", whatToDo: "Ask the merchant to sign in." };

function row(overrides: Partial<PrivacyDeskRow> = {}): PrivacyDeskRow {
  return {
    requestId: 12,
    topic: "customers/data_request",
    requestStatus: "manual_review",
    jobStatus: "manual_review",
    attempts: 3,
    reason: "merchant_admin_unavailable",
    receivedAt: new Date("2026-12-01T09:00:00Z"),
    dueAt: new Date("2026-12-31T09:00:00Z"),
    daysLeft: 20,
    overdue: false,
    organizationName: "Acme Retail",
    shopDomain: "acme.myshopify.com",
    exportState: "none",
    canRetry: { allowed: true },
    canClose: { allowed: true },
    guidance: GUIDANCE,
    ...overrides,
  };
}

describe("when a request has stopped and needs a person", () => {
  it("should name the request, the merchant, how it stands and what to do", () => {
    const view = describePrivacyDeskRequest(row());
    expect(view).toMatchObject({
      requestId: 12,
      topicLabel: "Customer data request",
      merchant: "Acme Retail",
      shopDomain: "acme.myshopify.com",
      state: "needs_a_person",
      stateLabel: "Needs a person",
      attemptsLabel: "Tried 3 times",
      reason: "merchant_admin_unavailable",
      guidance: GUIDANCE,
      exportLabel: "No export has been made",
      retry: { allowed: true },
      close: { allowed: true },
      retryRefusal: null,
      closeRefusal: null,
    });
    expect(view.receivedAt).toEqual(new Date("2026-12-01T09:00:00Z"));
  });

  it("should state before confirming what closing does to this kind of request", () => {
    expect(describePrivacyDeskRequest(row()).closeConsequence).toBe(shopifyPrivacyCloseConsequence("customers/data_request"));
    const erasure = describePrivacyDeskRequest(row({ topic: "customers/redact", exportState: null }));
    expect(erasure.closeConsequence).toBe(shopifyPrivacyCloseConsequence("customers/redact"));
    expect(erasure.exportLabel).toBeNull();
  });

  it("should offer no closing where the rules refuse it, and keep the reason", () => {
    const shop = describePrivacyDeskRequest(
      row({ topic: "shop/redact", exportState: null, canClose: { allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.closeShopErasure } }),
    );
    expect(shop.topicLabel).toBe("Shop erasure");
    expect(shop.closeConsequence).toBeNull();
    expect(shop.closeRefusal).toBe(SHOPIFY_PRIVACY_REFUSALS.closeShopErasure);
    expect(shop.retryRefusal).toBeNull();
  });

  it("should fall back to the shop's domain when the organisation is unnamed, without naming it twice", () => {
    expect(describePrivacyDeskRequest(row({ organizationName: null }))).toMatchObject({
      merchant: "acme.myshopify.com",
      shopDomain: null,
    });
    expect(describePrivacyDeskRequest(row({ organizationName: null, shopDomain: null })).merchant).toBe("Merchant not recorded");
  });

  it("should not count tries it has not made", () => {
    expect(describePrivacyDeskRequest(row({ attempts: 0 })).attemptsLabel).toBeNull();
    expect(describePrivacyDeskRequest(row({ attempts: null, jobStatus: null })).attemptsLabel).toBeNull();
    expect(describePrivacyDeskRequest(row({ attempts: 1 })).attemptsLabel).toBe("Tried 1 time");
  });

  it("should read a request that admission parked, with no job, as needing a person", () => {
    expect(describePrivacyDeskRequest(row({ jobStatus: null, requestStatus: "failed" })).state).toBe("needs_a_person");
  });
});

describe("when a request should be moving by itself", () => {
  it("should say it is not moving", () => {
    for (const jobStatus of ["received", "processing", "failed_retryable"]) {
      expect(describePrivacyDeskRequest(row({ jobStatus, reason: "worker_failed" })).stateLabel, jobStatus).toBe("Not moving");
    }
    expect(describePrivacyDeskRequest(row({ topic: "shop/redact", jobStatus: "admitted", reason: null })).state).toBe("not_moving");
  });

  it("should say staff sent it back when that is the last thing that happened", () => {
    const view = describePrivacyDeskRequest(row({ jobStatus: "failed_retryable", reason: SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE }));
    expect(view.stateLabel).toBe("Sent back by staff");
  });

  it("should say an export is waiting for the merchant", () => {
    const view = describePrivacyDeskRequest(row({ jobStatus: "awaiting_delivery", exportState: "on_offer", reason: null }));
    expect(view.stateLabel).toBe("Waiting for the merchant");
    expect(view.exportLabel).toBe("Export ready, waiting for the merchant to download it");
  });

  it("should show a legal hold as such, on the request or on its job", () => {
    expect(describePrivacyDeskRequest(row({ requestStatus: "blocked_legal_retention" })).stateLabel).toBe("Legal hold");
    expect(describePrivacyDeskRequest(row({ jobStatus: "blocked_legal_retention" })).state).toBe("legal_hold");
  });
});

describe("when the deadline approaches or passes", () => {
  it("should count overdue days, and never say overdue by none", () => {
    expect(privacyDeadlineLabel(-1, true)).toEqual({ label: "Overdue by 1 day", urgency: "overdue" });
    expect(privacyDeadlineLabel(-3, true)).toEqual({ label: "Overdue by 3 days", urgency: "overdue" });
    expect(privacyDeadlineLabel(0, true)).toEqual({ label: "Overdue by 1 day", urgency: "overdue" });
  });

  it("should flag the last week, and its last day plainly", () => {
    expect(privacyDeadlineLabel(0, false)).toEqual({ label: "Due within a day", urgency: "due_soon" });
    expect(privacyDeadlineLabel(1, false)).toEqual({ label: "1 day left", urgency: "due_soon" });
    expect(privacyDeadlineLabel(7, false)).toEqual({ label: "7 days left", urgency: "due_soon" });
    expect(privacyDeadlineLabel(8, false)).toEqual({ label: "8 days left", urgency: "on_time" });
  });

  it("should say how many need attention, and only mention the counts that are not zero", () => {
    expect(privacyDeskSummaryText({ total: 3, overdue: 1, dueSoon: 1 }, { skipped: 0, shown: 3 })).toBe(
      "3 requests need attention: 1 overdue, 1 due within 7 days. Oldest first.",
    );
    expect(privacyDeskSummaryText({ total: 1, overdue: 0, dueSoon: 0 }, { skipped: 0, shown: 1 })).toBe(
      "1 request needs attention. Oldest first.",
    );
  });
});

describe("when the requests do not all fit on one page", () => {
  it("should count every page, and say which requests this page shows", () => {
    // The counts are the server's, across all pages, not this page's own.
    expect(privacyDeskSummaryText({ total: 450, overdue: 230, dueSoon: 12 }, { skipped: 0, shown: 200 })).toBe(
      "450 requests need attention: 230 overdue, 12 due within 7 days. Showing 1–200, oldest first.",
    );
    expect(privacyDeskSummaryText({ total: 450, overdue: 230, dueSoon: 12 }, { skipped: 400, shown: 50 })).toBe(
      "450 requests need attention: 230 overdue, 12 due within 7 days. Showing 401–450, oldest first.",
    );
  });

  it("should name the one request a page holds by its number", () => {
    expect(privacyDeskSummaryText({ total: 201, overdue: 0, dueSoon: 0 }, { skipped: 200, shown: 1 })).toBe(
      "201 requests need attention. Showing number 201.",
    );
  });

  it("should not number a page that holds nothing, such as one emptied by closing its last request", () => {
    expect(privacyDeskSummaryText({ total: 201, overdue: 0, dueSoon: 0 }, { skipped: 200, shown: 0 })).toBe(
      "201 requests need attention. Oldest first.",
    );
  });
});

describe("when staff type a closing reference", () => {
  it("should accept a ticket number or a link, without the spaces around it", () => {
    expect(closeReferenceCheck("  ZD-4821 ")).toEqual({ reference: "ZD-4821", ready: true, problem: null });
    expect(closeReferenceCheck("https://support.example/tickets/4821").ready).toBe(true);
  });

  it("should refuse what could be a name or an email address, and say what is accepted", () => {
    for (const input of ["jane@example.com", "Jane Doe", "x"]) {
      expect(closeReferenceCheck(input), input).toMatchObject({ ready: false, problem: SHOPIFY_PRIVACY_CLOSE_REFERENCE_RULE });
    }
  });

  it("should not show the rule on an empty field", () => {
    expect(closeReferenceCheck("   ")).toEqual({ reference: "", ready: false, problem: null });
  });
});

describe("when staff close a request by hand", () => {
  it("should offer a label for every outcome the server accepts, and no other", () => {
    expect(Object.keys(PRIVACY_DESK_CLOSE_OUTCOMES).sort()).toEqual([...SHOPIFY_PRIVACY_CLOSE_OUTCOMES].sort());
  });

  it("should take only a known outcome from the radio buttons", () => {
    expect(asCloseOutcome("handled_outside_system")).toBe("handled_outside_system");
    expect(asCloseOutcome("erased")).toBeNull();
    expect(asCloseOutcome("")).toBeNull();
  });

  it("should send nothing until an outcome is chosen and the reference is accepted", () => {
    expect(closeToSend(null)).toBeNull();
    expect(closeToSend({ requestId: 12, outcome: null, reference: "ZD-4821" })).toBeNull();
    expect(closeToSend({ requestId: 12, outcome: "nothing_to_act_on", reference: "Jane Doe" })).toBeNull();
    expect(closeToSend({ requestId: 12, outcome: "nothing_to_act_on", reference: " ZD-4821 " })).toEqual({
      requestId: 12,
      outcome: "nothing_to_act_on",
      reference: "ZD-4821",
    });
  });

  function page(rows: PrivacyDeskRow[], totals = { total: 300, overdue: 40, dueSoon: 9 }) {
    return { rows, totals, skipped: 0, next: null, checkedAt: new Date() };
  }

  it("should take the closed request off the list at once, and only that one", () => {
    const list = page([row({ requestId: 12 }), row({ requestId: 13 })]);
    const after = withoutRequest(list, 12);
    expect(after.rows.map((r) => r.requestId)).toEqual([13]);
    expect(after.checkedAt).toBe(list.checkedAt);
    expect(list.rows).toHaveLength(2);
  });

  it("should take it out of the totals too, from the count it was in", () => {
    const list = page([
      row({ requestId: 12, daysLeft: -3, overdue: true }),
      row({ requestId: 13, daysLeft: 5 }),
      row({ requestId: 14, daysLeft: 20 }),
    ]);
    expect(withoutRequest(list, 12).totals).toEqual({ total: 299, overdue: 39, dueSoon: 9 });
    expect(withoutRequest(list, 13).totals).toEqual({ total: 299, overdue: 40, dueSoon: 8 });
    expect(withoutRequest(list, 14).totals).toEqual({ total: 299, overdue: 40, dueSoon: 9 });
  });

  it("should change nothing for a request that is not on the page", () => {
    const list = page([row({ requestId: 12 })]);
    expect(withoutRequest(list, 99)).toBe(list);
  });

  it("should never count below zero, even if the totals were already stale", () => {
    const list = page([row({ requestId: 12, daysLeft: -1, overdue: true })], { total: 0, overdue: 0, dueSoon: 0 });
    expect(withoutRequest(list, 12).totals).toEqual({ total: 0, overdue: 0, dueSoon: 0 });
  });

  it("should confirm where the closure is recorded", () => {
    expect(closedMessage("ZD-4821")).toBe("Closed, and recorded in the merchant's audit trail with reference ZD-4821.");
  });
});

describe("when a retry is on its way", () => {
  it("should hold both actions on that request, and change nothing else about it or the others", () => {
    const list = {
      rows: [row({ requestId: 12 }), row({ requestId: 13 })],
      totals: { total: 2, overdue: 0, dueSoon: 0 },
      skipped: 0,
      next: null,
      checkedAt: new Date(),
    };
    const after = withRequestInFlight(list, 12);
    const held = { allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inProgress };
    expect(after.rows[0]).toEqual({ ...list.rows[0], canRetry: held, canClose: held });
    expect(after.rows[1]).toBe(list.rows[1]);
  });
});

describe("when a retry is answered", () => {
  it("should say what happens next for each answer", () => {
    expect(retryOutcomeMessage("retried")).toMatch(/within a minute/);
    expect(retryOutcomeMessage("export_being_deleted")).toMatch(/old export is being deleted first/i);
  });
});

describe("when deciding who may act", () => {
  it("should let platform staff act, and nobody else", () => {
    expect(canActOnPrivacyDesk({ role: "super_admin" })).toBe(true);
    expect(canActOnPrivacyDesk({ role: "super_admin", isReadOnly: false })).toBe(true);
    expect(canActOnPrivacyDesk({ role: "admin" })).toBe(false);
    expect(canActOnPrivacyDesk(null)).toBe(false);
  });

  it("should let a read-only session look but not act", () => {
    expect(canActOnPrivacyDesk({ role: "super_admin", isReadOnly: true })).toBe(false);
  });
});

describe("when the list is read", () => {
  it("should re-read it while staff have the page open, and not at all for anyone else", () => {
    expect(privacyDeskQueryOptions(true)).toMatchObject({
      enabled: true,
      refetchInterval: PRIVACY_DESK_REFRESH_MS,
      refetchIntervalInBackground: false,
    });
    expect(privacyDeskQueryOptions(false)).toMatchObject({ enabled: false, refetchInterval: false });
  });
});

describe("when the owner's reminder links to the page", () => {
  it("should find the page in the staff menu, at the address the email uses", () => {
    const entry = NAV_ITEMS.find((item) => item.path === SHOPIFY_PRIVACY_STAFF_PAGE_PATH);
    expect(entry).toMatchObject({ group: "superAdmin", roles: ["super_admin"] });
  });

  it("should serve the page at that address", () => {
    const app = readFileSync(join(__dirname, "..", "App.tsx"), "utf8");
    expect(app).toContain(`<Route path="${SHOPIFY_PRIVACY_STAFF_PAGE_PATH}">`);
  });

  it("should open it for staff and refuse a merchant who types the address", () => {
    expect(canReachPath(SHOPIFY_PRIVACY_STAFF_PAGE_PATH, "super_admin", "super_admin")).toBe(true);
    expect(canReachPath(SHOPIFY_PRIVACY_STAFF_PAGE_PATH, "retail_commerce", "admin")).toBe(false);
    expect(canReachPath(SHOPIFY_PRIVACY_STAFF_PAGE_PATH, "financial_services", "admin")).toBe(false);
  });
});
