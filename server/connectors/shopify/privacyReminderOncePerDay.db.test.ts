/**
 * The Shopify privacy-deadline email, asked for twice at the same moment,
 * against a REAL MySQL: CI's database only, gated like the other *.db.test.ts
 * files because the local .env names production and this test writes rows.
 *
 * Every process runs the privacy sweep, and each counts the requests hourly.
 * Until December 2026 each process remembered only its own email, so every
 * instance sent one a day, and every restart or deploy sent another.
 * `checkShopifyPrivacyDeadlinesOncePerDay` claims the UTC day in
 * `scheduled_work_leases`; this pins that the claim holds when two processes
 * race, and that a check with no memory of the day (a restart) sends nothing.
 *
 * Only the email is stubbed. The request count and the claim are real.
 *
 * The dates are synthetic, in 1980. The reminder's cleanup deletes only its own
 * expired claims, so it reaches no other file's rows, whatever their dates; the
 * last case pins that (scheduledWorkLease.db.test.ts explains the history).
 */
import crypto from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scheduledWorkLeases } from "../../../drizzle/schema";
import { shopifyPrivacyRequests } from "../../../drizzle/shopify_schema";
import { createAppPool } from "../../dbSession";
import { classifyDatabaseTarget } from "../../dbTarget";
import { checkShopifyPrivacyDeadlinesOncePerDay, shopifyPrivacyReminderKey } from "./privacyDeadlines";

const url = process.env.DATABASE_URL;
const localDatabase = Boolean(url) && classifyDatabaseTarget(url).local;

const ROUNDS = 5;
const day = (n: number, hour = 10) => new Date(Date.UTC(1980, 5, n, hour));
/** Days this file claims: the rounds, the failed-send case, then the cleanup case. */
const DAYS = [...Array.from({ length: ROUNDS }, (_, i) => day(i + 1)), day(20), day(25)];
/** For the cleanup case: one of this reminder's own claims, and another kind's lease. */
const OWN_EXPIRED = shopifyPrivacyReminderKey(new Date(Date.UTC(1979, 11, 30)));
const OTHER_KIND = `test:another-kind:${crypto.randomUUID()}`;

/** An email that takes a moment to send, so two senders overlap. */
function slowEmail(sent: boolean) {
  return vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return sent;
  });
}

describe.runIf(localDatabase)("when two processes check the Shopify privacy deadlines at once in MySQL", () => {
  let pool: Pool;
  let db: MySql2Database;
  let requestId: number | undefined;
  const keys = [...DAYS.map((date) => shopifyPrivacyReminderKey(date)), OWN_EXPIRED, OTHER_KIND];

  const holderOf = async (date: Date) => {
    const [row] = await db
      .select({ leaseId: scheduledWorkLeases.leaseId })
      .from(scheduledWorkLeases)
      .where(eq(scheduledWorkLeases.workKey, shopifyPrivacyReminderKey(date)));
    return row?.leaseId ?? null;
  };

  beforeAll(async () => {
    // The check logs what it finds; the assertions here are on the emails.
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // Built as production builds its pools: every session in UTC (CLAUDE.md §12).
    pool = createAppPool(url!).promise();
    db = drizzle(pool);
    // A claim left by an interrupted earlier run would refuse this run's first.
    await db.delete(scheduledWorkLeases).where(inArray(scheduledWorkLeases.workKey, keys));
    // At least one request needing a person, so there is something to email
    // about. Other files add and remove requests too; that changes the count,
    // not whether the email is due. This one's group (customers/redact,
    // failed_terminal) is one privacyDeadlines.db.test.ts does not measure, so
    // its deltas stay exact while this row exists.
    const [result] = await db.insert(shopifyPrivacyRequests).values({
      organizationId: 900_000_003,
      storeId: 900_000_003,
      topic: "customers/redact",
      requestHash: crypto.randomBytes(32).toString("hex"),
      status: "failed_terminal",
    });
    requestId = Number((result as { insertId: number }).insertId);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (!pool) return;
    if (requestId) await db.delete(shopifyPrivacyRequests).where(eq(shopifyPrivacyRequests.id, requestId));
    await db.delete(scheduledWorkLeases).where(inArray(scheduledWorkLeases.workKey, keys));
    await pool.end();
  });

  it("should email the owner once a day, however many processes check", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const now = day(round + 1);
      const notify = slowEmail(true);
      const results = await Promise.all([
        checkShopifyPrivacyDeadlinesOncePerDay({ db: db as never, now: () => now, notify }),
        checkShopifyPrivacyDeadlinesOncePerDay({ db: db as never, now: () => now, notify }),
      ]);
      expect(notify, `round ${round}`).toHaveBeenCalledTimes(1);
      expect(results.filter((r) => r.claimed), `round ${round}`).toHaveLength(1);

      // A check later the same day sends nothing either, though it remembers
      // nothing of the first: exactly what a process sees after a restart.
      const later = slowEmail(true);
      const third = await checkShopifyPrivacyDeadlinesOncePerDay({
        db: db as never,
        now: () => day(round + 1, 18),
        notify: later,
      });
      expect(later).not.toHaveBeenCalled();
      expect(third.claimed).toBe(false);
      expect(third.requests).toBeGreaterThan(0);
    }
  });

  it("should give the day back when the email fails, so a later check that day sends it", async () => {
    const failed = slowEmail(false);
    const first = await checkShopifyPrivacyDeadlinesOncePerDay({ db: db as never, now: () => day(20), notify: failed });
    expect(first).toMatchObject({ claimed: true, notified: false });
    expect(await holderOf(day(20))).toBeNull();

    // Another process's hourly check, ten minutes later: inside the 30 minutes
    // the claim would have held had it not been given back.
    const retry = slowEmail(true);
    const second = await checkShopifyPrivacyDeadlinesOncePerDay({
      db: db as never,
      now: () => new Date(day(20).getTime() + 10 * 60_000),
      notify: retry,
    });
    expect(second).toMatchObject({ claimed: true, notified: true });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(await holderOf(day(20))).not.toBeNull();
  });

  it("should delete its own expired claims and leave another kind's alone", async () => {
    // Both expired long before this check's cutoff, a day before its now.
    const expired = new Date(Date.UTC(1980, 0, 1));
    await db.insert(scheduledWorkLeases).values([
      { workKey: OWN_EXPIRED, leaseId: "own", expiresAt: expired },
      { workKey: OTHER_KIND, leaseId: "other", expiresAt: expired },
    ]);

    const result = await checkShopifyPrivacyDeadlinesOncePerDay({
      db: db as never,
      now: () => day(25),
      notify: slowEmail(true),
    });
    expect(result).toMatchObject({ claimed: true, notified: true });

    const left = await db
      .select({ workKey: scheduledWorkLeases.workKey })
      .from(scheduledWorkLeases)
      .where(inArray(scheduledWorkLeases.workKey, [OWN_EXPIRED, OTHER_KIND]));
    expect(left.map((row) => row.workKey)).toEqual([OTHER_KIND]);
  });
});
