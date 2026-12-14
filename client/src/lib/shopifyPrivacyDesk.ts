/**
 * The staff desk for Shopify privacy requests that need a person
 * (SHOPIFY_PRIVACY_STAFF_PAGE_PATH). What a request shows, and what staff may
 * do with it, is decided here and by the shared resolution rules; the hook
 * composes these and the page only renders the result.
 */
import {
  SHOPIFY_PRIVACY_CLOSE_OUTCOMES,
  SHOPIFY_PRIVACY_CLOSE_REFERENCE,
  SHOPIFY_PRIVACY_CLOSE_REFERENCE_RULE,
  SHOPIFY_PRIVACY_DUE_SOON_DAYS,
  SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE,
  SHOPIFY_PRIVACY_PARKED_JOB_STATUSES,
  SHOPIFY_PRIVACY_REFUSALS,
  shopifyPrivacyCloseConsequence,
  shopifyPrivacyUrgency,
  type ShopifyPrivacyCloseOutcome,
  type ShopifyPrivacyExportState,
  type ShopifyPrivacyGuidance,
  type ShopifyPrivacyTopic,
  type ShopifyPrivacyUrgency,
  type ShopifyPrivacyVerdict,
} from "@shared/shopifyPrivacyResolution";

/** A request as `shopifyPrivacyOperations.list` returns it. */
export interface PrivacyDeskRow {
  requestId: number;
  topic: ShopifyPrivacyTopic;
  requestStatus: string;
  jobStatus: string | null;
  attempts: number | null;
  reason: string | null;
  receivedAt: Date | string;
  dueAt: Date | string;
  daysLeft: number;
  overdue: boolean;
  organizationName: string | null;
  shopDomain: string | null;
  exportState: ShopifyPrivacyExportState | null;
  canRetry: ShopifyPrivacyVerdict;
  canClose: ShopifyPrivacyVerdict;
  guidance: ShopifyPrivacyGuidance;
}

/** How a request stands, in the words of its badge. */
export type PrivacyDeskState = "needs_a_person" | "not_moving" | "sent_back" | "waiting_for_merchant" | "legal_hold";
export type PrivacyDeskUrgency = ShopifyPrivacyUrgency;

/** Every request that needs attention, on any page, as the server counts them. */
export interface PrivacyDeskTotals {
  total: number;
  overdue: number;
  dueSoon: number;
}

export interface PrivacyDeskView {
  requestId: number;
  topicLabel: string;
  merchant: string;
  /** The shop's domain, when the merchant is named by its organisation; otherwise it is the merchant. */
  shopDomain: string | null;
  receivedAt: Date;
  deadline: { label: string; urgency: PrivacyDeskUrgency };
  state: PrivacyDeskState;
  stateLabel: string;
  /** How often the worker has tried since it was last reset; null when it has not. */
  attemptsLabel: string | null;
  /** The bounded code behind the guidance, for an engineer. */
  reason: string | null;
  guidance: ShopifyPrivacyGuidance;
  /** Data requests only. */
  exportLabel: string | null;
  retry: ShopifyPrivacyVerdict;
  close: ShopifyPrivacyVerdict;
  /** Why a retry is refused, in staff's words; null when it is allowed. */
  retryRefusal: string | null;
  /** Why closing is refused; null when it is allowed. */
  closeRefusal: string | null;
  /** What closing does and does not do, shown before staff confirm; null where closing is not possible. */
  closeConsequence: string | null;
}

const TOPIC_LABELS: Record<ShopifyPrivacyTopic, string> = {
  "customers/data_request": "Customer data request",
  "customers/redact": "Customer erasure",
  "shop/redact": "Shop erasure",
};

const STATE_LABELS: Record<PrivacyDeskState, string> = {
  needs_a_person: "Needs a person",
  not_moving: "Not moving",
  sent_back: "Sent back by staff",
  waiting_for_merchant: "Waiting for the merchant",
  legal_hold: "Legal hold",
};

const EXPORT_LABELS: Record<ShopifyPrivacyExportState, string> = {
  none: "No export has been made",
  being_written: "Export being written",
  on_offer: "Export ready, waiting for the merchant to download it",
  being_deleted: "Old export being deleted",
  deleted: "Old export deleted",
  delivered: "Export downloaded by the merchant",
};

/** Statuses a worker moves on from by itself. */
const MOVING: ReadonlySet<string> = new Set(["received", "admitted", "processing", "failed_retryable"]);
const PARKED: ReadonlySet<string> = new Set(SHOPIFY_PRIVACY_PARKED_JOB_STATUSES);

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const refusalOf = (verdict: ShopifyPrivacyVerdict): string | null => (verdict.allowed ? null : verdict.why);

function deskState(row: Pick<PrivacyDeskRow, "requestStatus" | "jobStatus" | "reason">): PrivacyDeskState {
  const status = row.jobStatus ?? row.requestStatus;
  if (row.requestStatus === "blocked_legal_retention" || status === "blocked_legal_retention") return "legal_hold";
  if (PARKED.has(status)) return "needs_a_person";
  if (status === "awaiting_delivery") return "waiting_for_merchant";
  if (MOVING.has(status)) return row.reason === SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE ? "sent_back" : "not_moving";
  return "needs_a_person";
}

/**
 * The deadline as staff read it. Shopify allows 30 days from receipt.
 * `daysLeft` counts whole days either side of the deadline (the server's
 * shopifyPrivacyDeadline), so a request in its first day overdue reads as
 * overdue by 1 day, never by none.
 */
export function privacyDeadlineLabel(daysLeft: number, overdue: boolean): { label: string; urgency: PrivacyDeskUrgency } {
  const urgency = shopifyPrivacyUrgency({ daysLeft, overdue });
  if (overdue) return { label: `Overdue by ${plural(Math.max(1, -daysLeft), "day")}`, urgency };
  if (daysLeft < 1) return { label: "Due within a day", urgency };
  return { label: `${plural(daysLeft, "day")} left`, urgency };
}

export function describePrivacyDeskRequest(row: PrivacyDeskRow): PrivacyDeskView {
  const state = deskState(row);
  return {
    requestId: row.requestId,
    topicLabel: TOPIC_LABELS[row.topic],
    merchant: row.organizationName ?? row.shopDomain ?? "Merchant not recorded",
    shopDomain: row.organizationName !== null ? row.shopDomain : null,
    receivedAt: new Date(row.receivedAt),
    deadline: privacyDeadlineLabel(row.daysLeft, row.overdue),
    state,
    stateLabel: STATE_LABELS[state],
    attemptsLabel: row.attempts !== null && row.attempts > 0 ? `Tried ${plural(row.attempts, "time")}` : null,
    reason: row.reason,
    guidance: row.guidance,
    exportLabel: row.exportState !== null ? EXPORT_LABELS[row.exportState] : null,
    retry: row.canRetry,
    close: row.canClose,
    retryRefusal: refusalOf(row.canRetry),
    closeRefusal: refusalOf(row.canClose),
    closeConsequence: row.canClose.allowed ? shopifyPrivacyCloseConsequence(row.topic) : null,
  };
}

/**
 * The line above the list: every request that needs attention, counted across
 * all pages, and which of them this page shows when they do not all fit on it.
 */
export function privacyDeskSummaryText(totals: PrivacyDeskTotals, page: { skipped: number; shown: number }): string {
  const parts = [
    totals.overdue > 0 ? `${totals.overdue} overdue` : null,
    totals.dueSoon > 0 ? `${totals.dueSoon} due within ${SHOPIFY_PRIVACY_DUE_SOON_DAYS} days` : null,
  ].filter((part): part is string => part !== null);
  const head = `${plural(totals.total, "request")} ${totals.total === 1 ? "needs" : "need"} attention`;
  const counts = parts.length > 0 ? `${head}: ${parts.join(", ")}.` : `${head}.`;
  if (page.shown === 0 || page.shown >= totals.total) return `${counts} Oldest first.`;
  const first = page.skipped + 1;
  return page.shown === 1 ? `${counts} Showing number ${first}.` : `${counts} Showing ${first}–${page.skipped + page.shown}, oldest first.`;
}

/** The two ways to close a request by hand, as the dialog offers them. */
export const PRIVACY_DESK_CLOSE_OUTCOMES: Record<ShopifyPrivacyCloseOutcome, { label: string; hint: string }> = {
  handled_outside_system: {
    label: "Handled outside ReconcileAI",
    hint: "The request was met another way, for example by the merchant directly.",
  },
  nothing_to_act_on: {
    label: "Nothing to act on",
    hint: "There was nothing to do, for example a test or a request sent in error.",
  },
};

/**
 * The reference as it will be sent, with surrounding spaces removed. The rule
 * is shown once something has been typed that it refuses, not on an empty field.
 */
export function closeReferenceCheck(input: string): { reference: string; ready: boolean; problem: string | null } {
  const reference = input.trim();
  const ready = SHOPIFY_PRIVACY_CLOSE_REFERENCE.test(reference);
  return { reference, ready, problem: ready || reference === "" ? null : SHOPIFY_PRIVACY_CLOSE_REFERENCE_RULE };
}

/** A value from the dialog's radio buttons, if it is an outcome the server accepts. */
export function asCloseOutcome(value: string): ShopifyPrivacyCloseOutcome | null {
  return SHOPIFY_PRIVACY_CLOSE_OUTCOMES.find((outcome) => outcome === value) ?? null;
}

/** What the close dialog holds while staff fill it in. */
export interface PrivacyDeskCloseDraft {
  requestId: number;
  outcome: ShopifyPrivacyCloseOutcome | null;
  reference: string;
}

/** The close to send for what the dialog holds, or null while it is incomplete. */
export function closeToSend(
  draft: PrivacyDeskCloseDraft | null,
): { requestId: number; outcome: ShopifyPrivacyCloseOutcome; reference: string } | null {
  if (draft === null || draft.outcome === null) return null;
  const check = closeReferenceCheck(draft.reference);
  return check.ready ? { requestId: draft.requestId, outcome: draft.outcome, reference: check.reference } : null;
}

type CountedRow = { requestId: number; daysLeft: number; overdue: boolean };

/**
 * The list without one request: a request staff close leaves the list, and
 * the totals, at once. The server's next read replaces both.
 */
export function withoutRequest<L extends { rows: readonly CountedRow[]; totals: PrivacyDeskTotals }>(list: L, requestId: number): L {
  const leaving = list.rows.find((row) => row.requestId === requestId);
  if (!leaving) return list;
  const urgency = shopifyPrivacyUrgency(leaving);
  return {
    ...list,
    rows: list.rows.filter((row) => row.requestId !== requestId),
    totals: {
      total: Math.max(0, list.totals.total - 1),
      overdue: Math.max(0, list.totals.overdue - (urgency === "overdue" ? 1 : 0)),
      dueSoon: Math.max(0, list.totals.dueSoon - (urgency === "due_soon" ? 1 : 0)),
    },
  };
}

type HeldRow = { requestId: number; canRetry: ShopifyPrivacyVerdict; canClose: ShopifyPrivacyVerdict };

/**
 * The list with one request's actions held while the server answers a retry.
 * Nothing else is assumed: a retry can answer that an old export must be
 * deleted first, and then the request stays as it was.
 */
export function withRequestInFlight<L extends { rows: readonly HeldRow[] }>(list: L, requestId: number): L {
  const held: ShopifyPrivacyVerdict = { allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inProgress };
  return {
    ...list,
    rows: list.rows.map((row) => (row.requestId === requestId ? { ...row, canRetry: held, canClose: held } : row)),
  };
}

/** What the retry procedure can answer; the hook passes its result here, so a new outcome fails to compile. */
export type PrivacyDeskRetryOutcome = "retried" | "export_being_deleted";

export function retryOutcomeMessage(outcome: PrivacyDeskRetryOutcome): string {
  return outcome === "retried"
    ? "Sent back to be worked on. It should move within a minute; this page shows it when it does."
    : "The old export is being deleted first. Retry again in a few minutes.";
}

export function closedMessage(reference: string): string {
  return `Closed, and recorded in the merchant's audit trail with reference ${reference}.`;
}

/** Platform staff may act here, unless the session is read-only. Matches the server's rule. */
export function canActOnPrivacyDesk(user: { role?: string | null; isReadOnly?: boolean | null } | null | undefined): boolean {
  return user?.role === "super_admin" && user.isReadOnly !== true;
}

/** How often an open page re-reads the list. */
export const PRIVACY_DESK_REFRESH_MS = 60_000;

/**
 * Query policy for the list: staff only, re-read while the page is visible so
 * a request that moves (or a colleague's action) shows without a reload.
 */
export function privacyDeskQueryOptions(isStaff: boolean) {
  return {
    enabled: isStaff,
    retry: false,
    refetchInterval: isStaff ? PRIVACY_DESK_REFRESH_MS : false,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: true,
  } as const;
}
