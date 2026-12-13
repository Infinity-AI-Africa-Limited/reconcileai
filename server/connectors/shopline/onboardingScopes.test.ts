/**
 * A reinstall records the NEW grant's scopes, or unknown: never the previous
 * grant's. Driven through the real onboardShoplineMerchant on its reconnection
 * path, with the database replaced by a recorder, because a test of
 * scopesForReconnection alone cannot see a call site that stopped using it
 * (Greptile P2 on #246).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { slConnectorStores } from "../../../drizzle/connector_schema";
import { channels, organizations, users } from "../../../drizzle/schema";

const state = vi.hoisted(() => ({
  rowsByTable: new Map<unknown, unknown[]>(),
  updates: [] as Array<{ table: unknown; values: Record<string, unknown> }>,
}));

vi.mock("../../db", () => {
  /** select().from(table).where(...), awaited directly or through .limit(n). */
  function selectChain() {
    let rows: unknown[] = [];
    const chain = {
      from(table: unknown) {
        rows = state.rowsByTable.get(table) ?? [];
        return chain;
      },
      where() {
        return Object.assign(Promise.resolve(rows), { limit: async () => rows });
      },
    };
    return chain;
  }
  const db = {
    select: () => selectChain(),
    update: (table: unknown) => ({
      set: (values: Record<string, unknown>) => ({
        where: async () => {
          state.updates.push({ table, values });
        },
      }),
    }),
  };
  return { getDb: async () => db };
});
// The token is not the subject here; saving it is.
vi.mock("./tokenStore", () => ({ saveToken: vi.fn(async () => undefined) }));

import { onboardShoplineMerchant } from "./onboarding";

const PREVIOUS_GRANT = "read_orders,read_payment";

beforeEach(() => {
  state.updates.length = 0;
  state.rowsByTable = new Map<unknown, unknown[]>([
    [
      slConnectorStores,
      [{
        id: 7,
        organizationId: 60001,
        storeHandle: "reconcileai-dev",
        merchantId: "merchant-1",
        domain: "reconcileai-dev.myshopline.com",
        currency: "USD",
        ianaTimezone: "UTC",
        grantedScopes: PREVIOUS_GRANT,
      }],
    ],
    [channels, []],
    [users, []],
    [organizations, [{ code: "SL_RECONCILEAI_DEV" }]],
  ]);
});

async function reconnectWith(grantedScopes: string | null | undefined) {
  const result = await onboardShoplineMerchant({
    store: { handle: "reconcileai-dev", storeId: "1785294964809", grantedScopes },
    tokenResponse: { accessToken: "access-token", expireTime: "", scope: "" },
  });
  const storeUpdates = state.updates.filter((update) => update.table === slConnectorStores);
  expect(result.isReconnection).toBe(true);
  expect(storeUpdates).toHaveLength(1);
  return storeUpdates[0].values;
}

describe("when a store that already exists reconnects", () => {
  it("should record unknown when SHOPLINE reported no scopes for the new grant", async () => {
    const written = await reconnectWith(null);

    expect(written).toHaveProperty("grantedScopes", null);
  });

  it("should record the scopes SHOPLINE reported for the new grant", async () => {
    const written = await reconnectWith("read_orders");

    expect(written).toHaveProperty("grantedScopes", "read_orders");
  });

  it("should keep the previous record only when the caller passes no report at all", async () => {
    const written = await reconnectWith(undefined);

    expect(written).toHaveProperty("grantedScopes", PREVIOUS_GRANT);
  });
});
