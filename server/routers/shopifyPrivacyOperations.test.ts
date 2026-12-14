/**
 * shopifyPrivacyOperations — the staff desk's tRPC boundary.
 *
 * Calls go through the real procedures, so the caller checks, the read-only
 * rule and the input rules are the ones the page meets. Only the operations
 * module is replaced: what each operation does to the database is proven on
 * real MySQL in privacyOperations.db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";

vi.hoisted(() => {
  process.env.DATABASE_URL = "";
});

const ops = vi.hoisted(() => ({
  list: vi.fn(),
  retry: vi.fn(),
  close: vi.fn(),
}));

vi.mock("../connectors/shopify/privacyOperations", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../connectors/shopify/privacyOperations")>()),
  listShopifyPrivacyRequestsForStaff: ops.list,
  retryShopifyPrivacyRequest: ops.retry,
  closeShopifyPrivacyRequest: ops.close,
}));
vi.mock("./shared", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./shared")>()),
  getClientInfo: vi.fn(() => ({ ip: "203.0.113.9", ua: "privacy-desk-test" })),
}));

import { SHOPIFY_PRIVACY_CLOSE_REFERENCE_RULE } from "@shared/shopifyPrivacyResolution";
import { ShopifyPrivacyOperationError } from "../connectors/shopify/privacyOperations";
import { SHOPIFY_PRIVACY_CONCURRENT_CHANGE, shopifyPrivacyOperationsRouter } from "./shopifyPrivacyOperations";

const STAFF_ID = 9;

const caller = (user: { role?: string; organizationId?: number | null; isReadOnly?: boolean } = {}) =>
  shopifyPrivacyOperationsRouter.createCaller({
    user: {
      id: STAFF_ID,
      role: "super_admin",
      organizationId: null,
      isGuest: false,
      isReadOnly: false,
      isActive: true,
      ...user,
    },
    viewingAs: null,
    req: { headers: {}, ip: "203.0.113.9" },
    res: {},
  } as never);

/** The tRPC code and message a call was refused with; nulls if it was not. */
async function refusal(run: () => Promise<unknown>): Promise<{ code: string | null; message: string | null }> {
  try {
    await run();
    return { code: null, message: null };
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { code: error.code, message: error.message };
  }
}

const EMPTY_LIST = {
  rows: [],
  totals: { total: 0, overdue: 0, dueSoon: 0 },
  skipped: 0,
  next: null,
  checkedAt: new Date("2026-12-13T09:41:00Z"),
};
const CURSOR = { receivedAt: new Date("2026-11-02T08:15:00.250Z"), requestId: 13 };
const closeInput = { requestId: 12, outcome: "handled_outside_system" as const, reference: "ZD-4821" };

beforeEach(() => {
  vi.clearAllMocks();
  ops.list.mockResolvedValue(EMPTY_LIST);
  ops.retry.mockResolvedValue({ outcome: "retried" });
  ops.close.mockResolvedValue({ outcome: "closed" });
});

describe("when the caller is not platform staff", () => {
  it.each(["admin", "operations"])("should refuse a merchant %s every procedure before any operation runs", async (role) => {
    const merchant = caller({ role, organizationId: 42 });
    expect((await refusal(() => merchant.list())).code).toBe("FORBIDDEN");
    expect((await refusal(() => merchant.retry({ requestId: 12 }))).code).toBe("FORBIDDEN");
    expect((await refusal(() => merchant.close(closeInput))).code).toBe("FORBIDDEN");
    expect(ops.list).not.toHaveBeenCalled();
    expect(ops.retry).not.toHaveBeenCalled();
    expect(ops.close).not.toHaveBeenCalled();
  });
});

describe("when the session is read-only", () => {
  it("should let it read the list and refuse both actions", async () => {
    const reviewer = caller({ isReadOnly: true });
    await expect(reviewer.list()).resolves.toEqual(EMPTY_LIST);
    expect((await refusal(() => reviewer.retry({ requestId: 12 }))).code).toBe("FORBIDDEN");
    expect((await refusal(() => reviewer.close(closeInput))).code).toBe("FORBIDDEN");
    expect(ops.retry).not.toHaveBeenCalled();
    expect(ops.close).not.toHaveBeenCalled();
  });
});

describe("when platform staff read the list", () => {
  it("should read the oldest requests when no page is named", async () => {
    await expect(caller().list()).resolves.toEqual(EMPTY_LIST);
    expect(ops.list).toHaveBeenCalledWith({ after: undefined });
  });

  it("should start the page exactly where the one before it ended", async () => {
    await caller().list({ after: CURSOR });
    expect(ops.list).toHaveBeenCalledWith({ after: CURSOR });
  });
});

describe("when platform staff act", () => {
  it("should hand the retry the request and who asked, and return its outcome", async () => {
    ops.retry.mockResolvedValue({ outcome: "export_being_deleted" });
    await expect(caller().retry({ requestId: 12 })).resolves.toEqual({ outcome: "export_being_deleted" });
    expect(ops.retry).toHaveBeenCalledWith({
      requestId: 12,
      actor: { userId: STAFF_ID, ipAddress: "203.0.113.9", userAgent: "privacy-desk-test" },
    });
  });

  it("should hand the close the outcome and reference exactly as entered", async () => {
    await expect(caller().close(closeInput)).resolves.toEqual({ outcome: "closed" });
    expect(ops.close).toHaveBeenCalledWith({
      ...closeInput,
      actor: { userId: STAFF_ID, ipAddress: "203.0.113.9", userAgent: "privacy-desk-test" },
    });
  });
});

describe("when the input is wrong", () => {
  it("should refuse a request number that is not a positive whole number", async () => {
    for (const requestId of [0, -3, 1.5]) {
      expect((await refusal(() => caller().retry({ requestId }))).code).toBe("BAD_REQUEST");
    }
    expect(ops.retry).not.toHaveBeenCalled();
  });

  it("should refuse an outcome it does not know", async () => {
    const run = () => caller().close({ ...closeInput, outcome: "erased" as never });
    expect((await refusal(run)).code).toBe("BAD_REQUEST");
    expect(ops.close).not.toHaveBeenCalled();
  });

  it("should refuse a reference that could hold a name or an email address, and say what is accepted", async () => {
    for (const reference of ["jane@example.com", "Jane Doe", "x"]) {
      const answer = await refusal(() => caller().close({ ...closeInput, reference }));
      expect(answer.code).toBe("BAD_REQUEST");
      expect(answer.message).toContain(SHOPIFY_PRIVACY_CLOSE_REFERENCE_RULE);
    }
    expect(ops.close).not.toHaveBeenCalled();
  });

  it("should refuse a page start that is not a time and a request number", async () => {
    const starts = [
      { receivedAt: "2026-11-02T08:15:00Z", requestId: 13 },
      { receivedAt: new Date("not a date"), requestId: 13 },
      { receivedAt: CURSOR.receivedAt, requestId: 0 },
      { receivedAt: CURSOR.receivedAt },
    ];
    for (const after of starts) {
      expect((await refusal(() => caller().list({ after } as never))).code, JSON.stringify(after)).toBe("BAD_REQUEST");
    }
    expect(ops.list).not.toHaveBeenCalled();
  });

  it("should refuse a page size or a tenant on the list, so neither can be chosen by the caller", async () => {
    for (const input of [{ pageSize: 5000 }, { organizationId: 42 }, { after: { ...CURSOR, organizationId: 42 } }]) {
      expect((await refusal(() => caller().list(input as never))).code, JSON.stringify(input)).toBe("BAD_REQUEST");
    }
    expect(ops.list).not.toHaveBeenCalled();
  });

  it("should refuse a field it does not expect, such as a tenant to act for", async () => {
    const run = () => caller().retry({ requestId: 12, organizationId: 42 } as never);
    expect((await refusal(run)).code).toBe("BAD_REQUEST");
    expect(ops.retry).not.toHaveBeenCalled();
  });
});

describe("when an operation refuses", () => {
  it("should answer with the operation's own code and reason", async () => {
    ops.retry.mockRejectedValue(new ShopifyPrivacyOperationError("CONFLICT", "It is being worked on."));
    expect(await refusal(() => caller().retry({ requestId: 12 }))).toEqual({
      code: "CONFLICT",
      message: "It is being worked on.",
    });
    ops.close.mockRejectedValue(new ShopifyPrivacyOperationError("NOT_FOUND", "No such request."));
    expect(await refusal(() => caller().close(closeInput))).toEqual({ code: "NOT_FOUND", message: "No such request." });
  });
});

describe("when another change reaches the request first", () => {
  it("should tell staff to refresh, and log the database's code without the query or its values", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const deadlock = Object.assign(new Error("Deadlock found when trying to get lock"), {
      code: "ER_LOCK_DEADLOCK",
      errno: 1213,
    });
    ops.close.mockRejectedValue(
      Object.assign(new Error("Failed query: update `shopify_privacy_requests` set …\nparams: ZD-4821"), {
        name: "DrizzleQueryError",
        cause: deadlock,
      }),
    );
    expect(await refusal(() => caller().close(closeInput))).toEqual({
      code: "CONFLICT",
      message: SHOPIFY_PRIVACY_CONCURRENT_CHANGE,
    });
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls[0]);
    expect(logged).toContain("ER_LOCK_DEADLOCK");
    expect(logged).not.toContain("Failed query");
    expect(logged).not.toContain("ZD-4821");
    warn.mockRestore();
  });

  it("should leave any other failure to the server's own error handling", async () => {
    ops.retry.mockRejectedValue(new Error("storage unavailable"));
    expect((await refusal(() => caller().retry({ requestId: 12 }))).code).toBe("INTERNAL_SERVER_ERROR");
  });
});
