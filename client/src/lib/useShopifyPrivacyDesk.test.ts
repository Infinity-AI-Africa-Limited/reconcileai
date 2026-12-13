/**
 * The Shopify privacy desk hook: its list, and the optimistic updates of its
 * two actions (list mutations use onMutate / onError / onSettled). The hook is
 * rendered once with a stand-in tRPC client that captures the options each
 * mutation was given; those callbacks are then driven directly against a spy
 * cache. Lives in client/src/lib because that is the client path vitest collects.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SHOPIFY_PRIVACY_REFUSALS } from "@shared/shopifyPrivacyResolution";
import { closedMessage, retryOutcomeMessage, type PrivacyDeskRow } from "./shopifyPrivacyDesk";

type Options = {
  onMutate?: (vars: Record<string, unknown>) => Promise<unknown>;
  onSuccess?: (data: unknown, vars: Record<string, unknown>) => void;
  onError?: (error: unknown, vars: Record<string, unknown>, snapshot: unknown) => void;
  onSettled?: () => Promise<unknown> | void;
};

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
  const state: { data: unknown; user: unknown; result: unknown } = { data: undefined, user: null, result: undefined };
  return { list, captured, mutate, mutation, state };
});

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/_core/hooks/useAuth", () => ({ useAuth: () => ({ user: harness.state.user }) }));
vi.mock("@/lib/trpc", () => ({
  trpc: {
    useUtils: () => ({ shopifyPrivacyOperations: { list: harness.list } }),
    shopifyPrivacyOperations: {
      list: { useQuery: () => ({ data: harness.state.data, isLoading: false, error: null }) },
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
const listData = { rows: [request(12), request(13)], truncated: false, checkedAt: CHECKED_AT };

function Probe() {
  harness.state.result = useShopifyPrivacyDesk();
  return null;
}
const render = (user: unknown = { role: "super_admin", isReadOnly: false }) => {
  harness.state.user = user;
  renderToStaticMarkup(createElement(Probe));
  return harness.state.result as ShopifyPrivacyDesk;
};
/** The updater the latest optimistic write applied, run against the cached list. */
const applied = () => {
  const updater = harness.list.setData.mock.calls.at(-1)?.[1] as (current: typeof listData) => typeof listData;
  return updater(listData);
};

beforeEach(() => {
  vi.clearAllMocks();
  harness.state.data = listData;
  harness.list.getData.mockReturnValue(listData);
});

describe("when the list arrives", () => {
  it("should describe each request and say how many need attention", () => {
    const desk = render();
    expect(desk.requests.map((r) => r.requestId)).toEqual([12, 13]);
    expect(desk.requests[0]).toMatchObject({ topicLabel: "Customer data request", stateLabel: "Needs a person" });
    expect(desk.summary).toBe("2 requests need attention: 2 due within 7 days. Oldest first.");
    expect(desk.checkedAt).toEqual(CHECKED_AT);
    expect(desk.isStaff).toBe(true);
    expect(desk.canAct).toBe(true);
  });

  it("should let a read-only session look but not act", () => {
    const desk = render({ role: "super_admin", isReadOnly: true });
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

describe("when a retry is sent", () => {
  it("should hold that request's buttons at once, and leave the other requests alone", async () => {
    render();
    const snapshot = await harness.captured.retry.onMutate?.({ requestId: 12 });
    expect(harness.list.cancel).toHaveBeenCalled();
    expect(snapshot).toBe(listData);
    const after = applied();
    const held = { allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inProgress };
    expect(after.rows[0]).toMatchObject({ requestId: 12, canRetry: held, canClose: held });
    expect(after.rows[1]).toBe(listData.rows[1]);
  });

  it("should put the list back and say why when the server refuses", async () => {
    render();
    harness.captured.retry.onError?.(new Error("It is being worked on."), { requestId: 12 }, listData);
    expect(harness.list.setData).toHaveBeenCalledWith(undefined, listData);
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
  it("should take the request off the list at once", async () => {
    render();
    await harness.captured.close.onMutate?.({ requestId: 12, outcome: "nothing_to_act_on", reference: "ZD-4821" });
    expect(applied().rows.map((r) => r.requestId)).toEqual([13]);
  });

  it("should put it back and say why when the server refuses", () => {
    render();
    harness.captured.close.onError?.(new Error("This request is already complete."), { requestId: 12 }, listData);
    expect(harness.list.setData).toHaveBeenCalledWith(undefined, listData);
    expect(toast.error).toHaveBeenCalledWith("This request is already complete.");
  });

  it("should not write an empty list back when there was nothing cached", () => {
    render();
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
