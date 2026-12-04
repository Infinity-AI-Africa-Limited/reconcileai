/**
 * The webhook reconciler reports the API version of every subscription
 * SHOPLINE lists, not only how many there are.
 *
 * It reports them in the server log, one line per store. Its response holds
 * counts only (scheduledResponses.ts), including how many subscriptions are not
 * at the pinned version.
 *
 * The connector registers each topic at SHOPLINE_API_VERSION. A subscription
 * at any other version was created somewhere else (an older connector, or the
 * Partner Portal's legacy configuration page), and two subscriptions to one
 * topic deliver every event twice. A count of 12 cannot tell twelve pinned
 * subscriptions from six pinned and six legacy; the versions can. The
 * development-store rehearsal (CLAUDE.md §2B.14) needs exactly that.
 */
import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

const state = vi.hoisted(() => ({ db: null as unknown }));

vi.mock("../../db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../db")>()),
  getDb: vi.fn(async () => state.db),
}));
vi.mock("./tokenStore", () => ({ getValidToken: vi.fn(async () => "token") }));
// Imported by the scheduled handlers beside this one; nothing here runs them.
vi.mock("./syncOrchestrator", () => ({ runSyncCycle: vi.fn() }));
vi.mock("./webhookHandler", () => ({ replayStalledWebhookEvents: vi.fn() }));
// The network edge: listing and registering subscriptions.
vi.mock("./apiClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./apiClient")>()),
  listWebhooks: vi.fn(),
  registerWebhook: vi.fn(async () => ({})),
}));
// Belt and braces: any request that still escapes fails the suite loudly.
vi.stubGlobal("fetch", vi.fn(async () => {
  throw new Error("webhookReconcilerVersions.test.ts must not reach the network");
}));

import { SHOPLINE_API_VERSION, SHOPLINE_BILLING_WEBHOOK_TOPICS, SHOPLINE_WEBHOOK_TOPICS } from "../../../shared/shoplineConstants";
import { scriptedDb } from "../shopify/scriptedDb.testkit";
import { listWebhooks, registerWebhook, type ShoplineWebhookRegistration } from "./apiClient";
import { handleShoplineWebhookReconciler } from "./scheduledSync";

const REQUIRED = [...SHOPLINE_WEBHOOK_TOPICS, ...SHOPLINE_BILLING_WEBHOOK_TOPICS];
const LEGACY = "v20240101";

const subscription = (topic: string, apiVersion: string | undefined): ShoplineWebhookRegistration =>
  ({ id: `${topic}@${apiVersion}`, topic, address: "https://example.test/api/webhooks/shopline", api_version: apiVersion, created_at: "2026-10-01T00:00:00Z" }) as ShoplineWebhookRegistration;

let logSpies: MockInstance[] = [];

/** What one run answered, and the one line it logged for the store. */
async function runReconciler(): Promise<{ body: Record<string, unknown>; line: string }> {
  let body: Record<string, unknown> = {};
  const res = {
    status: vi.fn(() => res),
    json: vi.fn((payload: Record<string, unknown>) => {
      body = payload;
      return res;
    }),
  };
  await handleShoplineWebhookReconciler({ headers: {}, url: "/api/scheduled/shoplineWebhookReconciler" } as unknown as Request, res as unknown as Response);
  expect(res.status).not.toHaveBeenCalled();
  const lines = logSpies
    .flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(" ")))
    .filter((line) => line.includes("store=shop "));
  expect(lines).toHaveLength(1);
  return { body, line: lines[0] };
}

/** The value a log line gives `name=`, up to the next space. */
function field(line: string, name: string): string {
  const match = new RegExp(`(?:^| )${name}=(\\S*)`).exec(line);
  if (!match) throw new Error(`no ${name}= in: ${line}`);
  return match[1];
}

/** `versions=v1:12,v2:2` as { v1: 12, v2: 2 }. */
function versionsOf(line: string): Record<string, number> {
  return Object.fromEntries(
    field(line, "versions")
      .split(",")
      .map((pair) => {
        const [version, n] = pair.split(":");
        return [version, Number(n)];
      }),
  );
}

/** `subscriptions=topic@version,…` as a list, in the order logged. */
function subscriptionsOf(line: string): string[] {
  return field(line, "subscriptions").split(",");
}

beforeEach(() => {
  vi.mocked(listWebhooks).mockReset();
  vi.mocked(registerWebhook).mockClear();
  state.db = scriptedDb({
    standing: {
      sl_connector_stores: [{ id: 5, organizationId: 42, storeHandle: "shop", storeId: "1", currency: "USD", apiVersion: SHOPLINE_API_VERSION, lastSyncAt: null }],
    },
  }).db;
  logSpies = (["log", "info", "warn", "error"] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => {}),
  );
});

afterEach(() => {
  for (const spy of logSpies) spy.mockRestore();
});

describe("when a store's subscriptions are listed", () => {
  it("should report each subscription's API version beside the count", async () => {
    vi.mocked(listWebhooks).mockResolvedValue([
      ...REQUIRED.map((topic) => subscription(topic, SHOPLINE_API_VERSION)),
      subscription("orders/paid", LEGACY),
      subscription("appsubscription/paid", LEGACY),
    ]);

    const { body, line } = await runReconciler();

    expect(field(line, "listed")).toBe(String(REQUIRED.length + 2));
    expect(subscriptionsOf(line)).toHaveLength(REQUIRED.length + 2);
    expect(versionsOf(line)).toEqual({ [SHOPLINE_API_VERSION]: REQUIRED.length, [LEGACY]: 2 });
    expect(subscriptionsOf(line).filter((listed) => listed.startsWith("appsubscription/paid@"))).toEqual([
      `appsubscription/paid@${LEGACY}`,
      `appsubscription/paid@${SHOPLINE_API_VERSION}`,
    ]);
    expect(field(line, "missing")).toBe("none");
    expect(body).toMatchObject({ subscriptionsListed: REQUIRED.length + 2, subscriptionsNotPinned: 2, totalMissing: 0 });
  });

  it("should report a subscription SHOPLINE gives no version for, rather than drop it", async () => {
    vi.mocked(listWebhooks).mockResolvedValue([
      ...REQUIRED.map((topic) => subscription(topic, SHOPLINE_API_VERSION)),
      subscription("orders/create", undefined),
    ]);

    const { body, line } = await runReconciler();

    expect(subscriptionsOf(line)).toContain("orders/create@none");
    expect(versionsOf(line)).toEqual({ [SHOPLINE_API_VERSION]: REQUIRED.length, none: 1 });
    expect(body).toMatchObject({ subscriptionsListed: REQUIRED.length + 1, subscriptionsNotPinned: 1 });
  });

  it("should still register only the topics that are missing", async () => {
    const [absent, ...present] = REQUIRED;
    vi.mocked(listWebhooks).mockResolvedValue(present.map((topic) => subscription(topic, LEGACY)));

    const { body, line } = await runReconciler();

    expect(field(line, "missing")).toBe(absent);
    expect(field(line, "registered")).toBe("1");
    expect(vi.mocked(registerWebhook)).toHaveBeenCalledTimes(1);
    expect(versionsOf(line)).toEqual({ [LEGACY]: present.length });
    expect(body).toMatchObject({ totalMissing: 1, totalRegistered: 1, subscriptionsNotPinned: present.length });
  });
});
