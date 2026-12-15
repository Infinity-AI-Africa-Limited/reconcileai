/**
 * Leases on scheduled work (scheduledWorkLease.ts) against a REAL MySQL: CI's
 * database only, gated like the other *.db.test.ts files because the local .env
 * names production and this test writes rows.
 *
 * Each rule is one conditional statement, so only a real engine shows it holds
 * when claimants race: of many processes asking for one lease at the same
 * moment, exactly one gets it, whether the lease is new or has expired.
 *
 * Other test files share this table and run beside this one. This file's keys
 * start with a per-run prefix. Every cleanup, here and in the code the other
 * files test, deletes only the keys under one prefix: deleteExpiredWorkLeases
 * has no other form. So no file's cleanup reaches another file's rows, however
 * their synthetic dates compare.
 *
 * Until December 2026 one cleanup deleted every kind: SHOPLINE's daily
 * reminder's, which in its test (gdprReminderOncePerDay.db.test.ts, June 1975)
 * reached every lease that expired before mid-June 1975. Every other file
 * sharing the table had to date its rows later. A second cleanup of that kind
 * could have had no safe dates at all: whichever of the two ran in the later
 * era deleted the other's live claims mid-test, and both reminder tests assert
 * that a live claim refuses a second email.
 */
import crypto from "node:crypto";
import { eq, inArray, like } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { scheduledWorkLeases } from "../drizzle/schema";
import type { DbExecutor } from "./db";
import { createAppPool } from "./dbSession";
import { classifyDatabaseTarget } from "./dbTarget";
import { acquireWorkLease, deleteExpiredWorkLeases, releaseWorkLease, renewWorkLease } from "./scheduledWorkLease";

const url = process.env.DATABASE_URL;
const localDatabase = Boolean(url) && classifyDatabaseTarget(url).local;

const ROUNDS = 5;
/** Claimants per round: more than one, fewer than the pool's 10 connections. */
const CLAIMANTS = 6;
const MINUTE = 60_000;

describe.runIf(localDatabase)("when scheduled work leases are taken in MySQL", () => {
  let pool: Pool;
  let db: DbExecutor;
  const run = crypto.randomUUID().slice(0, 8);
  const prefix = `test:work-lease:${run}:`;
  const key = (name: string) => `${prefix}${name}`;

  async function holderOf(workKey: string): Promise<string | null> {
    const [row] = await (db as unknown as MySql2Database)
      .select({ leaseId: scheduledWorkLeases.leaseId })
      .from(scheduledWorkLeases)
      .where(eq(scheduledWorkLeases.workKey, workKey));
    return row?.leaseId ?? null;
  }

  beforeAll(async () => {
    // Built as production builds its pools: every session in UTC (CLAUDE.md §12).
    pool = createAppPool(url!).promise();
    db = drizzle(pool) as unknown as DbExecutor;
  });

  afterAll(async () => {
    if (!pool) return;
    await (db as unknown as MySql2Database)
      .delete(scheduledWorkLeases)
      .where(like(scheduledWorkLeases.workKey, `${prefix}%`));
    await pool.end();
  });

  describe("when the lease is new", () => {
    it("should give it to exactly one of many claimants asking at once", async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const workKey = key(`fresh-${round}`);
        const claims = await Promise.all(
          Array.from({ length: CLAIMANTS }, () => acquireWorkLease(db, workKey, 10 * MINUTE)),
        );
        const winners = claims.filter((claim) => claim !== null);
        expect(winners, `round ${round}`).toHaveLength(1);
        expect(await holderOf(workKey)).toBe(winners[0]!.leaseId);
      }
    });

    it("should refuse a claimant while the lease is held", async () => {
      const workKey = key("held");
      expect(await acquireWorkLease(db, workKey, 10 * MINUTE)).not.toBeNull();
      expect(await acquireWorkLease(db, workKey, 10 * MINUTE)).toBeNull();
    });
  });

  describe("when the lease has expired", () => {
    it("should hand it to exactly one of many claimants asking at once", async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const workKey = key(`expired-${round}`);
        // A holder that died: its lease ran out a minute ago.
        await (db as unknown as MySql2Database)
          .insert(scheduledWorkLeases)
          .values({ workKey, leaseId: "dead-holder", expiresAt: new Date(Date.now() - MINUTE) });
        const claims = await Promise.all(
          Array.from({ length: CLAIMANTS }, () => acquireWorkLease(db, workKey, 10 * MINUTE)),
        );
        const winners = claims.filter((claim) => claim !== null);
        expect(winners, `round ${round}`).toHaveLength(1);
        expect(await holderOf(workKey)).toBe(winners[0]!.leaseId);
      }
    });
  });

  describe("when a holder's lease was taken over", () => {
    it("should tell the old holder it lost the lease, and let only the new one renew or release it", async () => {
      const workKey = key("fenced");
      // Taken a while ago, for less time than has since passed: expired now.
      const old = await acquireWorkLease(db, workKey, MINUTE, new Date(Date.now() - 2 * MINUTE));
      const current = await acquireWorkLease(db, workKey, 10 * MINUTE);
      expect(old).not.toBeNull();
      expect(current).not.toBeNull();

      expect(await renewWorkLease(db, old!, 10 * MINUTE)).toBe(false);
      await releaseWorkLease(db, old!);
      expect(await holderOf(workKey)).toBe(current!.leaseId);

      expect(await renewWorkLease(db, current!, 10 * MINUTE)).toBe(true);
      await releaseWorkLease(db, current!);
      expect(await holderOf(workKey)).toBeNull();
    });
  });

  describe("when a holder's lease expired but nobody took it over", () => {
    it("should let the holder renew it, because it is still the holder's alone", async () => {
      const workKey = key("lapsed");
      const lease = await acquireWorkLease(db, workKey, MINUTE, new Date(Date.now() - 2 * MINUTE));
      expect(await renewWorkLease(db, lease!, 10 * MINUTE)).toBe(true);
      expect(await acquireWorkLease(db, workKey, 10 * MINUTE)).toBeNull();
    });
  });

  describe("when expired leases are cleaned up", () => {
    it("should delete this kind's leases that expired before the cutoff and keep the rest", async () => {
      // Every other row under this file's prefix expires around the real now,
      // and no other file's cleanup can reach these, so the count is exact.
      const old = key("expired-1970");
      const live = key("expires-2037");
      await (db as unknown as MySql2Database).insert(scheduledWorkLeases).values([
        { workKey: old, leaseId: "old", expiresAt: new Date("1970-06-01T00:00:00Z") },
        { workKey: live, leaseId: "live", expiresAt: new Date("2037-06-01T00:00:00Z") },
      ]);

      expect(await deleteExpiredWorkLeases(db, new Date("1971-01-01T00:00:00Z"), prefix)).toBe(1);

      const left = await (db as unknown as MySql2Database)
        .select({ workKey: scheduledWorkLeases.workKey })
        .from(scheduledWorkLeases)
        .where(inArray(scheduledWorkLeases.workKey, [old, live]));
      expect(left.map((row) => row.workKey)).toEqual([live]);
    });

    it("should delete under a key prefix only, taking `%` and `_` in it literally", async () => {
      // No other cleanup can reach these rows (see the header), and this file's
      // first one is over before 2001, so the count is exact.
      const expired = new Date("2001-06-01T00:00:00Z");
      const scoped = key("scoped_%:");
      const rows = {
        inside: `${scoped}expired`,
        insideLive: `${scoped}live`,
        outside: key("other:expired"),
        // Each matches the prefix only if `_` or `%` in it acts as a wildcard.
        underscoreMatchesAnything: key("scopedX%:expired"),
        percentMatchesAnything: key("scoped_XYZ:expired"),
      };
      await (db as unknown as MySql2Database).insert(scheduledWorkLeases).values([
        { workKey: rows.inside, leaseId: "inside", expiresAt: expired },
        { workKey: rows.insideLive, leaseId: "inside-live", expiresAt: new Date("2037-06-01T00:00:00Z") },
        { workKey: rows.outside, leaseId: "outside", expiresAt: expired },
        { workKey: rows.underscoreMatchesAnything, leaseId: "underscore", expiresAt: expired },
        { workKey: rows.percentMatchesAnything, leaseId: "percent", expiresAt: expired },
      ]);

      const deleted = await deleteExpiredWorkLeases(db, new Date("2002-01-01T00:00:00Z"), scoped);

      expect(deleted).toBe(1);
      const left = await (db as unknown as MySql2Database)
        .select({ workKey: scheduledWorkLeases.workKey })
        .from(scheduledWorkLeases)
        .where(inArray(scheduledWorkLeases.workKey, Object.values(rows)));
      expect(left.map((row) => row.workKey).sort()).toEqual(
        [rows.insideLive, rows.outside, rows.underscoreMatchesAnything, rows.percentMatchesAnything].sort(),
      );
    });

    it("should refuse an empty prefix, which would delete every kind's", async () => {
      // The cutoff is the epoch, which no TIMESTAMP precedes: were the empty
      // prefix let through, the statement would still delete nothing of the
      // other files running beside this one.
      await expect(deleteExpiredWorkLeases(db, new Date(0), "")).rejects.toThrow(/needs a key prefix/);
    });
  });
});
