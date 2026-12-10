import { z } from "zod";

const instant = z.iso.datetime({ precision: 3 });
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60_000;
export const shopifyPrivacyDeadlineInputSchema = z.object({
  topic: z.enum(["customers/data_request", "customers/redact", "shop/redact"]),
  receivedAt: instant,
  /** Verified original uninstall time, never the later shop/redact delivery. */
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
    // Legacy unknown uninstall is not proof that receipt + 30 days is timely.
    return { status: "unknown_uninstall", dueAt: null };
  }
  const origin = input.topic === "shop/redact" ? input.uninstalledAt! : input.receivedAt;
  if (Date.parse(origin) > Date.parse(input.receivedAt)) return { status: "invalid_time", dueAt: null };
  const due = Date.parse(origin) + THIRTY_DAYS_MS;
  return { status: now > due ? "overdue" : "within_deadline", dueAt: new Date(due).toISOString() };
}
