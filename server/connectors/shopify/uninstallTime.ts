/**
 * When a Shopify store was uninstalled, as recorded on its connector row.
 *
 * The `shop/redact` deadline is counted from this time as well as from the
 * request's receipt (privacyDeadlineContract.ts), so it must be Shopify's time
 * and must not move once recorded. Its own module so that a test on a real
 * database can run the exact expression the webhook handler writes.
 */
import { sql, type SQL } from "drizzle-orm";
import { shopifyConnectorStores } from "../../../drizzle/shopify_schema";

/**
 * When Shopify says it triggered a delivery (`X-Shopify-Triggered-At`), or null
 * when the header is missing or unreadable. A time ahead of `now` is taken as
 * `now`: Shopify's clock and ours can differ by a few seconds, and a time we
 * have not reached yet would put a deadline counted from it in the future.
 */
export function shopifyTriggeredAt(triggeredAtHeader: string | undefined, now: Date): Date | null {
  if (!triggeredAtHeader) return null;
  const triggeredAt = new Date(triggeredAtHeader);
  if (Number.isNaN(triggeredAt.getTime())) return null;
  return triggeredAt > now ? now : triggeredAt;
}

/**
 * The value to write to `uninstalledAt` for an `app/uninstalled` delivery.
 *
 * - **Shopify's trigger time, not ours.** Our processing time is later, and
 *   would put the deadline later too.
 * - **Kept once per installation.** A time already recorded stays, so a retry
 *   or a later delivery cannot move it. A reinstall clears it (onboarding.ts).
 * - **Unknown (NULL) when Shopify's time is.** Never a guess.
 *
 * The time is encoded by the column, so it is written in UTC.
 */
export function recordedUninstallTime(triggeredAt: Date | null): SQL {
  const column = shopifyConnectorStores.uninstalledAt;
  return sql`COALESCE(${column}, ${triggeredAt === null ? sql`NULL` : sql.param(triggeredAt, column)})`;
}
