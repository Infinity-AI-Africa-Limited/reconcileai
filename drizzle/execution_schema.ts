/** Review-only schema candidate. Not imported by drizzle.config or the migration journal.
 * execution_runs.snapshot is the authoritative ExecutionRun aggregate; other tables
 * are transactional projections. No financial ledger, paid tools, or source writes.
 */
import {
  bigint,
  customType,
  foreignKey,
  index,
  int,
  json,
  mysqlTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/mysql-core";
import type { ExecutionRun } from "../shared/durableExecution";

// Preserve case-sensitive tenant request/invocation identity independently of DB defaults.
const varchar = customType<{
  data: string;
  driverData: string;
  config: { length: number };
  configRequired: true;
}>({
  dataType: config =>
    `varchar(${config.length}) CHARACTER SET ascii COLLATE ascii_bin`,
});
const char = customType<{
  data: string;
  driverData: string;
  config: { length: number };
  configRequired: true;
}>({
  dataType: config =>
    `char(${config.length}) CHARACTER SET ascii COLLATE ascii_bin`,
});

const millis = (name: string) =>
  bigint(name, { mode: "number", unsigned: true });
const org = () => int("organization_id", { unsigned: true }).notNull();
const runId = () => varchar("run_id", { length: 255 }).notNull();

export const executionRuns = mysqlTable(
  "execution_runs",
  {
    organizationId: org(),
    id: varchar("id", { length: 255 }).notNull(),
    requestKey: varchar("request_key", { length: 191 }).notNull(),
    requestDigest: char("request_digest", { length: 64 }).notNull(),
    revision: millis("revision").notNull(),
    state: varchar("state", { length: 32 }).notNull(),
    snapshot: json("snapshot").$type<ExecutionRun>().notNull(),
    createdAt: millis("created_at").notNull(),
    updatedAt: millis("updated_at").notNull(),
    deadlineAt: millis("deadline_at").notNull(),
    leaseUntil: millis("lease_until"),
    wakeAt: millis("wake_at"),
  },
  t => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("uq_execution_request").on(t.organizationId, t.requestKey),
    index("idx_execution_org_updated").on(t.organizationId, t.updatedAt),
    index("idx_execution_wake").on(t.wakeAt, t.id, t.organizationId),
  ]
);

export const executionSteps = mysqlTable(
  "execution_steps",
  {
    organizationId: org(),
    runId: runId(),
    stepKey: varchar("step_key", { length: 64 }).notNull(),
    status: varchar("status", { length: 32 }).notNull(),
    inputDigest: char("input_digest", { length: 64 }).notNull(),
    outputDigest: char("output_digest", { length: 64 }),
    completedAt: millis("completed_at"),
  },
  t => [
    primaryKey({ columns: [t.organizationId, t.runId, t.stepKey] }),
    foreignKey({
      name: "fk_execution_step_run",
      columns: [t.organizationId, t.runId],
      foreignColumns: [executionRuns.organizationId, executionRuns.id],
    }),
  ]
);

export const executionAttempts = mysqlTable(
  "execution_attempts",
  {
    organizationId: org(),
    runId: runId(),
    id: varchar("id", { length: 255 }).notNull(),
    stepKey: varchar("step_key", { length: 64 }).notNull(),
    attemptNumber: int("attempt_number", { unsigned: true }).notNull(),
    fence: millis("fence").notNull(),
    invocationKey: varchar("invocation_key", { length: 191 }).notNull(),
    outcome: varchar("outcome", { length: 32 }).notNull(),
    startedAt: millis("started_at").notNull(),
    finishedAt: millis("finished_at"),
    errorCode: varchar("error_code", { length: 100 }),
  },
  t => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    uniqueIndex("uq_execution_invocation").on(
      t.organizationId,
      t.invocationKey
    ),
    uniqueIndex("uq_execution_attempt_number").on(
      t.organizationId,
      t.runId,
      t.stepKey,
      t.attemptNumber
    ),
    foreignKey({
      name: "fk_execution_attempt_step",
      columns: [t.organizationId, t.runId, t.stepKey],
      foreignColumns: [
        executionSteps.organizationId,
        executionSteps.runId,
        executionSteps.stepKey,
      ],
    }),
  ]
);

export const executionEvidence = mysqlTable(
  "execution_evidence",
  {
    organizationId: org(),
    runId: runId(),
    id: varchar("id", { length: 255 }).notNull(),
    kind: varchar("kind", { length: 32 }).notNull(),
    digest: char("digest", { length: 64 }).notNull(),
    stepKey: varchar("step_key", { length: 64 }),
    createdAt: millis("created_at").notNull(),
    summary: text("summary").notNull(),
  },
  t => [
    primaryKey({ columns: [t.organizationId, t.id] }),
    index("idx_execution_evidence_run").on(t.organizationId, t.runId),
    foreignKey({
      name: "fk_execution_evidence_run",
      columns: [t.organizationId, t.runId],
      foreignColumns: [executionRuns.organizationId, executionRuns.id],
    }),
    foreignKey({
      name: "fk_execution_evidence_step",
      columns: [t.organizationId, t.runId, t.stepKey],
      foreignColumns: [
        executionSteps.organizationId,
        executionSteps.runId,
        executionSteps.stepKey,
      ],
    }),
  ]
);

export const executionEvents = mysqlTable(
  "execution_events",
  {
    organizationId: org(),
    runId: runId(),
    id: varchar("id", { length: 255 }).notNull(),
    sequence: millis("sequence").notNull(),
    eventType: varchar("event_type", { length: 100 }).notNull(),
    occurredAt: millis("occurred_at").notNull(),
    actorId: int("actor_id", { unsigned: true }),
    summary: text("summary").notNull(),
  },
  t => [
    primaryKey({ columns: [t.organizationId, t.runId, t.sequence] }),
    uniqueIndex("uq_execution_event_id").on(t.organizationId, t.id),
    foreignKey({
      name: "fk_execution_event_run",
      columns: [t.organizationId, t.runId],
      foreignColumns: [executionRuns.organizationId, executionRuns.id],
    }),
  ]
);

export const executionOutbox = mysqlTable(
  "execution_outbox",
  {
    id: varchar("id", { length: 255 }).primaryKey(),
    organizationId: org(),
    runId: runId(),
    eventSequence: millis("event_sequence").notNull(),
    createdAt: millis("created_at").notNull(),
    dispatchedAt: millis("dispatched_at"),
  },
  t => [
    uniqueIndex("uq_execution_outbox_event").on(
      t.organizationId,
      t.runId,
      t.eventSequence
    ),
    index("idx_execution_outbox_pending").on(t.dispatchedAt, t.createdAt, t.id),
    foreignKey({
      name: "fk_execution_outbox_event",
      columns: [t.organizationId, t.runId, t.eventSequence],
      foreignColumns: [
        executionEvents.organizationId,
        executionEvents.runId,
        executionEvents.sequence,
      ],
    }),
  ]
);
