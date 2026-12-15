/**
 * Every attempt to register a webhook topic is sent only while the check holds
 * the store's lease, retries included. Against a REAL MySQL: CI's database
 * only, gated like the other *.db.test.ts files because the local .env names
 * production and this test writes rows.
 *
 * A retry can come well after the first attempt. After a 429 the client waits
 * as long as SHOPLINE's `Retry-After` says, doubled each time, up to
 * SHOPLINE_MAX_RETRY_WAIT_MS (before that cap, with no limit). Until #250's
 * review the lease was renewed only before each topic, so a retry could outlive
 * it: another check could take the store over and register the topic, and the
 * retry would then register it a second time (Greptile, #250). SHOPLINE would
 * deliver each of that topic's events twice.
 *
 * Unlike webhookSubscriptionLease.db.test.ts, the API client here is the real
 * one, retry loop and all. Only `fetch` is stubbed: a store's subscriptions
 * live in memory, and every registration request is recorded.
 */
import crypto from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({
  /** The topics each store already holds, by handle. */
  held: new Map<string, string[]>(),
  /** Every registration request, in order, with the signal it was sent with. */
  posts: [] as { handle: string; topic: string; signal: AbortSignal | null | undefined }[],
  /** How SHOPLINE answers a registration. Default: created. */
  answer: null as null | ((post: { handle: string; topic: string; nth: number; signal: AbortSignal | null | undefined }) => Promise<Response>),
}));

const subscription = (topic: string) => ({
  id: `sub-${topic}`,
  topic,
  address: "https://app.example.test/api/webhooks/shopline",
  api_version: "v20260601",
  created_at: "2026-12-04T00:00:00Z",
});

vi.stubGlobal(
  "fetch",
  vi.fn(async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const handle = url.hostname.split(".")[0]!;
    if (!url.pathname.endsWith("/webhooks.json")) {
      throw new Error(`webhookRegistrationAttempts.db.test.ts: unexpected request to ${url.pathname}`);
    }
    if ((init.method ?? "GET") === "GET") {
      return Response.json({ webhooks: (network.held.get(handle) ?? []).map(subscription) });
    }
    const { topic } = (JSON.parse(String(init.body)) as { webhook: { topic: string } }).webhook;
    const nth = network.posts.filter((p) => p.handle === handle && p.topic === topic).length;
    network.posts.push({ handle, topic, signal: init.signal });
    if (network.answer) return network.answer({ handle, topic, nth, signal: init.signal });
    return Response.json({ webhook: subscription(topic) }, { status: 201 });
  }),
);

import { scheduledWorkLeases } from "../../../drizzle/schema";
import type { DbExecutor } from "../../db";
import { createAppPool } from "../../dbSession";
import { classifyDatabaseTarget } from "../../dbTarget";
import {
  ensureShoplineWebhooks,
  SHOPLINE_REQUIRED_WEBHOOK_TOPICS,
  SHOPLINE_WEBHOOK_LEASE_MS,
  shoplineWebhookLeaseKey,
} from "./webhookSubscriptions";

const url = process.env.DATABASE_URL;
const localDatabase = Boolean(url) && classifyDatabaseTarget(url).local;

const CALLBACK = "https://app.example.test/api/webhooks/shopline";
const [FIRST, SECOND] = SHOPLINE_REQUIRED_WEBHOOK_TOPICS as [string, string, ...string[]];

/** SHOPLINE's 429, asking the client to retry at once. */
const tooManyRequests = () => new Response("", { status: 429, headers: { "Retry-After": "0" } });

/** A request SHOPLINE never answers: it ends only when the client abandons it. */
const neverAnswered = (signal: AbortSignal | null | undefined) =>
  new Promise<Response>((_resolve, reject) => {
    if (!signal) return; // Unbounded: hangs, and the test times out.
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

describe.runIf(localDatabase)("when a check registers a store's missing webhook topics in MySQL", () => {
  let pool: Pool;
  let db: MySql2Database;
  // Store ids no other run of this file, nor any real store, will use.
  const base = 1_600_000_000 + crypto.randomInt(0, 1_000_000) * 100;
  const usedKeys: string[] = [];
  let nextStore = 0;

  /** A store holding every required topic except `missing`. */
  function store(...missing: string[]) {
    const slStoreId = base + nextStore++;
    const workKey = shoplineWebhookLeaseKey(slStoreId);
    usedKeys.push(workKey);
    const handle = `attempts-test-${slStoreId}`;
    network.held.set(handle, SHOPLINE_REQUIRED_WEBHOOK_TOPICS.filter((topic) => !missing.includes(topic)));
    return {
      handle,
      workKey,
      check: (attemptTimeoutMs?: number) =>
        ensureShoplineWebhooks(db as unknown as DbExecutor, {
          slStoreId,
          api: { storeHandle: handle, accessToken: "token" },
          callbackUrl: CALLBACK,
          attemptTimeoutMs,
        }),
      posts: () => network.posts.filter((p) => p.handle === handle),
      lease: async () => {
        const [row] = await db
          .select({ leaseId: scheduledWorkLeases.leaseId, expiresAt: scheduledWorkLeases.expiresAt })
          .from(scheduledWorkLeases)
          .where(eq(scheduledWorkLeases.workKey, workKey));
        return row;
      },
    };
  }

  beforeAll(async () => {
    // Built as production builds its pools: every session in UTC (CLAUDE.md §12).
    pool = createAppPool(url!).promise();
    db = drizzle(pool);
  });

  beforeEach(() => {
    network.answer = null;
  });

  afterAll(async () => {
    if (!pool) return;
    if (usedKeys.length) await db.delete(scheduledWorkLeases).where(inArray(scheduledWorkLeases.workKey, usedKeys));
    await pool.end();
  });

  describe("when SHOPLINE asks for a retry and another check takes the store over meanwhile", () => {
    it("should not send the retry, and leave the new holder's lease alone", async () => {
      const { workKey, check, posts, lease } = store(FIRST);
      network.answer = async ({ nth }) => {
        if (nth > 0) return Response.json({ webhook: subscription(FIRST) }, { status: 201 });
        // While the client waits to retry, its lease lapses and passes to another check.
        await db.update(scheduledWorkLeases).set({ leaseId: "another-check" }).where(eq(scheduledWorkLeases.workKey, workKey));
        return tooManyRequests();
      };

      const result = await check();

      expect(posts().map((p) => p.topic)).toEqual([FIRST]);
      expect(result).toMatchObject({
        status: "checked",
        missing: [FIRST],
        registered: [],
        errors: [`stopped before registering ${FIRST}: this check's lease lapsed and another check took it over`],
      });
      expect((await lease())?.leaseId).toBe("another-check");
    });
  });

  describe("when SHOPLINE asks for a retry and the store is still this check's", () => {
    it("should renew its lease, send the retry, and release the lease when done", async () => {
      const { check, posts, lease } = store(FIRST);
      network.answer = async ({ nth }) =>
        nth === 0 ? tooManyRequests() : Response.json({ webhook: subscription(FIRST) }, { status: 201 });

      const result = await check();

      expect(posts().map((p) => p.topic)).toEqual([FIRST, FIRST]);
      expect(result).toMatchObject({ status: "checked", registered: [FIRST], errors: [] });
      expect(await lease()).toBeUndefined();
    });
  });

  describe("when SHOPLINE does not answer a registration in time", () => {
    it("should abandon it, register the other topics, and leave its lease to lapse rather than release it", async () => {
      const { check, posts, lease } = store(FIRST, SECOND);
      network.answer = async ({ topic, signal }) =>
        topic === FIRST ? neverAnswered(signal) : Response.json({ webhook: subscription(topic) }, { status: 201 });
      const before = Date.now();

      const result = await check(200);

      expect(posts().map((p) => p.topic)).toEqual([FIRST, SECOND]);
      expect(result).toMatchObject({ status: "checked", missing: [FIRST, SECOND], registered: [SECOND] });
      if (result.status !== "checked") return;
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(new RegExp(`^Failed to register ${FIRST}, which SHOPLINE may still have created: `));
      // SHOPLINE may yet create FIRST, so no other check may list the store
      // until the lease runs out: it is still held, renewed for the full term.
      const held = await lease();
      expect(held).toBeDefined();
      expect(held!.expiresAt.getTime()).toBeGreaterThan(before + SHOPLINE_WEBHOOK_LEASE_MS - 60_000);
    });
  });

  describe("when SHOPLINE refuses a registration", () => {
    it("should report it and release the lease, since nothing was created", async () => {
      const { check, posts, lease } = store(FIRST);
      network.answer = async () => Response.json({ errors: "invalid topic" }, { status: 422 });

      const result = await check();

      expect(posts()).toHaveLength(1);
      expect(result).toMatchObject({ status: "checked", registered: [] });
      if (result.status !== "checked") return;
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(new RegExp(`^Failed to register ${FIRST}: `));
      expect(await lease()).toBeUndefined();
    });
  });
});
