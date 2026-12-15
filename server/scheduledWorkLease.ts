/**
 * Leases on scheduled work, held in the shared database (`scheduled_work_leases`).
 *
 * A lease says "this process is doing this piece of work now". Every process
 * and instance that shares the database sees it, so a second claimant is
 * refused while it is held. Each lease expires, so a process that dies holding
 * one blocks nothing for longer than its time to live.
 *
 * Used where a second run at the same time would do something twice that
 * cannot be undone: register one SHOPLINE webhook topic twice, or email the
 * owner the same reminder twice (see the table's comment in drizzle/schema.ts).
 *
 * The rules, each enforced by one conditional statement, so they hold across
 * processes without any lock held between statements:
 * - **Take** (`acquireWorkLease`): insert the row; if it exists, take it over
 *   only if it has expired. Of two claimants racing for one expired lease,
 *   exactly one matches `expiresAt < now`, because the winner's new expiry is
 *   in the future.
 * - **Renew** (`renewWorkLease`): extend it only while the row still carries
 *   this holder's lease id. A lease that expired and was taken over has another
 *   id, so its old holder learns it lost the work. One that expired without
 *   being taken over is still this holder's alone, and renewing keeps it so.
 * - **Release** (`releaseWorkLease`): delete it only by this holder's id, so a
 *   holder that lost its lease cannot release the new holder's.
 *
 * The same pattern as the Shopify install lease (connectors/shopify/installLease.ts).
 * No row is held locked across the work itself: the work here waits on other
 * services, and a transaction open for that long would hold a connection and
 * block every other reader of the row.
 */
import crypto from "node:crypto";
import { and, eq, like, lt } from "drizzle-orm";
import { scheduledWorkLeases } from "../drizzle/schema";
import type { DbExecutor } from "./db";
import { isDuplicateKeyError } from "./dbErrors";

/** A lease one process holds on one piece of work. */
export interface WorkLease {
  workKey: string;
  leaseId: string;
}

/** Rows matched by an UPDATE or DELETE (mysql2 reports matched rows, not changed ones). */
function matchedRows(result: unknown): number {
  const header = Array.isArray(result) ? result[0] : result;
  return Number((header as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
}

/**
 * Take the lease on `workKey` for `ttlMs`. Returns it, or null while another
 * process holds a live one.
 */
export async function acquireWorkLease(
  db: DbExecutor,
  workKey: string,
  ttlMs: number,
  now: Date = new Date(),
): Promise<WorkLease | null> {
  const leaseId = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + ttlMs);
  try {
    await db.insert(scheduledWorkLeases).values({ workKey, leaseId, expiresAt });
    return { workKey, leaseId };
  } catch (error) {
    if (!isDuplicateKeyError(error)) throw error;
  }
  const taken = matchedRows(
    await db
      .update(scheduledWorkLeases)
      .set({ leaseId, expiresAt })
      .where(and(eq(scheduledWorkLeases.workKey, workKey), lt(scheduledWorkLeases.expiresAt, now))),
  );
  return taken === 1 ? { workKey, leaseId } : null;
}

/**
 * Extend a lease this process still holds to `ttlMs` from now. False means it
 * expired and another process took it over: stop the work.
 */
export async function renewWorkLease(
  db: DbExecutor,
  lease: WorkLease,
  ttlMs: number,
  now: Date = new Date(),
): Promise<boolean> {
  const renewed = matchedRows(
    await db
      .update(scheduledWorkLeases)
      .set({ expiresAt: new Date(now.getTime() + ttlMs) })
      .where(and(eq(scheduledWorkLeases.workKey, lease.workKey), eq(scheduledWorkLeases.leaseId, lease.leaseId))),
  );
  return renewed === 1;
}

/** Release a lease this process holds. One since taken over by another process is left alone. */
export async function releaseWorkLease(db: DbExecutor, lease: WorkLease): Promise<void> {
  await db
    .delete(scheduledWorkLeases)
    .where(and(eq(scheduledWorkLeases.workKey, lease.workKey), eq(scheduledWorkLeases.leaseId, lease.leaseId)));
}

/**
 * Delete one kind of work's leases that expired before `before`: those whose
 * work key starts with `keyPrefix`, taken literally (`%` and `_` in it are not
 * wildcards). An expired lease is held by no one, so this only keeps the table
 * small. Answers how many it deleted.
 *
 * Each kind cleans up its own, and only a kind that takes a new key every day
 * needs to: one daily reminder's key a day would otherwise stay for ever. A
 * kind with one key per thing, such as a store's webhook lease, needs none,
 * because taking a lease reuses that key's expired row.
 *
 * There is no form that deletes every kind, and an empty prefix is refused.
 * Until December 2026 SHOPLINE's daily reminder deleted every kind's expired
 * leases. Its test, on synthetic dates, then deleted the live claims of any
 * other test sharing the table with earlier dates
 * (scheduledWorkLease.db.test.ts).
 */
export async function deleteExpiredWorkLeases(db: DbExecutor, before: Date, keyPrefix: string): Promise<number> {
  if (keyPrefix === "") {
    throw new Error("deleteExpiredWorkLeases needs a key prefix: an empty one would delete every kind of lease");
  }
  const ofThisKind = like(scheduledWorkLeases.workKey, `${keyPrefix.replace(/[%_\\]/g, "\\$&")}%`);
  return matchedRows(
    await db.delete(scheduledWorkLeases).where(and(lt(scheduledWorkLeases.expiresAt, before), ofThisKind)),
  );
}
