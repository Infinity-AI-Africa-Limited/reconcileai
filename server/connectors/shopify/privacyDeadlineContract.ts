/**
 * When a Shopify privacy request is due.
 *
 * Shopify's rule: complete each request within 30 days of receiving it. For a
 * whole-store deletion (`shop/redact`, which Shopify sends 48 hours after the
 * uninstall) we also count 30 days from the uninstall. That is our own stricter
 * choice, not a Shopify requirement. The uninstall comes before the request, so
 * it is always the earlier of the two deadlines, and it is the one returned.
 *
 * The daily owner email (privacyDeadlines.ts) applies the same rule in SQL.
 */
import { z } from "zod";

const instant = z.iso.datetime({ precision: 3 });
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60_000;
export const shopifyPrivacyDeadlineInputSchema = z.object({
  topic: z.enum(["customers/data_request", "customers/redact", "shop/redact"]),
  receivedAt: instant,
  /**
   * Shopify's uninstall time for this installation (uninstallTime.ts), never
   * the later shop/redact delivery. Null when it is not known.
   */
  uninstalledAt: instant.nullable(),
}).strict();
export type ShopifyPrivacyDeadlineInput = z.infer<typeof shopifyPrivacyDeadlineInputSchema>;

/** No 48-hour delivery delay, retry, or lawful hold extends either deadline. */
export function assessShopifyPrivacyDeadline(raw: ShopifyPrivacyDeadlineInput, asOf: string): {
  status: "within_deadline" | "overdue" | "unknown_uninstall" | "invalid_time";
  dueAt: string | null;
} {
  const parsed = shopifyPrivacyDeadlineInputSchema.safeParse(raw);
  if (!parsed.success || !instant.safeParse(asOf).success) return { status: "invalid_time", dueAt: null };
  const input = parsed.data;
  const now = Date.parse(asOf);
  if (Date.parse(input.receivedAt) > now) return { status: "invalid_time", dueAt: null };
  if (input.topic === "shop/redact" && input.uninstalledAt === null) {
    // Receipt + 30 days would meet Shopify's rule but may be later than ours,
    // so it is not reported as on time.
    return { status: "unknown_uninstall", dueAt: null };
  }
  const origin = input.topic === "shop/redact" ? input.uninstalledAt! : input.receivedAt;
  if (Date.parse(origin) > Date.parse(input.receivedAt)) return { status: "invalid_time", dueAt: null };
  const due = Date.parse(origin) + THIRTY_DAYS_MS;
  return { status: now > due ? "overdue" : "within_deadline", dueAt: new Date(due).toISOString() };
}
