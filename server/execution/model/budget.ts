export const BUDGET_DIMENSIONS = [
  "costMicros",
  "inputTokens",
  "outputTokens",
  "calls",
] as const;
export type BudgetDimension = (typeof BUDGET_DIMENSIONS)[number];
export type BudgetVector = Record<BudgetDimension, number>;
export type ReservationState =
  | "reserved"
  | "dispatched"
  | "unknown"
  | "settled"
  | "released";
export type BudgetJson =
  | null
  | boolean
  | number
  | string
  | BudgetJson[]
  | { [key: string]: BudgetJson };

export interface TenantBudget {
  organizationId: number;
  periodId: string;
  startsAt: number;
  endsAt: number;
  limits: BudgetVector;
  held: BudgetVector;
  consumed: BudgetVector;
}
export interface RunBudget {
  organizationId: number;
  runId: string;
  /** Limits, holds and consumption span every tenant period for this run. */
  limits: BudgetVector;
  held: BudgetVector;
  consumed: BudgetVector;
}
export interface BudgetReservation {
  organizationId: number;
  /** Immutable original tenant admission period, including cross-period replay. */
  periodId: string;
  runId: string;
  /** The authoritative core attempt's invocationKey; never reused by a retry. */
  invocationKey: string;
  /** Caller binds all immutable input/model/price identities into this digest. */
  requestDigest: string;
  /** First dispatch's full-input identity; null only before dispatch or after release. */
  dispatchDigest: string | null;
  requested: BudgetVector;
  state: ReservationState;
  actual: BudgetVector | null;
  receiptDigest: string | null;
  /** Only bounded, normalized structured receipts; never raw provider responses/errors. */
  receipt: BudgetJson | null;
}
export interface ProvisionTenant {
  organizationId: number;
  periodId: string;
  startsAt: number;
  endsAt: number;
  limits: BudgetVector;
}
export interface ProvisionRun {
  organizationId: number;
  runId: string;
  limits: BudgetVector;
}
export interface ReserveBudget {
  organizationId: number;
  /** Current tenant period for new calls; existing identities retain their own period. */
  periodId: string;
  runId: string;
  invocationKey: string;
  requestDigest: string;
  requested: BudgetVector;
  now: number;
}
export interface ReservationKey {
  organizationId: number;
  invocationKey: string;
}
export interface DispatchBudget extends ReservationKey {
  /** Captured atomically with reserved -> dispatched and never overwritten. */
  dispatchDigest: string;
}
export interface SettleBudget extends ReservationKey {
  actual: BudgetVector;
  receiptDigest: string;
  /** Semantic validation belongs to the injected receipt validator. */
  receipt?: unknown;
}
export interface BudgetStore {
  provisionTenant(input: ProvisionTenant): Promise<TenantBudget>;
  provisionRun(input: ProvisionRun): Promise<RunBudget>;
  reserve(input: ReserveBudget): Promise<BudgetReservation>;
  dispatch(
    key: DispatchBudget
  ): Promise<{ reservation: BudgetReservation; dispatchGranted: boolean }>;
  markUnknown(key: ReservationKey): Promise<BudgetReservation>;
  release(key: ReservationKey): Promise<BudgetReservation>;
  settle(input: SettleBudget): Promise<BudgetReservation>;
  get(
    organizationId: number,
    invocationKey: string
  ): Promise<BudgetReservation | null>;
  getTenant(
    organizationId: number,
    periodId: string
  ): Promise<TenantBudget | null>;
  getRun(organizationId: number, runId: string): Promise<RunBudget | null>;
}
export type BudgetErrorCode =
  | "INVALID_BUDGET"
  | "ACCOUNT_NOT_FOUND"
  | "RUN_NOT_FOUND"
  | "RESERVATION_NOT_FOUND"
  | "PROVISION_CONFLICT"
  | "REQUEST_CONFLICT"
  | "PERIOD_CLOSED"
  | "BUDGET_EXCEEDED"
  | "INVALID_STATE"
  | "SETTLEMENT_CONFLICT"
  | "BUDGET_OVERFLOW"
  | "STORE_UNAVAILABLE";
export class BudgetError extends Error {
  constructor(public readonly code: BudgetErrorCode) {
    super(code);
    this.name = "BudgetError";
  }
}
export const zeroBudget = (): BudgetVector => ({
  costMicros: 0,
  inputTokens: 0,
  outputTokens: 0,
  calls: 0,
});
export const budgetClone = <T>(value: T): T => structuredClone(value);
export function budgetInteger(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new BudgetError("INVALID_BUDGET");
}
export function budgetIdentifier(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,190}$/.test(value)
  )
    throw new BudgetError("INVALID_BUDGET");
}
export function budgetDigest(value: unknown): asserts value is string {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
    throw new BudgetError("INVALID_BUDGET");
}
function budgetRecordDescriptors(
  value: unknown,
  maxKeys: number
): PropertyDescriptorMap {
  if (
    !value ||
    typeof value !== "object" ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    throw new BudgetError("INVALID_BUDGET");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.length > maxKeys || keys.some(key => typeof key !== "string"))
    throw new BudgetError("INVALID_BUDGET");
  for (const descriptor of Object.values(descriptors))
    if (!descriptor.enumerable || !("value" in descriptor))
      throw new BudgetError("INVALID_BUDGET");
  return descriptors;
}
/** Inspect descriptors before any property reads; never execute caller accessors. */
export function budgetPlainRecord(value: unknown, maxKeys = 32): void {
  budgetRecordDescriptors(value, maxKeys);
}
/** Recursively capture data descriptor values, not reads from caller-owned objects. */
function detachedBudgetJson(value: unknown): BudgetJson {
  let nodes = 0;
  const seen = new Set<object>();
  function capture(node: unknown, depth: number): BudgetJson {
    if (++nodes > 32768 || depth > 16) throw new BudgetError("INVALID_BUDGET");
    if (node === null || typeof node === "boolean") return node;
    if (typeof node === "string" && node.length <= 32768) return node;
    if (typeof node === "number" && Number.isFinite(node)) return node;
    if (typeof node !== "object" || node === null || seen.has(node))
      throw new BudgetError("INVALID_BUDGET");
    seen.add(node);
    let result: BudgetJson;
    if (Array.isArray(node)) {
      if (Object.getPrototypeOf(node) !== Array.prototype)
        throw new BudgetError("INVALID_BUDGET");
      const descriptors = Object.getOwnPropertyDescriptors(
        node
      ) as unknown as PropertyDescriptorMap;
      const length = descriptors.length;
      if (
        !length ||
        !("value" in length) ||
        typeof length.value !== "number" ||
        !Number.isSafeInteger(length.value) ||
        length.value < 0 ||
        length.value > 256 ||
        Reflect.ownKeys(descriptors).length !== length.value + 1
      )
        throw new BudgetError("INVALID_BUDGET");
      const list: BudgetJson[] = [];
      for (let index = 0; index < length.value; index++) {
        const descriptor = descriptors[String(index)];
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor))
          throw new BudgetError("INVALID_BUDGET");
        list.push(capture(descriptor.value, depth + 1));
      }
      result = list;
    } else {
      const descriptors = budgetRecordDescriptors(node, 128);
      const record: { [key: string]: BudgetJson } = {};
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (key.length > 128) throw new BudgetError("INVALID_BUDGET");
        // Defining own data avoids the legacy __proto__ setter on plain objects.
        Object.defineProperty(record, key, {
          value: capture(descriptor.value, depth + 1),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      result = record;
    }
    seen.delete(node);
    return result;
  }
  try {
    return capture(value, 0);
  } catch {
    // Proxy descriptor/prototype traps may throw; never expose their payloads.
    throw new BudgetError("INVALID_BUDGET");
  }
}
/** Capture allowed fields synchronously; validate this detached input, never the source. */
export function budgetInputSnapshot<T extends object>(
  source: T,
  fields: readonly (keyof T)[]
): T {
  try {
    const descriptors = budgetRecordDescriptors(source, 32);
    const input = {};
    for (const field of fields) {
      if (!Object.hasOwn(descriptors, field)) continue;
      const value: unknown = descriptors[field as string].value;
      // Optional receipt: undefined means absent. Required fields fail later validation.
      if (value === undefined) continue;
      Object.defineProperty(input, field, {
        value: detachedBudgetJson(value),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return input as T;
  } catch {
    throw new BudgetError("INVALID_BUDGET");
  }
}
export function validateBudgetKey(key: ReservationKey): void {
  budgetPlainRecord(key);
  budgetInteger(key.organizationId);
  if (key.organizationId === 0) throw new BudgetError("INVALID_BUDGET");
  budgetIdentifier(key.invocationKey);
}
export function validateBudgetVector(
  value: BudgetVector,
  oneCall = false
): void {
  budgetPlainRecord(value, BUDGET_DIMENSIONS.length);
  if (Object.keys(value).length !== BUDGET_DIMENSIONS.length)
    throw new BudgetError("INVALID_BUDGET");
  for (const dimension of BUDGET_DIMENSIONS) budgetInteger(value[dimension]);
  if (oneCall && value.calls !== 1) throw new BudgetError("INVALID_BUDGET");
}
export function validateProvisionTenant(input: ProvisionTenant): void {
  budgetPlainRecord(input);
  validateBudgetKey({
    organizationId: input.organizationId,
    invocationKey: input.periodId,
  });
  budgetInteger(input.startsAt);
  budgetInteger(input.endsAt);
  if (input.endsAt <= input.startsAt) throw new BudgetError("INVALID_BUDGET");
  validateBudgetVector(input.limits);
}
export function validateProvisionRun(input: ProvisionRun): void {
  budgetPlainRecord(input);
  validateBudgetKey({
    organizationId: input.organizationId,
    invocationKey: input.runId,
  });
  validateBudgetVector(input.limits);
}
export function validateReserveBudget(input: ReserveBudget): void {
  validateBudgetKey(input);
  budgetIdentifier(input.periodId);
  budgetIdentifier(input.runId);
  budgetDigest(input.requestDigest);
  validateBudgetVector(input.requested, true);
  budgetInteger(input.now);
}
export function canonicalBudgetJson(value: BudgetJson): string {
  if (Array.isArray(value))
    return `[${value.map(canonicalBudgetJson).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalBudgetJson(value[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}
export function normalizedBudgetReceipt(value: unknown): BudgetJson | null {
  if (value === undefined) return null;
  const captured = detachedBudgetJson(value);
  if (
    captured === null ||
    typeof captured !== "object" ||
    Array.isArray(captured)
  )
    throw new BudgetError("INVALID_BUDGET");
  const json = canonicalBudgetJson(captured);
  if (Buffer.byteLength(json, "utf8") > 65536)
    throw new BudgetError("INVALID_BUDGET");
  return JSON.parse(json) as BudgetJson;
}
export function addBudget(a: BudgetVector, b: BudgetVector): BudgetVector {
  validateBudgetVector(a);
  validateBudgetVector(b);
  const result = zeroBudget();
  for (const dimension of BUDGET_DIMENSIONS) {
    const sum = a[dimension] + b[dimension];
    if (!Number.isSafeInteger(sum)) throw new BudgetError("BUDGET_OVERFLOW");
    result[dimension] = sum;
  }
  return result;
}
export function subtractBudget(a: BudgetVector, b: BudgetVector): BudgetVector {
  validateBudgetVector(a);
  validateBudgetVector(b);
  const result = zeroBudget();
  for (const dimension of BUDGET_DIMENSIONS) {
    const difference = a[dimension] - b[dimension];
    if (!Number.isSafeInteger(difference) || difference < 0)
      throw new BudgetError("INVALID_BUDGET");
    result[dimension] = difference;
  }
  return result;
}
export const sameBudget = (a: BudgetVector, b: BudgetVector): boolean =>
  BUDGET_DIMENSIONS.every(dimension => a[dimension] === b[dimension]);
export function assertBudgetCapacity(
  account: Pick<TenantBudget, "limits" | "held" | "consumed">,
  requested: BudgetVector
): void {
  budgetPlainRecord(account);
  validateBudgetVector(account.limits);
  const total = addBudget(addBudget(account.consumed, account.held), requested);
  if (
    BUDGET_DIMENSIONS.some(
      dimension => total[dimension] > account.limits[dimension]
    )
  )
    throw new BudgetError("BUDGET_EXCEEDED");
}
export function assertSameReservation(
  existing: BudgetReservation,
  input: ReserveBudget
): void {
  if (
    existing.organizationId !== input.organizationId ||
    existing.runId !== input.runId ||
    existing.invocationKey !== input.invocationKey ||
    existing.requestDigest !== input.requestDigest ||
    !sameBudget(existing.requested, input.requested)
  )
    throw new BudgetError("REQUEST_CONFLICT");
}
export function settleBudgetReservation(
  reservation: BudgetReservation,
  source: SettleBudget
): BudgetReservation {
  const input = budgetInputSnapshot(source, [
    "organizationId",
    "invocationKey",
    "actual",
    "receiptDigest",
    "receipt",
  ]);
  validateBudgetKey(input);
  validateBudgetVector(input.actual, true);
  budgetDigest(input.receiptDigest);
  const receipt = normalizedBudgetReceipt(input.receipt);
  if (reservation.state === "settled") {
    if (
      !reservation.actual ||
      !sameBudget(reservation.actual, input.actual) ||
      reservation.receiptDigest !== input.receiptDigest ||
      canonicalBudgetJson(reservation.receipt) !== canonicalBudgetJson(receipt)
    )
      throw new BudgetError("SETTLEMENT_CONFLICT");
    return budgetClone(reservation);
  }
  if (reservation.state !== "dispatched" && reservation.state !== "unknown")
    throw new BudgetError("INVALID_STATE");
  return {
    ...budgetClone(reservation),
    state: "settled",
    actual: budgetClone(input.actual),
    receiptDigest: input.receiptDigest,
    receipt,
  };
}
