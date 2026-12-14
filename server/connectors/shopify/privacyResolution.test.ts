/**
 * The staff page's rules for a stopped Shopify privacy request
 * (shared/shopifyPrivacyResolution.ts). The server applies the same functions
 * under its row locks, so these cases are what both sides agree on.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  canCloseShopifyPrivacyRequest,
  canRetryShopifyPrivacyRequest,
  SHOPIFY_PRIVACY_CLOSE_REFERENCE,
  SHOPIFY_PRIVACY_DEADLINE_DAYS,
  SHOPIFY_PRIVACY_DUE_SOON_DAYS,
  SHOPIFY_PRIVACY_KNOWN_REASONS,
  SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE,
  SHOPIFY_PRIVACY_REFUSALS,
  shopifyPrivacyCloseConsequence,
  shopifyPrivacyDeadline,
  shopifyPrivacyGuidance,
  shopifyPrivacyReason,
  shopifyPrivacyUrgency,
  shopifyPrivacyUrgencyBounds,
  type ShopifyPrivacyRequestSnapshot,
} from "../../../shared/shopifyPrivacyResolution";

function snapshot(overrides: Partial<ShopifyPrivacyRequestSnapshot> = {}): ShopifyPrivacyRequestSnapshot {
  return {
    topic: "customers/data_request",
    requestStatus: "manual_review",
    admissionErrorCode: null,
    completionNote: "merchant_admin_unavailable",
    job: { status: "manual_review", failureCode: "merchant_admin_unavailable" },
    hasTenant: true,
    tenantFenced: false,
    ...overrides,
  };
}

const refusedWith = (why: string) => ({ allowed: false, why });

describe("when a customer request's job is parked for a person", () => {
  it.each(["manual_review", "blocked_dependency", "failed_terminal"])(
    "should offer both retry and close for a %s job",
    (status) => {
      const parked = snapshot({ requestStatus: status, job: { status, failureCode: "worker_failed" } });
      expect(canRetryShopifyPrivacyRequest(parked)).toEqual({ allowed: true });
      expect(canCloseShopifyPrivacyRequest(parked)).toEqual({ allowed: true });
    },
  );

  it("should offer the same for a customer erasure", () => {
    const parked = snapshot({ topic: "customers/redact", job: { status: "blocked_dependency", failureCode: "unsupported_transaction_footprint" } });
    expect(canRetryShopifyPrivacyRequest(parked)).toEqual({ allowed: true });
    expect(canCloseShopifyPrivacyRequest(parked)).toEqual({ allowed: true });
  });

  it("should refuse a retry that cannot help, but allow closing it", () => {
    const quarantined = snapshot({
      admissionErrorCode: "selectors_unavailable",
      completionNote: null,
      job: { status: "manual_review", failureCode: "selectors_unavailable" },
    });
    expect(canRetryShopifyPrivacyRequest(quarantined)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.retryCannotHelp));
    expect(canCloseShopifyPrivacyRequest(quarantined)).toEqual({ allowed: true });
  });

  /**
   * Admission quarantines such a request, then the customer erasure worker
   * parks its job as `selector_integrity_failed`. Read alone, that code says a
   * key problem a retry might fix, when no identifiers were ever stored.
   */
  it("should name the missing identifiers, not the erasure job's own code, for a quarantined erasure", () => {
    const quarantined = snapshot({
      topic: "customers/redact",
      admissionErrorCode: "selectors_unavailable",
      completionNote: null,
      job: { status: "manual_review", failureCode: "selector_integrity_failed" },
    });
    expect(shopifyPrivacyReason(quarantined)).toBe("selectors_unavailable");
    expect(canRetryShopifyPrivacyRequest(quarantined)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.retryCannotHelp));
    expect(canCloseShopifyPrivacyRequest(quarantined)).toEqual({ allowed: true });
    expect(shopifyPrivacyGuidance(quarantined).meaning).toMatch(/before ReconcileAI stored customer identifiers/);
  });

  it("should let a retry try again after a key problem when identifiers were stored", () => {
    const keyProblem = snapshot({
      topic: "customers/redact",
      completionNote: null,
      job: { status: "manual_review", failureCode: "selector_integrity_failed" },
    });
    expect(shopifyPrivacyReason(keyProblem)).toBe("selector_integrity_failed");
    expect(canRetryShopifyPrivacyRequest(keyProblem)).toEqual({ allowed: true });
  });
});

describe("when staff are about to close a request by hand", () => {
  it("should say a data request's identifiers and any stored export are deleted", () => {
    expect(shopifyPrivacyCloseConsequence("customers/data_request")).toMatch(/identifiers are deleted, and so is any export/);
  });

  it("should warn that closing an erasure does not stop the orders being synced again", () => {
    expect(shopifyPrivacyCloseConsequence("customers/redact")).toMatch(/does not stop this customer's orders being synced again/);
  });

  it("should have nothing to say for a shop erasure, which is never closed by hand", () => {
    expect(shopifyPrivacyCloseConsequence("shop/redact")).toBeNull();
  });
});

describe("when a request is still being worked on", () => {
  it.each(["received", "processing", "failed_retryable", "awaiting_delivery"])(
    "should offer neither action for a %s job",
    (status) => {
      const live = snapshot({ requestStatus: status, job: { status, failureCode: null } });
      expect(canRetryShopifyPrivacyRequest(live)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.inProgress));
      expect(canCloseShopifyPrivacyRequest(live)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.inProgress));
    },
  );

  it("should go by the job, not by a request row that disagrees with it", () => {
    const disagreeing = snapshot({ requestStatus: "manual_review", job: { status: "processing", failureCode: null } });
    expect(canRetryShopifyPrivacyRequest(disagreeing).allowed).toBe(false);
    expect(canCloseShopifyPrivacyRequest(disagreeing).allowed).toBe(false);
  });
});

describe("when admission parked a request and stored nothing", () => {
  const admissionParked = snapshot({
    admissionErrorCode: "invalid_customer_id",
    completionNote: null,
    job: null,
  });

  it("should refuse a retry, because there is nothing to retry", () => {
    expect(canRetryShopifyPrivacyRequest(admissionParked)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.nothingToRetry));
  });

  it("should allow closing it, as it would a legacy failed request", () => {
    expect(canCloseShopifyPrivacyRequest(admissionParked)).toEqual({ allowed: true });
    expect(canCloseShopifyPrivacyRequest({ ...admissionParked, requestStatus: "failed" })).toEqual({ allowed: true });
  });

  it("should refuse both for a jobless request that says it is still moving", () => {
    const orphan = { ...admissionParked, requestStatus: "received" };
    expect(canRetryShopifyPrivacyRequest(orphan)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.inconsistent));
    expect(canCloseShopifyPrivacyRequest(orphan)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.inconsistent));
  });
});

describe("when the request is a shop erasure", () => {
  const erasure = snapshot({
    topic: "shop/redact",
    completionNote: "unmanaged_file_reference",
    job: { status: "manual_review", failureCode: "unmanaged_file_reference" },
    tenantFenced: true,
  });

  it("should allow a retry, even though the shop is fenced, because fencing is how an erasure starts", () => {
    expect(canRetryShopifyPrivacyRequest(erasure)).toEqual({ allowed: true });
  });

  it("should never allow closing it by hand, which would claim an erasure nothing performed", () => {
    expect(canCloseShopifyPrivacyRequest(erasure)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.closeShopErasure));
  });

  it("should refuse a retry with no linked job, naming the first request when that covers it", () => {
    expect(canRetryShopifyPrivacyRequest({ ...erasure, job: null })).toEqual(
      refusedWith(SHOPIFY_PRIVACY_REFUSALS.unlinkedShopErasure),
    );
    expect(
      canRetryShopifyPrivacyRequest({ ...erasure, job: null, completionNote: "covered_by_existing_shop_redaction" }),
    ).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.coveredByFirstErasure));
  });

  it("should refuse a retry while its job is running", () => {
    expect(canRetryShopifyPrivacyRequest({ ...erasure, job: { status: "processing", failureCode: null } })).toEqual(
      refusedWith(SHOPIFY_PRIVACY_REFUSALS.inProgress),
    );
  });
});

describe("when something outranks the request's own state", () => {
  it("should refuse both while the merchant's shop is being erased", () => {
    const fenced = snapshot({ tenantFenced: true });
    expect(canRetryShopifyPrivacyRequest(fenced)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.shopBeingErased));
    expect(canCloseShopifyPrivacyRequest(fenced)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.shopBeingErased));
  });

  it("should refuse both under a legal hold, on the request or on its job", () => {
    for (const held of [
      snapshot({ requestStatus: "blocked_legal_retention" }),
      snapshot({ job: { status: "blocked_legal_retention", failureCode: null } }),
    ]) {
      expect(canRetryShopifyPrivacyRequest(held)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.legalHold));
      expect(canCloseShopifyPrivacyRequest(held)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.legalHold));
    }
  });

  it("should refuse a legal hold on a shop erasure too", () => {
    const held = snapshot({ topic: "shop/redact", job: { status: "blocked_legal_retention", failureCode: null } });
    expect(canRetryShopifyPrivacyRequest(held)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.legalHold));
  });

  it("should refuse both when the merchant or store is missing", () => {
    const orphan = snapshot({ hasTenant: false });
    expect(canRetryShopifyPrivacyRequest(orphan)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.noTenant));
    expect(canCloseShopifyPrivacyRequest(orphan)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.noTenant));
  });

  it("should refuse both once the request or its job is complete", () => {
    for (const done of [snapshot({ requestStatus: "completed" }), snapshot({ job: { status: "completed", failureCode: null } })]) {
      expect(canRetryShopifyPrivacyRequest(done)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.completed));
      expect(canCloseShopifyPrivacyRequest(done)).toEqual(refusedWith(SHOPIFY_PRIVACY_REFUSALS.completed));
    }
  });
});

describe("when staff type a closing reference", () => {
  it.each(["ZD-1234", "case#88", "https://support.example.com/tickets/1234", "INC_2026.12.13"])("should accept %s", (reference) => {
    expect(SHOPIFY_PRIVACY_CLOSE_REFERENCE.test(reference)).toBe(true);
  });

  it.each(["", "ab", "merchant confirmed", "jane@example.com", "x".repeat(121), "<script>", "line\nbreak"])(
    "should refuse %j",
    (reference) => {
      expect(SHOPIFY_PRIVACY_CLOSE_REFERENCE.test(reference)).toBe(false);
    },
  );
});

describe("when the page explains a request", () => {
  it("should explain a parked request by its reason", () => {
    expect(shopifyPrivacyGuidance(snapshot()).whatToDo).toMatch(/claim the store as an administrator/);
  });

  it("should explain an export that is waiting to be downloaded, whatever note it carries", () => {
    const waiting = snapshot({ requestStatus: "awaiting_delivery", job: { status: "awaiting_delivery", failureCode: null } });
    expect(shopifyPrivacyGuidance(waiting).meaning).toMatch(/waiting for the merchant to download/);
  });

  it("should send a request that stopped moving by itself to an engineer", () => {
    const stuck = snapshot({ requestStatus: "received", completionNote: null, job: { status: "received", failureCode: null } });
    expect(shopifyPrivacyGuidance(stuck).whatToDo).toMatch(/privacy worker/);
  });

  it("should say a staff retry is on its way rather than that the request is stuck", () => {
    const retried = snapshot({
      requestStatus: "failed_retryable",
      completionNote: SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE,
      job: { status: "failed_retryable", failureCode: null },
    });
    expect(shopifyPrivacyGuidance(retried).meaning).toMatch(/Staff sent it back/);
  });

  it("should fall back safely for a reason it does not know", () => {
    const unknown = snapshot({ completionNote: null, job: { status: "manual_review", failureCode: "brand_new_code" } });
    expect(shopifyPrivacyGuidance(unknown).whatToDo).toBe("An engineer should look at it.");
  });
});

/**
 * Every code the privacy workers and admission can record must have guidance,
 * or a new one would reach staff as "a reason this page does not recognise".
 * The unions are read from source, so adding a code there without adding its
 * guidance fails here.
 */
describe("when the workers gain a new reason code", () => {
  const source = (file: string) => readFileSync(join(__dirname, file), "utf8");
  function unionMembers(file: string, typeName: string): string[] {
    const text = source(file);
    const start = text.indexOf(`export type ${typeName} =`);
    expect(start, `${typeName} has moved`).toBeGreaterThan(-1);
    const body = text.slice(start, text.indexOf(";", start));
    return [...body.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]);
  }
  const recorded = [
    ...unionMembers("privacyCompletion.ts", "ShopifyPrivacyFailureCode"),
    ...unionMembers("customerRedaction.ts", "ShopifyCustomerRedactionFailureCode"),
    ...unionMembers("shopRedaction.ts", "ShopifyShopRedactionFailureCode"),
    // Admission's validation codes, written to admissionErrorCode.
    ...[...source("privacySelectors.ts").matchAll(/errorCode: "([a-z_]+)"/g)].map((m) => m[1]),
    // Written as literals rather than through a union.
    ...[...source("privacySelectors.ts").matchAll(/SELECTORS_UNAVAILABLE = "([a-z_]+)"/g)].map((m) => m[1]),
    ...[...source("redaction.ts").matchAll(/(?:failureCode|completionNote): "([a-z_]+)"/g)].map((m) => m[1]),
  ];

  it("should find the codes it is checking, so the check cannot pass vacuously", () => {
    expect(recorded).toEqual(expect.arrayContaining(["merchant_admin_unavailable", "invalid_customer_id", "unmanaged_file_reference"]));
    expect(recorded).toEqual(expect.arrayContaining(["selectors_unavailable", "legacy_request_unresolved", "covered_by_existing_shop_redaction"]));
    expect(recorded.length).toBeGreaterThan(30);
  });

  it("should have plain-English guidance for every one of them", () => {
    const missing = [...new Set(recorded)].filter((code) => !SHOPIFY_PRIVACY_KNOWN_REASONS.includes(code));
    expect(missing, `Add guidance for these codes in shared/shopifyPrivacyResolution.ts: ${missing.join(", ")}`).toEqual([]);
  });
});

describe("when the deadline is worked out", () => {
  const DAY = 24 * 60 * 60_000;
  const received = new Date("2026-11-01T10:00:00.000Z");

  it("should be due 30 days after receipt, counting whole days left", () => {
    const deadline = shopifyPrivacyDeadline(received, new Date(received.getTime() + 10 * DAY));
    expect(deadline.dueAt.toISOString()).toBe("2026-12-01T10:00:00.000Z");
    expect(deadline.daysLeft).toBe(20);
    expect(deadline.overdue).toBe(false);
  });

  it("should not be overdue at the due moment itself, as the owner's reminder counts it", () => {
    expect(shopifyPrivacyDeadline(received, new Date(received.getTime() + 30 * DAY)).overdue).toBe(false);
  });

  it("should be overdue a moment later, counting no whole day overdue yet", () => {
    const late = shopifyPrivacyDeadline(received, new Date(received.getTime() + 30 * DAY + 1));
    expect(late.overdue).toBe(true);
    expect(Object.is(late.daysLeft, 0)).toBe(true);
  });

  it("should count whole days overdue, as the dates on the page do", () => {
    // Due on 1 December at 10:00; at 10:01 on 6 December it is 5 days late, not 6.
    const fiveDaysAndAMinute = shopifyPrivacyDeadline(received, new Date(received.getTime() + 35 * DAY + 60_000));
    expect(fiveDaysAndAMinute.daysLeft).toBe(-5);
    expect(shopifyPrivacyDeadline(received, new Date(received.getTime() + 36 * DAY)).daysLeft).toBe(-6);
  });

  it("should count whole days left the same way before the deadline", () => {
    expect(shopifyPrivacyDeadline(received, new Date(received.getTime() + 20 * DAY + 60_000)).daysLeft).toBe(9);
    expect(shopifyPrivacyDeadline(received, new Date(received.getTime() + 30 * DAY - 1)).daysLeft).toBe(0);
  });
});

describe("when the database counts requests by urgency", () => {
  const DAY = 24 * 60 * 60_000;
  // Not a round time, so no boundary falls on a whole second by accident.
  const nows = [new Date("2026-12-13T18:43:20.517Z"), new Date("2027-03-01T00:00:00.000Z")];

  /** The bucket a receipt time falls in by the bounds, as the server's count reads them. */
  function byBounds(receivedAt: Date, now: Date) {
    const { overdueBefore, dueSoonBefore } = shopifyPrivacyUrgencyBounds(now);
    if (receivedAt < overdueBefore) return "overdue";
    return receivedAt < dueSoonBefore ? "due_soon" : "on_time";
  }

  it("should put every request in the bucket the page shows it in, at and either side of each boundary", () => {
    const nudges = [-DAY, -60_000, -1_000, -1, 0, 1, 1_000, 60_000, DAY];
    for (const now of nows) {
      const { overdueBefore, dueSoonBefore } = shopifyPrivacyUrgencyBounds(now);
      for (const edge of [overdueBefore, dueSoonBefore]) {
        for (const nudge of nudges) {
          const receivedAt = new Date(edge.getTime() + nudge);
          const shown = shopifyPrivacyUrgency(shopifyPrivacyDeadline(receivedAt, now));
          expect(byBounds(receivedAt, now), `received ${receivedAt.toISOString()}, now ${now.toISOString()}`).toBe(shown);
        }
      }
    }
  });

  it("should agree across the whole range a request can be in, an hour at a time", () => {
    const now = nows[0];
    for (let hoursAgo = 0; hoursAgo <= (SHOPIFY_PRIVACY_DEADLINE_DAYS + 20) * 24; hoursAgo += 1) {
      const receivedAt = new Date(now.getTime() - hoursAgo * 3_600_000 - 7_919);
      expect(byBounds(receivedAt, now)).toBe(shopifyPrivacyUrgency(shopifyPrivacyDeadline(receivedAt, now)));
    }
  });

  it("should count a request due exactly now as due soon, and one due a moment ago as overdue", () => {
    const now = nows[0];
    const { overdueBefore, dueSoonBefore } = shopifyPrivacyUrgencyBounds(now);
    expect(overdueBefore.getTime()).toBe(now.getTime() - SHOPIFY_PRIVACY_DEADLINE_DAYS * DAY);
    expect(byBounds(overdueBefore, now)).toBe("due_soon");
    expect(byBounds(new Date(overdueBefore.getTime() - 1), now)).toBe("overdue");
    // Due soon means at most DUE_SOON_DAYS whole days left.
    expect(shopifyPrivacyDeadline(new Date(dueSoonBefore.getTime() - 1), now).daysLeft).toBe(SHOPIFY_PRIVACY_DUE_SOON_DAYS);
    expect(shopifyPrivacyDeadline(dueSoonBefore, now).daysLeft).toBe(SHOPIFY_PRIVACY_DUE_SOON_DAYS + 1);
    expect(byBounds(dueSoonBefore, now)).toBe("on_time");
  });
});
