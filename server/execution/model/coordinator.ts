import { canonicalDigest } from "../activities";
import { assertSameReservation, BudgetError, type BudgetReservation, type BudgetStore, type ReservationKey } from "./budget";
import type {
  CompletionReceipt, CurrentModelContext, ModelInput, ModelProvider, ModelValidationCode, ProviderReceipt,
} from "./contracts";
import { unconfirmedHold, type UnconfirmedHold } from "./unconfirmed";
import { checkCurrent, modelRequestDigest, priceUsage, validateCompletion, validateModelInput, validateModelOutput, validateProviderUsage } from "./validator";

export type CoordinatorCode = "MODEL_DISABLED" | "INVALID_OPTIONS" | "NOT_CURRENT" | "RECEIPT_UNKNOWN";
export class ModelCoordinatorError extends Error {
  constructor(public readonly code: CoordinatorCode) { super(code); this.name = "ModelCoordinatorError"; }
}
export interface InvestigationBudget { periodId: string; maxInputTokens: number; maxOutputTokens: number }
export interface CoordinatorDependencies {
  /** Explicit opt-in for internal synthetic callers; no application activation flag is wired. */
  enabled?: boolean;
  store: BudgetStore;
  provider: ModelProvider;
  current(input: ModelInput): Promise<CurrentModelContext>;
  now(): number;
  timeoutMs: number;
  /**
   * Told once a call first becomes unconfirmed, after that is committed: for
   * the structured log line and the pause alert (createUnconfirmedMonitor's
   * onUnconfirmed). Its failure changes nothing here. The hold is already
   * recorded, and the monitor's periodic run reads the database, not this.
   */
  unconfirmed(hold: UnconfirmedHold): Promise<void> | void;
}
export interface InvestigationResult { reservation: BudgetReservation; receipt: CompletionReceipt | null; replayed: boolean }
const integer = (n: number) => Number.isSafeInteger(n) && n >= 0;
const stableReceipt = (receipt: CompletionReceipt) => ({ ...receipt, disposition: "accepted", errorCode: null });
const knownReceipt = (r: BudgetReservation): CompletionReceipt | null => r.state === "settled" && r.receipt !== null ? r.receipt as unknown as CompletionReceipt : null;
type CapturedReceipt = ProviderReceipt | null;
interface Stop {
  signal: AbortSignal;
  promise: Promise<{ kind: "stopped" }>;
  code(): ModelValidationCode | null;
  close(): void;
}

/** Snapshot measured descriptors synchronously. Invalid output must not erase known charges. */
function captureReceipt(value: ProviderReceipt, input: ModelInput): CapturedReceipt {
  try {
    const usage = validateProviderUsage(value, input);
    let output: unknown = null;
    try { output = validateModelOutput(Object.getOwnPropertyDescriptor(value, "output")?.value, input); }
    catch { /* Keep measured usage; raw output is never retained. */ }
    // validateProviderUsage refused any cached tokens, so both are zero here.
    return Object.freeze({ provider: usage.provider, model: usage.model, providerRequestId: usage.providerRequestId,
      inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, output });
  } catch { return null; }
}

/** Internal contract harness, not an ExecutionRun transition or a financial approval. */
export function createModelCoordinator(deps: CoordinatorDependencies) {
  if (!integer(deps.timeoutMs) || deps.timeoutMs < 1 || deps.timeoutMs > 30000) throw new ModelCoordinatorError("INVALID_OPTIONS");
  if (typeof deps.unconfirmed !== "function") throw new ModelCoordinatorError("INVALID_OPTIONS");
  function enabled() { if (deps.enabled !== true) throw new ModelCoordinatorError("MODEL_DISABLED"); }
  const identity = (i: ModelInput) => ({ organizationId: i.tenantId, invocationKey: i.invocationKey });
  const copyInput = (i: ModelInput) => validateModelInput(i);
  function clock() {
    let now: number;
    try { now = deps.now(); } catch { throw new ModelCoordinatorError("INVALID_OPTIONS"); }
    if (!integer(now)) throw new ModelCoordinatorError("INVALID_OPTIONS");
    return now;
  }
  function stopFor(i: ModelInput, signal?: AbortSignal): Stop {
    const controller = new AbortController();
    let code: ModelValidationCode | null = null;
    let resolve!: (value: { kind: "stopped" }) => void;
    const promise = new Promise<{ kind: "stopped" }>(done => { resolve = done; });
    const stop = (reason: ModelValidationCode) => {
      if (code !== null) return;
      code = reason;
      controller.abort();
      resolve({ kind: "stopped" });
    };
    const cancel = () => stop("CANCELLED");
    signal?.addEventListener("abort", cancel, { once: true });
    const now = clock();
    const timer = setTimeout(() => stop("COMPLETION_TIMEOUT"), Math.min(deps.timeoutMs, Math.max(1, i.deadlineAt - now), Math.max(1, i.leaseUntil - now)));
    if (signal?.aborted) cancel();
    return { signal: controller.signal, promise, code: () => code, close: () => { clearTimeout(timer); signal?.removeEventListener("abort", cancel); } };
  }
  async function observe(i: ModelInput, stop: Stop): Promise<CurrentModelContext> {
    if (stop.code()) return {} as CurrentModelContext;
    const reading = Promise.resolve().then(() => deps.current(i)).then(
      value => ({ kind: "current" as const, value }), () => ({ kind: "missing" as const }),
    );
    const observed = await Promise.race([reading, stop.promise]);
    if (observed.kind !== "current" || stop.code()) return {} as CurrentModelContext;
    try { canonicalDigest(observed.value); return { ...structuredClone(observed.value), now: clock() }; }
    catch { return {} as CurrentModelContext; }
  }
  /** markUnknown with this process's clock, reporting the first transition only. */
  async function markUnknown(key: ReservationKey): Promise<BudgetReservation> {
    const result = await deps.store.markUnknown({ ...key, now: clock() });
    if (result.becameUnconfirmed) {
      try { await deps.unconfirmed(unconfirmedHold(result.reservation, "unknown_outcome")); }
      catch { /* Reporting never changes accounting already committed. */ }
    }
    return result.reservation;
  }
  function replay(prior: BudgetReservation, receipt: CompletionReceipt): InvestigationResult {
    const previous = knownReceipt(prior);
    if (!previous || canonicalDigest(stableReceipt(previous)) !== canonicalDigest(stableReceipt(receipt))) throw new BudgetError("SETTLEMENT_CONFLICT");
    return { reservation: prior, receipt: previous, replayed: true };
  }
  async function ingest(i: ModelInput, captured: CapturedReceipt, stop: Stop): Promise<InvestigationResult> {
    const key = identity(i);
    const prior = await deps.store.get(key.organizationId, key.invocationKey);
    if (!prior) throw new BudgetError("RESERVATION_NOT_FOUND");
    if (prior.requestDigest !== modelRequestDigest(i) || prior.runId !== i.runId) throw new BudgetError("REQUEST_CONFLICT");
    // closed_unconfirmed: counted at its maximum after 24 hours; this receipt replaces that once.
    if (!["dispatched", "unknown", "settled", "closed_unconfirmed"].includes(prior.state)) throw new BudgetError("INVALID_STATE");
    // Lease recovery cannot relabel a dispatched call, even with identical semantic work.
    // A legacy/missing dispatch digest fails closed rather than inventing provenance.
    if (prior.dispatchDigest !== canonicalDigest(i)) throw new BudgetError("REQUEST_CONFLICT");
    if (captured === null) {
      if (prior.state !== "settled") await markUnknown(key);
      throw new ModelCoordinatorError("RECEIPT_UNKNOWN");
    }
    const current = await observe(i, stop);
    let checked = current;
    try { checked = { ...current, now: clock() }; } catch { checked = {} as CurrentModelContext; }
    const result = validateCompletion(captured, i, checked);
    if (result.accounting === "unknown") {
      if (prior.state !== "settled") await markUnknown(key);
      throw new ModelCoordinatorError("RECEIPT_UNKNOWN");
    }
    // The final synchronous stop check is the local acceptance linearization point.
    // SQL commit completion cannot be cancelled/retracted by a later client signal.
    const stopCode = stop.code();
    const receipt: CompletionReceipt = stopCode ? { ...result.receipt, disposition: "stale", errorCode: stopCode } : result.receipt;
    if (prior.state === "settled") return replay(prior, receipt);
    try {
      const reservation = await deps.store.settle({ ...key,
        actual: { costMicros: receipt.costMicroUsd, inputTokens: receipt.inputTokens, outputTokens: receipt.outputTokens, calls: 1 },
        receiptDigest: canonicalDigest(receipt), receipt });
      return { reservation, receipt: knownReceipt(reservation), replayed: false };
    } catch (error) {
      if (!(error instanceof BudgetError) || error.code !== "SETTLEMENT_CONFLICT") throw error;
      // Another ingestion may have committed the same provider facts under a different current observation.
      const committed = await deps.store.get(key.organizationId, key.invocationKey);
      if (!committed || committed.state !== "settled") throw error;
      return replay(committed, receipt);
    }
  }
  async function recordReceipt(value: ModelInput, providerReceipt: ProviderReceipt, signal?: AbortSignal): Promise<InvestigationResult> {
    enabled();
    const input = copyInput(value);
    const captured = captureReceipt(providerReceipt, input); // Before any store/current await.
    const stop = stopFor(input, signal);
    try { return await ingest(input, captured, stop); }
    finally { stop.close(); }
  }
  async function begin(value: ModelInput, source: InvestigationBudget, signal: AbortSignal | undefined, recoveryOnly: boolean): Promise<InvestigationResult> {
    enabled();
    const input = copyInput(value);
    let budget: InvestigationBudget;
    try {
      canonicalDigest(source);
      budget = structuredClone(source);
      if (JSON.stringify(Object.keys(budget).sort()) !== JSON.stringify(["maxInputTokens", "maxOutputTokens", "periodId"])) throw new Error();
    } catch { throw new ModelCoordinatorError("INVALID_OPTIONS"); }
    if (!integer(budget.maxInputTokens) || !integer(budget.maxOutputTokens) || !/^[A-Za-z0-9._:-]{1,160}$/.test(budget.periodId)) throw new ModelCoordinatorError("INVALID_OPTIONS");
    const key = identity(input);
    const admission = { ...key, periodId: budget.periodId, runId: input.runId,
      requestDigest: modelRequestDigest(input), requested: { costMicros: priceUsage(input.prices, budget.maxInputTokens, budget.maxOutputTokens), inputTokens: budget.maxInputTokens, outputTokens: budget.maxOutputTokens, calls: 1 }, now: clock() };
    let reservation: BudgetReservation;
    if (recoveryOnly) {
      const prior = await deps.store.get(key.organizationId, key.invocationKey);
      if (!prior) throw new BudgetError("RESERVATION_NOT_FOUND");
      assertSameReservation(prior, admission);
      reservation = prior;
    } else reservation = await deps.store.reserve(admission);
    if (reservation.state !== "reserved") return { reservation, receipt: knownReceipt(reservation), replayed: true };
    const stop = stopFor(input, signal);
    try {
      const current = await observe(input, stop);
      if (stop.code() || !checkCurrent(input, current).ok) {
        // A stale/failed observation is not an authoritative core closure.
        // attemptClosure may release only after finishedAt is durable; never
        // infer closure from a timed-out authority read.
        throw new ModelCoordinatorError("NOT_CURRENT");
      }
      const dispatchDigest = canonicalDigest(input);
      const grant = await deps.store.dispatch({ ...key, dispatchDigest, now: clock() });
      if (!grant.dispatchGranted) return { reservation: grant.reservation, receipt: knownReceipt(grant.reservation), replayed: true };
      if (grant.reservation.dispatchDigest !== dispatchDigest) throw new BudgetError("REQUEST_CONFLICT");
      const unknown = () => ({ kind: "unknown" as const });
      const called = Promise.resolve().then(() => {
        if (stop.code() || clock() >= input.deadlineAt || clock() >= input.leaseUntil) return unknown();
        return deps.provider.invoke(input, stop.signal, Object.freeze({ maxInputTokens: budget.maxInputTokens, maxOutputTokens: budget.maxOutputTokens, promptCaching: "off" as const })).then(
          receipt => ({ kind: "receipt" as const, captured: captureReceipt(receipt, input) }), unknown,
        );
      }).catch(unknown);
      const response = await Promise.race([called, stop.promise]);
      if (response.kind !== "receipt") {
        const held = await markUnknown(key);
        return { reservation: held, receipt: knownReceipt(held), replayed: false };
      }
      try { return await ingest(input, response.captured, stop); }
      catch (error) {
        if (!(error instanceof ModelCoordinatorError) || error.code !== "RECEIPT_UNKNOWN") throw error;
        const held = await deps.store.get(key.organizationId, key.invocationKey);
        if (!held) throw error;
        return { reservation: held, receipt: knownReceipt(held), replayed: false };
      }
    } finally { stop.close(); }
  }
  async function investigate(value: ModelInput, source: InvestigationBudget, signal?: AbortSignal): Promise<InvestigationResult> {
    return begin(value, source, signal, false);
  }
  /** Explicit single-hold recovery: no admission, scan, age release, route, or sweeper registration.
   * Only an authoritative matching current observation can attempt the store's reserved->dispatched CAS.
   * Dispatched/unknown/settled/closed_unconfirmed holds are replayed, never redispatched or released.
   * The 24-hour close in unconfirmed.ts is not a release: it counts the hold at its maximum.
   * This retries the same attempt's checkpoint, not a core takeover. A new attempt
   * has its own invocation key; attemptClosure reconciles the old closed hold.
   */
  async function recoverReserved(value: ModelInput, source: InvestigationBudget, signal?: AbortSignal): Promise<InvestigationResult> {
    return begin(value, source, signal, true);
  }
  return { investigate, recordReceipt, recoverReserved };
}
