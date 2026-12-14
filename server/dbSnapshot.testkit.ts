import type { MySql2Database } from "drizzle-orm/mysql2";

/**
 * TEST ONLY: for a database test that counts across a whole table.
 *
 * Test files run at the same time against one database, and some write the
 * rows another counts. Counting before and after a test's own inserts is exact
 * only if nobody else's write lands in between. This runs `work` in one
 * transaction that reads a single snapshot, taken as it starts, and then rolls
 * it back:
 *
 * - every plain read in `work` sees the snapshot plus `work`'s own writes, so
 *   another file's insert or delete can neither join nor leave a count;
 * - nothing `work` writes outlives it, so the test has nothing to clean up.
 *
 * Only plain reads are isolated. A locking read (FOR UPDATE, FOR SHARE) reads
 * the latest committed rows instead, so a count taken that way is not.
 */
export async function inRolledBackSnapshot<T>(db: MySql2Database, work: (tx: MySql2Database) => Promise<T>): Promise<T> {
  const rolledBack = new Error("rolled back on purpose");
  let finished: { value: T } | null = null;
  try {
    await db.transaction(
      async (tx) => {
        // A transaction offers everything `work` uses from a database handle.
        finished = { value: await work(tx as unknown as MySql2Database) };
        throw rolledBack;
      },
      { isolationLevel: "repeatable read", withConsistentSnapshot: true },
    );
  } catch (error) {
    if (error !== rolledBack) throw error;
  }
  if (finished === null) throw new Error("The snapshot's work did not finish.");
  return (finished as { value: T }).value;
}
