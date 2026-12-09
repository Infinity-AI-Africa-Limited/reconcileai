// Deterministic investigation state; never a financial decision or source ledger.
export const EXECUTION_VERSION = "completed-job-review/v1" as const;
export const EXECUTION_STEP_KEYS = ["verify_snapshot", "validate_results", "prepare_review_pack"] as const;
export type ExecutionStepKey = typeof EXECUTION_STEP_KEYS[number];
export type ExecutionState = "queued" | "running" | "pausing" | "paused" | "needs_review" | "completed" | "blocked" | "failed" | "cancelling" | "cancelled";
export type ExecutionCommand = "pause" | "resume" | "cancel" | "acknowledge";
export type StepStatus = "pending" | "running" | "completed" | "failed" | "unknown";
export type AttemptOutcome = "prepared" | "dispatched" | "succeeded" | "failed" | "unknown";
export interface CompletedJobSnapshot {
  schemaVersion: 1;
  kind: "completed_job";
  organizationId: number;
  jobId: number;
  sourceRevision: string;
  engineVersion: string;
  currency: string;
  sourceCount: number;
  targetCount: number;
  matchedCount: number;
  exceptionCount: number;
  exceptionIds: number[];
}
export interface ExecutionStep {
  key: ExecutionStepKey;
  status: StepStatus;
  inputDigest: string;
  outputDigest: string | null;
  completedAt: number | null;
}
export interface ExecutionAttempt {
  id: string;
  stepKey: ExecutionStepKey;
  number: number;
  fence: number;
  invocationKey: string;
  outcome: AttemptOutcome;
  startedAt: number;
  finishedAt: number | null;
  errorCode: string | null;
}
export interface ExecutionEvent {
  id: string;
  sequence: number;
  type: string;
  at: number;
  actorId: number | null;
  summary: string;
}
export interface ExecutionEvidence {
  id: string;
  kind: "input_snapshot" | "checkpoint" | "review_pack";
  digest: string;
  stepKey: ExecutionStepKey | null;
  createdAt: number;
  // Structured, minimized deterministic output; never credentials/raw payloads.
  summary: string;
}
export interface ExecutionReviewPack {
  title: string;
  observations: string[];
  exceptionIds: number[];
  financialAuthority: "none";
}
export interface ExecutionRun {
  id: string;
  organizationId: number;
  requestKey: string;
  requestDigest: string;
  workflowVersion: typeof EXECUTION_VERSION;
  snapshot: CompletedJobSnapshot;
  snapshotDigest: string;
  state: ExecutionState;
  revision: number;
  ownerUserId: number;
  createdAt: number;
  updatedAt: number;
  deadlineAt: number;
  leaseOwner: string | null;
  leaseUntil: number | null;
  fence: number;
  steps: ExecutionStep[];
  attempts: ExecutionAttempt[];
  evidence: ExecutionEvidence[];
  events: ExecutionEvent[];
  commandReceipts: Array<{ key: string; digest: string; revision: number }>;
  reviewPack: ExecutionReviewPack | null;
  blockedReason: string | null;
  acknowledgedBy: number | null;
  acknowledgedAt: number | null;
}
export interface ExecutionAccess {
  enabled: boolean;
  canOperate: boolean;
  reason: string | null;
  workflowVersion: string;
}
export interface ExecutionListItem {
  id: string;
  jobId: number;
  state: ExecutionState;
  revision: number;
  ownerUserId: number;
  updatedAt: number;
  exceptionCount: number;
  snapshotDigest: string;
}
export interface ExecutionDetail {
  run: ExecutionRun;
  highWaterMark: number;
  canOperate: boolean;
  evidenceCurrent: boolean;
}
