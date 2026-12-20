/**
 * The crash rehearsal's Redis fixture check. Synthetic-only; never an
 * application entry point.
 *
 * A loopback URL proves nothing about which Redis answers: a forwarded port
 * (ssh -L, socat, a platform's "connect" command) on 127.0.0.1:16379 reaches a
 * shared or production Redis just as well. The rehearsal obliterates its queue
 * and runs real workers on it, so what makes a Redis safe is that nothing else
 * lives there. Every key, in every database, must belong to the rehearsal's own
 * queue. Production's Redis fails this today: the application creates every
 * queue, this one included, on its one REDIS_URL, and BullMQ keeps each
 * queue's meta key until the queue is obliterated. A Redis holding only this
 * queue's keys passes, so the check relies on no real deployment giving this
 * queue a Redis of its own.
 *
 * The check only reads (INFO, SCAN). Callers run it before their first write,
 * which includes constructing a BullMQ Queue without `skipMetasUpdate`.
 */
export const REHEARSAL_QUEUE = "deterministic-investigations-v1";
const OWN_KEY_PREFIX = `bull:${REHEARSAL_QUEUE}:`;
/** Far above what one rehearsal writes; a Redis holding more is not a throwaway. */
export const REHEARSAL_KEY_BUDGET = 10_000;

/** The two reads it needs, as BullMQ's own client (`Queue.client`) offers them. */
export interface RedisKeyspaceReader {
  info(): Promise<string>;
  scan(cursor: string, options: { COUNT: number }): Promise<[string, string[]]>;
}

/** The databases INFO's Keyspace section lists; null when it has no such section. */
function databasesHoldingKeys(info: string): string[] | null {
  const lines = info.split(/\r?\n/);
  const start = lines.indexOf("# Keyspace");
  if (start < 0) return null;
  const databases: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("#")) break;
    const match = /^db(\d+):/.exec(line);
    if (match) databases.push(match[1]);
  }
  return databases;
}

export async function assertRedisHoldsOnlyRehearsal(redis: RedisKeyspaceReader): Promise<void> {
  // Plain INFO includes the Keyspace section. Without it nothing is proven.
  const databases = databasesHoldingKeys(await redis.info());
  if (!databases || databases.some(database => database !== "0")) throw new Error("REDIS_NOT_DEDICATED");
  let cursor = "0";
  let seen = 0;
  do {
    const [next, keys] = await redis.scan(cursor, { COUNT: 500 });
    seen += keys.length;
    if (seen > REHEARSAL_KEY_BUDGET || keys.some(key => !key.startsWith(OWN_KEY_PREFIX))) throw new Error("REDIS_NOT_DEDICATED");
    cursor = next;
  } while (cursor !== "0");
}
