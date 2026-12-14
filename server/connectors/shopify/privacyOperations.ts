/**
 * What platform staff can do about a Shopify privacy request that has stopped:
 * see it, send it back to its worker, or close it by hand with a reason.
 *
 * Until this existed a parked request was visible only to a database query, and
 * the only way to act on one was a hand-written UPDATE: no lock, no check that
 * the job had really stopped, and no record of who did it.
 *
 * Three rules hold everything here:
 *
 * - **The shared rules decide.** `shared/shopifyPrivacyResolution.ts` says what
 *   may be retried or closed; the staff page offers its buttons from the same
 *   functions. They are applied here under the row locks, never trusted from
 *   the page.
 * - **Locks in the order every other path takes them:** organisation, store,
 *   queue entry, export, job, request (see `lockRequest`). Every value a
 *   decision rests on is read by a locking read, because TiDB's plain reads see
 *   the transaction's start snapshot. The only plain reads find which rows to
 *   lock (the request's tenant and topic, and a shop erasure's job id), and
 *   both are checked again under the lock.
 * - **The change and its audit record commit together,** in the merchant's own
 *   audit chain. A failed audit write undoes the change.
 *
 * Nothing here reads or returns request content: no selector, subject, payload
 * or customer identifier, only statuses, bounded codes and counts.
 */
import { and, asc, count, eq, gt, inArray, lt, or, sql } from "drizzle-orm";
import { organizations } from "../../../drizzle/schema";
import {
  shopifyConnectorStores,
  shopifyPrivacyArtifacts,
  shopifyPrivacyCustomerRedactionJobs,
  shopifyPrivacyDataRequestJobs,
  shopifyPrivacyQueueOutbox,
  shopifyPrivacyRequests,
  shopifyPrivacyRequestSelectors,
  shopifyShopRedactionJobs,
} from "../../../drizzle/shopify_schema";
import {
  canCloseShopifyPrivacyRequest,
  canRetryShopifyPrivacyRequest,
  SHOPIFY_PRIVACY_CLOSE_REFERENCE,
  SHOPIFY_PRIVACY_CLOSE_REFERENCE_RULE,
  SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE,
  SHOPIFY_PRIVACY_PARKED_JOB_STATUSES,
  SHOPIFY_PRIVACY_REFUSALS,
  shopifyPrivacyDeadline,
  shopifyPrivacyGuidance,
  shopifyPrivacyOperatorCloseNote,
  shopifyPrivacyReason,
  shopifyPrivacyUrgencyBounds,
  type ShopifyPrivacyCloseOutcome,
  type ShopifyPrivacyExportState,
  type ShopifyPrivacyGuidance,
  type ShopifyPrivacyRequestSnapshot,
  type ShopifyPrivacyTopic,
  type ShopifyPrivacyVerdict,
} from "../../../shared/shopifyPrivacyResolution";
import { createAuditLog, getDb, type DbTransaction } from "../../db";
import { SHOPIFY_PRIVACY_ARTIFACT_DISCARDING, SHOPIFY_PRIVACY_UPLOAD_SETTLE_MS } from "./privacyCompletion";
import { SHOPIFY_PRIVACY_STATUS_CLASSES, SHOPIFY_PRIVACY_STUCK_AFTER_MS } from "./privacyDeadlines";
import { affectedRows } from "./tokenStore";

type Db = NonNullable<Awaited<ReturnType<typeof getDb>>>;

/** The most requests one page of the list holds, oldest first. */
export const SHOPIFY_PRIVACY_STAFF_LIST_LIMIT = 200;

/** One audit entity for every staff action on a request; the entity id is the request id. */
export const SHOPIFY_PRIVACY_AUDIT_ENTITY = "shopify_privacy_request";
export const SHOPIFY_PRIVACY_AUDIT_ACTIONS = {
  retried: "shopify_privacy_request_retried",
  exportDiscardRequested: "shopify_privacy_export_discard_requested",
  closed: "shopify_privacy_request_closed",
} as const;

const PARKED_JOB_STATUSES = [...SHOPIFY_PRIVACY_PARKED_JOB_STATUSES];

/** Refused for a reason staff can read. `code` is the tRPC code the router answers with. */
export class ShopifyPrivacyOperationError extends Error {
  constructor(
    readonly code: "NOT_FOUND" | "CONFLICT" | "BAD_REQUEST",
    message: string,
  ) {
    super(message);
    this.name = "ShopifyPrivacyOperationError";
  }
}

const notFound = () => new ShopifyPrivacyOperationError("NOT_FOUND", "No Shopify privacy request has that number.");
const refused = (verdict: Extract<ShopifyPrivacyVerdict, { allowed: false }>) =>
  new ShopifyPrivacyOperationError("CONFLICT", verdict.why);

export interface ShopifyPrivacyStaffActor {
  userId: number;
  ipAddress: string | null;
  userAgent: string | null;
}

export interface ShopifyPrivacyOperationDeps {
  db?: Db;
  now?: () => Date;
}

async function resolveDb(deps: ShopifyPrivacyOperationDeps): Promise<Db> {
  const db = deps.db ?? (await getDb());
  if (!db) throw new Error("Database unavailable");
  return db;
}

interface ArtifactState {
  status: string;
  deliveryStatus: string;
  expiresAt: Date;
  deletedAt: Date | null;
}

/**
 * Whether every upload of a deleted export has ended, so its record can go.
 * A deleted export with no deletion time is one only a hand edit could make.
 */
function deletionSettled(artifact: ArtifactState, now: Date): boolean {
  return artifact.deletedAt !== null && artifact.deletedAt.getTime() + SHOPIFY_PRIVACY_UPLOAD_SETTLE_MS <= now.getTime();
}

function exportState(artifact: ArtifactState | null, now: Date): ShopifyPrivacyExportState {
  if (!artifact) return "none";
  if (artifact.deliveryStatus === "acknowledged") return "delivered";
  if (artifact.status === "deleted") return deletionSettled(artifact, now) ? "deleted" : "being_deleted";
  if (artifact.expiresAt.getTime() <= now.getTime()) return "being_deleted";
  return artifact.status === "ready" ? "on_offer" : "being_written";
}

/** Whether shop/redact has fenced this tenant, read exactly as the workers read it. */
function fenced(organization: { deletionState: string } | undefined, store: { status: string } | undefined): boolean {
  return organization?.deletionState !== "active" || store?.status === "redacting";
}

// ─── The list ─────────────────────────────────────────────────────────

export interface ShopifyPrivacyStaffRow {
  requestId: number;
  topic: ShopifyPrivacyTopic;
  requestStatus: string;
  jobStatus: string | null;
  /** How many times the worker has picked the job up since it was last reset. */
  attempts: number | null;
  /** The bounded code that says why it stopped. */
  reason: string | null;
  receivedAt: Date;
  dueAt: Date;
  daysLeft: number;
  overdue: boolean;
  organizationId: number | null;
  organizationName: string | null;
  shopDomain: string | null;
  /** Data requests only; null for the other topics. */
  exportState: ShopifyPrivacyExportState | null;
  canRetry: ShopifyPrivacyVerdict;
  canClose: ShopifyPrivacyVerdict;
  guidance: ShopifyPrivacyGuidance;
}

/** Where a page starts: just after this request, in the list's order (oldest first). */
export interface ShopifyPrivacyStaffCursor {
  receivedAt: Date;
  requestId: number;
}

export interface ShopifyPrivacyStaffPage {
  /** Up to SHOPIFY_PRIVACY_STAFF_LIST_LIMIT requests, oldest first. */
  rows: ShopifyPrivacyStaffRow[];
  /** Every request that needs attention, on this page or any other. */
  totals: { total: number; overdue: number; dueSoon: number };
  /** How many of them come before this page. */
  skipped: number;
  /** Where the next page starts; null on the last page. */
  next: ShopifyPrivacyStaffCursor | null;
  checkedAt: Date;
}

/**
 * Every request the owner's reminder counts, oldest first, a page at a time:
 * those a person must act on, and those expected to move that have not moved
 * for three days. The selection is the reminder's own (privacyDeadlines.ts),
 * so the email and the page always name the same requests.
 *
 * Paged rather than capped, because some requests cannot be resolved from the
 * page (a legal hold, a request whose merchant is gone): enough of those at the
 * front of the queue would otherwise hide every newer request behind them. The
 * totals count every page, and the page and its totals are read in one
 * snapshot, so they always agree.
 *
 * Platform staff see every tenant's requests: this is the operator's queue, and
 * the router serves it to super admins only.
 */
export async function listShopifyPrivacyRequestsForStaff(
  options: { after?: ShopifyPrivacyStaffCursor; pageSize?: number } = {},
  deps: ShopifyPrivacyOperationDeps = {},
): Promise<ShopifyPrivacyStaffPage> {
  const db = await resolveDb(deps);
  const now = (deps.now ?? (() => new Date()))();
  const pageSize = Math.min(Math.max(1, Math.floor(options.pageSize ?? SHOPIFY_PRIVACY_STAFF_LIST_LIMIT)), SHOPIFY_PRIVACY_STAFF_LIST_LIMIT);
  const after = options.after;
  const stuckBefore = new Date(now.getTime() - SHOPIFY_PRIVACY_STUCK_AFTER_MS);
  const receivedAt = shopifyPrivacyRequests.receivedAt;
  // Bound as the column binds them, so each compares in the column's UTC terms.
  const at = (date: Date) => sql.param(date, receivedAt);
  const urgency = shopifyPrivacyUrgencyBounds(now);
  const needsAttention = or(
    inArray(shopifyPrivacyRequests.status, [...SHOPIFY_PRIVACY_STATUS_CLASSES.needsAPerson]),
    and(inArray(shopifyPrivacyRequests.status, [...SHOPIFY_PRIVACY_STATUS_CLASSES.expectedToMove]), lt(receivedAt, stuckBefore)),
  );
  const isTopic = (topic: ShopifyPrivacyTopic) => eq(shopifyPrivacyRequests.topic, topic);

  const { counted, found } = await db.transaction(async (tx) => {
    // Drizzle has no CASE builder; every operand is bound.
    const [counted] = await tx
      .select({
        total: count(),
        overdue: sql<number>`SUM(CASE WHEN ${receivedAt} < ${at(urgency.overdueBefore)} THEN 1 ELSE 0 END)`.mapWith(Number),
        dueSoon: sql<number>`SUM(CASE WHEN ${receivedAt} >= ${at(urgency.overdueBefore)} AND ${receivedAt} < ${at(urgency.dueSoonBefore)} THEN 1 ELSE 0 END)`.mapWith(
          Number,
        ),
        skipped: after
          ? sql<number>`SUM(CASE WHEN ${receivedAt} < ${at(after.receivedAt)} OR (${receivedAt} = ${at(after.receivedAt)} AND ${shopifyPrivacyRequests.id} <= ${after.requestId}) THEN 1 ELSE 0 END)`.mapWith(
              Number,
            )
          : sql<number>`0`.mapWith(Number),
      })
      .from(shopifyPrivacyRequests)
      .where(needsAttention);
    const found = await tx
      .select({
        requestId: shopifyPrivacyRequests.id,
        topic: shopifyPrivacyRequests.topic,
        requestStatus: shopifyPrivacyRequests.status,
        admissionErrorCode: shopifyPrivacyRequests.admissionErrorCode,
        completionNote: shopifyPrivacyRequests.completionNote,
        receivedAt,
        organizationId: shopifyPrivacyRequests.organizationId,
        storeId: shopifyPrivacyRequests.storeId,
        organizationName: organizations.name,
        deletionState: organizations.deletionState,
        shopDomain: shopifyConnectorStores.shopDomain,
        storeStatus: shopifyConnectorStores.status,
        dataJobStatus: shopifyPrivacyDataRequestJobs.status,
        dataJobFailure: shopifyPrivacyDataRequestJobs.failureCode,
        dataJobAttempts: shopifyPrivacyDataRequestJobs.attempts,
        redactJobStatus: shopifyPrivacyCustomerRedactionJobs.status,
        redactJobFailure: shopifyPrivacyCustomerRedactionJobs.failureCode,
        redactJobAttempts: shopifyPrivacyCustomerRedactionJobs.attempts,
        shopJobStatus: shopifyShopRedactionJobs.status,
        shopJobFailure: shopifyShopRedactionJobs.failureCode,
        shopJobAttempts: shopifyShopRedactionJobs.attempts,
        artifactStatus: shopifyPrivacyArtifacts.status,
        artifactDelivery: shopifyPrivacyArtifacts.deliveryStatus,
        artifactExpiresAt: shopifyPrivacyArtifacts.expiresAt,
        artifactDeletedAt: shopifyPrivacyArtifacts.deletedAt,
      })
      .from(shopifyPrivacyRequests)
      .leftJoin(organizations, eq(organizations.id, shopifyPrivacyRequests.organizationId))
      .leftJoin(
        shopifyConnectorStores,
        and(
          eq(shopifyConnectorStores.id, shopifyPrivacyRequests.storeId),
          eq(shopifyConnectorStores.organizationId, shopifyPrivacyRequests.organizationId),
        ),
      )
      .leftJoin(
        shopifyPrivacyDataRequestJobs,
        and(
          isTopic("customers/data_request"),
          eq(shopifyPrivacyDataRequestJobs.requestId, shopifyPrivacyRequests.id),
          eq(shopifyPrivacyDataRequestJobs.organizationId, shopifyPrivacyRequests.organizationId),
        ),
      )
      .leftJoin(
        shopifyPrivacyCustomerRedactionJobs,
        and(
          isTopic("customers/redact"),
          eq(shopifyPrivacyCustomerRedactionJobs.requestId, shopifyPrivacyRequests.id),
          eq(shopifyPrivacyCustomerRedactionJobs.organizationId, shopifyPrivacyRequests.organizationId),
        ),
      )
      .leftJoin(
        shopifyShopRedactionJobs,
        and(
          isTopic("shop/redact"),
          eq(shopifyShopRedactionJobs.privacyRequestId, shopifyPrivacyRequests.id),
          eq(shopifyShopRedactionJobs.organizationId, shopifyPrivacyRequests.organizationId),
        ),
      )
      .leftJoin(
        shopifyPrivacyArtifacts,
        and(
          isTopic("customers/data_request"),
          eq(shopifyPrivacyArtifacts.requestId, shopifyPrivacyRequests.id),
          eq(shopifyPrivacyArtifacts.organizationId, shopifyPrivacyRequests.organizationId),
        ),
      )
      .where(
        and(
          needsAttention,
          after
            ? or(gt(receivedAt, after.receivedAt), and(eq(receivedAt, after.receivedAt), gt(shopifyPrivacyRequests.id, after.requestId)))
            : undefined,
        ),
      )
      .orderBy(asc(receivedAt), asc(shopifyPrivacyRequests.id))
      .limit(pageSize + 1);
    return { counted, found };
  });

  const rows = found.slice(0, pageSize).map((row): ShopifyPrivacyStaffRow => {
    const job =
      row.dataJobStatus !== null
        ? { status: row.dataJobStatus, failureCode: row.dataJobFailure, attempts: row.dataJobAttempts }
        : row.redactJobStatus !== null
          ? { status: row.redactJobStatus, failureCode: row.redactJobFailure, attempts: row.redactJobAttempts }
          : row.shopJobStatus !== null
            ? { status: row.shopJobStatus, failureCode: row.shopJobFailure, attempts: row.shopJobAttempts }
            : null;
    const hasTenant = row.organizationId !== null && row.deletionState !== null && row.storeStatus !== null;
    const snapshot: ShopifyPrivacyRequestSnapshot = {
      topic: row.topic,
      requestStatus: row.requestStatus,
      admissionErrorCode: row.admissionErrorCode,
      completionNote: row.completionNote,
      job: job ? { status: job.status, failureCode: job.failureCode } : null,
      hasTenant,
      tenantFenced: hasTenant
        ? fenced({ deletionState: row.deletionState ?? "" }, { status: row.storeStatus ?? "" })
        : false,
    };
    const deadline = shopifyPrivacyDeadline(row.receivedAt, now);
    const artifact =
      row.artifactStatus !== null && row.artifactDelivery !== null && row.artifactExpiresAt !== null
        ? {
            status: row.artifactStatus,
            deliveryStatus: row.artifactDelivery,
            expiresAt: row.artifactExpiresAt,
            deletedAt: row.artifactDeletedAt,
          }
        : null;
    return {
      requestId: row.requestId,
      topic: row.topic,
      requestStatus: row.requestStatus,
      jobStatus: job?.status ?? null,
      attempts: job?.attempts ?? null,
      reason: shopifyPrivacyReason(snapshot),
      receivedAt: row.receivedAt,
      dueAt: deadline.dueAt,
      daysLeft: deadline.daysLeft,
      overdue: deadline.overdue,
      organizationId: row.organizationId,
      organizationName: row.organizationName,
      shopDomain: row.shopDomain,
      exportState: row.topic === "customers/data_request" ? exportState(artifact, now) : null,
      canRetry: canRetryShopifyPrivacyRequest(snapshot),
      canClose: canCloseShopifyPrivacyRequest(snapshot),
      guidance: shopifyPrivacyGuidance(snapshot),
    };
  });
  const last = rows.at(-1);
  return {
    rows,
    // SUM over no rows is NULL.
    totals: { total: counted?.total ?? 0, overdue: counted?.overdue || 0, dueSoon: counted?.dueSoon || 0 },
    skipped: counted?.skipped || 0,
    next: found.length > pageSize && last ? { receivedAt: last.receivedAt, requestId: last.requestId } : null,
    checkedAt: now,
  };
}

// ─── Locking one request ──────────────────────────────────────────────

interface LockedJob {
  /** The id the job's queue entry names: the request id, or a shop job's own id. */
  outboxJobId: number;
  status: string;
  failureCode: string | null;
  attempts: number;
}

interface LockedRequest {
  id: number;
  topic: ShopifyPrivacyTopic;
  organizationId: number;
  storeId: number;
  status: string;
  admissionErrorCode: string | null;
  completionNote: string | null;
  job: LockedJob | null;
  artifact: (ArtifactState & { objectKey: string }) | null;
  snapshot: ShopifyPrivacyRequestSnapshot;
}

const OUTBOX_KIND = {
  "customers/data_request": "customer_request",
  "customers/redact": "customer_redact",
  "shop/redact": "shop_redact",
} as const;

async function lockJob(
  tx: DbTransaction,
  request: { id: number; topic: ShopifyPrivacyTopic; organizationId: number; storeId: number },
): Promise<Omit<LockedJob, "outboxJobId"> & { id?: number } | null> {
  if (request.topic === "customers/data_request") {
    const [job] = await tx
      .select({
        status: shopifyPrivacyDataRequestJobs.status,
        failureCode: shopifyPrivacyDataRequestJobs.failureCode,
        attempts: shopifyPrivacyDataRequestJobs.attempts,
      })
      .from(shopifyPrivacyDataRequestJobs)
      .where(
        and(
          eq(shopifyPrivacyDataRequestJobs.requestId, request.id),
          eq(shopifyPrivacyDataRequestJobs.organizationId, request.organizationId),
          eq(shopifyPrivacyDataRequestJobs.storeId, request.storeId),
        ),
      )
      .limit(1)
      .for("update");
    return job ?? null;
  }
  if (request.topic === "customers/redact") {
    const [job] = await tx
      .select({
        status: shopifyPrivacyCustomerRedactionJobs.status,
        failureCode: shopifyPrivacyCustomerRedactionJobs.failureCode,
        attempts: shopifyPrivacyCustomerRedactionJobs.attempts,
      })
      .from(shopifyPrivacyCustomerRedactionJobs)
      .where(
        and(
          eq(shopifyPrivacyCustomerRedactionJobs.requestId, request.id),
          eq(shopifyPrivacyCustomerRedactionJobs.organizationId, request.organizationId),
          eq(shopifyPrivacyCustomerRedactionJobs.storeId, request.storeId),
        ),
      )
      .limit(1)
      .for("update");
    return job ?? null;
  }
  const [job] = await tx
    .select({
      id: shopifyShopRedactionJobs.id,
      status: shopifyShopRedactionJobs.status,
      failureCode: shopifyShopRedactionJobs.failureCode,
      attempts: shopifyShopRedactionJobs.attempts,
    })
    .from(shopifyShopRedactionJobs)
    .where(
      and(
        eq(shopifyShopRedactionJobs.privacyRequestId, request.id),
        eq(shopifyShopRedactionJobs.organizationId, request.organizationId),
        eq(shopifyShopRedactionJobs.storeId, request.storeId),
      ),
    )
    .limit(1)
    .for("update");
  return job ?? null;
}

/**
 * Lock one request with everything that decides what may be done with it.
 *
 * The order is organisation, store, queue entry, export, job, request: the
 * order every other path that holds two of these takes them in. The workers
 * lock the organisation and store before the job and the job before the
 * request; delivery confirmation locks the export before the job; a failed
 * dispatch locks the queue entry before the job. Taking any two in the
 * opposite order could deadlock against one of them.
 *
 * One path still differs: a customer erasure worker parking its job locks the
 * job before the store. That happens only while it holds the job, which these
 * actions refuse anyway. If the two ever meet, the database detects it and
 * rolls one back, and neither leaves anything half done.
 *
 * The ids that find the rows are read first, unlocked. A request's tenant and
 * topic, and a shop erasure job's own id, are written once and never change,
 * so the plain read cannot be stale; the job found under lock is checked
 * against it all the same.
 */
async function lockRequest(tx: DbTransaction, requestId: number): Promise<LockedRequest> {
  const [scope] = await tx
    .select({
      organizationId: shopifyPrivacyRequests.organizationId,
      storeId: shopifyPrivacyRequests.storeId,
      topic: shopifyPrivacyRequests.topic,
    })
    .from(shopifyPrivacyRequests)
    .where(eq(shopifyPrivacyRequests.id, requestId))
    .limit(1);
  if (!scope) throw notFound();
  if (scope.organizationId === null || scope.storeId === null) {
    throw refused({ allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.noTenant });
  }
  const organizationId = scope.organizationId;
  const storeId = scope.storeId;
  const topic = scope.topic;
  let outboxJobId: number | null = requestId;
  if (topic === "shop/redact") {
    const [shopJob] = await tx
      .select({ id: shopifyShopRedactionJobs.id })
      .from(shopifyShopRedactionJobs)
      .where(
        and(
          eq(shopifyShopRedactionJobs.privacyRequestId, requestId),
          eq(shopifyShopRedactionJobs.organizationId, organizationId),
        ),
      )
      .limit(1);
    outboxJobId = shopJob?.id ?? null;
  }

  const [organization] = await tx
    .select({ deletionState: organizations.deletionState })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1)
    .for("update");
  const [store] = await tx
    .select({ status: shopifyConnectorStores.status })
    .from(shopifyConnectorStores)
    .where(and(eq(shopifyConnectorStores.id, storeId), eq(shopifyConnectorStores.organizationId, organizationId)))
    .limit(1)
    .for("update");
  if (outboxJobId !== null) {
    await tx
      .select({ id: shopifyPrivacyQueueOutbox.id })
      .from(shopifyPrivacyQueueOutbox)
      .where(and(eq(shopifyPrivacyQueueOutbox.kind, OUTBOX_KIND[topic]), eq(shopifyPrivacyQueueOutbox.jobId, outboxJobId)))
      .limit(1)
      .for("update");
  }
  let artifact: LockedRequest["artifact"] = null;
  if (topic === "customers/data_request") {
    const [row] = await tx
      .select({
        objectKey: shopifyPrivacyArtifacts.objectKey,
        status: shopifyPrivacyArtifacts.status,
        deliveryStatus: shopifyPrivacyArtifacts.deliveryStatus,
        expiresAt: shopifyPrivacyArtifacts.expiresAt,
        deletedAt: shopifyPrivacyArtifacts.deletedAt,
      })
      .from(shopifyPrivacyArtifacts)
      .where(
        and(
          eq(shopifyPrivacyArtifacts.requestId, requestId),
          eq(shopifyPrivacyArtifacts.organizationId, organizationId),
          eq(shopifyPrivacyArtifacts.storeId, storeId),
        ),
      )
      .limit(1)
      .for("update");
    artifact = row ?? null;
  }
  const lockedJob = await lockJob(tx, { id: requestId, topic, organizationId, storeId });
  const [request] = await tx
    .select({
      id: shopifyPrivacyRequests.id,
      topic: shopifyPrivacyRequests.topic,
      status: shopifyPrivacyRequests.status,
      admissionErrorCode: shopifyPrivacyRequests.admissionErrorCode,
      completionNote: shopifyPrivacyRequests.completionNote,
    })
    .from(shopifyPrivacyRequests)
    .where(
      and(
        eq(shopifyPrivacyRequests.id, requestId),
        eq(shopifyPrivacyRequests.organizationId, organizationId),
        eq(shopifyPrivacyRequests.storeId, storeId),
      ),
    )
    .limit(1)
    .for("update");
  if (!request) throw notFound();
  // A shop erasure job found under lock that is not the one read above: its
  // link changed in between, which nothing should do.
  if (lockedJob && topic === "shop/redact" && lockedJob.id !== outboxJobId) {
    throw refused({ allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inconsistent });
  }
  const job: LockedJob | null =
    lockedJob && outboxJobId !== null
      ? { status: lockedJob.status, failureCode: lockedJob.failureCode, attempts: lockedJob.attempts, outboxJobId }
      : null;
  const hasTenant = Boolean(organization && store);
  return {
    ...request,
    organizationId,
    storeId,
    job,
    artifact,
    snapshot: {
      topic: request.topic,
      requestStatus: request.status,
      admissionErrorCode: request.admissionErrorCode,
      completionNote: request.completionNote,
      job: job ? { status: job.status, failureCode: job.failureCode } : null,
      hasTenant,
      tenantFenced: hasTenant ? fenced(organization, store) : false,
    },
  };
}

/** What every audit entry about a request carries: where it stood before the change. */
function before(locked: LockedRequest) {
  return {
    topic: locked.topic,
    previousRequestStatus: locked.status,
    previousJobStatus: locked.job?.status ?? null,
    previousReason: shopifyPrivacyReason(locked.snapshot),
  };
}

async function audit(
  tx: DbTransaction,
  locked: LockedRequest,
  actor: ShopifyPrivacyStaffActor,
  action: string,
  details: Record<string, unknown>,
): Promise<void> {
  // The merchant's own chain: the request is theirs, and their audit trail is
  // where a regulator asking about this request would look.
  await createAuditLog(
    {
      userId: actor.userId,
      organizationId: locked.organizationId,
      action,
      entityType: SHOPIFY_PRIVACY_AUDIT_ENTITY,
      entityId: locked.id,
      details: JSON.stringify(details),
      ipAddress: actor.ipAddress || null,
      userAgent: actor.userAgent ? actor.userAgent.substring(0, 500) : null,
    },
    tx,
  );
}

// ─── Retry ────────────────────────────────────────────────────────────

export type ShopifyPrivacyRetryOutcome =
  /** The job is runnable again and queued; the worker repeats every one of its checks. */
  | "retried"
  /** An old export is still stored, or was deleted only moments ago. Retry again in a few minutes. */
  | "export_being_deleted";

/** Put one parked job back where its worker claims it, with a fresh set of attempts. */
async function rearmJob(tx: DbTransaction, locked: LockedRequest): Promise<boolean> {
  const reset = {
    status: "failed_retryable" as const,
    attempts: 0,
    leaseId: null,
    leaseExpiresAt: null,
    nextAttemptAt: null,
    failureCode: null,
    lastCheckpoint: SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE,
    completedAt: null,
  };
  let moved: unknown;
  if (locked.topic === "customers/data_request") {
    moved = await tx
      .update(shopifyPrivacyDataRequestJobs)
      .set({ ...reset, artifactId: null })
      .where(
        and(
          eq(shopifyPrivacyDataRequestJobs.requestId, locked.id),
          eq(shopifyPrivacyDataRequestJobs.organizationId, locked.organizationId),
          eq(shopifyPrivacyDataRequestJobs.storeId, locked.storeId),
          inArray(shopifyPrivacyDataRequestJobs.status, PARKED_JOB_STATUSES),
        ),
      );
  } else if (locked.topic === "customers/redact") {
    moved = await tx
      .update(shopifyPrivacyCustomerRedactionJobs)
      .set(reset)
      .where(
        and(
          eq(shopifyPrivacyCustomerRedactionJobs.requestId, locked.id),
          eq(shopifyPrivacyCustomerRedactionJobs.organizationId, locked.organizationId),
          eq(shopifyPrivacyCustomerRedactionJobs.storeId, locked.storeId),
          inArray(shopifyPrivacyCustomerRedactionJobs.status, PARKED_JOB_STATUSES),
        ),
      );
  } else {
    // `startedAt` is kept: the erasure waits out in-flight uploads from its
    // FIRST run, and that wait does not need repeating.
    moved = await tx
      .update(shopifyShopRedactionJobs)
      .set(reset)
      .where(
        and(
          eq(shopifyShopRedactionJobs.privacyRequestId, locked.id),
          eq(shopifyShopRedactionJobs.organizationId, locked.organizationId),
          eq(shopifyShopRedactionJobs.storeId, locked.storeId),
          inArray(shopifyShopRedactionJobs.status, PARKED_JOB_STATUSES),
        ),
      );
  }
  return affectedRows(moved) === 1;
}

/**
 * Send a stopped request back to its worker.
 *
 * The worker then runs every one of its checks again, so a retry cannot skip a
 * safeguard: if the cause has not been fixed, the request parks again with the
 * same reason. The job gets a fresh set of attempts.
 *
 * A data request whose old export is still stored is handled in two steps. The
 * export is first made due, and the recovery sweep deletes it within about 30
 * seconds, by the same path every expired export takes. A retry then re-arms
 * the job, removing the deleted export's record so the worker builds a new one.
 * The merchant is never offered the stale file, and nothing here has to delete
 * a stored object itself.
 *
 * The record is removed only once every upload of the old export must have
 * ended (`SHOPIFY_PRIVACY_UPLOAD_SETTLE_MS` after it was deleted, about three
 * minutes). Until then a late upload of it can still land, and the record is
 * what lets that upload clean up after itself and the sweep find what it left.
 *
 * The outbox row's dispatch count is never reset: it names each queue entry,
 * and a reused name could be swallowed by an entry the queue already settled.
 */
export async function retryShopifyPrivacyRequest(
  input: { requestId: number; actor: ShopifyPrivacyStaffActor },
  deps: ShopifyPrivacyOperationDeps = {},
): Promise<{ outcome: ShopifyPrivacyRetryOutcome }> {
  const db = await resolveDb(deps);
  const now = (deps.now ?? (() => new Date()))();
  return db.transaction(async (tx) => {
    const locked = await lockRequest(tx, input.requestId);
    const verdict = canRetryShopifyPrivacyRequest(locked.snapshot);
    if (!verdict.allowed) throw refused(verdict);
    const job = locked.job;
    if (!job) throw refused({ allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inconsistent });

    let exportRecordRemoved = false;
    const artifact = locked.artifact;
    if (artifact) {
      // Delivered means the job completed in the same transaction; a parked job
      // beside a delivered export is a state only a hand edit could make.
      if (artifact.deliveryStatus === "acknowledged") {
        throw refused({ allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inconsistent });
      }
      const artifactScope = and(
        eq(shopifyPrivacyArtifacts.requestId, locked.id),
        eq(shopifyPrivacyArtifacts.organizationId, locked.organizationId),
        eq(shopifyPrivacyArtifacts.storeId, locked.storeId),
        eq(shopifyPrivacyArtifacts.objectKey, artifact.objectKey),
      );
      if (artifact.status !== "deleted") {
        // Still stored, or perhaps still being written. Hand it to the sweep.
        const alreadyDue = artifact.expiresAt.getTime() <= SHOPIFY_PRIVACY_ARTIFACT_DISCARDING.getTime();
        if (!alreadyDue) {
          await tx
            .update(shopifyPrivacyArtifacts)
            .set({ expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING })
            .where(and(artifactScope, inArray(shopifyPrivacyArtifacts.status, ["writing", "ready"])));
          await audit(tx, locked, input.actor, SHOPIFY_PRIVACY_AUDIT_ACTIONS.exportDiscardRequested, {
            ...before(locked),
            exportStatus: artifact.status,
          });
        }
        return { outcome: "export_being_deleted" as const };
      }
      if (artifact.deletedAt === null) throw refused({ allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inconsistent });
      // Deleted moments ago: an upload of it may still land. Nothing changes yet.
      if (!deletionSettled(artifact, now)) return { outcome: "export_being_deleted" as const };
      // Its object is gone, and no upload of it can still land. Remove the
      // record so the worker builds a new export under a new name, rather than
      // parking again on the expired one.
      const removed = await tx.delete(shopifyPrivacyArtifacts).where(and(artifactScope, eq(shopifyPrivacyArtifacts.status, "deleted")));
      exportRecordRemoved = affectedRows(removed) === 1;
    }

    if (!(await rearmJob(tx, locked))) throw refused({ allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inProgress });
    await tx
      .update(shopifyPrivacyRequests)
      .set({ status: "failed_retryable", completionNote: SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE, completedAt: null })
      .where(
        and(
          eq(shopifyPrivacyRequests.id, locked.id),
          eq(shopifyPrivacyRequests.organizationId, locked.organizationId),
          eq(shopifyPrivacyRequests.storeId, locked.storeId),
          eq(shopifyPrivacyRequests.topic, locked.topic),
        ),
      );
    await tx
      .insert(shopifyPrivacyQueueOutbox)
      .values({ kind: OUTBOX_KIND[locked.topic], jobId: job.outboxJobId, status: "pending" })
      .onDuplicateKeyUpdate({
        set: { status: "pending", leaseId: null, leaseExpiresAt: null, nextAttemptAt: null, failureCode: null },
      });
    await audit(tx, locked, input.actor, SHOPIFY_PRIVACY_AUDIT_ACTIONS.retried, {
      ...before(locked),
      attemptsBefore: job.attempts,
      exportRecordRemoved,
    });
    return { outcome: "retried" as const };
  });
}

// ─── Close ────────────────────────────────────────────────────────────

/**
 * Close a stopped customer request by hand, recording what was done and where
 * the evidence is kept.
 *
 * Closing deletes the request's stored customer identifiers, as a completed
 * request's are, and hands any export still stored to the recovery sweep. It
 * releases the store's write fence if this request holds it. A shop erasure is
 * never closed here (the shared rules refuse it): closing one would claim a
 * merchant's data was erased when nothing erased it.
 */
export async function closeShopifyPrivacyRequest(
  input: {
    requestId: number;
    outcome: ShopifyPrivacyCloseOutcome;
    reference: string;
    actor: ShopifyPrivacyStaffActor;
  },
  deps: ShopifyPrivacyOperationDeps = {},
): Promise<{ outcome: "closed" }> {
  if (!SHOPIFY_PRIVACY_CLOSE_REFERENCE.test(input.reference)) {
    throw new ShopifyPrivacyOperationError("BAD_REQUEST", SHOPIFY_PRIVACY_CLOSE_REFERENCE_RULE);
  }
  const db = await resolveDb(deps);
  const now = (deps.now ?? (() => new Date()))();
  return db.transaction(async (tx) => {
    const locked = await lockRequest(tx, input.requestId);
    const verdict = canCloseShopifyPrivacyRequest(locked.snapshot);
    if (!verdict.allowed) throw refused(verdict);
    if (locked.topic === "shop/redact") throw refused({ allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.closeShopErasure });

    const selectors = await tx
      .delete(shopifyPrivacyRequestSelectors)
      .where(
        and(
          eq(shopifyPrivacyRequestSelectors.requestId, locked.id),
          eq(shopifyPrivacyRequestSelectors.organizationId, locked.organizationId),
        ),
      );

    if (locked.job) {
      const closed = {
        status: "completed" as const,
        completedAt: now,
        selectorDestroyedAt: now,
        leaseId: null,
        leaseExpiresAt: null,
        nextAttemptAt: null,
        failureCode: null,
        lastCheckpoint: "operator_closed",
      };
      const moved =
        locked.topic === "customers/data_request"
          ? await tx
              .update(shopifyPrivacyDataRequestJobs)
              .set(closed)
              .where(
                and(
                  eq(shopifyPrivacyDataRequestJobs.requestId, locked.id),
                  eq(shopifyPrivacyDataRequestJobs.organizationId, locked.organizationId),
                  eq(shopifyPrivacyDataRequestJobs.storeId, locked.storeId),
                  inArray(shopifyPrivacyDataRequestJobs.status, PARKED_JOB_STATUSES),
                ),
              )
          : await tx
              .update(shopifyPrivacyCustomerRedactionJobs)
              .set(closed)
              .where(
                and(
                  eq(shopifyPrivacyCustomerRedactionJobs.requestId, locked.id),
                  eq(shopifyPrivacyCustomerRedactionJobs.organizationId, locked.organizationId),
                  eq(shopifyPrivacyCustomerRedactionJobs.storeId, locked.storeId),
                  inArray(shopifyPrivacyCustomerRedactionJobs.status, PARKED_JOB_STATUSES),
                ),
              );
      if (affectedRows(moved) !== 1) throw refused({ allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inProgress });
    }

    let exportDiscarded = false;
    if (locked.artifact && locked.artifact.status !== "deleted" && locked.artifact.deliveryStatus === "pending") {
      const due = await tx
        .update(shopifyPrivacyArtifacts)
        .set({ expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING })
        .where(
          and(
            eq(shopifyPrivacyArtifacts.requestId, locked.id),
            eq(shopifyPrivacyArtifacts.organizationId, locked.organizationId),
            eq(shopifyPrivacyArtifacts.storeId, locked.storeId),
            eq(shopifyPrivacyArtifacts.objectKey, locked.artifact.objectKey),
            inArray(shopifyPrivacyArtifacts.status, ["writing", "ready"]),
            eq(shopifyPrivacyArtifacts.deliveryStatus, "pending"),
            gt(shopifyPrivacyArtifacts.expiresAt, SHOPIFY_PRIVACY_ARTIFACT_DISCARDING),
          ),
        );
      exportDiscarded = affectedRows(due) === 1 || locked.artifact.expiresAt <= SHOPIFY_PRIVACY_ARTIFACT_DISCARDING;
    }

    // Normally released already when the job parked; this request's fence only.
    await tx
      .update(shopifyConnectorStores)
      .set({ privacyRedactionState: "active", privacyRedactionRequestId: null })
      .where(
        and(
          eq(shopifyConnectorStores.id, locked.storeId),
          eq(shopifyConnectorStores.organizationId, locked.organizationId),
          eq(shopifyConnectorStores.privacyRedactionState, "customer_redacting"),
          eq(shopifyConnectorStores.privacyRedactionRequestId, locked.id),
        ),
      );

    await tx
      .update(shopifyPrivacyRequests)
      .set({ status: "completed", completedAt: now, completionNote: shopifyPrivacyOperatorCloseNote(input.outcome) })
      .where(
        and(
          eq(shopifyPrivacyRequests.id, locked.id),
          eq(shopifyPrivacyRequests.organizationId, locked.organizationId),
          eq(shopifyPrivacyRequests.storeId, locked.storeId),
          eq(shopifyPrivacyRequests.topic, locked.topic),
        ),
      );
    await audit(tx, locked, input.actor, SHOPIFY_PRIVACY_AUDIT_ACTIONS.closed, {
      ...before(locked),
      outcome: input.outcome,
      reference: input.reference,
      selectorsDestroyed: affectedRows(selectors),
      exportDiscarded,
    });
    return { outcome: "closed" as const };
  });
}
