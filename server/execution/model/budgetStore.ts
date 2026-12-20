import { randomBytes } from "node:crypto";
import type {
  PoolConnection,
  ResultSetHeader,
  RowDataPacket,
} from "mysql2/promise";
import { isDuplicateKeyError } from "../../dbErrors";
import type { ExecutionPoolSource } from "../store";
import {
  BUDGET_DIMENSIONS,
  RESERVATION_STATES,
  UNCONFIRMED_CLOSE_AFTER_MS,
  UNCONFIRMED_PAUSE_THRESHOLD,
  UNCONFIRMED_PAUSE_WINDOW_MS,
  closeUnconfirmedReservation,
  validateRaiseTenantLimits,
  BudgetError,
  addBudget,
  assertBudgetCapacity,
  assertSameReservation,
  budgetClone,
  budgetIdentifier,
  budgetInputSnapshot,
  budgetInteger,
  canonicalBudgetJson,
  sameBudget,
  settleBudgetReservation,
  subtractBudget,
  validateBudgetKey,
  validateProvisionRun,
  validateProvisionTenant,
  validateReserveBudget,
  zeroBudget,
  validateBudgetVector,
  budgetDigest,
  budgetPlainRecord,
  normalizedBudgetReceipt,
  type BudgetStore,
  type BudgetReservation,
  type BudgetVector,
  type TenantBudget,
  type RunBudget,
  type ProvisionTenant,
  type ProvisionRun,
  type ReservationKey,
  type ReservationState,
  type AlertClaim,
  type UnconfirmedTenantSummary,
} from "./budget";

type DueHold = ReservationKey & { dispatchedAt: number };

interface Access {
  tenant(
    organizationId: number,
    periodId: string,
    lock?: boolean
  ): Promise<TenantBudget | null>;
  run(
    organizationId: number,
    runId: string,
    lock?: boolean
  ): Promise<RunBudget | null>;
  reservation(
    organizationId: number,
    invocationKey: string,
    lock?: boolean
  ): Promise<BudgetReservation | null>;
  createTenant(account: TenantBudget): Promise<void>;
  createRun(account: RunBudget): Promise<void>;
  saveTenant(account: TenantBudget): Promise<void>;
  saveRun(account: RunBudget): Promise<void>;
  saveReservation(
    reservation: BudgetReservation,
    insert?: boolean
  ): Promise<void>;
  /** PLATFORM-WIDE reads for the unconfirmed-call rules; see BudgetStore. */
  countUnconfirmedSince(from: number): Promise<number>;
  dueUnconfirmed(state: ReservationState, cutoff: number): Promise<DueHold[]>;
  summarizeUnconfirmed(
    from: number,
    to: number
  ): Promise<UnconfirmedTenantSummary[]>;
  /** The platform alert-claim table: no tenant data, one row per alert window. */
  takeOverAlert(
    alertKey: string,
    claimId: string,
    expiresAt: number,
    now: number
  ): Promise<boolean>;
  insertAlert(
    alertKey: string,
    claimId: string,
    expiresAt: number
  ): Promise<boolean>;
  deleteAlert(alertKey: string, claimId: string): Promise<void>;
  extendAlert(
    alertKey: string,
    claimId: string,
    expiresAt: number
  ): Promise<boolean>;
  pruneAlerts(before: number): Promise<void>;
}
interface Backend {
  read<T>(operation: (access: Access) => Promise<T>): Promise<T>;
  transaction<T>(operation: (access: Access) => Promise<T>): Promise<T>;
  /** Each statement commits on its own. Alert claims rely on that: see acquireAlert. */
  autocommit<T>(operation: (access: Access) => Promise<T>): Promise<T>;
}
function validateScope(organizationId: number, id: string): void {
  validateBudgetKey({ organizationId, invocationKey: id });
}
function sameTenant(account: TenantBudget, input: ProvisionTenant): boolean {
  return (
    account.startsAt === input.startsAt &&
    account.endsAt === input.endsAt &&
    sameBudget(account.limits, input.limits)
  );
}
function sameRun(account: RunBudget, input: ProvisionRun): boolean {
  return sameBudget(account.limits, input.limits);
}
function validateAlertClaim(claim: AlertClaim): void {
  budgetPlainRecord(claim, 2);
  budgetIdentifier(claim.alertKey);
  budgetDigest(claim.claimId);
}
function positiveDuration(value: number): void {
  budgetInteger(value);
  if (value === 0) throw new BudgetError("INVALID_BUDGET");
}
async function lockedReservation(
  access: Access,
  key: ReservationKey
): Promise<{
  tenant: TenantBudget;
  run: RunBudget;
  reservation: BudgetReservation;
}> {
  // This first scoped, non-locking read only locates immutable original scope.
  const locator = await access.reservation(
    key.organizationId,
    key.invocationKey
  );
  if (!locator) throw new BudgetError("RESERVATION_NOT_FOUND");
  // All mutations acquire locks in precisely tenant-period -> run -> reservation order.
  const tenant = await access.tenant(
    key.organizationId,
    locator.periodId,
    true
  );
  if (!tenant) throw new BudgetError("ACCOUNT_NOT_FOUND");
  const run = await access.run(key.organizationId, locator.runId, true);
  if (!run) throw new BudgetError("RUN_NOT_FOUND");
  const reservation = await access.reservation(
    key.organizationId,
    key.invocationKey,
    true
  );
  if (
    !reservation ||
    reservation.periodId !== tenant.periodId ||
    reservation.runId !== run.runId
  )
    throw new BudgetError("RESERVATION_NOT_FOUND");
  return { tenant, run, reservation };
}
function makeStore(backend: Backend): BudgetStore {
  return {
    async provisionTenant(source) {
      const input = budgetInputSnapshot(source, [
        "organizationId",
        "periodId",
        "startsAt",
        "endsAt",
        "limits",
      ]);
      validateProvisionTenant(input);
      return backend.transaction(async access => {
        await access.createTenant({
          ...input,
          held: zeroBudget(),
          consumed: zeroBudget(),
        });
        const account = await access.tenant(
          input.organizationId,
          input.periodId,
          true
        );
        if (!account || !sameTenant(account, input))
          throw new BudgetError("PROVISION_CONFLICT");
        return budgetClone(account);
      });
    },
    async provisionRun(source) {
      const input = budgetInputSnapshot(source, [
        "organizationId",
        "runId",
        "limits",
      ]);
      validateProvisionRun(input);
      return backend.transaction(async access => {
        // A lifetime run has no admission period; provisioning only locks its run row.
        await access.createRun({
          ...input,
          held: zeroBudget(),
          consumed: zeroBudget(),
        });
        const account = await access.run(
          input.organizationId,
          input.runId,
          true
        );
        if (!account || !sameRun(account, input))
          throw new BudgetError("PROVISION_CONFLICT");
        return budgetClone(account);
      });
    },
    async reserve(source) {
      const input = budgetInputSnapshot(source, [
        "organizationId",
        "periodId",
        "runId",
        "invocationKey",
        "requestDigest",
        "requested",
        "now",
      ]);
      validateReserveBudget(input);
      return backend.transaction(async access => {
        // A plain locator preserves original scope on replay. Never lock a reservation
        // before its tenant-period and lifetime run, even if this snapshot is stale.
        const locator = await access.reservation(
          input.organizationId,
          input.invocationKey
        );
        const tenant = await access.tenant(
          input.organizationId,
          locator?.periodId ?? input.periodId,
          true
        );
        if (!tenant) throw new BudgetError("ACCOUNT_NOT_FOUND");
        const run = await access.run(
          input.organizationId,
          locator?.runId ?? input.runId,
          true
        );
        if (!run) throw new BudgetError("RUN_NOT_FOUND");
        const existing = await access.reservation(
          input.organizationId,
          input.invocationKey,
          true
        );
        if (existing) {
          assertSameReservation(existing, input);
          // A concurrent admission may have pinned another period after our locator.
          // This is read-only replay: never move or duplicate its original holds.
          return budgetClone(existing);
        }
        if (input.now < tenant.startsAt || input.now >= tenant.endsAt)
          throw new BudgetError("PERIOD_CLOSED");
        // Platform-wide pause (owner decision): each tenant's limit protects
        // only that tenant, and a fault that loses every tenant's responses has
        // no other cap. A plain read is enough: this is a circuit breaker, and a
        // locking count would serialise every tenant's admissions on one range.
        // A replay above is never refused: it adds no spend.
        if (
          (await access.countUnconfirmedSince(
            Math.max(0, input.now - UNCONFIRMED_PAUSE_WINDOW_MS + 1)
          )) >= UNCONFIRMED_PAUSE_THRESHOLD
        )
          throw new BudgetError("PAUSED_FOR_UNCONFIRMED_CALLS");
        assertBudgetCapacity(tenant, input.requested);
        assertBudgetCapacity(run, input.requested);
        tenant.held = addBudget(tenant.held, input.requested);
        run.held = addBudget(run.held, input.requested);
        const reservation: BudgetReservation = {
          organizationId: input.organizationId,
          periodId: input.periodId,
          runId: input.runId,
          invocationKey: input.invocationKey,
          requestDigest: input.requestDigest,
          dispatchDigest: null,
          dispatchedAt: null,
          unconfirmedAt: null,
          requested: input.requested,
          state: "reserved",
          actual: null,
          receiptDigest: null,
          receipt: null,
        };
        await access.saveTenant(tenant);
        await access.saveRun(run);
        await access.saveReservation(reservation, true);
        return budgetClone(reservation);
      });
    },
    async dispatch(source) {
      const key = budgetInputSnapshot(source, [
        "organizationId",
        "invocationKey",
        "dispatchDigest",
        "now",
      ]);
      validateBudgetKey(key);
      budgetDigest(key.dispatchDigest);
      budgetInteger(key.now);
      return backend.transaction(async access => {
        const { reservation } = await lockedReservation(access, key);
        if (reservation.state !== "reserved") {
          if (reservation.state === "released")
            throw new BudgetError("INVALID_STATE");
          if (key.dispatchDigest !== reservation.dispatchDigest)
            throw new BudgetError("REQUEST_CONFLICT");
          return {
            reservation: budgetClone(reservation),
            dispatchGranted: false,
          };
        }
        reservation.state = "dispatched";
        reservation.dispatchDigest = key.dispatchDigest;
        reservation.dispatchedAt = key.now;
        await access.saveReservation(reservation);
        // Returned only after backend.transaction has committed, never while locks are held.
        return { reservation: budgetClone(reservation), dispatchGranted: true };
      });
    },
    async markUnknown(source) {
      const input = budgetInputSnapshot(source, [
        "organizationId",
        "invocationKey",
        "now",
      ]);
      validateBudgetKey(input);
      budgetInteger(input.now);
      return backend.transaction(async access => {
        const { reservation } = await lockedReservation(access, input);
        if (
          reservation.state === "unknown" ||
          reservation.state === "settled" ||
          reservation.state === "closed_unconfirmed"
        )
          return { reservation: budgetClone(reservation), becameUnconfirmed: false };
        if (reservation.state !== "dispatched")
          throw new BudgetError("INVALID_STATE");
        if (reservation.dispatchedAt === null)
          throw new BudgetError("INVALID_BUDGET");
        reservation.state = "unknown";
        // Another instance's clock may run behind the dispatcher's.
        reservation.unconfirmedAt = Math.max(input.now, reservation.dispatchedAt);
        await access.saveReservation(reservation);
        return { reservation: budgetClone(reservation), becameUnconfirmed: true };
      });
    },
    async closeUnconfirmed(source) {
      const input = budgetInputSnapshot(source, [
        "organizationId",
        "invocationKey",
        "now",
      ]);
      validateBudgetKey(input);
      budgetInteger(input.now);
      return backend.transaction(async access => {
        const { tenant, run, reservation } = await lockedReservation(
          access,
          input
        );
        const result = closeUnconfirmedReservation(reservation, input.now);
        if (!result.closed) return result;
        // held -> consumed at the full reserved amount, on both scopes, in this
        // one transaction. consumed + held is unchanged, so admission capacity
        // is too: the close makes the books final, it takes nothing extra.
        tenant.held = subtractBudget(tenant.held, reservation.requested);
        run.held = subtractBudget(run.held, reservation.requested);
        tenant.consumed = addBudget(tenant.consumed, reservation.requested);
        run.consumed = addBudget(run.consumed, reservation.requested);
        await access.saveTenant(tenant);
        await access.saveRun(run);
        await access.saveReservation(result.reservation);
        return result;
      });
    },
    async listUnconfirmedDue(now) {
      budgetInteger(now);
      const cutoff = now - UNCONFIRMED_CLOSE_AFTER_MS;
      if (cutoff < 0) return [];
      return backend.read(async access => {
        const due = [
          ...(await access.dueUnconfirmed("dispatched", cutoff)),
          ...(await access.dueUnconfirmed("unknown", cutoff)),
        ];
        return due
          .sort(
            (a, b) =>
              a.dispatchedAt - b.dispatchedAt ||
              a.organizationId - b.organizationId ||
              (a.invocationKey < b.invocationKey ? -1 : 1)
          )
          .map(({ organizationId, invocationKey }) => {
            validateBudgetKey({ organizationId, invocationKey });
            return { organizationId, invocationKey };
          });
      });
    },
    async countUnconfirmedSince(from) {
      budgetInteger(from);
      return backend.read(access => access.countUnconfirmedSince(from));
    },
    async summarizeUnconfirmed(from, to) {
      budgetInteger(from);
      budgetInteger(to);
      if (to <= from) throw new BudgetError("INVALID_BUDGET");
      return backend.read(access => access.summarizeUnconfirmed(from, to));
    },
    async acquireAlert(alertKey, leaseMs, now) {
      budgetIdentifier(alertKey);
      positiveDuration(leaseMs);
      budgetInteger(now);
      const expiresAt = now + leaseMs;
      budgetInteger(expiresAt);
      const claim = { alertKey, claimId: randomBytes(32).toString("hex") };
      // Separate statements, each committing on its own, in this order. A
      // failed INSERT holds a shared lock on the existing row; inside one
      // transaction, two such losers upgrading to UPDATE would deadlock.
      // Taking over a lapsed claim first, then inserting, leaves exactly one
      // winner in every interleaving: the UPDATE moves expires_at past now, and
      // the primary key refuses a second INSERT.
      return backend.autocommit(async access => {
        if (await access.takeOverAlert(alertKey, claim.claimId, expiresAt, now))
          return claim;
        return (await access.insertAlert(alertKey, claim.claimId, expiresAt))
          ? claim
          : null;
      });
    },
    async releaseAlert(source) {
      const claim = budgetInputSnapshot(source, ["alertKey", "claimId"]);
      validateAlertClaim(claim);
      return backend.autocommit(access =>
        access.deleteAlert(claim.alertKey, claim.claimId)
      );
    },
    async keepAlert(source, keptMs, now) {
      const claim = budgetInputSnapshot(source, ["alertKey", "claimId"]);
      validateAlertClaim(claim);
      positiveDuration(keptMs);
      budgetInteger(now);
      const expiresAt = now + keptMs;
      budgetInteger(expiresAt);
      return backend.autocommit(access =>
        access.extendAlert(claim.alertKey, claim.claimId, expiresAt)
      );
    },
    async pruneAlerts(before) {
      budgetInteger(before);
      return backend.autocommit(access => access.pruneAlerts(before));
    },
    async raiseTenantLimits(source) {
      const input = budgetInputSnapshot(source, [
        "organizationId",
        "periodId",
        "expectedLimits",
        "limits",
      ]);
      validateRaiseTenantLimits(input);
      return backend.transaction(async access => {
        const tenant = await access.tenant(
          input.organizationId,
          input.periodId,
          true
        );
        if (!tenant) throw new BudgetError("ACCOUNT_NOT_FOUND");
        // A retry of a top-up that already landed changes nothing.
        if (sameBudget(tenant.limits, input.limits))
          return { account: budgetClone(tenant), raised: false };
        if (!sameBudget(tenant.limits, input.expectedLimits))
          throw new BudgetError("REQUEST_CONFLICT");
        tenant.limits = budgetClone(input.limits);
        await access.saveTenant(tenant);
        return { account: budgetClone(tenant), raised: true };
      });
    },
    async release(source) {
      const key = budgetInputSnapshot(source, [
        "organizationId",
        "invocationKey",
      ]);
      validateBudgetKey(key);
      return backend.transaction(async access => {
        const { tenant, run, reservation } = await lockedReservation(
          access,
          key
        );
        if (reservation.state === "released") return budgetClone(reservation);
        if (reservation.state !== "reserved")
          throw new BudgetError("INVALID_STATE");
        tenant.held = subtractBudget(tenant.held, reservation.requested);
        run.held = subtractBudget(run.held, reservation.requested);
        reservation.state = "released";
        await access.saveTenant(tenant);
        await access.saveRun(run);
        await access.saveReservation(reservation);
        return budgetClone(reservation);
      });
    },
    async settle(source) {
      const captured = budgetInputSnapshot(source, [
        "organizationId",
        "invocationKey",
        "actual",
        "receiptDigest",
        "receipt",
      ]);
      validateBudgetKey(captured);
      validateBudgetVector(captured.actual, true);
      budgetDigest(captured.receiptDigest);
      // Normalize before awaits and preserve only allowed fields, not extra provider payloads.
      const receipt = normalizedBudgetReceipt(captured.receipt);
      const input = {
        organizationId: captured.organizationId,
        invocationKey: captured.invocationKey,
        actual: captured.actual,
        receiptDigest: captured.receiptDigest,
        ...(receipt === null ? {} : { receipt }),
      };
      return backend.transaction(async access => {
        const { tenant, run, reservation } = await lockedReservation(
          access,
          input
        );
        const settled = settleBudgetReservation(reservation, input);
        if (reservation.state === "settled") return settled;
        // Compute all safe values first: observed overage is retained, unrepresentable totals roll back.
        if (reservation.state === "closed_unconfirmed") {
          // The close already moved the full reserved amount to consumed. The
          // measured cost replaces it, once: afterwards the row is settled.
          tenant.consumed = addBudget(
            subtractBudget(tenant.consumed, reservation.requested),
            input.actual
          );
          run.consumed = addBudget(
            subtractBudget(run.consumed, reservation.requested),
            input.actual
          );
        } else {
          tenant.held = subtractBudget(tenant.held, reservation.requested);
          run.held = subtractBudget(run.held, reservation.requested);
          tenant.consumed = addBudget(tenant.consumed, input.actual);
          run.consumed = addBudget(run.consumed, input.actual);
        }
        addBudget(tenant.consumed, tenant.held);
        addBudget(run.consumed, run.held);
        await access.saveTenant(tenant);
        await access.saveRun(run);
        await access.saveReservation(settled);
        return settled;
      });
    },
    async get(organizationId, invocationKey) {
      validateScope(organizationId, invocationKey);
      return backend.read(access =>
        access.reservation(organizationId, invocationKey)
      );
    },
    async getTenant(organizationId, periodId) {
      validateScope(organizationId, periodId);
      return backend.read(access => access.tenant(organizationId, periodId));
    },
    async getRun(organizationId, runId) {
      validateScope(organizationId, runId);
      return backend.read(access => access.run(organizationId, runId));
    },
  };
}

const columnDimensions = [
  "cost_micros",
  "input_tokens",
  "output_tokens",
  "calls",
] as const;
const vectorColumns = (prefix: string): string[] =>
  columnDimensions.map(dimension => `${prefix}_${dimension}`);
const accountColumns = [
  ...vectorColumns("limit"),
  ...vectorColumns("held"),
  ...vectorColumns("consumed"),
];
const vectorValues = (vector: BudgetVector): number[] =>
  BUDGET_DIMENSIONS.map(dimension => vector[dimension]);
const accountValues = (account: TenantBudget | RunBudget): number[] => [
  ...vectorValues(account.limits),
  ...vectorValues(account.held),
  ...vectorValues(account.consumed),
];
function storedInteger(value: unknown): number {
  if (
    typeof value !== "number" &&
    (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value))
  )
    throw new BudgetError("INVALID_BUDGET");
  const number = Number(value);
  budgetInteger(number);
  return number;
}
function decodeVector(row: RowDataPacket, prefix: string): BudgetVector {
  const vector = zeroBudget();
  BUDGET_DIMENSIONS.forEach((dimension, index) => {
    vector[dimension] = storedInteger(
      row[`${prefix}_${columnDimensions[index]}`]
    );
  });
  return vector;
}
function decodeAccount(
  row: RowDataPacket
): Pick<TenantBudget, "organizationId" | "limits" | "held" | "consumed"> {
  const account = {
    organizationId: storedInteger(row.organization_id),
    limits: decodeVector(row, "limit"),
    held: decodeVector(row, "held"),
    consumed: decodeVector(row, "consumed"),
  };
  if (account.organizationId === 0) throw new BudgetError("INVALID_BUDGET");
  addBudget(account.held, account.consumed);
  return account;
}
function storedTime(value: unknown): number | null {
  // A column missing from an older candidate schema reads as undefined.
  return value === null || value === undefined ? null : storedInteger(value);
}
function decodeReservation(row: RowDataPacket): BudgetReservation {
  const state = row.state as BudgetReservation["state"];
  if (!RESERVATION_STATES.includes(state))
    throw new BudgetError("INVALID_BUDGET");
  validateScope(storedInteger(row.organization_id), row.invocation_key);
  budgetIdentifier(row.period_id);
  budgetIdentifier(row.run_id);
  budgetDigest(row.request_digest);
  const dispatchDigest = row.dispatch_digest as string | null;
  if (dispatchDigest !== null) budgetDigest(dispatchDigest);
  const dispatchedAt = storedTime(row.dispatched_at);
  const unconfirmedAt = storedTime(row.unconfirmed_at);
  // Provenance and its time travel together; a row missing either fails closed.
  const undispatched = state === "reserved" || state === "released";
  if (
    undispatched
      ? dispatchDigest !== null || dispatchedAt !== null
      : dispatchDigest === null || dispatchedAt === null
  )
    throw new BudgetError("INVALID_BUDGET");
  if (
    state === "unknown" || state === "closed_unconfirmed"
      ? unconfirmedAt === null
      : state !== "settled" && unconfirmedAt !== null
  )
    throw new BudgetError("INVALID_BUDGET");
  if (
    unconfirmedAt !== null &&
    (dispatchedAt === null || unconfirmedAt < dispatchedAt)
  )
    throw new BudgetError("INVALID_BUDGET");
  const requested = decodeVector(row, "requested");
  validateBudgetVector(requested, true);
  const actual = row.actual_calls === null ? null : decodeVector(row, "actual");
  const receiptDigest = row.receipt_digest as string | null;
  const receiptValue =
    typeof row.receipt_json === "string"
      ? JSON.parse(row.receipt_json)
      : row.receipt_json;
  const receipt = normalizedBudgetReceipt(
    receiptValue === null ? undefined : receiptValue
  );
  if (state === "settled") {
    if (!actual) throw new BudgetError("INVALID_BUDGET");
    validateBudgetVector(actual, true);
    budgetDigest(receiptDigest);
  } else if (state === "closed_unconfirmed") {
    // Counted at the full reserved amount, with no receipt to mistake it for.
    if (
      !actual ||
      !sameBudget(actual, requested) ||
      receiptDigest !== null ||
      receipt !== null
    )
      throw new BudgetError("INVALID_BUDGET");
  } else if (actual !== null || receiptDigest !== null || receipt !== null)
    throw new BudgetError("INVALID_BUDGET");
  return {
    organizationId: storedInteger(row.organization_id),
    periodId: row.period_id as string,
    runId: row.run_id as string,
    invocationKey: row.invocation_key as string,
    requestDigest: row.request_digest as string,
    dispatchDigest,
    dispatchedAt,
    unconfirmedAt,
    requested,
    state,
    actual,
    receiptDigest,
    receipt,
  };
}
function sqlAccess(connection: PoolConnection): Access {
  const one = async (
    sql: string,
    values: (number | string)[]
  ): Promise<RowDataPacket | null> => {
    const [rows] = await connection.execute<RowDataPacket[]>(sql, values);
    return rows[0] ?? null;
  };
  return {
    async tenant(organizationId, periodId, lock = false) {
      const row = await one(
        `SELECT * FROM model_budget_tenants WHERE organization_id=? AND period_id=?${lock ? " FOR UPDATE" : ""}`,
        [organizationId, periodId]
      );
      if (!row) return null;
      const account = {
        ...decodeAccount(row),
        periodId: row.period_id as string,
        startsAt: storedInteger(row.starts_at),
        endsAt: storedInteger(row.ends_at),
      };
      validateProvisionTenant(account);
      return account;
    },
    async run(organizationId, runId, lock = false) {
      const row = await one(
        `SELECT * FROM model_budget_runs WHERE organization_id=? AND run_id=?${lock ? " FOR UPDATE" : ""}`,
        [organizationId, runId]
      );
      if (!row) return null;
      const account = { ...decodeAccount(row), runId: row.run_id as string };
      validateProvisionRun(account);
      return account;
    },
    async reservation(organizationId, invocationKey, lock = false) {
      const row = await one(
        `SELECT * FROM model_budget_reservations WHERE organization_id=? AND invocation_key=?${lock ? " FOR UPDATE" : ""}`,
        [organizationId, invocationKey]
      );
      return row ? decodeReservation(row) : null;
    },
    async createTenant(account) {
      await connection.execute(
        `INSERT INTO model_budget_tenants (organization_id,period_id,starts_at,ends_at,${accountColumns.join(",")}) VALUES (${Array(16).fill("?").join(",")}) ON DUPLICATE KEY UPDATE organization_id=organization_id`,
        [
          account.organizationId,
          account.periodId,
          account.startsAt,
          account.endsAt,
          ...accountValues(account),
        ]
      );
    },
    async createRun(account) {
      await connection.execute(
        `INSERT INTO model_budget_runs (organization_id,run_id,${accountColumns.join(",")}) VALUES (${Array(14).fill("?").join(",")}) ON DUPLICATE KEY UPDATE organization_id=organization_id`,
        [account.organizationId, account.runId, ...accountValues(account)]
      );
    },
    async saveTenant(account) {
      await connection.execute(
        `UPDATE model_budget_tenants SET ${accountColumns.map(column => `${column}=?`).join(",")} WHERE organization_id=? AND period_id=?`,
        [...accountValues(account), account.organizationId, account.periodId]
      );
    },
    async saveRun(account) {
      await connection.execute(
        `UPDATE model_budget_runs SET ${accountColumns.map(column => `${column}=?`).join(",")} WHERE organization_id=? AND run_id=?`,
        [...accountValues(account), account.organizationId, account.runId]
      );
    },
    async saveReservation(reservation, insert = false) {
      const columns = [
        ...vectorColumns("requested"),
        "state",
        "dispatch_digest",
        "dispatched_at",
        "unconfirmed_at",
        ...vectorColumns("actual"),
        "receipt_digest",
        "receipt_json",
      ];
      const values = [
        ...vectorValues(reservation.requested),
        reservation.state,
        reservation.dispatchDigest,
        reservation.dispatchedAt,
        reservation.unconfirmedAt,
        ...(reservation.actual
          ? vectorValues(reservation.actual)
          : [null, null, null, null]),
        reservation.receiptDigest,
        reservation.receipt === null
          ? null
          : canonicalBudgetJson(reservation.receipt),
      ];
      if (insert) {
        await connection.execute(
          `INSERT INTO model_budget_reservations (organization_id,period_id,run_id,invocation_key,request_digest,${columns.join(",")}) VALUES (${Array(19).fill("?").join(",")})`,
          [
            reservation.organizationId,
            reservation.periodId,
            reservation.runId,
            reservation.invocationKey,
            reservation.requestDigest,
            ...values,
          ]
        );
      } else {
        await connection.execute(
          `UPDATE model_budget_reservations SET ${columns.map(column => `${column}=?`).join(",")} WHERE organization_id=? AND period_id=? AND run_id=? AND invocation_key=?`,
          [
            ...values,
            reservation.organizationId,
            reservation.periodId,
            reservation.runId,
            reservation.invocationKey,
          ]
        );
      }
    },
    async countUnconfirmedSince(from) {
      const row = await one(
        "SELECT COUNT(*) AS unconfirmed FROM model_budget_reservations WHERE unconfirmed_at>=?",
        [from]
      );
      return storedInteger(row?.unconfirmed ?? 0);
    },
    async dueUnconfirmed(state, cutoff) {
      const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT organization_id,invocation_key,dispatched_at FROM model_budget_reservations WHERE state=? AND dispatched_at<=? ORDER BY dispatched_at,organization_id,invocation_key LIMIT 100",
        [state, cutoff]
      );
      return rows.map(row => ({
        organizationId: storedInteger(row.organization_id),
        invocationKey: row.invocation_key as string,
        dispatchedAt: storedInteger(row.dispatched_at),
      }));
    },
    async summarizeUnconfirmed(from, to) {
      const [rows] = await connection.execute<RowDataPacket[]>(
        "SELECT organization_id,COUNT(*) AS holds,SUM(requested_cost_micros) AS maximum_cost_micros FROM model_budget_reservations WHERE unconfirmed_at>=? AND unconfirmed_at<? GROUP BY organization_id ORDER BY organization_id LIMIT 101",
        [from, to]
      );
      return rows.map(row => ({
        organizationId: storedInteger(row.organization_id),
        holds: storedInteger(row.holds),
        maximumCostMicros: storedInteger(row.maximum_cost_micros),
      }));
    },
    async takeOverAlert(alertKey, claimId, expiresAt, now) {
      const [result] = await connection.execute<ResultSetHeader>(
        "UPDATE model_budget_alert_claims SET claim_id=?,expires_at=? WHERE alert_key=? AND expires_at<=?",
        [claimId, expiresAt, alertKey, now]
      );
      return result.affectedRows === 1;
    },
    async insertAlert(alertKey, claimId, expiresAt) {
      try {
        await connection.execute(
          "INSERT INTO model_budget_alert_claims (alert_key,claim_id,expires_at) VALUES (?,?,?)",
          [alertKey, claimId, expiresAt]
        );
        return true;
      } catch (error) {
        if (isDuplicateKeyError(error)) return false;
        throw error;
      }
    },
    async deleteAlert(alertKey, claimId) {
      await connection.execute(
        "DELETE FROM model_budget_alert_claims WHERE alert_key=? AND claim_id=?",
        [alertKey, claimId]
      );
    },
    async extendAlert(alertKey, claimId, expiresAt) {
      const [result] = await connection.execute<ResultSetHeader>(
        "UPDATE model_budget_alert_claims SET expires_at=? WHERE alert_key=? AND claim_id=?",
        [expiresAt, alertKey, claimId]
      );
      return result.affectedRows === 1;
    },
    async pruneAlerts(before) {
      await connection.execute(
        "DELETE FROM model_budget_alert_claims WHERE expires_at<?",
        [before]
      );
    },
  };
}
function sanitized(error: unknown): BudgetError {
  return error instanceof BudgetError
    ? error
    : new BudgetError("STORE_UNAVAILABLE");
}
/** No environment/config defaults, client construction, retries, bootstrap or external provider I/O. */
export function createSqlBudgetStore(source: ExecutionPoolSource): BudgetStore {
  async function withConnection<T>(
    operation: (access: Access) => Promise<T>,
    transaction: boolean
  ): Promise<T> {
    let connection: PoolConnection | undefined;
    let commitAttempted = false;
    let discard = false;
    try {
      const pool = typeof source === "function" ? await source() : source;
      connection = await pool.getConnection();
      if (transaction) await connection.beginTransaction();
      const result = await operation(sqlAccess(connection));
      if (transaction) {
        commitAttempted = true;
        await connection.commit();
      }
      return result;
    } catch (error) {
      // A rejected COMMIT may already be durable. Rollback cannot resolve that uncertainty.
      discard = commitAttempted;
      if (transaction && connection) {
        try {
          await connection.rollback();
        } catch {
          discard = true;
        }
      }
      throw sanitized(error);
    } finally {
      if (connection) {
        // Never return an untrusted session (and its possible locks) to the pool.
        try {
          if (discard) connection.destroy();
          else connection.release();
        } catch {
          throw new BudgetError("STORE_UNAVAILABLE");
        }
      }
    }
  }
  return makeStore({
    read: operation => withConnection(operation, false),
    transaction: operation => withConnection(operation, true),
    autocommit: operation => withConnection(operation, false),
  });
}

/** Test-only serial memory ledger. Not a substitute for SQL authority across replicas. */
export function createMemoryBudgetStore(): BudgetStore {
  type State = {
    tenants: Map<string, TenantBudget>;
    runs: Map<string, RunBudget>;
    reservations: Map<string, BudgetReservation>;
    alerts: Map<string, { claimId: string; expiresAt: number }>;
  };
  let state: State = {
    tenants: new Map(),
    runs: new Map(),
    reservations: new Map(),
    alerts: new Map(),
  };
  let tail: Promise<void> = Promise.resolve();
  const key = (organizationId: number, id: string) =>
    `${organizationId}\0${id}`;
  function access(working: State): Access {
    return {
      async tenant(organizationId, periodId) {
        return budgetClone(
          working.tenants.get(key(organizationId, periodId)) ?? null
        );
      },
      async run(organizationId, runId) {
        return budgetClone(
          working.runs.get(key(organizationId, runId)) ?? null
        );
      },
      async reservation(organizationId, invocationKey) {
        return budgetClone(
          working.reservations.get(key(organizationId, invocationKey)) ?? null
        );
      },
      async createTenant(account) {
        const id = key(account.organizationId, account.periodId);
        if (!working.tenants.has(id))
          working.tenants.set(id, budgetClone(account));
      },
      async createRun(account) {
        const id = key(account.organizationId, account.runId);
        if (!working.runs.has(id)) working.runs.set(id, budgetClone(account));
      },
      async saveTenant(account) {
        working.tenants.set(
          key(account.organizationId, account.periodId),
          budgetClone(account)
        );
      },
      async saveRun(account) {
        working.runs.set(
          key(account.organizationId, account.runId),
          budgetClone(account)
        );
      },
      async saveReservation(reservation) {
        working.reservations.set(
          key(reservation.organizationId, reservation.invocationKey),
          budgetClone(reservation)
        );
      },
      async countUnconfirmedSince(from) {
        let count = 0;
        for (const reservation of working.reservations.values())
          if (
            reservation.unconfirmedAt !== null &&
            reservation.unconfirmedAt >= from
          )
            count++;
        return count;
      },
      async dueUnconfirmed(wanted, cutoff) {
        return [...working.reservations.values()]
          .filter(
            reservation =>
              reservation.state === wanted &&
              reservation.dispatchedAt !== null &&
              reservation.dispatchedAt <= cutoff
          )
          .map(reservation => ({
            organizationId: reservation.organizationId,
            invocationKey: reservation.invocationKey,
            dispatchedAt: reservation.dispatchedAt!,
          }))
          .sort(
            (a, b) =>
              a.dispatchedAt - b.dispatchedAt ||
              a.organizationId - b.organizationId ||
              (a.invocationKey < b.invocationKey ? -1 : 1)
          )
          .slice(0, 100);
      },
      async summarizeUnconfirmed(from, to) {
        const tenants = new Map<number, UnconfirmedTenantSummary>();
        for (const reservation of working.reservations.values()) {
          const at = reservation.unconfirmedAt;
          if (at === null || at < from || at >= to) continue;
          const entry = tenants.get(reservation.organizationId) ?? {
            organizationId: reservation.organizationId,
            holds: 0,
            maximumCostMicros: 0,
          };
          entry.holds++;
          entry.maximumCostMicros += reservation.requested.costMicros;
          budgetInteger(entry.maximumCostMicros);
          tenants.set(reservation.organizationId, entry);
        }
        return [...tenants.values()]
          .sort((a, b) => a.organizationId - b.organizationId)
          .slice(0, 101);
      },
      async takeOverAlert(alertKey, claimId, expiresAt, now) {
        const current = working.alerts.get(alertKey);
        if (!current || current.expiresAt > now) return false;
        working.alerts.set(alertKey, { claimId, expiresAt });
        return true;
      },
      async insertAlert(alertKey, claimId, expiresAt) {
        if (working.alerts.has(alertKey)) return false;
        working.alerts.set(alertKey, { claimId, expiresAt });
        return true;
      },
      async deleteAlert(alertKey, claimId) {
        if (working.alerts.get(alertKey)?.claimId === claimId)
          working.alerts.delete(alertKey);
      },
      async extendAlert(alertKey, claimId, expiresAt) {
        const current = working.alerts.get(alertKey);
        if (current?.claimId !== claimId) return false;
        working.alerts.set(alertKey, { claimId, expiresAt });
        return true;
      },
      async pruneAlerts(before) {
        for (const [alertKey, claim] of working.alerts)
          if (claim.expiresAt < before) working.alerts.delete(alertKey);
      },
    };
  }
  function serial<T>(operation: (access: Access) => Promise<T>): Promise<T> {
    const result = tail.then(async () => {
      const working = budgetClone(state);
      try {
        const value = await operation(access(working));
        state = working;
        return budgetClone(value);
      } catch (error) {
        throw sanitized(error);
      }
    });
    tail = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
  return makeStore({
    async read(operation) {
      await tail;
      return budgetClone(await operation(access(state)));
    },
    // The memory ledger is serial, so a statement and a transaction are alike.
    autocommit: serial,
    transaction: serial,
  });
}
