import type {
  ExecutionAccess,
  ExecutionCommand,
  ExecutionDetail,
  ExecutionEvent,
  ExecutionListItem,
  ExecutionState,
} from "@shared/durableExecution";

export const EXECUTION_REFRESH_MS = 10_000;
export const EXECUTION_STALE_MS = 30_000;

export const EXECUTION_STATE_LABELS: Record<ExecutionState, string> = {
  queued: "Queued",
  running: "Running",
  pausing: "Pause requested",
  paused: "Paused",
  needs_review: "Review pack ready",
  completed: "Investigation complete",
  blocked: "Blocked",
  failed: "Failed",
  cancelling: "Cancellation requested",
  cancelled: "Cancelled",
};

export const EXECUTION_COMMAND_LABELS: Record<ExecutionCommand, string> = {
  pause: "Pause investigation",
  resume: "Resume investigation",
  cancel: "Cancel investigation",
  acknowledge: "Acknowledge review pack",
};

export const INVESTIGATION_BOUNDARY_COPY =
  "This investigation reads stored reconciliation results. It makes no source changes, payments or ledger postings. Investigation complete does not mean an exception is resolved.";
export const REVIEW_PACK_BOUNDARY_COPY =
  "Acknowledgement records receipt of this review pack, not financial approval. Exception resolution stays in the existing exception workflow.";

/**
 * Why the server stopped a run, in words an operations user can act on.
 *
 * The run records a code (`blockedReason`): why it was blocked, or why its last
 * step failed. Every code the server can record has words here, and
 * executionPresentation.test.ts fails to compile when the server gains one
 * without them.
 */
export const EXECUTION_STOP_REASONS = {
  SOURCE_DRIFT:
    "The job no longer qualifies for review: it is not complete, its exception count disagrees with its records, or it has more exceptions than one review can hold.",
  SNAPSHOT_CHANGED:
    "The job's results changed after this review started, so the review no longer describes them.",
  ACCESS_REVOKED:
    "The person who started this review no longer has operations access.",
  DEADLINE_EXCEEDED: "The review did not finish within its time limit.",
  SOURCE_UNAVAILABLE: "The job's stored results could not be read.",
  VERSION_MISMATCH:
    "This review was started under a different workflow version and cannot continue under this one.",
  INVALID_SNAPSHOT: "The job's stored figures did not pass validation.",
  CAPACITY_EXCEEDED:
    "The review's history reached its size limit, so the server closed it to keep the record complete.",
  RETRY_EXHAUSTED:
    "A review step was interrupted on each of its allowed attempts.",
  TRANSIENT_FAILURE:
    "A review step met a temporary error on each of its allowed attempts.",
  ACTIVITY_FAILED: "A review step failed.",
  ACTIVITY_TIMEOUT: "A review step took too long to finish.",
  INVALID_INPUT: "A review step could not process the job's stored figures.",
  INVALID_OUTPUT: "A review step produced a result that failed its checks.",
  INTEGRITY_ERROR: "The review's stored record failed an integrity check.",
} as const;

export function executionStopReasonCopy(reason: string): string {
  return Object.prototype.hasOwnProperty.call(EXECUTION_STOP_REASONS, reason)
    ? EXECUTION_STOP_REASONS[reason as keyof typeof EXECUTION_STOP_REASONS]
    : `The server recorded reason ${reason}.`;
}

/**
 * The notice for a run the server stopped, worded for the state it is in now.
 *
 * Cancelling keeps the recorded reason, so "blocked" would be wrong under a
 * Cancelled badge.
 */
export function executionStopNotice(
  state: ExecutionState,
  reason: string
): string {
  const why = executionStopReasonCopy(reason);
  if (state === "blocked") return `Investigation blocked. ${why}`;
  if (state === "failed") return `Investigation failed. ${why}`;
  return `Earlier stop reason: ${why}`;
}

/**
 * Whether to ask the server if Investigations is on for this session.
 *
 * Investigations serve the signed-in account's own tenant, and the server
 * refuses inside another tenant's portal and for an account with no
 * organisation. In those cases the answer is already no, and asking would only
 * log a refusal on every page.
 */
export function shouldAskInvestigationAccess(
  organizationId: number | null | undefined,
  inPortal: boolean
): boolean {
  return (
    typeof organizationId === "number" && organizationId > 0 && !inPortal
  );
}

/** Link Investigations only on the server's confirmed "on"; loading or refused is off. */
export function investigationsLinked(
  access: ExecutionAccess | undefined,
  failed: boolean
): boolean {
  return !failed && access?.enabled === true;
}

export function executionStateLabel(state: ExecutionState): string {
  return EXECUTION_STATE_LABELS[state];
}

export function executionStateTone(state: ExecutionState): string {
  switch (state) {
    case "needs_review":
    case "paused":
    case "pausing":
    case "blocked":
      return "border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300";
    case "failed":
      return "border-destructive/30 bg-destructive/10 text-destructive";
    case "completed":
      return "border-emerald-300 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300";
    default:
      return "border-border bg-muted text-muted-foreground";
  }
}

export function filterExecutionInbox(
  items: readonly ExecutionListItem[],
  state: ExecutionState | "all"
): ExecutionListItem[] {
  return items.filter(item => state === "all" || item.state === state);
}

/** Full detail events start at one. Never describe a truncated timeline as complete. */
export function executionEventCoverage(
  events: readonly Pick<ExecutionEvent, "sequence">[],
  highWaterMark: number
): { latestSequence: number; hasGap: boolean } {
  const sequences = events.map(event => event.sequence).sort((a, b) => a - b);
  const valid = Number.isSafeInteger(highWaterMark) && highWaterMark >= 0;
  return {
    latestSequence: sequences.at(-1) ?? 0,
    hasGap:
      !valid ||
      sequences.length !== highWaterMark ||
      sequences.some((sequence, index) => sequence !== index + 1),
  };
}

export function orderedExecutionEvents(
  events: readonly ExecutionEvent[]
): ExecutionEvent[] {
  return [...events].sort((a, b) => a.sequence - b.sequence);
}

export function executionPageIsStale(
  updatedAt: number,
  now: number,
  queryFailed = false
): boolean {
  return queryFailed || updatedAt <= 0 || now - updatedAt >= EXECUTION_STALE_MS;
}

/** Client affordances only; the server checks authority, revision and snapshot again. */
export function permittedExecutionActions(
  access: ExecutionAccess | undefined,
  detail: ExecutionDetail | undefined,
  options: { syncing: boolean; stale: boolean }
): ExecutionCommand[] {
  if (
    !access?.enabled ||
    !access.canOperate ||
    !detail?.canOperate ||
    options.syncing ||
    options.stale
  )
    return [];
  if (executionEventCoverage(detail.run.events, detail.highWaterMark).hasGap)
    return [];
  switch (detail.run.state) {
    case "queued":
    case "running":
      return ["pause", "cancel"];
    case "pausing":
    case "blocked":
    case "failed":
    case "cancelling":
      return ["cancel"];
    case "paused":
      return ["resume", "cancel"];
    case "needs_review":
      return detail.evidenceCurrent &&
        detail.run.reviewPack?.financialAuthority === "none" &&
        detail.run.steps.every(step => step.status === "completed")
        ? ["pause", "acknowledge", "cancel"]
        : ["pause", "cancel"];
    default:
      return [];
  }
}

export function completedJobId(value: string): number | null {
  if (!/^[1-9]\d*$/.test(value.trim())) return null;
  const id = Number(value.trim());
  return Number.isSafeInteger(id) ? id : null;
}

export function executionErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("data" in error))
    return undefined;
  const data = error.data;
  if (typeof data !== "object" || data === null || !("code" in data))
    return undefined;
  return typeof data.code === "string" ? data.code : undefined;
}

export function executionErrorCopy(
  error: unknown,
  subject: "access" | "inbox" | "detail" | "mutation"
): string {
  const code = executionErrorCode(error);
  if (code === "FORBIDDEN" || code === "UNAUTHORIZED") {
    return "Access denied. Your session is not permitted to perform this investigation request.";
  }
  if (code === "NOT_FOUND")
    return "Investigation or completed job not found in your session tenant.";
  if (code === "CONFLICT" || code === "PRECONDITION_FAILED") {
    return "The investigation or its source evidence changed. Refreshing server state; review the current revision before trying again.";
  }
  if (subject === "mutation")
    return "The server did not confirm this request. Refresh server state before retrying; no success has been assumed.";
  return `Unable to load investigation ${subject}. Retry to read the server state.`;
}

export function executionTimestamp(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "Not recorded";
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? date.toISOString().replace("T", " ").replace(".000Z", " UTC")
    : "Not recorded";
}
