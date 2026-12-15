/**
 * The daily SHOPLINE GDPR reminder, asked for twice at the same moment, against
 * a REAL MySQL: CI's database only, gated like the other *.db.test.ts files
 * because the local .env names production and this test writes rows.
 *
 * Since December 2026 the server runs the daily batch on its own schedule, and
 * the scheduler workflow still calls it too. Each batch asks for the reminder,
 * so without a claim shared across processes the owner would get one email per
 * batch. `checkShoplineGdprDeadlinesOncePerDay` claims the UTC day in
 * `scheduled_work_leases`; this pins that the claim holds when two batches race.
 *
 * Only the email is stubbed. The open-request count and the claim are real.
 *
 * The dates are synthetic, in 1975. The reminder's cleanup deletes only its own
 * expired claims, so it reaches no other file's rows, whatever their dates; the
 * last case pins that (scheduledWorkLease.db.test.ts explains the history).
 */
import crypto from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { slConnectorGdprRequests } from "../../../drizzle/connector_schema";
import { scheduledWorkLeases } from "../../../drizzle/schema";
import { createAppPool } from "../../dbSession";
import { classifyDatabaseTarget } from "../../dbTarget";
import { checkShoplineGdprDeadlinesOncePerDay, shoplineGdprReminderKey } from "./gdprDeadlines";

const url = process.env.DATABASE_URL;
const localDatabase = Boolean(url) && classifyDatabaseTarget(url).local;

const ROUNDS = 5;
const day = (n: number, hour = 10) => new Date(Date.UTC(1975, 5, n, hour));
/** Days this file claims: the rounds, the failed-send case, then the cleanup case. */
const DAYS = [...Array.from({ length: ROUNDS }, (_, i) => day(i + 1)), day(20), day(25)];
/** For the cleanup case: one of this reminder's own claims, and another kind's lease. */
const OWN_EXPIRED = shoplineGdprReminderKey(new Date(Date.UTC(1974, 11, 30)));
const OTHER_KIND = `test:another-kind:${crypto.randomUUID()}`;

/** An email that takes a moment to send, so two senders overlap. */
function slowEmail(sent: boolean) {
  return vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
    return sent;
  });
}

describe.runIf(localDatabase)("when two daily batches ask for the GDPR reminder at once in MySQL", () => {
  let pool: Pool;
  let db: MySql2Database;
  let requestId: number | undefined;
  const keys = [...DAYS.map((date) => shoplineGdprReminderKey(date)), OWN_EXPIRED, OTHER_KIND];

  const holderOf = async (date: Date) => {
    const [row] = await db
      .select({ leaseId: scheduledWorkLeases.leaseId })
      .from(scheduledWorkLeases)
      .where(eq(scheduledWorkLeases.workKey, shoplineGdprReminderKey(date)));
    return row?.leaseId ?? null;
  };

  beforeAll(async () => {
    // The reminder logs what it finds; the assertions here are on the emails.
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // Built as production builds its pools: every session in UTC (CLAUDE.md §12).
    pool = createAppPool(url!).promise();
    db = drizzle(pool);
    // A claim left by an interrupted earlier run would refuse this run's first.
    await db.delete(scheduledWorkLeases).where(inArray(scheduledWorkLeases.workKey, keys));
    // At least one open request, so there is something to remind about. Other
    // files add and remove open requests too; that changes the count, not
    // whether the reminder is due.
    const [result] = await db.insert(slConnectorGdprRequests).values({
      organizationId: 900_000_001,
      slStoreId: 900_000_001,
      topic: "shop/redact",
      recordsAffected: 0,
      status: "received",
    });
    requestId = Number((result as { insertId: number }).insertId);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (!pool) return;
    if (requestId) await db.delete(slConnectorGdprRequests).where(eq(slConnectorGdprRequests.id, requestId));
    await db.delete(scheduledWorkLeases).where(inArray(scheduledWorkLeases.workKey, keys));
    await pool.end();
  });

  it("should email the owner once a day, however many batches ask", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const now = day(round + 1);
      const notify = slowEmail(true);
      const results = await Promise.all([
        checkShoplineGdprDeadlinesOncePerDay({ db: db as never, now: () => now, notify }),
        checkShoplineGdprDeadlinesOncePerDay({ db: db as never, now: () => now, notify }),
      ]);
      expect(notify, `round ${round}`).toHaveBeenCalledTimes(1);
      expect(results.filter((r) => r.claimed), `round ${round}`).toHaveLength(1);

      // A third batch later the same day sends nothing either.
      const later = slowEmail(true);
      const third = await checkShoplineGdprDeadlinesOncePerDay({
        db: db as never,
        now: () => day(round + 1, 18),
        notify: later,
      });
      expect(later).not.toHaveBeenCalled();
      expect(third.claimed).toBe(false);
    }
  });

  it("should give the day back when the email fails, so a later batch that day sends it", async () => {
    const failed = slowEmail(false);
    const first = await checkShoplineGdprDeadlinesOncePerDay({ db: db as never, now: () => day(20), notify: failed });
    expect(first).toMatchObject({ claimed: true, notified: false });
    expect(await holderOf(day(20))).toBeNull();

    const retry = slowEmail(true);
    const second = await checkShoplineGdprDeadlinesOncePerDay({
      db: db as never,
      now: () => day(20, 14),
      notify: retry,
    });
    expect(second).toMatchObject({ claimed: true, notified: true });
    expect(retry).toHaveBeenCalledTimes(1);
    expect(await holderOf(day(20))).not.toBeNull();
  });

  it("should delete its own expired claims and leave another kind's alone", async () => {
    // Both expired long before this check's cutoff, a day before its now.
    const expired = new Date(Date.UTC(1975, 0, 1));
    await db.insert(scheduledWorkLeases).values([
      { workKey: OWN_EXPIRED, leaseId: "own", expiresAt: expired },
      { workKey: OTHER_KIND, leaseId: "other", expiresAt: expired },
    ]);

    const result = await checkShoplineGdprDeadlinesOncePerDay({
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
