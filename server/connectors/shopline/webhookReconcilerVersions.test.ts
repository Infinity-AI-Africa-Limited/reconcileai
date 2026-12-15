/**
 * The webhook reconciler reports the API version and the address of every
 * subscription SHOPLINE lists, not only how many there are.
 *
 * It reports them in the server log, one line per store. Its response holds
 * counts only (scheduledResponses.ts), including how many subscriptions are not
 * at the pinned version and how many are listed at an address other than this
 * app's webhook receiver.
 *
 * The connector registers each topic at SHOPLINE_API_VERSION. A subscription
 * at any other version was created somewhere else (an older connector, or the
 * Partner Portal's legacy configuration page), and two subscriptions to one
 * topic deliver every event twice. A count of 12 cannot tell twelve pinned
 * subscriptions from six pinned and six legacy; the versions can. The
 * development-store rehearsal (CLAUDE.md §2B.14) needs exactly that.
 *
 * The address matters because a topic counts as present whatever its address.
 * A subscription at a path the server does not serve (a removed admin
 * procedure registered at /api/shopline/webhook) hides a dark topic from the
 * check that would otherwise restore it, so it is reported instead.
 *
 * The address registered at comes from APP_URL alone. Until December 2026 the
 * HTTP trigger took a request's Origin header when APP_URL was not set, so
 * every run here sends one the reconciler must ignore.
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
// Every check here holds its store's webhook lease. The lease itself is proven
// on a real database (webhookSubscriptionLease.db.test.ts).
vi.mock("../../scheduledWorkLease", () => ({
  acquireWorkLease: vi.fn(async (_db: unknown, workKey: string) => ({ workKey, leaseId: "synthetic-lease" })),
  renewWorkLease: vi.fn(async () => true),
  releaseWorkLease: vi.fn(async () => undefined),
}));
// Belt and braces: any request that still escapes fails the suite loudly.
vi.stubGlobal("fetch", vi.fn(async () => {
  throw new Error("webhookReconcilerVersions.test.ts must not reach the network");
}));

import {
  SHOPLINE_API_VERSION,
  SHOPLINE_BILLING_WEBHOOK_TOPICS,
  SHOPLINE_WEBHOOK_PATH,
  SHOPLINE_WEBHOOK_TOPICS,
} from "../../../shared/shoplineConstants";
import { ENV } from "../../_core/env";
import { scriptedDb } from "../shopify/scriptedDb.testkit";
import { acquireWorkLease } from "../../scheduledWorkLease";
import { listWebhooks, registerWebhook, type ShoplineWebhookRegistration } from "./apiClient";
import { handleShoplineWebhookReconciler } from "./scheduledSync";

const REQUIRED = [...SHOPLINE_WEBHOOK_TOPICS, ...SHOPLINE_BILLING_WEBHOOK_TOPICS];
const LEGACY = "v20240101";
/** The app's origin (APP_URL), and the receiver every subscription should be listed at. */
const APP_URL = "https://app.example.test";
const RECEIVER = `${APP_URL}${SHOPLINE_WEBHOOK_PATH}`;
/** Sent as the Origin header of every run, which must never decide an address. */
const REQUEST_ORIGIN = "https://caller.example.net";

const subscription = (
  topic: string,
  apiVersion: string | undefined,
  /** null for a subscription listed without one. */
  address: string | null = RECEIVER,
): ShoplineWebhookRegistration =>
  ({
    id: `${topic}@${apiVersion}`,
    topic,
    address: address ?? undefined,
    api_version: apiVersion,
    created_at: "2026-10-01T00:00:00Z",
  }) as ShoplineWebhookRegistration;

const LEVELS = ["log", "info", "warn", "error"] as const;
let logSpies: MockInstance[] = [];
const savedAppUrl = ENV.appUrl;

/** What one run answered, and the one line it logged for the store, at which level. */
async function runReconciler(
  /** The server's APP_URL; null for a server without one. */
  appUrl: string | null = APP_URL,
): Promise<{ body: Record<string, unknown>; line: string; level: (typeof LEVELS)[number] }> {
  ENV.appUrl = appUrl ?? "";
  let body: Record<string, unknown> = {};
  const res = {
    status: vi.fn(() => res),
    json: vi.fn((payload: Record<string, unknown>) => {
      body = payload;
      return res;
    }),
  };
  const req = { headers: { origin: REQUEST_ORIGIN }, url: "/api/scheduled/shoplineWebhookReconciler" };
  await handleShoplineWebhookReconciler(req as unknown as Request, res as unknown as Response);
  expect(res.status).not.toHaveBeenCalled();
  const lines = logSpies.flatMap((spy, i) =>
    spy.mock.calls
      .map((args) => args.map(String).join(" "))
      .filter((line) => line.includes("store=shop "))
      .map((line) => ({ line, level: LEVELS[i] })),
  );
  expect(lines).toHaveLength(1);
  return { body, ...lines[0] };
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
  vi.mocked(acquireWorkLease).mockClear();
  state.db = scriptedDb({
    standing: {
      sl_connector_stores: [{ id: 5, organizationId: 42, storeHandle: "shop", storeId: "1", currency: "USD", apiVersion: SHOPLINE_API_VERSION, lastSyncAt: null }],
    },
  }).db;
  logSpies = LEVELS.map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
});

afterEach(() => {
  for (const spy of logSpies) spy.mockRestore();
  ENV.appUrl = savedAppUrl;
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
    expect(vi.mocked(registerWebhook)).toHaveBeenCalledWith(
      expect.anything(),
      absent,
      // APP_URL's receiver, never the request's Origin.
      "https://app.example.test/api/webhooks/shopline",
      // The store's lease, re-checked before each attempt (webhookSubscriptions.ts).
      expect.objectContaining({ beforeAttempt: expect.any(Function) }),
    );
    expect(versionsOf(line)).toEqual({ [LEGACY]: present.length });
    expect(body).toMatchObject({ totalMissing: 1, totalRegistered: 1, subscriptionsNotPinned: present.length });
  });
});

describe("when another check of the store holds its webhook lease", () => {
  it("should leave the store to it, and count it as busy rather than as an error", async () => {
    vi.mocked(acquireWorkLease).mockResolvedValueOnce(null);

    const { body, line } = await runReconciler();

    expect(line).toContain("left to another check of this store");
    expect(vi.mocked(listWebhooks)).not.toHaveBeenCalled();
    expect(vi.mocked(registerWebhook)).not.toHaveBeenCalled();
    expect(body).toMatchObject({ storesChecked: 1, storesBusy: 1, storesWithErrors: 0, totalErrors: 0 });
  });
});

describe("when a store's subscriptions are listed at addresses other than the app's receiver", () => {
  it("should report each one by topic and where it points, and count them, without registering", async () => {
    vi.mocked(listWebhooks).mockResolvedValue([
      ...REQUIRED.filter((t) => t !== "orders/paid" && t !== "refunds/create" && t !== "orders/create").map((topic) =>
        subscription(topic, SHOPLINE_API_VERSION),
      ),
      // The path the removed admin procedure registered at, which nothing serves.
      subscription("orders/paid", SHOPLINE_API_VERSION, `${APP_URL}/api/shopline/webhook`),
      // Another service, whose path and query can each be a credential.
      subscription("refunds/create", SHOPLINE_API_VERSION, "https://hooks.example.net/catch/planted-token-7d1e?sig=planted-token-7d1e"),
      subscription("orders/create", SHOPLINE_API_VERSION, null),
    ]);

    const { body, line, level } = await runReconciler();

    expect(field(line, "elsewhere").split(",")).toEqual([
      "orders/create→(no-address)",
      "orders/paid→https://app.example.test/api/shopline/webhook",
      // Another origin's path is not kept: it can be the credential.
      "refunds/create→https://hooks.example.net",
    ]);
    // A topic counts as present whatever its address: reported, not repaired.
    expect(field(line, "missing")).toBe("none");
    expect(vi.mocked(registerWebhook)).not.toHaveBeenCalled();
    expect(level).toBe("warn");
    expect(body).toMatchObject({ subscriptionsListed: REQUIRED.length, subscriptionsElsewhere: 3, totalErrors: 0 });
    // Nothing that can hold a token reaches the log, and the answer holds counts only.
    expect(line).not.toContain("planted-token");
    expect(JSON.stringify(body)).not.toMatch(/example\.net|api\/shopline|no-address/);
  });

  it("should count an address that differs only in host case, default port or a trailing slash as the receiver", async () => {
    vi.mocked(listWebhooks).mockResolvedValue([
      ...REQUIRED.slice(2).map((topic) => subscription(topic, SHOPLINE_API_VERSION)),
      subscription(REQUIRED[0], SHOPLINE_API_VERSION, `https://APP.Example.test:443${SHOPLINE_WEBHOOK_PATH}/`),
      subscription(REQUIRED[1], SHOPLINE_API_VERSION, `${RECEIVER}?source=portal`),
    ]);

    const { body, line, level } = await runReconciler();

    expect(field(line, "elsewhere")).toBe("none");
    expect(level).toBe("info");
    expect(body).toMatchObject({ subscriptionsElsewhere: 0 });
  });
});

describe("when there is no app URL to register subscriptions at", () => {
  it("should list only, never registering at the request's origin, and report each store with a missing topic as an error", async () => {
    const [absent, ...present] = REQUIRED;
    vi.mocked(listWebhooks).mockResolvedValue(present.map((topic) => subscription(topic, SHOPLINE_API_VERSION)));

    const { body, line } = await runReconciler(null);

    expect(field(line, "missing")).toBe(absent);
    expect(vi.mocked(registerWebhook)).not.toHaveBeenCalled();
    expect(vi.mocked(acquireWorkLease)).not.toHaveBeenCalled();
    expect(body).toMatchObject({ totalMissing: 1, totalRegistered: 0, totalErrors: 1, storesWithErrors: 1 });
  });

  it("should say the addresses went unchecked, and answer the count as unknown rather than 0", async () => {
    vi.mocked(listWebhooks).mockResolvedValue(REQUIRED.map((topic) => subscription(topic, SHOPLINE_API_VERSION, "https://elsewhere.example.net/hook")));

    const { body, line } = await runReconciler(null);

    expect(field(line, "elsewhere")).toBe("unchecked");
    expect(body).toMatchObject({ totalMissing: 0, subscriptionsElsewhere: null });
  });
});
