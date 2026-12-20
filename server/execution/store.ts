import { randomUUID } from "node:crypto";
import { ExecutionError } from "./activities";
import { isDuplicateKeyError } from "../dbErrors";
import type {
  Pool,
  PoolConnection,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise";
import {
  EXECUTION_STEP_KEYS,
  EXECUTION_VERSION,
  type ExecutionRun,
} from "../../shared/durableExecution";

export interface ExecutionOutboxEntry {
  id: string;
  organizationId: number;
  runId: string;
  eventSequence: number;
}

export interface RecoverableExecution {
  organizationId: number;
  runId: string;
  revision: number;
}

export interface ExecutionStore {
  create(run: ExecutionRun): Promise<ExecutionRun>;
  get(organizationId: number, id: string): Promise<ExecutionRun | null>;
  list(organizationId: number, limit?: number): Promise<ExecutionRun[]>;
  /** Worker-only recovery scan; callers must revalidate tenant/run eligibility. */
  listRecoverable(now: number, limit?: number): Promise<RecoverableExecution[]>;
  transact(
    organizationId: number,
    id: string,
    mutate: (run: ExecutionRun) => ExecutionRun
  ): Promise<ExecutionRun>;
  /** Internal dispatcher API: intentionally spans tenants; never expose through a tenant route. */
  pendingOutbox(limit?: number): Promise<ExecutionOutboxEntry[]>;
  markDispatched(id: string): Promise<void>;
}

export type ExecutionStoreErrorCode =
  | "REQUEST_KEY_CONFLICT"
  | "RUN_NOT_FOUND"
  | "INVALID_AGGREGATE"
  | "REVISION_CONFLICT"
  | "IDENTITY_CONFLICT"
  | "STORE_UNAVAILABLE";
export class ExecutionStoreError extends Error {
  constructor(public readonly code: ExecutionStoreErrorCode) {
    // Never attach driver errors, queries, parameters, or customer identifiers.
    super(
      {
        REQUEST_KEY_CONFLICT:
          "Execution request key already has different input.",
        RUN_NOT_FOUND: "Execution run not found.",
        INVALID_AGGREGATE: "Invalid execution aggregate change.",
        REVISION_CONFLICT: "Execution revision conflict.",
        IDENTITY_CONFLICT: "Execution identity already exists.",
        STORE_UNAVAILABLE: "Execution store unavailable.",
      }[code]
    );
    this.name = "ExecutionStoreError";
  }
}

const clone = <T>(value: T): T => structuredClone(value);
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map(
        key =>
          `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`
      )
      .join(",")}}`;
  }
  return JSON.stringify(value);
}
const same = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const invalid = (): never => {
  throw new ExecutionStoreError("INVALID_AGGREGATE");
};
const integer = (n: number) => Number.isSafeInteger(n) && n >= 0;
const identifier = (s: string, max = 255) =>
  typeof s === "string" &&
  s.length > 0 &&
  s.length <= max &&
  /^[\x21-\x7e]+$/.test(s);
const digest = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const boundedLimit = (n = 100) =>
  Number.isFinite(n) ? Math.max(1, Math.min(1000, Math.floor(n))) : 100;
const terminalStates = new Set([
  "completed",
  "blocked",
  "failed",
  "cancelled",
  "needs_review",
  "paused",
]);
const wakeAt = (run: ExecutionRun) =>
  terminalStates.has(run.state)
    ? null
    : Math.min(run.deadlineAt, run.leaseUntil ?? run.updatedAt);

function validate(run: ExecutionRun): void {
  if (
    !run ||
    !identifier(run.id) ||
    !integer(run.organizationId) ||
    run.organizationId === 0 ||
    !identifier(run.requestKey, 191) ||
    !digest(run.requestDigest) ||
    !digest(run.snapshotDigest) ||
    run.workflowVersion !== EXECUTION_VERSION ||
    run.snapshot?.organizationId !== run.organizationId ||
    !integer(run.revision) ||
    !integer(run.fence) ||
    !integer(run.ownerUserId) ||
    ![run.createdAt, run.updatedAt, run.deadlineAt].every(integer) ||
    ![
      "queued",
      "running",
      "pausing",
      "paused",
      "needs_review",
      "completed",
      "blocked",
      "failed",
      "cancelling",
      "cancelled",
    ].includes(run.state) ||
    (run.leaseUntil !== null && !integer(run.leaseUntil)) ||
    (run.leaseOwner !== null && !identifier(run.leaseOwner)) ||
    !Array.isArray(run.steps) ||
    !Array.isArray(run.attempts) ||
    !Array.isArray(run.evidence) ||
    !Array.isArray(run.events) ||
    run.events.length === 0 ||
    !Array.isArray(run.commandReceipts)
  )
    invalid();
  const stepKeys = new Set<string>();
  for (const step of run.steps) {
    if (
      !EXECUTION_STEP_KEYS.includes(step.key) ||
      stepKeys.has(step.key) ||
      !digest(step.inputDigest) ||
      (step.outputDigest !== null && !digest(step.outputDigest)) ||
      !["pending", "running", "completed", "failed", "unknown"].includes(
        step.status
      ) ||
      (step.completedAt !== null && !integer(step.completedAt))
    )
      invalid();
    stepKeys.add(step.key);
  }
  const attempts = new Set<string>(),
    invocations = new Set<string>(),
    attemptNumbers = new Set<string>();
  for (const attempt of run.attempts) {
    const numberKey = `${attempt.stepKey}:${attempt.number}`;
    if (
      !identifier(attempt.id) ||
      !identifier(attempt.invocationKey, 191) ||
      !stepKeys.has(attempt.stepKey) ||
      attempts.has(attempt.id) ||
      invocations.has(attempt.invocationKey) ||
      attemptNumbers.has(numberKey) ||
      !integer(attempt.number) ||
      attempt.number < 1 ||
      !integer(attempt.fence) ||
      !integer(attempt.startedAt) ||
      (attempt.finishedAt !== null && !integer(attempt.finishedAt)) ||
      !["prepared", "dispatched", "succeeded", "failed", "unknown"].includes(
        attempt.outcome
      )
    )
      invalid();
    attempts.add(attempt.id);
    invocations.add(attempt.invocationKey);
    attemptNumbers.add(numberKey);
  }
  const evidenceIds = new Set<string>();
  for (const evidence of run.evidence) {
    if (
      !identifier(evidence.id) ||
      evidenceIds.has(evidence.id) ||
      !digest(evidence.digest) ||
      !integer(evidence.createdAt) ||
      !["input_snapshot", "checkpoint", "review_pack"].includes(
        evidence.kind
      ) ||
      (evidence.stepKey !== null && !stepKeys.has(evidence.stepKey)) ||
      typeof evidence.summary !== "string"
    )
      invalid();
    evidenceIds.add(evidence.id);
  }
  const eventIds = new Set<string>();
  run.events.forEach((event, index) => {
    if (
      !identifier(event.id) ||
      eventIds.has(event.id) ||
      event.sequence !== index + 1 ||
      !integer(event.at) ||
      !identifier(event.type, 100) ||
      (event.actorId !== null && !integer(event.actorId)) ||
      typeof event.summary !== "string"
    )
      invalid();
    eventIds.add(event.id);
  });
  // SQL JSON cannot preserve undefined, non-finite numbers, Dates, BigInts, or cycles.
  try {
    if (!same(run, JSON.parse(JSON.stringify(run)))) invalid();
  } catch {
    invalid();
  }
}

function transition(
  previous: ExecutionRun,
  candidate: ExecutionRun
): ExecutionRun {
  const next = clone(candidate);
  validate(next);
  if (same(previous, next)) return next; // A losing claim can return its unchanged locked snapshot.
  for (const key of [
    "id",
    "organizationId",
    "requestKey",
    "requestDigest",
    "workflowVersion",
    "snapshot",
    "snapshotDigest",
    "ownerUserId",
    "createdAt",
    "deadlineAt",
  ] as const) {
    if (!same(previous[key], next[key])) invalid();
  }
  if (next.revision !== previous.revision + 1)
    throw new ExecutionStoreError("REVISION_CONFLICT");
  if (
    next.updatedAt < previous.updatedAt ||
    next.fence < previous.fence ||
    next.events.length <= previous.events.length
  )
    invalid();
  if (
    !same(previous.events, next.events.slice(0, previous.events.length)) ||
    !same(
      previous.evidence,
      next.evidence.slice(0, previous.evidence.length)
    ) ||
    !same(
      previous.commandReceipts,
      next.commandReceipts.slice(0, previous.commandReceipts.length)
    )
  )
    invalid();
  if (
    previous.steps.length !== next.steps.length ||
    previous.attempts.length > next.attempts.length
  )
    invalid();
  previous.steps.forEach((step, index) => {
    if (
      step.key !== next.steps[index]?.key ||
      step.inputDigest !== next.steps[index]?.inputDigest ||
      (step.status === "completed" && !same(step, next.steps[index]))
    )
      invalid();
  });
  previous.attempts.forEach((attempt, index) => {
    const replacement = next.attempts[index];
    for (const key of [
      "id",
      "stepKey",
      "number",
      "fence",
      "invocationKey",
      "startedAt",
    ] as const) {
      if (!same(attempt[key], replacement?.[key])) invalid();
    }
    if (
      ["succeeded", "failed", "unknown"].includes(attempt.outcome) &&
      !same(attempt, replacement)
    )
      invalid();
    if (attempt.outcome === "dispatched" && replacement.outcome === "prepared")
      invalid();
  });
  return next;
}

interface RunRow extends RowDataPacket {
  snapshot: string | ExecutionRun;
  organization_id: number;
  id: string;
  revision: number;
}
function decode(row: RunRow): ExecutionRun {
  const run =
    typeof row.snapshot === "string"
      ? (JSON.parse(row.snapshot) as ExecutionRun)
      : clone(row.snapshot);
  validate(run);
  if (
    run.organizationId !== row.organization_id ||
    run.id !== row.id ||
    run.revision !== Number(row.revision)
  )
    invalid();
  return run;
}
function safeError(error: unknown): ExecutionStoreError | ExecutionError {
  if (
    error instanceof ExecutionError &&
    [
      "INVALID_INPUT",
      "INVALID_SNAPSHOT",
      "INVALID_OUTPUT",
      "INTEGRITY_ERROR",
      "VERSION_MISMATCH",
      "REVISION_CONFLICT",
      "REQUEST_CONFLICT",
      "SNAPSHOT_CHANGED",
      "INVALID_STATE",
      "LEASE_CONFLICT",
      "LEASE_EXPIRED",
      "FENCE_MISMATCH",
      "DEADLINE_EXCEEDED",
      "ATTEMPT_CONFLICT",
      "RETRY_EXHAUSTED",
      "CAPACITY_EXCEEDED",
    ].includes(error.code)
  )
    return new ExecutionError(error.code);
  return error instanceof ExecutionStoreError
    ? error
    : new ExecutionStoreError("STORE_UNAVAILABLE");
}

/**
 * A pool, or how to reach one when the store needs it. The runtime passes the
 * application's own pool this way, so the store follows whichever pool the
 * server is using and never opens a second one.
 */
export type ExecutionPoolSource = Pool | (() => Promise<Pool>);

/** Caller owns the pool and its lifecycle. No environment reads, DDL, or connections on import. */
export function createSqlExecutionStore(pool: ExecutionPoolSource): ExecutionStore {
  return new SqlExecutionStore(pool);
}

class SqlExecutionStore implements ExecutionStore {
  constructor(private readonly source: ExecutionPoolSource) {}

  private async pool(): Promise<Pool> {
    return typeof this.source === "function" ? this.source() : this.source;
  }

  private async transaction<T>(
    work: (connection: PoolConnection) => Promise<T>
  ): Promise<T> {
    let connection: PoolConnection | undefined;
    try {
      connection = await (await this.pool()).getConnection();
      await connection.beginTransaction();
      const result = await work(connection);
      await connection.commit();
      return result;
    } catch (error) {
      try {
        await connection?.rollback();
      } catch {
        /* Preserve only the redacted failure. */
      }
      // Duplicate identity constraints must never leak SQL/parameters.
      throw isDuplicateKeyError(error)
        ? new ExecutionStoreError("IDENTITY_CONFLICT")
        : safeError(error);
    } finally {
      connection?.release();
    }
  }

  async create(input: ExecutionRun): Promise<ExecutionRun> {
    const run = clone(input);
    validate(run);
    try {
      return await this.transaction(async connection => {
        await connection.execute(
          `INSERT INTO execution_runs (organization_id,id,request_key,request_digest,revision,state,snapshot,created_at,updated_at,deadline_at,lease_until,wake_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [
            run.organizationId,
            run.id,
            run.requestKey,
            run.requestDigest,
            run.revision,
            run.state,
            JSON.stringify(run),
            run.createdAt,
            run.updatedAt,
            run.deadlineAt,
            run.leaseUntil,
            wakeAt(run),
          ]
        );
        await this.project(connection, run);
        return clone(run);
      });
    } catch (error) {
      if (
        !(error instanceof ExecutionStoreError) ||
        error.code !== "IDENTITY_CONFLICT"
      )
        throw error;
      // INSERT uniqueness arbitrates concurrent admission; inspect only this tenant's key after rollback.
      try {
        const [rows] = await (await this.pool()).execute<RunRow[]>(
          "SELECT organization_id,id,revision,snapshot FROM execution_runs WHERE organization_id=? AND request_key=?",
          [run.organizationId, run.requestKey]
        );
        if (!rows[0]) throw error;
        const existing = decode(rows[0]);
        if (existing.requestDigest !== run.requestDigest)
          throw new ExecutionStoreError("REQUEST_KEY_CONFLICT");
        return clone(existing);
      } catch (readError) {
        throw safeError(readError);
      }
    }
  }

  async get(organizationId: number, id: string): Promise<ExecutionRun | null> {
    try {
      const [rows] = await (await this.pool()).execute<RunRow[]>(
        "SELECT organization_id,id,revision,snapshot FROM execution_runs WHERE organization_id=? AND id=?",
        [organizationId, id]
      );
      return rows[0] ? clone(decode(rows[0])) : null;
    } catch (error) {
      throw safeError(error);
    }
  }

  async list(organizationId: number, limit?: number): Promise<ExecutionRun[]> {
    try {
      const [rows] = await (await this.pool()).execute<RunRow[]>(
        `SELECT organization_id,id,revision,snapshot FROM execution_runs WHERE organization_id=? ORDER BY updated_at DESC,id ASC LIMIT ${boundedLimit(limit)}`,
        [organizationId]
      );
      return rows.map(decode).map(clone);
    } catch (error) {
      throw safeError(error);
    }
  }

  async listRecoverable(
    now: number,
    limit?: number
  ): Promise<RecoverableExecution[]> {
    if (!integer(now)) invalid();
    try {
      const [rows] = await (await this.pool()).execute<
        (RowDataPacket & RecoverableExecution)[]
      >(
        `SELECT organization_id AS organizationId,id AS runId,revision FROM execution_runs WHERE wake_at<=? ORDER BY wake_at,id,organization_id LIMIT ${boundedLimit(limit)}`,
        [now]
      );
      return rows.map(row => ({
        organizationId: row.organizationId,
        runId: row.runId,
        revision: Number(row.revision),
      }));
    } catch (error) {
      throw safeError(error);
    }
  }

  async transact(
    organizationId: number,
    id: string,
    mutate: (run: ExecutionRun) => ExecutionRun
  ): Promise<ExecutionRun> {
    return this.transaction(async connection => {
      const [rows] = await connection.execute<RunRow[]>(
        "SELECT organization_id,id,revision,snapshot FROM execution_runs WHERE organization_id=? AND id=? FOR UPDATE",
        [organizationId, id]
      );
      if (!rows[0]) throw new ExecutionStoreError("RUN_NOT_FOUND");
      const previous = decode(rows[0]);
      const next = transition(previous, mutate(clone(previous)));
      if (same(previous, next)) return clone(next);
      const [result] = await connection.execute<ResultSetHeader>(
        `UPDATE execution_runs SET revision=?,state=?,snapshot=?,updated_at=?,lease_until=?,wake_at=? WHERE organization_id=? AND id=? AND revision=?`,
        [
          next.revision,
          next.state,
          JSON.stringify(next),
          next.updatedAt,
          next.leaseUntil,
          wakeAt(next),
          organizationId,
          id,
          previous.revision,
        ]
      );
      if (result.affectedRows !== 1)
        throw new ExecutionStoreError("REVISION_CONFLICT");
      await this.project(connection, next, previous);
      return clone(next);
    });
  }

  private async project(
    connection: PoolConnection,
    run: ExecutionRun,
    previous?: ExecutionRun
  ): Promise<void> {
    for (const step of run.steps) {
      if (previous) {
        await connection.execute(
          "UPDATE execution_steps SET status=?,output_digest=?,completed_at=? WHERE organization_id=? AND run_id=? AND step_key=?",
          [
            step.status,
            step.outputDigest,
            step.completedAt,
            run.organizationId,
            run.id,
            step.key,
          ]
        );
      } else {
        await connection.execute(
          "INSERT INTO execution_steps (organization_id,run_id,step_key,status,input_digest,output_digest,completed_at) VALUES (?,?,?,?,?,?,?)",
          [
            run.organizationId,
            run.id,
            step.key,
            step.status,
            step.inputDigest,
            step.outputDigest,
            step.completedAt,
          ]
        );
      }
    }
    for (let index = 0; index < run.attempts.length; index++) {
      const attempt = run.attempts[index];
      if (previous && index < previous.attempts.length) {
        await connection.execute(
          "UPDATE execution_attempts SET outcome=?,finished_at=?,error_code=? WHERE organization_id=? AND run_id=? AND id=?",
          [
            attempt.outcome,
            attempt.finishedAt,
            attempt.errorCode,
            run.organizationId,
            run.id,
            attempt.id,
          ]
        );
      } else {
        await connection.execute(
          "INSERT INTO execution_attempts (organization_id,run_id,id,step_key,attempt_number,fence,invocation_key,outcome,started_at,finished_at,error_code) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          [
            run.organizationId,
            run.id,
            attempt.id,
            attempt.stepKey,
            attempt.number,
            attempt.fence,
            attempt.invocationKey,
            attempt.outcome,
            attempt.startedAt,
            attempt.finishedAt,
            attempt.errorCode,
          ]
        );
      }
    }
    for (const evidence of run.evidence.slice(previous?.evidence.length ?? 0)) {
      await connection.execute(
        "INSERT INTO execution_evidence (organization_id,run_id,id,kind,digest,step_key,created_at,summary) VALUES (?,?,?,?,?,?,?,?)",
        [
          run.organizationId,
          run.id,
          evidence.id,
          evidence.kind,
          evidence.digest,
          evidence.stepKey,
          evidence.createdAt,
          evidence.summary,
        ]
      );
    }
    for (const event of run.events.slice(previous?.events.length ?? 0)) {
      await connection.execute(
        "INSERT INTO execution_events (organization_id,run_id,id,sequence,event_type,occurred_at,actor_id,summary) VALUES (?,?,?,?,?,?,?,?)",
        [
          run.organizationId,
          run.id,
          event.id,
          event.sequence,
          event.type,
          event.at,
          event.actorId,
          event.summary,
        ]
      );
      await connection.execute(
        "INSERT INTO execution_outbox (id,organization_id,run_id,event_sequence,created_at) VALUES (?,?,?,?,?)",
        [randomUUID(), run.organizationId, run.id, event.sequence, event.at]
      );
    }
  }

  async pendingOutbox(limit?: number): Promise<ExecutionOutboxEntry[]> {
    try {
      const [rows] = await (await this.pool()).execute<
        (RowDataPacket & ExecutionOutboxEntry)[]
      >(
        `SELECT id,organization_id AS organizationId,run_id AS runId,event_sequence AS eventSequence FROM execution_outbox WHERE dispatched_at IS NULL ORDER BY created_at,id LIMIT ${boundedLimit(limit)}`
      );
      return rows.map(row => ({
        id: row.id,
        organizationId: row.organizationId,
        runId: row.runId,
        eventSequence: row.eventSequence,
      }));
    } catch (error) {
      throw safeError(error);
    }
  }

  async markDispatched(id: string): Promise<void> {
    try {
      await (await this.pool()).execute(
        "UPDATE execution_outbox SET dispatched_at=COALESCE(dispatched_at,?) WHERE id=?",
        [Date.now(), id]
      );
    } catch (error) {
      throw safeError(error);
    }
  }
}

/** Explicit test double only. Production composition must inject a SQL store, never fall back here. */
export class MemoryExecutionStore implements ExecutionStore {
  private readonly runs = new Map<string, ExecutionRun>();
  private readonly outbox = new Map<
    string,
    ExecutionOutboxEntry & { dispatched: boolean }
  >();
  private readonly locks = new Map<string, Promise<void>>();
  private key(org: number, id: string) {
    return JSON.stringify([org, id]);
  }
  private async serialized<T>(
    key: string,
    work: () => T | Promise<T>
  ): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => {
      release = resolve;
    });
    this.locks.set(key, current);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.locks.get(key) === current) this.locks.delete(key);
    }
  }
  private unique(run: ExecutionRun): void {
    for (const existing of this.runs.values()) {
      if (
        existing.organizationId !== run.organizationId ||
        existing.id === run.id
      )
        continue;
      if (
        run.attempts.some(a =>
          existing.attempts.some(
            b => a.id === b.id || a.invocationKey === b.invocationKey
          )
        ) ||
        run.events.some(a => existing.events.some(b => a.id === b.id)) ||
        run.evidence.some(a => existing.evidence.some(b => a.id === b.id))
      )
        throw new ExecutionStoreError("IDENTITY_CONFLICT");
    }
  }
  private publish(run: ExecutionRun, previous?: ExecutionRun): void {
    this.unique(run);
    // Nothing below can yield: aggregate and event delivery records commit together.
    this.runs.set(this.key(run.organizationId, run.id), clone(run));
    for (const event of run.events.slice(previous?.events.length ?? 0)) {
      const id = randomUUID();
      this.outbox.set(id, {
        id,
        organizationId: run.organizationId,
        runId: run.id,
        eventSequence: event.sequence,
        dispatched: false,
      });
    }
  }
  async create(input: ExecutionRun): Promise<ExecutionRun> {
    const run = clone(input);
    validate(run);
    return this.serialized(`admission:${run.organizationId}`, () => {
      for (const existing of this.runs.values()) {
        if (
          existing.organizationId !== run.organizationId ||
          existing.requestKey !== run.requestKey
        )
          continue;
        if (existing.requestDigest !== run.requestDigest)
          throw new ExecutionStoreError("REQUEST_KEY_CONFLICT");
        return clone(existing);
      }
      if (this.runs.has(this.key(run.organizationId, run.id)))
        throw new ExecutionStoreError("IDENTITY_CONFLICT");
      this.publish(run);
      return clone(run);
    });
  }
  async get(organizationId: number, id: string): Promise<ExecutionRun | null> {
    const run = this.runs.get(this.key(organizationId, id));
    return run ? clone(run) : null;
  }
  async list(organizationId: number, limit?: number): Promise<ExecutionRun[]> {
    return [...this.runs.values()]
      .filter(run => run.organizationId === organizationId)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .slice(0, boundedLimit(limit))
      .map(clone);
  }
  async listRecoverable(
    now: number,
    limit?: number
  ): Promise<RecoverableExecution[]> {
    if (!integer(now)) invalid();
    return [...this.runs.values()]
      .filter(run => {
        const at = wakeAt(run);
        return at !== null && at <= now;
      })
      .sort(
        (a, b) =>
          wakeAt(a)! - wakeAt(b)! ||
          a.id.localeCompare(b.id) ||
          a.organizationId - b.organizationId
      )
      .slice(0, boundedLimit(limit))
      .map(run => ({
        organizationId: run.organizationId,
        runId: run.id,
        revision: run.revision,
      }));
  }

  async transact(
    organizationId: number,
    id: string,
    mutate: (run: ExecutionRun) => ExecutionRun
  ): Promise<ExecutionRun> {
    return this.serialized(`admission:${organizationId}`, () =>
      this.serialized(`run:${this.key(organizationId, id)}`, () => {
        const previous = this.runs.get(this.key(organizationId, id));
        if (!previous) throw new ExecutionStoreError("RUN_NOT_FOUND");
        const next = transition(previous, mutate(clone(previous)));
        this.publish(next, previous);
        return clone(next);
      })
    );
  }
  async pendingOutbox(limit?: number): Promise<ExecutionOutboxEntry[]> {
    return [...this.outbox.values()]
      .filter(entry => !entry.dispatched)
      .slice(0, boundedLimit(limit))
      .map(({ id, organizationId, runId, eventSequence }) => ({
        id,
        organizationId,
        runId,
        eventSequence,
      }));
  }
  async markDispatched(id: string): Promise<void> {
    const entry = this.outbox.get(id);
    if (entry) entry.dispatched = true;
  }
}
