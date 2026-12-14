import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PrivacyArtifactIntegrityError,
  SHOPIFY_PRIVACY_ARTIFACT_DISCARDING,
  SHOPIFY_PRIVACY_UPLOAD_DEADLINE_MS,
  SHOPIFY_PRIVACY_UPLOAD_SETTLE_MS,
  ShopifyPrivacyJobNotClaimableError,
  authorizeAndReadPrivacyArtifact,
  canonicalShopifyOrderGid,
  confirmPrivacyArtifactDelivery,
  confirmPrivacyArtifactDeliveryWithRetry,
  cleanupExpiredShopifyPrivacyArtifacts,
  dispatchShopifyPrivacyOutbox,
  handleShopifyPrivacyJob,
  mayDownloadShopifyPrivacyArtifact,
  serializeShopifyPrivacyArtifact,
  type AuthorizedPrivacyArtifact,
  type PrivacyDownloadActor,
} from "./privacyCompletion";
import { QueueOperationTimeoutError } from "../../jobQueue";
import { rowOf, scriptedDb } from "./scriptedDb.testkit";

/** The uploaded export as text — the upload dependency takes `string | Uint8Array`. */
const asText = (data: string | Uint8Array) => (typeof data === "string" ? data : Buffer.from(data).toString("utf8"));

const JOBS = "shopify_privacy_data_request_jobs";
const OUTBOX = "shopify_privacy_queue_outbox";
const REQUESTS = "shopify_privacy_requests";
const SELECTORS = "shopify_privacy_request_selectors";
const STORES = "shopify_connector_stores";
const ARTIFACTS = "shopify_privacy_artifacts";
const USERS = "users";
const TXNS = "transactions";
const MATCHES = "matches";
const EXCEPTIONS = "exceptions";
const ANOMALIES = "anomaly_scores";
const AUDIT = "audit_logs";
const NOW = new Date("2026-09-25T12:00:00.000Z");
const LATER = new Date("2026-09-25T13:00:00.000Z");

const JOB = {
  requestId: 901,
  organizationId: 42,
  storeId: 7,
  attempts: 1,
  manifestVersion: 1,
};
const STORE = { id: 7, organizationId: 42, claimedByUserId: 9 };
const ADMIN = { id: 9 };
const SELECTOR_ROWS = [
  { resourceType: "customer", position: 0, externalIdEnc: "enc-customer" },
  { resourceType: "order", position: 0, externalIdEnc: "enc-order-501" },
];
const UUIDS = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
  "33333333-3333-4333-8333-333333333333",
];

function uuidSequence() {
  let index = 0;
  return () => UUIDS[index++] ?? "44444444-4444-4444-8444-444444444444";
}

function artifactRow(recordsFound: number, status: "writing" | "ready" = "writing") {
  return {
    requestId: 901,
    organizationId: 42,
    storeId: 7,
    publicId: UUIDS[1],
    schemaVersion: 1,
    artifactKind: recordsFound ? "order_evidence" : "zero_record_attestation",
    objectKey: `org/42/privacy/shopify/901/${UUIDS[2]}.json`,
    sha256: status === "ready" ? "a".repeat(64) : null,
    sizeBytes: status === "ready" ? 123 : null,
    recordsFound,
    zeroReasonCode: recordsFound ? null : "no_customer_profile_fields_and_no_requested_orders_found",
    status,
    recipientUserId: 9,
    deliveryChannel: "authenticated_portal",
    deliveryStatus: "pending",
    deliveryAcceptedAt: null,
    generatedAt: NOW,
    expiresAt: new Date(NOW.getTime() + 86_400_000),
    downloadedAt: null,
    deletedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function baseWorkerScript(overrides: Parameters<typeof scriptedDb>[0] = {}) {
  return scriptedDb({
    select: {
      [JOBS]: [[JOB]],
      [REQUESTS]: [[{ id: 901 }]],
      [STORES]: [[STORE]],
      [USERS]: [[ADMIN]],
      [SELECTORS]: [SELECTOR_ROWS],
      ...(overrides.select ?? {}),
    },
    update: overrides.update,
    insert: overrides.insert,
    delete: overrides.delete,
    // The tenant is not being redacted: read (and, at the final write, locked)
    // before any tenant data is created.
    standing: { organizations: [{ deletionState: "active" }], ...overrides.standing },
  });
}

beforeEach(() => vi.clearAllMocks());

describe("Shopify privacy outbox recovery", () => {
  it("should recover committed admission using only kind and internal job id", async () => {
    const fake = scriptedDb({
      select: { [OUTBOX]: [[{ id: 77, kind: "customer_request", jobId: 901, attempts: 0 }]] },
    });
    const enqueue = vi.fn<(payload: { kind: string; jobId: number }, attempt: number) => Promise<void>>(async () => {});

    const result = await dispatchShopifyPrivacyOutbox({
      db: fake.db as never,
      now: () => NOW,
      uuid: uuidSequence(),
      enqueue,
    });

    expect(result).toEqual({ scanned: 1, dispatched: 1, failed: 0 });
    // The dispatch attempt makes the queue entry unique per dispatch.
    expect(enqueue).toHaveBeenCalledWith({ kind: "customer_request", jobId: 901 }, 1);
    expect(Object.keys(enqueue.mock.calls[0][0])).toEqual(["kind", "jobId"]);
    expect(JSON.stringify(enqueue.mock.calls[0][0])).not.toMatch(/organization|store|shop|domain|selector|hash|url/i);
    expect(fake.writes("update", OUTBOX).at(-1)?.data).toMatchObject({ status: "dispatched" });
  });

  it("should let only one competing claim publish and recover an expired dispatch lease", async () => {
    const candidate = { id: 77, kind: "customer_request", jobId: 901, attempts: 1 };
    const fake = scriptedDb({
      select: { [OUTBOX]: [[candidate, candidate]] },
      // Re-arm sweep (nothing stranded), first claim, its ack, the competing claim.
      update: { [OUTBOX]: [0, 1, 1, 0] },
    });
    const enqueue = vi.fn<(payload: { kind: string; jobId: number }, attempt: number) => Promise<void>>(async () => {});

    const result = await dispatchShopifyPrivacyOutbox({
      db: fake.db as never,
      now: () => LATER,
      uuid: uuidSequence(),
      enqueue,
    });

    expect(result.dispatched).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const claim = fake.writes("update", OUTBOX).find((op) => rowOf(op)?.status === "dispatching");
    expect(claim?.where?.params).toContain("dispatching");
  });

  it("should persist a bounded retryable queue failure and never mark it dispatched", async () => {
    const fake = scriptedDb({
      select: { [OUTBOX]: [[{ id: 77, kind: "customer_request", jobId: 901, attempts: 0 }]] },
    });
    const result = await dispatchShopifyPrivacyOutbox({
      db: fake.db as never,
      now: () => NOW,
      uuid: uuidSequence(),
      enqueue: vi.fn(async () => { throw new Error("contains-sensitive-provider-value"); }),
    });

    expect(result.failed).toBe(1);
    const failure = fake.writes("update", OUTBOX).at(-1)?.data;
    expect(failure).toMatchObject({ status: "failed_retryable", failureCode: "durable_queue_unavailable" });
    expect(JSON.stringify(failure)).not.toContain("contains-sensitive-provider-value");
    expect(fake.committed().flatMap((op) => Object.values(op.data ?? {}))).not.toContain("contains-sensitive-provider-value");
  });

  it("does not mutate job or parent state when a stale outbox dispatcher loses its lease", async () => {
    const fake = scriptedDb({
      select: { [OUTBOX]: [[{ id: 77, kind: "customer_request", jobId: 901, attempts: 0 }]] },
      // Stranded-dispatch re-arm first (nothing to re-arm), then the claim
      // succeeds, then the failure write loses because another dispatcher has
      // already advanced the outbox delivery state.
      update: { [OUTBOX]: [0, 1, 0] },
    });

    const result = await dispatchShopifyPrivacyOutbox({
      db: fake.db as never,
      now: () => NOW,
      uuid: uuidSequence(),
      enqueue: vi.fn(async () => { throw new Error("ambiguous durable queue response"); }),
    });

    expect(result).toEqual({ scanned: 1, dispatched: 0, failed: 1 });
    expect(fake.writes("update", JOBS)).toEqual([]);
    expect(fake.writes("update", REQUESTS)).toEqual([]);
  });

  it("should keep an acknowledged request dispatchable after repeated queue failures", async () => {
    const fake = scriptedDb({
      select: {
        [OUTBOX]: [
          [{ id: 77, kind: "customer_request", jobId: 901, attempts: 5 }],
          [{ id: 77, kind: "customer_request", jobId: 901, attempts: 6 }],
        ],
      },
    });
    const enqueue = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("temporary durable queue outage"))
      .mockResolvedValueOnce();

    const failed = await dispatchShopifyPrivacyOutbox({
      db: fake.db as never,
      now: () => NOW,
      uuid: uuidSequence(),
      enqueue,
    });
    const recovered = await dispatchShopifyPrivacyOutbox({
      db: fake.db as never,
      now: () => LATER,
      uuid: uuidSequence(),
      enqueue,
    });

    expect(failed).toEqual({ scanned: 1, dispatched: 0, failed: 1 });
    expect(recovered).toEqual({ scanned: 1, dispatched: 1, failed: 0 });
    const writes = fake.writes("update", OUTBOX).map((operation) => operation.data);
    expect(writes).toContainEqual(expect.objectContaining({ status: "failed_retryable", failureCode: "durable_queue_unavailable" }));
    expect(writes).toContainEqual(expect.objectContaining({ status: "dispatched" }));
    expect(writes.map((write) => (write as Record<string, unknown> | null)?.status)).not.toContain("failed_terminal");
  });

  it("should recover customer-redaction work with the same non-sensitive queue contract", async () => {
    const fake = scriptedDb({
      select: { [OUTBOX]: [[{ id: 78, kind: "customer_redact", jobId: 902, attempts: 0 }]] },
    });
    const enqueue = vi.fn<(payload: { kind: string; jobId: number }, attempt: number) => Promise<void>>(async () => {});

    const result = await dispatchShopifyPrivacyOutbox({
      db: fake.db as never,
      now: () => NOW,
      uuid: uuidSequence(),
      enqueue,
    });

    expect(result).toEqual({ scanned: 1, dispatched: 1, failed: 0 });
    expect(enqueue).toHaveBeenCalledWith({ kind: "customer_redact", jobId: 902 }, 1);
    expect(Object.keys(enqueue.mock.calls[0][0])).toEqual(["kind", "jobId"]);
    expect(JSON.stringify(enqueue.mock.calls[0][0])).not.toMatch(/organization|store|shop|domain|selector|hash|url/i);
    expect(fake.writes("update", OUTBOX).at(-1)?.data).toMatchObject({ status: "dispatched" });
  });

  it("should recover shop-redaction work after a crash using only its internal job id", async () => {
    const fake = scriptedDb({
      select: { [OUTBOX]: [[{ id: 79, kind: "shop_redact", jobId: 903, attempts: 0 }]] },
    });
    const enqueue = vi.fn<(payload: { kind: string; jobId: number }, attempt: number) => Promise<void>>(async () => {});

    const result = await dispatchShopifyPrivacyOutbox({
      db: fake.db as never,
      now: () => NOW,
      uuid: uuidSequence(),
      enqueue,
    });

    expect(result).toEqual({ scanned: 1, dispatched: 1, failed: 0 });
    expect(enqueue).toHaveBeenCalledWith({ kind: "shop_redact", jobId: 903 }, 1);
    expect(Object.keys(enqueue.mock.calls[0][0])).toEqual(["kind", "jobId"]);
    expect(JSON.stringify(enqueue.mock.calls[0][0])).not.toMatch(/organization|storeId|domain|webhook|hash|payload/i);
    expect(fake.writes("update", OUTBOX).at(-1)?.data).toMatchObject({ status: "dispatched" });
  });
});

describe("Shopify data-request execution", () => {
  it("should map only canonical decimal selectors to exact Order GIDs", () => {
    expect(canonicalShopifyOrderGid("501")).toBe("gid://shopify/Order/501");
    for (const invalid of ["0", "-1", "+1", "01", "1.0", " 1", "gid://shopify/Order/1"]) {
      expect(canonicalShopifyOrderGid(invalid)).toBeNull();
    }
  });

  it("should create a field-minimized positive export under a private org key", async () => {
    const fake = baseWorkerScript({
      select: {
        [JOBS]: [[JOB]], [REQUESTS]: [[{ id: 901 }]], [STORES]: [[STORE]], [USERS]: [[ADMIN]],
        [SELECTORS]: [SELECTOR_ROWS],
        [TXNS]: [[{
          id: 3001,
          providerOrderGid: "gid://shopify/Order/501",
          displayName: "#1001",
          amount: "125.50",
          currency: "USD",
          orderCurrency: "USD",
          createdAt: new Date("2026-09-20T10:00:00Z"),
          processedAt: new Date("2026-09-20T10:05:00Z"),
          updatedAt: new Date("2026-09-20T11:00:00Z"),
          cancelledAt: null,
          financialStatus: "PAID",
          reconciliationStatus: "unmatched",
          debitCredit: "credit",
          isReversal: false,
          matchId: null,
          rawData: null,
        }]],
        [MATCHES]: [[]], [EXCEPTIONS]: [[]], [ANOMALIES]: [[]], [AUDIT]: [[]],
        [ARTIFACTS]: [[], [artifactRow(1)]],
      },
    });
    const putObject = vi.fn<(key: string, bytes: string | Uint8Array, contentType?: string) => Promise<{ key: string; url: string }>>(
      async (key) => ({ key, url: "must-not-persist" }),
    );

    await handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      {
        db: fake.db as never,
        now: () => NOW,
        uuid: uuidSequence(),
        decrypt: vi.fn(async (_org, value) => value === "enc-customer" ? "41" : "501"),
        putObject,
      },
    );

    expect(putObject).toHaveBeenCalledTimes(1);
    const [key, bytes] = putObject.mock.calls[0];
    expect(key).toMatch(/^org\/42\/privacy\/shopify\/901\/[0-9a-f-]+\.json$/);
    const document = JSON.parse(asText(bytes));
    expect(document).toEqual({
      schema: "reconcileai.shopify.customer_data_request",
      version: 1,
      generatedAt: NOW.toISOString(),
      result: "order_evidence",
      recordsFound: 1,
      orders: [{
        providerOrderGid: "gid://shopify/Order/501",
        displayName: "#1001",
        amount: "125.50",
        currency: "USD",
        orderCurrency: "USD",
        createdAt: "2026-09-20T10:00:00.000Z",
        processedAt: "2026-09-20T10:05:00.000Z",
        updatedAt: "2026-09-20T11:00:00.000Z",
        cancelledAt: null,
        financialStatus: "PAID",
        reconciliationStatus: "unmatched",
        debitCredit: "credit",
        isReversal: false,
      }],
    });
    for (const forbidden of ["organizationId", "storeId", "userId", "channelId", "batchId", "matchId", "rawData", "customerId", "selector", "token", "url"]) {
      expect(asText(bytes)).not.toContain(forbidden);
    }
    expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({ status: "awaiting_delivery", recordsFound: 1 });
    expect(fake.writes("update", REQUESTS).at(-1)?.data).toMatchObject({ status: "awaiting_delivery" });
    expect(fake.committed().flatMap((op) => Object.values(op.data ?? {}))).not.toContain("must-not-persist");
    expect(fake.ops.find((op) => op.kind === "select" && op.table === TXNS)?.where?.params).toEqual(
      expect.arrayContaining([42, 7, "gid://shopify/Order/501"]),
    );
  });

  it("should produce an explicit zero-record attestation rather than a silent completion", async () => {
    const fake = baseWorkerScript({
      select: {
        [JOBS]: [[JOB]], [REQUESTS]: [[{ id: 901 }]], [STORES]: [[STORE]], [USERS]: [[ADMIN]],
        [SELECTORS]: [SELECTOR_ROWS], [TXNS]: [[]], [ARTIFACTS]: [[], [artifactRow(0)]],
      },
    });
    const putObject = vi.fn<(key: string, bytes: string | Uint8Array, contentType?: string) => Promise<{ key: string; url: string }>>(
      async (key) => ({ key, url: "unused" }),
    );

    await handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      {
        db: fake.db as never,
        now: () => NOW,
        uuid: uuidSequence(),
        decrypt: vi.fn(async (_org, value) => value === "enc-customer" ? "41" : "501"),
        putObject,
      },
    );

    const document = JSON.parse(asText(putObject.mock.calls[0][1]));
    expect(document).toMatchObject({
      version: 1,
      result: "zero_record_attestation",
      recordsFound: 0,
      reasonCode: "no_customer_profile_fields_and_no_requested_orders_found",
      selectorDisposition: "deleted_after_authenticated_delivery",
    });
    expect(fake.writes("update", REQUESTS).at(-1)?.data).toMatchObject({ status: "awaiting_delivery" });
    expect(fake.writes("update", REQUESTS).some((op) => rowOf(op)?.status === "completed")).toBe(false);
  });

  it("should block selected orders with downstream evidence and create no artifact", async () => {
    const fake = baseWorkerScript({
      select: {
        [JOBS]: [[JOB]], [REQUESTS]: [[{ id: 901 }]], [STORES]: [[STORE]], [USERS]: [[ADMIN]],
        [SELECTORS]: [SELECTOR_ROWS],
        [TXNS]: [[{
          id: 3001, providerOrderGid: "gid://shopify/Order/501", displayName: "#1001", amount: "1.00",
          currency: "USD", orderCurrency: "USD", createdAt: NOW, processedAt: null, updatedAt: NOW,
          cancelledAt: null, financialStatus: "PAID", reconciliationStatus: "matched", debitCredit: "credit",
          isReversal: false, matchId: 88, rawData: null,
        }]],
      },
    });
    const putObject = vi.fn();

    await handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      { db: fake.db as never, now: () => NOW, uuid: uuidSequence(), decrypt: vi.fn(async (_o, v) => v === "enc-customer" ? "41" : "501"), putObject },
    );

    expect(putObject).not.toHaveBeenCalled();
    expect(fake.writes("insert", ARTIFACTS)).toEqual([]);
    expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({
      status: "blocked_dependency",
      failureCode: "downstream_evidence_present",
    });
  });

  it("should preserve tenant/store isolation in the only business-row lookup", async () => {
    const fake = baseWorkerScript({
      select: {
        [JOBS]: [[JOB]], [REQUESTS]: [[{ id: 901 }]], [STORES]: [[STORE]], [USERS]: [[ADMIN]],
        [SELECTORS]: [SELECTOR_ROWS], [TXNS]: [[]], [ARTIFACTS]: [[], [artifactRow(0)]],
      },
    });
    await handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      { db: fake.db as never, now: () => NOW, uuid: uuidSequence(), decrypt: vi.fn(async (_o, v) => v === "enc-customer" ? "41" : "501"), putObject: vi.fn(async (key) => ({ key, url: "unused" })) },
    );
    const lookup = fake.ops.find((op) => op.kind === "select" && op.table === TXNS);
    expect(lookup?.where?.params).toEqual(expect.arrayContaining([42, 7, "gid://shopify/Order/501"]));
    expect(lookup?.where?.sql).not.toMatch(/email|name|description|counterparty|rawData|json/i);
  });

  it("should use manual review when no verified active claiming admin exists", async () => {
    const fake = baseWorkerScript({
      select: {
        [JOBS]: [[JOB]], [REQUESTS]: [[{ id: 901 }]], [STORES]: [[{ ...STORE, claimedByUserId: null }]],
      },
    });
    await handleShopifyPrivacyJob({ kind: "customer_request", jobId: 901 }, { db: fake.db as never, now: () => NOW, uuid: uuidSequence() });
    expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({
      status: "manual_review",
      failureCode: "merchant_admin_unavailable",
    });
    expect(fake.writes("update", REQUESTS).some((op) => rowOf(op)?.status === "completed")).toBe(false);
  });

  it("should bound selector failures without leaking decrypted values or becoming completed", async () => {
    const fake = baseWorkerScript();
    await handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      { db: fake.db as never, now: () => NOW, uuid: uuidSequence(), decrypt: vi.fn(async (_o, value) => value === "enc-customer" ? "41" : "sensitive-bad-value") },
    );
    const persistedValues = fake.committed().flatMap((op) => Object.values(op.data ?? {}));
    expect(persistedValues).not.toContain("sensitive-bad-value");
    expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({ status: "manual_review", failureCode: "selector_integrity_failed" });
    expect(persistedValues).not.toContain("completed");
  });

  it("should be idempotent when a completed or concurrently leased job cannot be claimed", async () => {
    const fake = scriptedDb({ update: { [JOBS]: [0] } });
    const putObject = vi.fn();
    await handleShopifyPrivacyJob({ kind: "customer_request", jobId: 901 }, { db: fake.db as never, putObject });
    expect(putObject).not.toHaveBeenCalled();
    expect(fake.writes("insert", ARTIFACTS)).toEqual([]);
    expect(fake.writes("update", REQUESTS)).toEqual([]);
  });

  it("does not let a stale worker overwrite the parent with manual review after lease loss", async () => {
    const fake = baseWorkerScript({
      select: { [STORES]: [[{ ...STORE, claimedByUserId: null }]] },
      update: { [JOBS]: [1, 0] },
    });

    await handleShopifyPrivacyJob({ kind: "customer_request", jobId: 901 }, { db: fake.db as never, now: () => NOW });

    expect(fake.writes("update", REQUESTS)).toEqual([]);
  });

  it("does not let a stale worker overwrite the parent with a failure after lease loss", async () => {
    const fake = baseWorkerScript({
      select: { [TXNS]: [[]], [ARTIFACTS]: [[], [artifactRow(0)]] },
      update: { [JOBS]: [1, 0] },
    });

    // The lease belongs to a newer executor now: this worker stops quietly
    // (a throw would only make the queue re-run work it no longer owns).
    await expect(handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      {
        db: fake.db as never,
        now: () => NOW,
        uuid: uuidSequence(),
        decrypt: vi.fn(async (_o, value) => value === "enc-customer" ? "41" : "501"),
        putObject: vi.fn(async () => { throw new Error("storage failed"); }),
      },
    )).resolves.toBeUndefined();

    expect(fake.writes("update", REQUESTS)).toEqual([]);
  });

  it("does not let a stale worker advertise an artifact as ready after lease loss", async () => {
    const fake = baseWorkerScript({
      select: { [TXNS]: [[]], [ARTIFACTS]: [[], [artifactRow(0)]] },
      update: { [JOBS]: [1, 0] },
    });

    await handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      {
        db: fake.db as never,
        now: () => NOW,
        uuid: uuidSequence(),
        decrypt: vi.fn(async (_o, value) => value === "enc-customer" ? "41" : "501"),
        putObject: vi.fn(async (key) => ({ key, url: "unused" })),
      },
    );

    expect(fake.writes("update", REQUESTS)).toEqual([]);
  });

  it("should never convert a retryable worker failure into completion", async () => {
    const fake = baseWorkerScript({ select: { [JOBS]: [[JOB]], [REQUESTS]: [[{ id: 901 }]], [STORES]: [[STORE]], [USERS]: [[ADMIN]], [SELECTORS]: [SELECTOR_ROWS], [TXNS]: [[]], [ARTIFACTS]: [[], [artifactRow(0)]] } });
    await expect(handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      { db: fake.db as never, now: () => NOW, uuid: uuidSequence(), decrypt: vi.fn(async (_o, v) => v === "enc-customer" ? "41" : "501"), putObject: vi.fn(async () => { throw new Error("secret-provider-error"); }) },
    )).rejects.toThrow("retry required");
    const persistedValues = fake.committed().flatMap((op) => Object.values(op.data ?? {}));
    expect(persistedValues).not.toContain("secret-provider-error");
    expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({ status: "failed_retryable", failureCode: "worker_failed" });
    expect(persistedValues).not.toContain("completed");
  });

  /**
   * A staff retry removes a deleted export's record once every upload of it
   * must have ended (privacyOperations.ts). That holds only if an upload cannot
   * run on indefinitely.
   */
  describe("when an export upload hangs", () => {
    afterEach(() => vi.useRealTimers());

    it("should abandon it at the deadline and leave the job to try again", async () => {
      vi.useFakeTimers();
      const fake = baseWorkerScript({ select: { [JOBS]: [[JOB]], [REQUESTS]: [[{ id: 901 }]], [STORES]: [[STORE]], [USERS]: [[ADMIN]], [SELECTORS]: [SELECTOR_ROWS], [TXNS]: [[]], [ARTIFACTS]: [[], [artifactRow(0)]] } });
      let signal: AbortSignal | undefined;
      const putObject = vi.fn(
        (_key: string, _bytes: unknown, _type?: string, options?: { abortSignal?: AbortSignal }) =>
          new Promise<{ key: string }>((_resolve, reject) => {
            signal = options?.abortSignal;
            signal?.addEventListener("abort", () => reject(signal?.reason));
          }),
      );
      const run = handleShopifyPrivacyJob(
        { kind: "customer_request", jobId: 901 },
        { ...workerDeps(fake, putObject) },
      );
      const settled = expect(run).rejects.toThrow("retry required");

      await vi.advanceTimersByTimeAsync(SHOPIFY_PRIVACY_UPLOAD_DEADLINE_MS - 1);
      expect(putObject).toHaveBeenCalledTimes(1);
      expect(signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await settled;
      expect(signal?.aborted).toBe(true);
      expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({ status: "failed_retryable", failureCode: "worker_failed" });
      expect(fake.writes("update", ARTIFACTS).filter((write) => rowOf(write)?.status === "ready")).toEqual([]);
    });

    it("should leave no timer running once an attempt has finished", async () => {
      vi.useFakeTimers();
      const fake = zeroRecordRun();
      await handleShopifyPrivacyJob({ kind: "customer_request", jobId: 901 }, workerDeps(fake));
      expect(vi.getTimerCount()).toBe(0);
    });

    it("should wait out the deadline and a margin before an upload is counted as over", () => {
      expect(SHOPIFY_PRIVACY_UPLOAD_SETTLE_MS).toBeGreaterThanOrEqual(SHOPIFY_PRIVACY_UPLOAD_DEADLINE_MS + 60_000);
    });
  });
});

const zeroRecordRun = (update: Record<string, Array<number | Error>> = {}) =>
  baseWorkerScript({
    select: {
      [JOBS]: [[JOB]], [REQUESTS]: [[{ id: 901 }]], [STORES]: [[STORE]], [USERS]: [[ADMIN]],
      [SELECTORS]: [SELECTOR_ROWS], [TXNS]: [[]], [ARTIFACTS]: [[], [artifactRow(0)]],
    },
    update,
  });

const workerDeps = (fake: ReturnType<typeof scriptedDb>, putObject: unknown = vi.fn(async (key: string) => ({ key }))) => ({
  db: fake.db as never,
  now: () => NOW,
  uuid: uuidSequence(),
  decrypt: vi.fn(async (_org: number, value: string) => (value === "enc-customer" ? "41" : "501")),
  putObject: putObject as never,
});

describe("when a worker's lease was taken over by another worker", () => {
  it("should not regress the request on failure — the owning worker may already have delivered it", async () => {
    // Claim succeeds; the lease-guarded failure write then matches nothing.
    const fake = zeroRecordRun({ [JOBS]: [1, 0] });
    await expect(
      handleShopifyPrivacyJob(
        { kind: "customer_request", jobId: 901 },
        workerDeps(fake, vi.fn(async () => { throw new Error("storage down"); })),
      ),
    ).resolves.toBeUndefined();
    expect(fake.writes("update", REQUESTS).map((op) => rowOf(op)?.status)).toEqual([]);
  });

  it("should not move the request to manual review when the job did not move", async () => {
    const fake = baseWorkerScript({
      select: { [JOBS]: [[JOB]], [REQUESTS]: [[{ id: 901 }]], [STORES]: [[{ ...STORE, claimedByUserId: null }]] },
      update: { [JOBS]: [1, 0] },
    });
    await handleShopifyPrivacyJob({ kind: "customer_request", jobId: 901 }, workerDeps(fake));
    expect(fake.writes("update", REQUESTS)).toEqual([]);
  });

  it("should roll back its ready state rather than mark a request it no longer owns", async () => {
    // Claim succeeds; the lease-guarded awaiting_delivery write matches nothing.
    const fake = zeroRecordRun({ [JOBS]: [1, 0] });
    await expect(
      handleShopifyPrivacyJob({ kind: "customer_request", jobId: 901 }, workerDeps(fake)),
    ).resolves.toBeUndefined();
    expect(fake.writes("update", REQUESTS).some((op) => rowOf(op)?.status === "awaiting_delivery")).toBe(false);
  });
});

describe("when a queued job cannot be claimed", () => {
  it("should stay scheduled while the job still owes work, instead of settling the queue entry", async () => {
    for (const status of ["processing", "failed_retryable", "received"]) {
      const fake = scriptedDb({ update: { [JOBS]: [0] }, select: { [JOBS]: [[{ status }]] } });
      await expect(
        handleShopifyPrivacyJob({ kind: "customer_request", jobId: 901 }, { db: fake.db as never, now: () => NOW }),
      ).rejects.toBeInstanceOf(ShopifyPrivacyJobNotClaimableError);
    }
  });

  it("should settle quietly once the job owes nothing more", async () => {
    for (const status of ["awaiting_delivery", "completed", "manual_review", "failed_terminal"]) {
      const fake = scriptedDb({ update: { [JOBS]: [0] }, select: { [JOBS]: [[{ status }]] } });
      await expect(
        handleShopifyPrivacyJob({ kind: "customer_request", jobId: 901 }, { db: fake.db as never, now: () => NOW }),
      ).resolves.toBeUndefined();
    }
  });
});

describe("when the queue settled a dispatch but the job still owes work", () => {
  it("should re-arm the outbox from the job's database state on every recovery sweep", async () => {
    const fake = scriptedDb();
    await dispatchShopifyPrivacyOutbox({ db: fake.db as never, now: () => LATER, uuid: uuidSequence(), enqueue: vi.fn(async () => {}) });

    const rearm = fake.writes("update", OUTBOX)[0];
    expect(rearm?.data).toEqual({ status: "pending", nextAttemptAt: null, failureCode: null });
    // Only a dispatched row, dispatched longer ago than a lease, whose job is claimable now.
    // (LATER is 13:00; a lease is five minutes.)
    expect(rearm?.where?.params).toEqual(expect.arrayContaining(["dispatched", "2026-09-25 12:55:00.000"]));
    expect(rearm?.where?.sql).toMatch(/exists \(select 1 from `shopify_privacy_data_request_jobs`/i);
    expect(rearm?.where?.params).toEqual(expect.arrayContaining(["received", "failed_retryable", "processing"]));
    // Every kind, each against its OWN job table: a customer-redaction dispatch
    // whose worker died is re-armed from its own job's state, not the data
    // request table's (where it has no row, so it was never re-armed).
    expect(rearm?.where?.params).toEqual(expect.arrayContaining(["customer_request", "customer_redact", "shop_redact"]));
    expect(rearm?.where?.sql).toMatch(/exists \(select 1 from `shopify_privacy_customer_redaction_jobs`/i);
    // A shop-redaction row names the job's own id, not a request id.
    expect(rearm?.where?.sql).toMatch(/`shopify_shop_redaction_jobs`\.`id` = `shopify_privacy_queue_outbox`\.`jobId`/i);
  });
});

describe("privacy artifact authorization and lifecycle", () => {
  const artifact: AuthorizedPrivacyArtifact = {
    requestId: 901,
    organizationId: 42,
    storeId: 7,
    objectKey: `org/42/privacy/shopify/901/${UUIDS[2]}.json`,
    expiresAt: new Date("2026-09-26T12:00:00Z"),
    recipientUserId: 9,
    claimedByUserId: 9,
    status: "ready",
    deliveryStatus: "pending",
    schemaVersion: 1,
    sha256: "a".repeat(64),
    sizeBytes: 123,
    jobStatus: "awaiting_delivery",
    organizationDeletionState: "active",
    storeStatus: "active",
  };
  const actor: PrivacyDownloadActor = { id: 9, organizationId: 42, role: "admin", isActive: true };

  it("should deny logged-out, cross-tenant, non-admin, inactive, non-claimant and expired access", () => {
    expect(mayDownloadShopifyPrivacyArtifact(null, artifact, NOW)).toBe(false);
    expect(mayDownloadShopifyPrivacyArtifact({ ...actor, organizationId: 43 }, artifact, NOW)).toBe(false);
    expect(mayDownloadShopifyPrivacyArtifact({ ...actor, role: "operations" }, artifact, NOW)).toBe(false);
    expect(mayDownloadShopifyPrivacyArtifact({ ...actor, isActive: false }, artifact, NOW)).toBe(false);
    expect(mayDownloadShopifyPrivacyArtifact({ ...actor, id: 10 }, artifact, NOW)).toBe(false);
    expect(mayDownloadShopifyPrivacyArtifact(actor, { ...artifact, expiresAt: NOW }, NOW)).toBe(false);
    expect(mayDownloadShopifyPrivacyArtifact(actor, { ...artifact, sha256: null }, NOW)).toBe(false);
  });

  describe("when the export is not on offer", () => {
    // Greptile #161: an export `ready` from an attempt that crashed before its
    // final transition was served, then discarded by the shop fence — bytes in
    // a merchant's hands that the system no longer knew about.
    it("should allow the claimant only while the job awaits delivery", () => {
      expect(mayDownloadShopifyPrivacyArtifact(actor, artifact, NOW)).toBe(true);
      for (const jobStatus of ["received", "processing", "failed_retryable", "blocked_dependency", "manual_review", "completed"]) {
        expect(mayDownloadShopifyPrivacyArtifact(actor, { ...artifact, jobStatus }, NOW)).toBe(false);
      }
    });

    it("should refuse once shop/redact has fenced the organisation or the store", () => {
      expect(mayDownloadShopifyPrivacyArtifact(actor, { ...artifact, organizationDeletionState: "redacting" }, NOW)).toBe(false);
      expect(mayDownloadShopifyPrivacyArtifact(actor, { ...artifact, storeStatus: "redacting" }, NOW)).toBe(false);
    });
  });

  describe("when the claimant downloads an export", () => {
    const bytes = Buffer.from(`${JSON.stringify({ result: "zero_record_attestation" })}\n`, "utf8");
    const stored: AuthorizedPrivacyArtifact = {
      ...artifact,
      sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      sizeBytes: bytes.length,
    };

    it("should read and integrity-check the file for the server to send, audit the access — and complete nothing yet", async () => {
      const fake = scriptedDb();
      const readObject = vi.fn(async () => bytes);
      const audit = vi.fn(async () => 1);

      const prepared = await authorizeAndReadPrivacyArtifact({
        db: fake.db as never, actor, artifact: stored, now: NOW, readObject, audit: audit as never,
      });

      expect(prepared?.bytes.equals(bytes)).toBe(true);
      expect(prepared?.filename).toBe("shopify-customer-data-request-901.json");
      expect(readObject).toHaveBeenCalledWith(stored.objectKey);
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({
        organizationId: 42,
        userId: 9,
        action: "shopify_privacy_artifact_access",
        details: { decision: "allowed", channel: "authenticated_portal" },
      }));
      // Issuing the file is not delivering it: no selector destroyed, nothing
      // completed. The ONE write is the record that it was served.
      expect(fake.ops.filter((op) => op.kind !== "select")).toEqual([
        expect.objectContaining({ kind: "update", table: ARTIFACTS, data: { downloadedAt: NOW } }),
      ]);
    });

    it("should record that this export was served before handing out any byte, while it is still pending", async () => {
      const fake = scriptedDb();
      await authorizeAndReadPrivacyArtifact({
        db: fake.db as never, actor, artifact: stored, now: NOW,
        readObject: vi.fn(async () => bytes), audit: vi.fn(async () => 1) as never,
      });

      const served = fake.writes("update", ARTIFACTS)[0];
      // Named by its object key: a newer export of the same request is not marked.
      expect(served?.where?.params).toEqual([901, 42, 7, stored.objectKey, "ready", "pending"]);
    });

    it("should serve nothing when the record of serving cannot be written", async () => {
      const fake = scriptedDb({ update: { [ARTIFACTS]: [new Error("connection reset")] } });
      await expect(authorizeAndReadPrivacyArtifact({
        db: fake.db as never, actor, artifact: stored, now: NOW,
        readObject: vi.fn(async () => bytes), audit: vi.fn(async () => 1) as never,
      })).rejects.toThrow("connection reset");
    });

    it("should refuse to serve bytes that do not match what was written", async () => {
      const audit = vi.fn(async () => 1);
      await expect(authorizeAndReadPrivacyArtifact({
        db: scriptedDb().db as never, actor, artifact: stored, now: NOW,
        readObject: vi.fn(async () => Buffer.from("tampered")), audit: audit as never,
      })).rejects.toBeInstanceOf(PrivacyArtifactIntegrityError);
      expect(audit).not.toHaveBeenCalled();
    });

    it("should serve nothing when cleanup has already deleted the object", async () => {
      await expect(authorizeAndReadPrivacyArtifact({
        db: scriptedDb().db as never, actor, artifact: stored, now: NOW,
        readObject: vi.fn(async () => { throw new Error("NoSuchKey"); }), audit: vi.fn(async () => 1) as never,
      })).rejects.toThrow("NoSuchKey");
    });
  });

  describe("when delivery of an export is confirmed", () => {
    const confirm = (fake: ReturnType<typeof scriptedDb>) =>
      confirmPrivacyArtifactDelivery(fake.db as never, artifact, 9, NOW);

    it("should complete the request and destroy the selectors, each step checked", async () => {
      const fake = scriptedDb();
      expect(await confirm(fake)).toBe("completed");
      const accepted = fake.writes("update", ARTIFACTS)[0];
      expect(accepted?.data).toMatchObject({ deliveryStatus: "acknowledged", downloadedAt: NOW });
      // Only an artifact still ready and still pending delivery is accepted.
      expect(accepted?.where?.params).toEqual(expect.arrayContaining([901, 42, 7, artifact.objectKey, 9, "ready", "pending"]));
      expect(fake.writes("delete", SELECTORS)[0]?.where?.params).toEqual(expect.arrayContaining([901, 42]));
      expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({ status: "completed", selectorDestroyedAt: NOW });
      expect(fake.writes("update", REQUESTS).at(-1)?.data).toMatchObject({ status: "completed", completedAt: NOW });
    });

    it("should roll everything back when cleanup expired the artifact first", async () => {
      const fake = scriptedDb({
        update: { [ARTIFACTS]: [0] },
        select: { [ARTIFACTS]: [[{ deliveryStatus: "pending", status: "deleted" }]] },
      });
      expect(await confirm(fake)).toBe("not_confirmed");
      expect(fake.writes("delete", SELECTORS)).toEqual([]);
      expect(fake.writes("update", REQUESTS)).toEqual([]);
    });

    it("should roll everything back when the job is no longer awaiting delivery", async () => {
      const fake = scriptedDb({ update: { [JOBS]: [0] } });
      expect(await confirm(fake)).toBe("not_confirmed");
      // The selector delete ran — and was rolled back with its transaction.
      expect(fake.ops.some((op) => op.kind === "delete" && op.table === SELECTORS)).toBe(true);
      expect(fake.writes("delete", SELECTORS)).toEqual([]);
      expect(fake.writes("update", ARTIFACTS)).toEqual([]);
    });

    it("should treat a second download of a delivered export as already complete, changing nothing", async () => {
      const fake = scriptedDb({
        update: { [ARTIFACTS]: [0] },
        select: { [ARTIFACTS]: [[{ deliveryStatus: "acknowledged", status: "ready" }]] },
      });
      expect(await confirm(fake)).toBe("already_completed");
      expect(fake.writes("delete", SELECTORS)).toEqual([]);
      expect(fake.writes("update", JOBS)).toEqual([]);
    });
  });

  describe("when the confirmation after a finished download fails", () => {
    const target = { requestId: 901, organizationId: 42, storeId: 7, objectKey: artifact.objectKey };

    it("should retry a write that threw, and stop at the first answer", async () => {
      const confirm = vi.fn()
        .mockRejectedValueOnce(new Error("connection reset"))
        .mockResolvedValueOnce("completed");

      await expect(confirmPrivacyArtifactDeliveryWithRetry(
        scriptedDb().db as never, target, 9, NOW, { confirm: confirm as never, backoffMs: 0 },
      )).resolves.toBe("completed");
      expect(confirm).toHaveBeenCalledTimes(2);
    });

    it("should not retry a definite refusal", async () => {
      const confirm = vi.fn(async () => "not_confirmed");
      await expect(confirmPrivacyArtifactDeliveryWithRetry(
        scriptedDb().db as never, target, 9, NOW, { confirm: confirm as never, backoffMs: 0 },
      )).resolves.toBe("not_confirmed");
      expect(confirm).toHaveBeenCalledTimes(1);
    });

    it("should surface the failure after its bounded attempts", async () => {
      const confirm = vi.fn(async () => { throw new Error("database down"); });
      await expect(confirmPrivacyArtifactDeliveryWithRetry(
        scriptedDb().db as never, target, 9, NOW, { confirm: confirm as never, backoffMs: 0 },
      )).rejects.toThrow("database down");
      expect(confirm).toHaveBeenCalledTimes(3);
    });
  });

  it("should send a served-but-unconfirmed export to review as unconfirmed, never as undelivered", async () => {
    const fake = scriptedDb({ select: { [ARTIFACTS]: [[{
      requestId: 901, organizationId: 42, storeId: 7, objectKey: artifact.objectKey,
      deliveryStatus: "pending", downloadedAt: new Date(NOW.getTime() - 60_000),
    }]] } });
    expect(await cleanupExpiredShopifyPrivacyArtifacts({ db: fake.db as never, now: () => NOW, deleteObject: vi.fn(async () => {}) })).toBe(1);
    expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({ status: "manual_review", failureCode: "delivery_unconfirmed" });
    expect(fake.writes("update", REQUESTS).at(-1)?.data).toMatchObject({ status: "manual_review", completionNote: "delivery_unconfirmed" });
    // Still never completed: delivery was not proven.
    expect(fake.writes("delete", SELECTORS)).toEqual([]);
  });

  it("should clean expired objects idempotently and move undelivered work to manual review", async () => {
    const fake = scriptedDb({ select: { [ARTIFACTS]: [[{
      requestId: 901, organizationId: 42, storeId: 7, objectKey: artifact.objectKey, deliveryStatus: "pending",
    }], []] } });
    const deleteObject = vi.fn(async () => {});
    expect(await cleanupExpiredShopifyPrivacyArtifacts({ db: fake.db as never, now: () => NOW, deleteObject })).toBe(1);
    expect(await cleanupExpiredShopifyPrivacyArtifacts({ db: fake.db as never, now: () => NOW, deleteObject })).toBe(0);
    expect(deleteObject).toHaveBeenCalledTimes(1);
    expect(fake.writes("update", ARTIFACTS)[0]?.data).toMatchObject({ status: "deleted", deletedAt: NOW });
    expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({ status: "manual_review", failureCode: "artifact_expired" });
    expect(fake.writes("update", REQUESTS).at(-1)?.data).toMatchObject({ status: "manual_review", completionNote: "artifact_expired" });
  });

  it("should serialize deterministic exact bytes for digest evidence", () => {
    const bytes = serializeShopifyPrivacyArtifact({
      schema: "reconcileai.shopify.customer_data_request",
      version: 1,
      generatedAt: NOW.toISOString(),
      result: "zero_record_attestation",
      recordsFound: 0,
      reasonCode: "no_customer_profile_fields_and_no_requested_orders_found",
      statement: "none",
      selectorDisposition: "deleted_after_authenticated_delivery",
      dataClassesNotStored: ["email"],
    });
    expect(bytes.toString("utf8")).toBe(`${JSON.stringify(JSON.parse(bytes.toString("utf8")))}\n`);
  });
});

describe("when a shop redaction fences the tenant", () => {
  // Greptile #160 (review of 88a3ec5): tenant work must not create, persist or
  // egress data after shop/redact begins — an export is all three.
  const zeroRecordRun = (organizations: unknown[][], deleteObject = vi.fn(async () => {})) => {
    const fake = baseWorkerScript({
      select: {
        organizations,
        [TXNS]: [[]],
        [ARTIFACTS]: [[], [artifactRow(0)], [{ objectKey: "org/42/shopify-privacy/901.json", status: "ready" }]],
      },
    });
    const putObject = vi.fn(async (key: string) => ({ key, url: "" }));
    const run = handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      {
        db: fake.db as never,
        now: () => NOW,
        uuid: uuidSequence(),
        decrypt: vi.fn(async (_org, value) => value === "enc-customer" ? "41" : "501"),
        putObject,
        deleteObject,
      },
    );
    return { fake, run, putObject, deleteObject };
  };

  it("should create no export when the tenant is already fenced", async () => {
    const { fake, run, putObject } = zeroRecordRun([[{ deletionState: "redacting" }]]);
    await run;

    expect(putObject).not.toHaveBeenCalled();
    expect(fake.writes("insert", ARTIFACTS)).toEqual([]);
    expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({
      status: "blocked_dependency",
      failureCode: "shop_redaction_in_progress",
    });
  });

  it("should offer no delivery, and take the export back, when the fence lands while it is written", async () => {
    // Active at the early check; fenced by the time the final transition locks.
    const { fake, run, putObject, deleteObject } = zeroRecordRun([[{ deletionState: "active" }], [{ deletionState: "redacting" }]]);
    await run;

    expect(putObject).toHaveBeenCalledTimes(1);
    expect(fake.writes("update", JOBS).some((op) => rowOf(op)?.status === "awaiting_delivery")).toBe(false);
    expect(fake.writes("update", REQUESTS).some((op) => rowOf(op)?.status === "awaiting_delivery")).toBe(false);
    expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({ status: "blocked_dependency", failureCode: "shop_redaction_in_progress" });
    expect(deleteObject).toHaveBeenCalledWith("org/42/shopify-privacy/901.json");
    expect(fake.writes("update", ARTIFACTS).at(-1)?.data).toMatchObject({ status: "deleted" });
  });

  it("should lock the organisation before the store at the final transition", async () => {
    const { fake, run } = zeroRecordRun([[{ deletionState: "active" }], [{ deletionState: "active" }]]);
    await run;

    const finalTx = fake.ops.filter((op) => op.txId !== null && op.locked);
    expect(finalTx.map((op) => op.table).slice(-2)).toEqual(["organizations", STORES]);
    expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({ status: "awaiting_delivery" });
  });
});

describe("when an export cannot be deleted immediately after the shop fence", () => {
  // Greptile #160 (review of c8034ad): a failed delete only logged, leaving the
  // export stored for up to seven days after shop/redact began.
  const fencedRun = (organizations: unknown[][], deleteObject: () => Promise<void>) => {
    const fake = baseWorkerScript({
      select: {
        organizations,
        [TXNS]: [[]],
        [ARTIFACTS]: [[], [artifactRow(0)], [{ objectKey: "org/42/shopify-privacy/901.json", status: "ready" }]],
      },
    });
    const run = handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      {
        db: fake.db as never,
        now: () => NOW,
        uuid: uuidSequence(),
        decrypt: vi.fn(async (_org, value) => value === "enc-customer" ? "41" : "501"),
        putObject: vi.fn(async (key: string) => ({ key, url: "" })),
        deleteObject,
      },
    );
    return { fake, run };
  };

  it("should make the export due for deletion now, in the same commit as the park, so the sweep retries it", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { fake, run } = fencedRun([[{ deletionState: "active" }], [{ deletionState: "redacting" }]], vi.fn(async () => {
      throw new Error("storage unavailable");
    }));
    await expect(run).resolves.toBeUndefined();

    const park = fake.writes("update", JOBS).find((op) => rowOf(op)?.failureCode === "shop_redaction_in_progress");
    const due = fake.writes("update", ARTIFACTS).find((op) => op.data && "expiresAt" in op.data);
    expect(due?.data).toEqual({ expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING });
    expect(due?.where?.params).toEqual(expect.arrayContaining([901, 42, 7, "writing", "ready", "pending"]));
    expect(due?.txId).toBe(park?.txId);
    // Not deleted yet, and not marked deleted: the sweep will find it due.
    expect(fake.writes("update", ARTIFACTS).some((op) => rowOf(op)?.status === "deleted")).toBe(false);
    error.mockRestore();
  });

  it("should schedule and attempt the discard when an earlier attempt left an export and the fence is found up front", async () => {
    const deleteObject = vi.fn(async () => {});
    const fake = baseWorkerScript({
      select: {
        organizations: [[{ deletionState: "redacting" }]],
        [ARTIFACTS]: [[{ objectKey: "org/42/shopify-privacy/901.json", status: "ready" }]],
      },
    });
    await handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      { db: fake.db as never, now: () => NOW, uuid: uuidSequence(), deleteObject },
    );

    expect(fake.writes("update", ARTIFACTS).find((op) => op.data && "expiresAt" in op.data)?.data).toEqual({ expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING });
    expect(deleteObject).toHaveBeenCalledWith("org/42/shopify-privacy/901.json");
  });
});

describe("when an upload lands after its artifact was already cleaned up", () => {
  // Greptile #160 (review of 4d5a930): an upload can outlive its lease. Another
  // worker parks the job for shop/redact, deletes the object and marks the row
  // `deleted`; the upload then lands and writes the object again. The sweep only
  // reads `writing`/`ready` rows, so nothing would ever delete it.
  const OBJECT_KEY = `org/42/privacy/shopify/901/${UUIDS[2]}.json`;
  const lateUploadRun = (current: unknown[], deleteObject: () => Promise<void>) => {
    const fake = baseWorkerScript({
      select: { [TXNS]: [[]], [ARTIFACTS]: [[], [artifactRow(0)], current] },
      // The upload's `writing` -> `ready` write finds the row already moved on;
      // this worker's lease is gone too, so its failure write matches nothing.
      update: { [ARTIFACTS]: [0, 1, 1], [JOBS]: [1, 0] },
    });
    const putObject = vi.fn(async (key: string) => ({ key, url: "" }));
    const run = handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      {
        db: fake.db as never,
        now: () => NOW,
        uuid: uuidSequence(),
        decrypt: vi.fn(async (_org, value) => value === "enc-customer" ? "41" : "501"),
        putObject,
        deleteObject,
      },
    );
    return { fake, run, putObject };
  };

  it("should make the recreated object the sweep's again before deleting it", async () => {
    const deleteObject = vi.fn(async () => {});
    const { fake, run } = lateUploadRun([{ status: "deleted" }], deleteObject);
    await expect(run).resolves.toBeUndefined();

    expect(deleteObject).toHaveBeenCalledWith(OBJECT_KEY);
    const [readyWrite, revive, mark] = fake.writes("update", ARTIFACTS);
    expect(readyWrite?.data).toMatchObject({ status: "ready" });
    expect(revive?.data).toEqual({ status: "writing", deletedAt: null, expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING });
    expect(revive?.where?.params).toEqual(expect.arrayContaining(["deleted", "writing"]));
    expect(hasInstant(revive?.where?.params, SHOPIFY_PRIVACY_ARTIFACT_DISCARDING)).toBe(true);
    expect(revive?.where?.params).toContain(OBJECT_KEY);
    expect(mark?.data).toMatchObject({ status: "deleted", deletedAt: NOW });
    expect(mark?.where?.params).toContain("writing");
    expect(fake.writes("update", REQUESTS).some((op) => rowOf(op)?.status === "awaiting_delivery")).toBe(false);
  });

  it("should leave the object due for the sweep when the delete fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { fake, run } = lateUploadRun([{ status: "deleted" }], vi.fn(async () => {
      throw new Error("storage unavailable");
    }));
    await expect(run).resolves.toBeUndefined();

    // Not lost: the row says `writing` and due now, which is what the sweep reads.
    expect(fake.writes("update", ARTIFACTS).at(-1)?.data).toEqual({ status: "writing", deletedAt: null, expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING });
    expect(JSON.stringify(error.mock.calls)).toMatch(/artifact_discard_deferred/);
    expect(JSON.stringify(error.mock.calls)).not.toMatch(/storage unavailable/);
    error.mockRestore();
  });

  it("should not delete an object another worker has already finished", async () => {
    const deleteObject = vi.fn(async () => {});
    const { fake, run } = lateUploadRun([{ status: "ready", expiresAt: LATER }], deleteObject);
    await expect(run).resolves.toBeUndefined();

    expect(deleteObject).not.toHaveBeenCalled();
    expect(fake.writes("update", ARTIFACTS)).toHaveLength(1);
  });
});

describe("when a late upload finishes while cleanup is deleting its object", () => {
  // The reverse order: cleanup deletes the object, then the upload lands and
  // moves the row from `writing` to `ready`. Marking it `deleted` regardless
  // would leave the re-written object with no row that owns it.
  const expired = { requestId: 901, organizationId: 42, storeId: 7, objectKey: "org/42/x.json", deliveryStatus: "pending", downloadedAt: null };

  it("should mark the sweep's row deleted only while it still has the status it deleted under", async () => {
    const fake = scriptedDb({ select: { [ARTIFACTS]: [[{ ...expired, status: "writing" }]] }, update: { [ARTIFACTS]: [0] } });

    expect(await cleanupExpiredShopifyPrivacyArtifacts({ db: fake.db as never, now: () => NOW, deleteObject: vi.fn(async () => {}) })).toBe(0);
    const [mark] = fake.writes("update", ARTIFACTS);
    expect(mark?.where?.params).toContain("writing");
    // The row moved on, so the job is not judged on it this round.
    expect(fake.writes("update", JOBS)).toEqual([]);
    expect(fake.writes("update", REQUESTS)).toEqual([]);
  });

  it("should condition the fenced discard on the status it deleted under", async () => {
    const fake = baseWorkerScript({
      select: {
        organizations: [[{ deletionState: "active" }], [{ deletionState: "redacting" }]],
        [TXNS]: [[]],
        [ARTIFACTS]: [[], [artifactRow(0)], [{ objectKey: "org/42/shopify-privacy/901.json", status: "ready" }]],
      },
    });
    await handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      {
        db: fake.db as never,
        now: () => NOW,
        uuid: uuidSequence(),
        decrypt: vi.fn(async (_org, value) => value === "enc-customer" ? "41" : "501"),
        putObject: vi.fn(async (key: string) => ({ key, url: "" })),
        deleteObject: vi.fn(async () => {}),
      },
    );

    const mark = fake.writes("update", ARTIFACTS).at(-1);
    expect(mark?.data).toMatchObject({ status: "deleted" });
    expect(mark?.where?.params).toContain("ready");
  });
});

/** Whether rendered WHERE params hold this instant, however drizzle bound it. */
function hasInstant(params: unknown[] | undefined, instant: Date): boolean {
  return (params ?? []).some((param) =>
    param instanceof Date
      ? param.getTime() === instant.getTime()
      : typeof param === "string" && new Date(`${param.replace(" ", "T")}Z`).getTime() === instant.getTime(),
  );
}

describe("when an export is being discarded while another worker could still resume it", () => {
  // Greptile #160 (review of 9c33db2): a stale worker revived its row as
  // `writing`; a live worker uploaded into it and moved it to `ready`; the stale
  // worker then deleted the object — an export marked ready that cannot be read.
  const OBJECT_KEY = `org/42/privacy/shopify/901/${UUIDS[2]}.json`;
  const run = (fake: ReturnType<typeof scriptedDb>, deleteObject = vi.fn(async () => {})) =>
    handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      {
        db: fake.db as never,
        now: () => NOW,
        uuid: uuidSequence(),
        decrypt: vi.fn(async (_org, value) => value === "enc-customer" ? "41" : "501"),
        putObject: vi.fn(async (key: string) => ({ key, url: "" })),
        deleteObject,
      },
    );

  it("should treat an export past its expiry as expired, and never upload into it", async () => {
    const discarding = { ...artifactRow(0), expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING };
    const fake = baseWorkerScript({ select: { [TXNS]: [[]], [ARTIFACTS]: [[discarding]] } });
    const putObject = vi.fn();
    await handleShopifyPrivacyJob(
      { kind: "customer_request", jobId: 901 },
      { db: fake.db as never, now: () => NOW, uuid: uuidSequence(), decrypt: vi.fn(async (_o, v) => v === "enc-customer" ? "41" : "501"), putObject },
    );

    expect(putObject).not.toHaveBeenCalled();
    expect(fake.writes("update", JOBS).at(-1)?.data).toMatchObject({ status: "manual_review", failureCode: "artifact_expired" });
  });

  it("should never write `ready` over a row that became due while the upload ran", async () => {
    const fake = baseWorkerScript({
      select: { [TXNS]: [[]], [ARTIFACTS]: [[], [artifactRow(0)], [{ status: "writing", expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING }]] },
      update: { [ARTIFACTS]: [0, 1, 1], [JOBS]: [1, 0] },
    });
    await run(fake);

    const [readyWrite] = fake.writes("update", ARTIFACTS);
    expect(readyWrite?.data).toMatchObject({ status: "ready" });
    expect(readyWrite?.where?.sql).toMatch(/`shopify_privacy_artifacts`\.`expiresAt` > \?/);
    expect(hasInstant(readyWrite?.where?.params, NOW)).toBe(true);
  });

  it("should reclaim its object from a `ready` row that is being discarded", async () => {
    // The fence-park's discard deleted the object; this late upload wrote it
    // again. Left alone, the discard's mark would record `deleted` over it.
    const deleteObject = vi.fn(async () => {});
    const fake = baseWorkerScript({
      select: { [TXNS]: [[]], [ARTIFACTS]: [[], [artifactRow(0)], [{ status: "ready", expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING }]] },
      update: { [ARTIFACTS]: [0, 1, 1], [JOBS]: [1, 0] },
    });
    await run(fake, deleteObject);

    expect(deleteObject).toHaveBeenCalledWith(OBJECT_KEY);
    const [, convert, mark] = fake.writes("update", ARTIFACTS);
    expect(convert?.data).toEqual({ status: "writing", deletedAt: null, expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING });
    expect(mark?.data).toMatchObject({ status: "deleted" });
  });

  it("should leave a live `ready` export of another worker alone", async () => {
    const deleteObject = vi.fn(async () => {});
    const fake = baseWorkerScript({
      select: { [TXNS]: [[]], [ARTIFACTS]: [[], [artifactRow(0)], [{ status: "ready", expiresAt: LATER }]] },
      update: { [ARTIFACTS]: [0], [JOBS]: [1, 0] },
    });
    await run(fake, deleteObject);

    expect(deleteObject).not.toHaveBeenCalled();
    expect(fake.writes("update", ARTIFACTS)).toHaveLength(1);
  });
});

describe("when Redis does not answer a privacy dispatch", () => {
  const candidates = [
    { id: 77, kind: "customer_request", jobId: 901, attempts: 0 },
    { id: 78, kind: "customer_request", jobId: 902, attempts: 0 },
  ];
  const claims = (fake: ReturnType<typeof scriptedDb>) =>
    fake.writes("update", OUTBOX).filter(op => rowOf(op)?.status === "dispatching");

  it("should stop the batch, leaving the rest unclaimed and due for the next sweep", async () => {
    // Each further candidate would wait out the same deadline, and the sweep's
    // artifact cleanup and 30-day deadline check run behind this dispatch.
    const fake = scriptedDb({ select: { [OUTBOX]: [candidates] } });
    const enqueue = vi.fn(async () => {
      throw new QueueOperationTimeoutError("shopify-privacy", "enqueue", 3_000);
    });

    const result = await dispatchShopifyPrivacyOutbox({
      db: fake.db as never,
      now: () => NOW,
      uuid: uuidSequence(),
      enqueue,
    });

    expect(result).toEqual({ scanned: 2, dispatched: 0, failed: 1 });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(claims(fake).map(op => op.where?.params)).toEqual([expect.arrayContaining([77])]);
    expect(fake.writes("update", OUTBOX).some(op => op.where?.params.includes(78))).toBe(false);
    // The one that was claimed is retryable, not stranded in `dispatching`.
    expect(fake.writes("update", OUTBOX).at(-1)?.data).toMatchObject({ status: "failed_retryable" });
  });

  it("should keep going past a failure that is not a timeout", async () => {
    // A refusal Redis DID answer is about that one entry; the next may succeed.
    const fake = scriptedDb({ select: { [OUTBOX]: [candidates] } });
    const enqueue = vi
      .fn<(payload: { kind: string; jobId: number }, attempt: number) => Promise<void>>()
      .mockRejectedValueOnce(new Error("ERR one entry refused"))
      .mockResolvedValueOnce(undefined);

    const result = await dispatchShopifyPrivacyOutbox({
      db: fake.db as never,
      now: () => NOW,
      uuid: uuidSequence(),
      enqueue,
    });

    expect(result).toEqual({ scanned: 2, dispatched: 1, failed: 1 });
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(claims(fake)).toHaveLength(2);
  });
});
