/**
 * The Shopify privacy desk hook: its pages of the list, and the optimistic
 * updates of its two actions (list mutations use onMutate / onError /
 * onSettled). The hook is rendered with a stand-in tRPC client that records the
 * page each read asked for and captures the options each mutation was given;
 * those callbacks are then driven directly against a spy cache. Lives in
 * client/src/lib because that is the client path vitest collects.
 *
 * renderToStaticMarkup renders once. A test reaches another page by moving
 * during that render: React renders a component again, at once, when it
 * changes its own state while rendering, so the hook then reads the new page.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SHOPIFY_PRIVACY_REFUSALS } from "@shared/shopifyPrivacyResolution";
import { closedMessage, retryOutcomeMessage, type PrivacyDeskRow } from "./shopifyPrivacyDesk";

type Options = {
  onMutate?: (vars: Record<string, unknown>) => Promise<unknown>;
  onSuccess?: (data: unknown, vars: Record<string, unknown>) => void;
  onError?: (error: unknown, vars: Record<string, unknown>, undo: unknown) => void;
  onSettled?: () => Promise<unknown> | void;
};
type Move = "next" | "oldest";

const harness = vi.hoisted(() => {
  const list = { cancel: vi.fn(async () => {}), getData: vi.fn(), setData: vi.fn(), invalidate: vi.fn(async () => {}) };
  const captured: Record<string, Options> = {};
  const mutate: Record<string, ReturnType<typeof vi.fn>> = {};
  const mutation = (name: string) => ({
    useMutation: (options: Options) => {
      captured[name] = options;
      mutate[name] ??= vi.fn();
      return { mutate: mutate[name], isPending: false, variables: undefined };
    },
  });
  const state: {
    pages: { first: unknown; second: unknown };
    asked: unknown[];
    moves: Move[];
    user: unknown;
    result: unknown;
  } = { pages: { first: undefined, second: undefined }, asked: [], moves: [], user: null, result: undefined };
  return { list, captured, mutate, mutation, state };
});

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/_core/hooks/useAuth", () => ({ useAuth: () => ({ user: harness.state.user }) }));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ shopifyPrivacyOperations: { list: harness.list } }),
    shopifyPrivacyOperations: {
      list: {
        useQuery: (input: { after?: unknown }) => {
          harness.state.asked.push(input);
          const data = input.after === undefined ? harness.state.pages.first : harness.state.pages.second;
          return { data, isLoading: false, error: null };
        },
      },
      retry: harness.mutation("retry"),
      close: harness.mutation("close"),
    },
  },
}));

import { useShopifyPrivacyDesk, type ShopifyPrivacyDesk } from "@/hooks/useShopifyPrivacyDesk";

function request(requestId: number): PrivacyDeskRow {
  return {
    requestId,
    topic: "customers/data_request",
    requestStatus: "manual_review",
    jobStatus: "manual_review",
    attempts: 2,
    reason: "merchant_admin_unavailable",
    receivedAt: new Date("2026-12-01T09:00:00Z"),
    dueAt: new Date("2026-12-31T09:00:00Z"),
    daysLeft: 2,
    overdue: false,
    organizationName: "Acme Retail",
    shopDomain: "acme.myshopify.com",
    exportState: "none",
    canRetry: { allowed: true },
    canClose: { allowed: true },
    guidance: { meaning: "No administrator could receive it.", whatToDo: "Ask the merchant to sign in." },
  };
}

const CHECKED_AT = new Date("2026-12-13T09:41:00Z");
const TOTALS = { total: 3, overdue: 0, dueSoon: 3 };
/** Where the second page starts: after the first page's last request. */
const CURSOR = { receivedAt: new Date("2026-12-01T09:00:00Z"), requestId: 13 };
const listData = { rows: [request(12), request(13)], totals: TOTALS, skipped: 0, next: CURSOR, checkedAt: CHECKED_AT };
const secondPage = { rows: [request(14)], totals: TOTALS, skipped: 2, next: null, checkedAt: CHECKED_AT };
const FIRST = {};
const SECOND = { after: CURSOR };

function Probe() {
  const desk = useShopifyPrivacyDesk();
  const move = harness.state.moves.shift();
  if (move !== undefined) desk.paging[move]();
  harness.state.result = desk;
  return null;
}
const render = (moves: Move[] = [], user: unknown = { role: "super_admin", isReadOnly: false }) => {
  harness.state.user = user;
  harness.state.moves = [...moves];
  harness.state.asked = [];
  renderToStaticMarkup(createElement(Probe));
  return harness.state.result as ShopifyPrivacyDesk;
};
/** The page the latest read asked for. */
const askedFor = () => harness.state.asked.at(-1);
/** The updater the latest optimistic write applied, run against that cached page. */
const applied = <P extends typeof listData | typeof secondPage>(current: P): P => {
  const updater = harness.list.setData.mock.calls.at(-1)?.[1] as (page: P) => P;
  return updater(current);
};

beforeEach(() => {
  vi.clearAllMocks();
  harness.state.pages = { first: listData, second: secondPage };
  harness.list.getData.mockImplementation((page: { after?: unknown }) => (page.after === undefined ? listData : secondPage));
});

describe("when the list arrives", () => {
  it("should read the oldest requests first, describe each, and count every page", () => {
    const desk = render();
    expect(askedFor()).toEqual(FIRST);
    expect(desk.requests.map((r) => r.requestId)).toEqual([12, 13]);
    expect(desk.requests[0]).toMatchObject({ topicLabel: "Customer data request", stateLabel: "Needs a person" });
    expect(desk.total).toBe(3);
    expect(desk.summary).toBe("3 requests need attention: 3 due within 7 days. Showing 1–2, oldest first.");
    expect(desk.paging).toMatchObject({ hasNext: true, hasEarlier: false });
    expect(desk.checkedAt).toEqual(CHECKED_AT);
    expect(desk.isStaff).toBe(true);
    expect(desk.canAct).toBe(true);
  });

  it("should offer no other page when every request fits on this one", () => {
    harness.state.pages.first = { ...listData, totals: { total: 2, overdue: 0, dueSoon: 2 }, next: null };
    const desk = render();
    expect(desk.paging).toMatchObject({ hasNext: false, hasEarlier: false });
    expect(desk.summary).toBe("2 requests need attention: 2 due within 7 days. Oldest first.");
  });

  it("should let a read-only session look but not act", () => {
    const desk = render([], { role: "super_admin", isReadOnly: true });
    expect(desk.isStaff).toBe(true);
    expect(desk.canAct).toBe(false);
    desk.close.confirm();
    expect(harness.mutate.close).not.toHaveBeenCalled();
  });

  it("should not send a close before the dialog holds one", () => {
    const desk = render();
    expect(desk.close.request).toBeNull();
    expect(desk.close.canConfirm).toBe(false);
    desk.close.confirm();
    expect(harness.mutate.close).not.toHaveBeenCalled();
  });
});

describe("when staff move between pages", () => {
  it("should read the next page from where this one ends", () => {
    const desk = render(["next"]);
    expect(askedFor()).toEqual(SECOND);
    expect(desk.requests.map((r) => r.requestId)).toEqual([14]);
    expect(desk.summary).toBe("3 requests need attention: 3 due within 7 days. Showing number 3.");
    expect(desk.paging).toMatchObject({ hasNext: false, hasEarlier: true });
  });

  it("should go back to the oldest requests", () => {
    const desk = render(["next", "oldest"]);
    expect(askedFor()).toEqual(FIRST);
    expect(desk.requests.map((r) => r.requestId)).toEqual([12, 13]);
    expect(desk.paging.hasEarlier).toBe(false);
  });

  it("should stay put when there is no next page", () => {
    render(["next", "next"]);
    expect(harness.state.asked).toEqual([FIRST, SECOND]);
  });
});

describe("when a retry is sent", () => {
  it("should hold that request's buttons at once, and leave the other requests alone", async () => {
    render();
    const undo = await harness.captured.retry.onMutate?.({ requestId: 12 });
    expect(harness.list.cancel).toHaveBeenCalled();
    expect(undo).toEqual({ page: FIRST, snapshot: listData });
    expect(harness.list.setData.mock.calls.at(-1)?.[0]).toEqual(FIRST);
    const after = applied(listData);
    const held = { allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inProgress };
    expect(after.rows[0]).toMatchObject({ requestId: 12, canRetry: held, canClose: held });
    expect(after.rows[1]).toBe(listData.rows[1]);
  });

  it("should change the page it was sent from, not the first page", async () => {
    render(["next"]);
    const undo = await harness.captured.retry.onMutate?.({ requestId: 14 });
    expect(harness.list.getData).toHaveBeenLastCalledWith(SECOND);
    expect(harness.list.setData.mock.calls.at(-1)?.[0]).toEqual(SECOND);
    expect(undo).toEqual({ page: SECOND, snapshot: secondPage });
    expect(applied(secondPage).rows[0]).toMatchObject({ requestId: 14, canRetry: { allowed: false } });
  });

  it("should put the list back and say why when the server refuses", async () => {
    render();
    harness.captured.retry.onError?.(new Error("It is being worked on."), { requestId: 12 }, { page: FIRST, snapshot: listData });
    expect(harness.list.setData).toHaveBeenCalledWith(FIRST, listData);
    expect(toast.error).toHaveBeenCalledWith("It is being worked on.");
  });

  it("should say what happens next, and read the list again either way", async () => {
    render();
    harness.captured.retry.onSuccess?.({ outcome: "export_being_deleted" }, { requestId: 12 });
    expect(toast.success).toHaveBeenCalledWith(retryOutcomeMessage("export_being_deleted"));
    await harness.captured.retry.onSettled?.();
    expect(harness.list.invalidate).toHaveBeenCalled();
  });
});

describe("when a close is sent", () => {
  it("should take the request off the list, and out of the totals, at once", async () => {
    render();
    await harness.captured.close.onMutate?.({ requestId: 12, outcome: "nothing_to_act_on", reference: "ZD-4821" });
    const after = applied(listData);
    expect(after.rows.map((r) => r.requestId)).toEqual([13]);
    expect(after.totals).toEqual({ total: 2, overdue: 0, dueSoon: 2 });
  });

  it("should put it back on the page it left, even after staff moved to another page", () => {
    render(["next", "oldest"]);
    harness.captured.close.onError?.(new Error("This request is already complete."), { requestId: 14 }, { page: SECOND, snapshot: secondPage });
    expect(harness.list.setData).toHaveBeenCalledWith(SECOND, secondPage);
    expect(toast.error).toHaveBeenCalledWith("This request is already complete.");
  });

  it("should not write an empty list back when there was nothing cached", () => {
    render();
    harness.captured.close.onError?.(new Error("refused"), { requestId: 12 }, { page: FIRST, snapshot: undefined });
    harness.captured.close.onError?.(new Error("refused"), { requestId: 12 }, undefined);
    expect(harness.list.setData).not.toHaveBeenCalled();
  });

  it("should confirm where it was recorded, and read the list again", async () => {
    render();
    harness.captured.close.onSuccess?.({ outcome: "closed" }, { requestId: 12, outcome: "nothing_to_act_on", reference: "ZD-4821" });
    expect(toast.success).toHaveBeenCalledWith(closedMessage("ZD-4821"));
    await harness.captured.close.onSettled?.();
    expect(harness.list.invalidate).toHaveBeenCalled();
  });
});
