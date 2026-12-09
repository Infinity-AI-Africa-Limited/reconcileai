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
