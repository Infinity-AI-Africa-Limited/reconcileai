/**
 * Staff retry and close of stopped Shopify privacy requests, against a real,
 * isolated MySQL database: the locks, the transaction, the audit chain, and the
 * real workers picking a retried job back up. Disabled unless DATABASE_URL is a
 * local target, so it can never use a developer's or Railway's database.
 *
 * The export sweep is global (it reads every due export), so it is run only
 * with a storage fake that refuses any object this file did not create: it can
 * then never mark another test's export deleted.
 */
import { createHash } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type { Pool } from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditChainLocks, auditLogs, organizations, users } from "../../../drizzle/schema";
import {
  shopifyConnectorStores,
  shopifyPrivacyArtifacts,
  shopifyPrivacyCustomerRedactionJobs,
  shopifyPrivacyDataRequestJobs,
  shopifyPrivacyQueueOutbox,
  shopifyPrivacyRequests,
  shopifyPrivacyRequestSelectors,
  shopifyShopRedactionJobs,
  shopifyShopRedactionReceipts,
} from "../../../drizzle/shopify_schema";
import { SHOPIFY_PRIVACY_REFUSALS } from "../../../shared/shopifyPrivacyResolution";
import { classifyDatabaseTarget } from "../../dbTarget";
import { createAppPool } from "../../dbSession";
import { inRolledBackSnapshot } from "../../dbSnapshot.testkit";
import { handleShopifyCustomerRedactionJob } from "./customerRedaction";
import { findShopifyPrivacyRequestsNeedingAttention } from "./privacyDeadlines";
import {
  authorizeAndReadPrivacyArtifact,
  cleanupExpiredShopifyPrivacyArtifacts,
  confirmPrivacyArtifactDelivery,
  handleShopifyPrivacyJob,
  loadPrivacyArtifactForDownload,
  SHOPIFY_PRIVACY_ARTIFACT_DISCARDING,
  SHOPIFY_PRIVACY_UPLOAD_SETTLE_MS,
} from "./privacyCompletion";
import {
  closeShopifyPrivacyRequest,
  listShopifyPrivacyRequestsForStaff,
  retryShopifyPrivacyRequest,
  SHOPIFY_PRIVACY_AUDIT_ACTIONS,
  SHOPIFY_PRIVACY_AUDIT_ENTITY,
  ShopifyPrivacyOperationError,
  type ShopifyPrivacyStaffActor,
  type ShopifyPrivacyStaffCursor,
} from "./privacyOperations";
import { handleShopifyShopRedactionJob } from "./shopRedaction";

const url = process.env.DATABASE_URL;
const localDatabase = Boolean(url) && classifyDatabaseTarget(url).local;
const DAY = 24 * 60 * 60_000;
const NOW = new Date("2026-12-01T09:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);
/** Long ago, so this file's listed requests sort first under the page's limit. */
const LONG_AGO = new Date("2001-02-03T04:05:06.000Z");

const insertId = (result: unknown) => Number((result as [{ insertId: number }])[0].insertId);

type Topic = "customers/data_request" | "customers/redact" | "shop/redact";
type OutboxKind = "customer_request" | "customer_redact" | "shop_redact";
const KIND: Record<Topic, OutboxKind> = {
  "customers/data_request": "customer_request",
  "customers/redact": "customer_redact",
  "shop/redact": "shop_redact",
};

/** Selectors decrypt to these: a customer id and an order id, as admission stored them. */
const decrypt = async (_organizationId: number, value: string) =>
  value === "enc-customer" ? "41" : value === "enc-order" ? "501" : null;

describe.runIf(localDatabase)("when staff resolve stopped Shopify privacy requests in MySQL", () => {
  let pool: Pool;
  let db: MySql2Database;
  const nonce = `${Date.now()}${Math.floor(Math.random() * 1_000)}`.slice(-12);
  let nextShopJobId = 700_000_000 + Math.floor(Math.random() * 90_000_000);
  const orgIds: number[] = [];
  const staffIds: number[] = [];
  const outboxKeys: Array<{ kind: OutboxKind; jobId: number }> = [];
  const runIds: string[] = [];
  const ourObjects = new Set<string>();
  let seq = 0;
  let staff: ShopifyPrivacyStaffActor;

  const tag = () => `${nonce}_${++seq}`;
  const uuid = () => `00000000-0000-4000-8000-${String(++seq).padStart(4, "0")}${nonce.slice(-8)}`;
  const deps = () => ({ db: db as never, now: () => NOW });

  beforeAll(async () => {
    pool = createAppPool(url!).promise();
    db = drizzle(pool);
    const t = tag();
    staffIds.push(
      insertId(
        await db.insert(users).values({
          openId: `privdesk_staff_${t}`.slice(0, 64),
          name: "Rehearsal operator",
          email: `operator-${t}@example.invalid`,
          role: "super_admin",
          isActive: true,
        }),
      ),
    );
    staff = { userId: staffIds[0], ipAddress: "203.0.113.9", userAgent: "privacy-desk-rehearsal" };
  });

  afterAll(async () => {
    if (!db) return;
    const steps: Array<() => Promise<unknown>> = [];
    if (orgIds.length) {
      steps.push(
        () => db.delete(shopifyPrivacyRequestSelectors).where(inArray(shopifyPrivacyRequestSelectors.organizationId, orgIds)),
        () => db.delete(shopifyPrivacyArtifacts).where(inArray(shopifyPrivacyArtifacts.organizationId, orgIds)),
        () => db.delete(shopifyPrivacyDataRequestJobs).where(inArray(shopifyPrivacyDataRequestJobs.organizationId, orgIds)),
        () =>
          db
            .delete(shopifyPrivacyCustomerRedactionJobs)
            .where(inArray(shopifyPrivacyCustomerRedactionJobs.organizationId, orgIds)),
        () => db.delete(shopifyShopRedactionJobs).where(inArray(shopifyShopRedactionJobs.organizationId, orgIds)),
        () => db.delete(shopifyPrivacyRequests).where(inArray(shopifyPrivacyRequests.organizationId, orgIds)),
        () => db.delete(shopifyConnectorStores).where(inArray(shopifyConnectorStores.organizationId, orgIds)),
        () => db.delete(users).where(inArray(users.organizationId, orgIds)),
        () => db.delete(auditLogs).where(inArray(auditLogs.organizationId, orgIds)),
        () => db.delete(auditChainLocks).where(inArray(auditChainLocks.chainKey, orgIds)),
        () => db.delete(organizations).where(inArray(organizations.id, orgIds)),
      );
    }
    for (const { kind, jobId } of outboxKeys) {
      steps.push(() =>
        db
          .delete(shopifyPrivacyQueueOutbox)
          .where(and(eq(shopifyPrivacyQueueOutbox.kind, kind), eq(shopifyPrivacyQueueOutbox.jobId, jobId))),
      );
    }
    if (runIds.length) {
      steps.push(() => db.delete(shopifyShopRedactionReceipts).where(inArray(shopifyShopRedactionReceipts.runId, runIds)));
    }
    if (staffIds.length) steps.push(() => db.delete(users).where(inArray(users.id, staffIds)));
    for (const step of steps) {
      try {
        await step();
      } catch (error) {
        console.error("[privacyOperations.db.test] cleanup step failed:", error);
      }
    }
    await pool.end();
  });

  // ─── Seeding ────────────────────────────────────────────────────────

  async function seedTenant(state: { organization?: "active" | "redacting"; store?: "active" | "redacting" } = {}) {
    const t = tag();
    const deletionState = state.organization ?? "active";
    const organizationId = insertId(
      await db.insert(organizations).values({
        name: `Privacy desk rehearsal ${t}`,
        code: `PRIVDESK_${t}`.slice(0, 50),
        segment: "retail_commerce",
        onboardingChannel: "shopify_public_app",
        deletionState,
        isActive: deletionState === "active",
        redactingAt: deletionState === "redacting" ? NOW : null,
      }),
    );
    orgIds.push(organizationId);
    const adminId = insertId(
      await db.insert(users).values({
        openId: `privdesk_${t}`.slice(0, 64),
        name: "Masked rehearsal merchant",
        email: `masked-${t}@example.invalid`,
        role: "admin",
        organizationId,
        isActive: true,
      }),
    );
    const storeId = insertId(
      await db.insert(shopifyConnectorStores).values({
        organizationId,
        shopDomain: `privdesk-${t}.myshopify.com`,
        shopId: `shop_${t}`,
        displayName: "Masked rehearsal store",
        grantedScopes: "read_orders",
        requestedScopes: "read_orders",
        status: state.store ?? "active",
        claimedByUserId: adminId,
      }),
    );
    return { organizationId, adminId, storeId };
  }
  type Tenant = Awaited<ReturnType<typeof seedTenant>>;

  async function seedRequest(
    tenant: Tenant,
    topic: Topic,
    fields: {
      status: (typeof shopifyPrivacyRequests.$inferInsert)["status"];
      admissionErrorCode?: string | null;
      completionNote?: string | null;
      receivedAt?: Date;
    },
  ) {
    return insertId(
      await db.insert(shopifyPrivacyRequests).values({
        organizationId: tenant.organizationId,
        storeId: tenant.storeId,
        topic,
        requestHash: `receipt_${tag()}`,
        status: fields.status,
        admissionErrorCode: fields.admissionErrorCode ?? null,
        completionNote: fields.completionNote ?? null,
        receivedAt: fields.receivedAt ?? at(-2 * DAY),
      }),
    );
  }

  async function addOutbox(kind: OutboxKind, jobId: number, attempts: number) {
    outboxKeys.push({ kind, jobId });
    await db.insert(shopifyPrivacyQueueOutbox).values({ kind, jobId, status: "dispatched", attempts, dispatchedAt: at(-DAY) });
  }

  /** A customer request's job, as its worker last left it, and its dispatched queue entry. */
  async function seedCustomerJob(
    tenant: Tenant,
    requestId: number,
    topic: "customers/data_request" | "customers/redact",
    fields: { status: string; failureCode?: string | null; attempts?: number; dispatches?: number },
  ) {
    const table = topic === "customers/data_request" ? shopifyPrivacyDataRequestJobs : shopifyPrivacyCustomerRedactionJobs;
    await db.insert(table).values({
      requestId,
      organizationId: tenant.organizationId,
      storeId: tenant.storeId,
      status: fields.status as never,
      failureCode: fields.failureCode ?? null,
      attempts: fields.attempts ?? 1,
      lastCheckpoint: fields.status,
    });
    await addOutbox(KIND[topic], requestId, fields.dispatches ?? 1);
  }

  async function seedShopJob(
    tenant: Tenant,
    requestId: number,
    fields: { status: string; failureCode?: string | null; attempts?: number; dispatches?: number; startedAt: Date },
  ) {
    const id = nextShopJobId++;
    const runId = uuid();
    runIds.push(runId);
    const [request] = await db
      .select({ requestHash: shopifyPrivacyRequests.requestHash })
      .from(shopifyPrivacyRequests)
      .where(eq(shopifyPrivacyRequests.id, requestId));
    await db.insert(shopifyShopRedactionJobs).values({
      id,
      runId,
      organizationId: tenant.organizationId,
      storeId: tenant.storeId,
      privacyRequestId: requestId,
      requestHash: request.requestHash,
      webhookId: `wh_${tag()}`,
      status: fields.status as never,
      failureCode: fields.failureCode ?? null,
      attempts: fields.attempts ?? 1,
      manifestVersion: 1,
      startedAt: fields.startedAt,
    });
    await addOutbox("shop_redact", id, fields.dispatches ?? 1);
    return id;
  }

  async function seedSelector(tenant: Tenant, requestId: number, resourceType: "customer" | "order", position: number, enc: string) {
    await db.insert(shopifyPrivacyRequestSelectors).values({
      requestId,
      organizationId: tenant.organizationId,
      resourceType,
      position,
      externalIdEnc: enc,
      externalIdHmac: `hmac_${tag()}`,
    });
  }

  async function seedArtifact(
    tenant: Tenant,
    requestId: number,
    fields: { status: "writing" | "ready" | "deleted"; expiresAt: Date; deletedAt?: Date | null },
  ) {
    const objectKey = `org/${tenant.organizationId}/privacy/shopify/${requestId}/${uuid()}.json`;
    ourObjects.add(objectKey);
    await db.insert(shopifyPrivacyArtifacts).values({
      requestId,
      organizationId: tenant.organizationId,
      storeId: tenant.storeId,
      publicId: uuid(),
      artifactKind: "zero_record_attestation",
      objectKey,
      sha256: fields.status === "writing" ? null : "a".repeat(64),
      sizeBytes: fields.status === "writing" ? null : 10,
      recordsFound: 0,
      status: fields.status,
      recipientUserId: tenant.adminId,
      generatedAt: at(-3 * DAY),
      expiresAt: fields.expiresAt,
      deletedAt: fields.deletedAt ?? null,
    });
    return objectKey;
  }

  // ─── Reading ────────────────────────────────────────────────────────

  const requestRow = async (id: number) =>
    (await db.select().from(shopifyPrivacyRequests).where(eq(shopifyPrivacyRequests.id, id)))[0];
  const dataJob = async (requestId: number) =>
    (await db.select().from(shopifyPrivacyDataRequestJobs).where(eq(shopifyPrivacyDataRequestJobs.requestId, requestId)))[0];
  const redactJob = async (requestId: number) =>
    (
      await db
        .select()
        .from(shopifyPrivacyCustomerRedactionJobs)
        .where(eq(shopifyPrivacyCustomerRedactionJobs.requestId, requestId))
    )[0];
  const shopJob = async (id: number) =>
    (await db.select().from(shopifyShopRedactionJobs).where(eq(shopifyShopRedactionJobs.id, id)))[0];
  const artifactOf = async (requestId: number) =>
    (await db.select().from(shopifyPrivacyArtifacts).where(eq(shopifyPrivacyArtifacts.requestId, requestId)))[0];
  const outboxOf = async (kind: OutboxKind, jobId: number) =>
    (
      await db
        .select()
        .from(shopifyPrivacyQueueOutbox)
        .where(and(eq(shopifyPrivacyQueueOutbox.kind, kind), eq(shopifyPrivacyQueueOutbox.jobId, jobId)))
    )[0];
  const selectorsOf = async (requestId: number) =>
    db.select().from(shopifyPrivacyRequestSelectors).where(eq(shopifyPrivacyRequestSelectors.requestId, requestId));
  const storeOf = async (tenant: Tenant) =>
    (await db.select().from(shopifyConnectorStores).where(eq(shopifyConnectorStores.id, tenant.storeId)))[0];

  async function auditsOf(requestId: number) {
    const rows = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.entityType, SHOPIFY_PRIVACY_AUDIT_ENTITY), eq(auditLogs.entityId, requestId)))
      .orderBy(asc(auditLogs.id));
    return rows.map((row) => ({
      ...row,
      details: typeof row.details === "string" ? JSON.parse(row.details) : row.details,
    }));
  }

  async function refusalOf(attempt: Promise<unknown>) {
    try {
      await attempt;
    } catch (error) {
      if (error instanceof ShopifyPrivacyOperationError) return { code: error.code, message: error.message };
      throw error;
    }
    throw new Error("expected the operation to be refused");
  }

  // ─── The list ───────────────────────────────────────────────────────

  describe("when staff open the page", () => {
    it("should list what the owner's reminder counts, with what may be done about each", async () => {
      const tenant = await seedTenant();
      const parked = await seedRequest(tenant, "customers/data_request", {
        status: "manual_review",
        completionNote: "merchant_admin_unavailable",
        receivedAt: LONG_AGO,
      });
      await seedCustomerJob(tenant, parked, "customers/data_request", {
        status: "manual_review",
        failureCode: "merchant_admin_unavailable",
      });
      const quarantined = await seedRequest(tenant, "customers/redact", {
        status: "manual_review",
        admissionErrorCode: "selectors_unavailable",
        receivedAt: LONG_AGO,
      });
      await seedCustomerJob(tenant, quarantined, "customers/redact", {
        status: "manual_review",
        failureCode: "selector_integrity_failed",
      });
      const stuck = await seedRequest(tenant, "customers/data_request", { status: "received", receivedAt: LONG_AGO });
      await seedCustomerJob(tenant, stuck, "customers/data_request", { status: "received" });
      const fresh = await seedRequest(tenant, "customers/data_request", { status: "received", receivedAt: at(-60 * 60_000) });
      await seedCustomerJob(tenant, fresh, "customers/data_request", { status: "received" });
      const done = await seedRequest(tenant, "customers/data_request", { status: "completed", receivedAt: LONG_AGO });

      const erased = await seedTenant({ organization: "redacting", store: "redacting" });
      const erasure = await seedRequest(erased, "shop/redact", {
        status: "manual_review",
        completionNote: "unmanaged_file_reference",
        receivedAt: LONG_AGO,
      });
      await seedShopJob(erased, erasure, {
        status: "manual_review",
        failureCode: "unmanaged_file_reference",
        startedAt: at(-DAY),
      });

      const page = await listShopifyPrivacyRequestsForStaff({}, deps());
      const ours = new Map(page.rows.filter((row) => [parked, quarantined, stuck, fresh, done, erasure].includes(row.requestId)).map((row) => [row.requestId, row]));

      expect([...ours.keys()].sort((a, b) => a - b)).toEqual([parked, quarantined, stuck, erasure].sort((a, b) => a - b));
      expect(ours.get(parked)).toMatchObject({
        topic: "customers/data_request",
        jobStatus: "manual_review",
        reason: "merchant_admin_unavailable",
        overdue: true,
        organizationId: tenant.organizationId,
        exportState: "none",
        canRetry: { allowed: true },
        canClose: { allowed: true },
      });
      expect(ours.get(quarantined)).toMatchObject({
        reason: "selectors_unavailable",
        exportState: null,
        canRetry: { allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.retryCannotHelp },
        canClose: { allowed: true },
      });
      expect(ours.get(stuck)).toMatchObject({
        jobStatus: "received",
        canRetry: { allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inProgress },
        canClose: { allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.inProgress },
      });
      expect(ours.get(erasure)).toMatchObject({
        topic: "shop/redact",
        jobStatus: "manual_review",
        canRetry: { allowed: true },
        canClose: { allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.closeShopErasure },
      });
    });

    it("should carry statuses, codes and counts only, never request content", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", {
        status: "manual_review",
        completionNote: "merchant_admin_unavailable",
        receivedAt: LONG_AGO,
      });
      await seedCustomerJob(tenant, requestId, "customers/data_request", {
        status: "manual_review",
        failureCode: "merchant_admin_unavailable",
      });
      await seedSelector(tenant, requestId, "customer", 0, "enc-customer");
      const [{ requestHash }] = await db
        .select({ requestHash: shopifyPrivacyRequests.requestHash })
        .from(shopifyPrivacyRequests)
        .where(eq(shopifyPrivacyRequests.id, requestId));

      const row = (await listShopifyPrivacyRequestsForStaff({}, deps())).rows.find((each) => each.requestId === requestId);

      expect(Object.keys(row ?? {}).sort()).toEqual(
        [
          "attempts",
          "canClose",
          "canRetry",
          "daysLeft",
          "dueAt",
          "exportState",
          "guidance",
          "jobStatus",
          "organizationId",
          "organizationName",
          "overdue",
          "reason",
          "receivedAt",
          "requestId",
          "requestStatus",
          "shopDomain",
          "topic",
        ].sort(),
      );
      const serialized = JSON.stringify(row);
      expect(serialized).not.toContain(requestHash);
      expect(serialized).not.toContain("enc-customer");
    });
  });

  describe("when more requests need attention than one page holds", () => {
    type Handle = typeof db;
    // The list counts every tenant's requests, and other test files write and
    // delete them while this one runs, so each test reads one snapshot.
    const inSnapshot = <T,>(work: (tx: Handle) => Promise<T>) => inRolledBackSnapshot(db, work);

    async function requestIn(
      tx: Handle,
      tenant: Tenant,
      receivedAt: Date,
      status: (typeof shopifyPrivacyRequests.$inferInsert)["status"] = "manual_review",
    ) {
      const requestId = insertId(
        await tx.insert(shopifyPrivacyRequests).values({
          organizationId: tenant.organizationId,
          storeId: tenant.storeId,
          topic: "customers/data_request",
          requestHash: `receipt_${tag()}`,
          status,
          receivedAt,
        }),
      );
      if (status === "manual_review" || status === "blocked_legal_retention") {
        await tx.insert(shopifyPrivacyDataRequestJobs).values({
          requestId,
          organizationId: tenant.organizationId,
          storeId: tenant.storeId,
          status,
          failureCode: status === "manual_review" ? "merchant_admin_unavailable" : null,
          attempts: 1,
          lastCheckpoint: status,
        });
      }
      return requestId;
    }

    const list = (tx: Handle, options: { after?: ShopifyPrivacyStaffCursor; pageSize?: number }) =>
      listShopifyPrivacyRequestsForStaff(options, { db: tx as never, now: () => NOW });

    it("should reach every request a page at a time, however many that cannot be acted on are ahead of it", async () => {
      const tenant = await seedTenant();
      // Earlier than any other test's requests, so these lead the queue.
      const FRONT = new Date("1987-03-04T05:06:07.000Z");
      const second = (n: number) => new Date(FRONT.getTime() + n * 1000);

      const walked = await inSnapshot(async (tx) => {
        // Three legal holds first: nothing on the page can move them.
        const held = [
          await requestIn(tx, tenant, second(0), "blocked_legal_retention"),
          await requestIn(tx, tenant, second(1), "blocked_legal_retention"),
          await requestIn(tx, tenant, second(1), "blocked_legal_retention"),
        ];
        // Behind them, requests staff can act on; the first shares the holds'
        // receipt time, so the first page ends between requests received together.
        const actionable = [
          await requestIn(tx, tenant, second(1)),
          await requestIn(tx, tenant, second(2)),
          await requestIn(tx, tenant, second(3)),
          await requestIn(tx, tenant, second(3)),
        ];
        // Start just before these, wherever older requests may sit.
        const start = { receivedAt: second(-1), requestId: 0 };
        const first = await list(tx, { after: start, pageSize: 3 });
        const secondPage = await list(tx, { after: first.next ?? undefined, pageSize: 3 });
        const third = await list(tx, { after: secondPage.next ?? undefined, pageSize: 3 });
        return { held, actionable, pages: [first, secondPage, third] };
      });

      const [first, secondPage, third] = walked.pages;
      const [a1, a2, a3, a4] = walked.actionable;
      expect(first.rows.map((row) => row.requestId)).toEqual(walked.held);
      for (const row of first.rows) {
        expect(row.canRetry).toEqual({ allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.legalHold });
        expect(row.canClose).toEqual({ allowed: false, why: SHOPIFY_PRIVACY_REFUSALS.legalHold });
      }
      expect(first.next).toEqual({ receivedAt: second(1), requestId: walked.held[2] });

      // The request behind the holds is reachable, and can be acted on.
      expect(secondPage.rows.map((row) => row.requestId)).toEqual([a1, a2, a3]);
      expect(secondPage.rows[0]).toMatchObject({ canRetry: { allowed: true }, canClose: { allowed: true } });
      expect(secondPage.next).toEqual({ receivedAt: second(3), requestId: a3 });
      expect(third.rows[0]?.requestId).toBe(a4);

      // Every page counts the same requests, and numbers its own.
      expect(secondPage.totals).toEqual(first.totals);
      expect(third.totals).toEqual(first.totals);
      expect(secondPage.skipped - first.skipped).toBe(3);
      expect(third.skipped - first.skipped).toBe(6);
    });

    it("should count every request that needs attention by urgency, whichever page it is on, as the owner's reminder does", async () => {
      const tenant = await seedTenant();
      const ago = (ms: number) => new Date(NOW.getTime() - ms);
      const counted = await inSnapshot(async (tx) => {
        const before = await list(tx, { pageSize: 1 });
        const reminderBefore = await findShopifyPrivacyRequestsNeedingAttention(tx as never, NOW);
        // Overdue: due a second ago, and due decades ago.
        await requestIn(tx, tenant, ago(30 * DAY + 1000));
        await requestIn(tx, tenant, new Date("1987-03-04T05:06:07.000Z"));
        // Due soon: due this very moment, and with 7 days and 23:59:59 left.
        await requestIn(tx, tenant, ago(30 * DAY));
        await requestIn(tx, tenant, ago(22 * DAY + 1000));
        // On time: 8 whole days left; and one stuck for 4 days, 26 days left.
        await requestIn(tx, tenant, ago(22 * DAY));
        await requestIn(tx, tenant, ago(4 * DAY), "received");
        // Not counted: moving for a day, and complete.
        await requestIn(tx, tenant, ago(DAY), "received");
        await requestIn(tx, tenant, LONG_AGO, "completed");
        const after = await list(tx, { pageSize: 1 });
        const later = await list(tx, { pageSize: 1, after: after.next ?? undefined });
        const reminderAfter = await findShopifyPrivacyRequestsNeedingAttention(tx as never, NOW);
        return { before, after, later, reminderBefore, reminderAfter };
      });

      const added = (field: "total" | "overdue" | "dueSoon") => counted.after.totals[field] - counted.before.totals[field];
      expect(added("total")).toBe(6);
      expect(added("overdue")).toBe(2);
      expect(added("dueSoon")).toBe(2);
      expect(counted.later.totals).toEqual(counted.after.totals);

      // The page and the email count the same requests.
      const sum = (groups: { requests: number; overdue: number }[], field: "requests" | "overdue") =>
        groups.reduce((total, group) => total + Number(group[field]), 0);
      expect(sum(counted.reminderAfter, "requests")).toBe(counted.after.totals.total);
      expect(sum(counted.reminderAfter, "overdue")).toBe(counted.after.totals.overdue);
      expect(sum(counted.reminderBefore, "requests")).toBe(counted.before.totals.total);
    });
  });

  // ─── Retry ──────────────────────────────────────────────────────────

  describe("when staff retry a data request whose cause has been fixed", () => {
    it("should re-arm it once, keep its queue count, record who did it, and let the worker deliver", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", {
        status: "manual_review",
        completionNote: "merchant_admin_unavailable",
      });
      await seedCustomerJob(tenant, requestId, "customers/data_request", {
        status: "manual_review",
        failureCode: "merchant_admin_unavailable",
        attempts: 6,
        dispatches: 3,
      });
      await seedSelector(tenant, requestId, "customer", 0, "enc-customer");

      expect(await retryShopifyPrivacyRequest({ requestId, actor: staff }, deps())).toEqual({ outcome: "retried" });

      expect(await dataJob(requestId)).toMatchObject({
        status: "failed_retryable",
        attempts: 0,
        failureCode: null,
        leaseId: null,
        nextAttemptAt: null,
        lastCheckpoint: "operator_retry",
      });
      expect(await requestRow(requestId)).toMatchObject({
        status: "failed_retryable",
        completionNote: "operator_retry",
        completedAt: null,
      });
      // Never reset: the count names each queue entry.
      expect(await outboxOf("customer_request", requestId)).toMatchObject({ status: "pending", attempts: 3, nextAttemptAt: null });
      const audits = await auditsOf(requestId);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: SHOPIFY_PRIVACY_AUDIT_ACTIONS.retried,
        organizationId: tenant.organizationId,
        userId: staff.userId,
        ipAddress: staff.ipAddress,
        details: {
          topic: "customers/data_request",
          previousRequestStatus: "manual_review",
          previousJobStatus: "manual_review",
          previousReason: "merchant_admin_unavailable",
          attemptsBefore: 6,
          exportRecordRemoved: false,
        },
      });
      expect(audits[0].recordHash).toMatch(/^[0-9a-f]{64}$/);

      // The queue delivers it; the real worker claims it and runs every check again.
      const uploaded: string[] = [];
      await handleShopifyPrivacyJob(
        { kind: "customer_request", jobId: requestId },
        { db: db as never, now: () => NOW, uuid, decrypt, putObject: async (key: string) => (uploaded.push(key), { key }) },
      );
      expect(await dataJob(requestId)).toMatchObject({ status: "awaiting_delivery", attempts: 1 });
      expect(await requestRow(requestId)).toMatchObject({
        status: "awaiting_delivery",
        completionNote: "zero_record_attestation_ready",
      });
      expect(await artifactOf(requestId)).toMatchObject({ status: "ready", objectKey: uploaded[0] });
    });

    it("should let one of two staff retrying at once through, and refuse the other", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", {
        status: "failed_terminal",
        completionNote: "worker_failed",
      });
      await seedCustomerJob(tenant, requestId, "customers/data_request", {
        status: "failed_terminal",
        failureCode: "worker_failed",
        attempts: 6,
      });

      const results = await Promise.allSettled([
        retryShopifyPrivacyRequest({ requestId, actor: staff }, deps()),
        retryShopifyPrivacyRequest({ requestId, actor: staff }, deps()),
      ]);

      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const [rejected] = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
      expect(rejected.reason).toBeInstanceOf(ShopifyPrivacyOperationError);
      expect(rejected.reason).toMatchObject({ code: "CONFLICT", message: SHOPIFY_PRIVACY_REFUSALS.inProgress });
      expect(await auditsOf(requestId)).toHaveLength(1);
    });
  });

  describe("when the retried cause has not been fixed", () => {
    it("should park again with the same reason, then complete once it is fixed", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/redact", {
        status: "manual_review",
        completionNote: "selector_integrity_failed",
      });
      await seedCustomerJob(tenant, requestId, "customers/redact", {
        status: "manual_review",
        failureCode: "selector_integrity_failed",
        dispatches: 2,
      });
      const worker = () => handleShopifyCustomerRedactionJob(requestId, { db: db as never, now: () => NOW, uuid, decrypt });

      // No customer identifier stored: the worker's own check fails again.
      expect(await retryShopifyPrivacyRequest({ requestId, actor: staff }, deps())).toEqual({ outcome: "retried" });
      await worker();
      expect(await redactJob(requestId)).toMatchObject({ status: "manual_review", failureCode: "selector_integrity_failed" });
      expect(await requestRow(requestId)).toMatchObject({ status: "manual_review", completionNote: "selector_integrity_failed" });

      // Fixed: the identifier is readable now.
      await seedSelector(tenant, requestId, "customer", 0, "enc-customer");
      expect(await retryShopifyPrivacyRequest({ requestId, actor: staff }, deps())).toEqual({ outcome: "retried" });
      await worker();
      expect(await redactJob(requestId)).toMatchObject({ status: "completed" });
      expect(await requestRow(requestId)).toMatchObject({
        status: "completed",
        completionNote: "scope_a_no_personal_data_persisted",
      });
      expect(await selectorsOf(requestId)).toEqual([]);
      expect(await storeOf(tenant)).toMatchObject({ privacyRedactionState: "active", privacyRedactionRequestId: null });
      expect(await outboxOf("customer_redact", requestId)).toMatchObject({ attempts: 2 });
      expect((await auditsOf(requestId)).map((audit) => audit.action)).toEqual([
        SHOPIFY_PRIVACY_AUDIT_ACTIONS.retried,
        SHOPIFY_PRIVACY_AUDIT_ACTIONS.retried,
      ]);
    });
  });

  describe("when a data request's old export is still stored", () => {
    it("should have the sweep delete it first, then build a new export under a new name", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", {
        status: "manual_review",
        completionNote: "artifact_integrity_failed",
      });
      await seedCustomerJob(tenant, requestId, "customers/data_request", {
        status: "manual_review",
        failureCode: "artifact_integrity_failed",
      });
      await seedSelector(tenant, requestId, "customer", 0, "enc-customer");
      const oldKey = await seedArtifact(tenant, requestId, { status: "ready", expiresAt: at(3 * DAY) });

      // Step one: handed to the sweep. The job does not move yet.
      expect(await retryShopifyPrivacyRequest({ requestId, actor: staff }, deps())).toEqual({ outcome: "export_being_deleted" });
      expect(await artifactOf(requestId)).toMatchObject({ status: "ready", expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING });
      expect(await dataJob(requestId)).toMatchObject({ status: "manual_review" });
      // A second click changes nothing and records nothing.
      expect(await retryShopifyPrivacyRequest({ requestId, actor: staff }, deps())).toEqual({ outcome: "export_being_deleted" });
      expect((await auditsOf(requestId)).map((audit) => audit.action)).toEqual([SHOPIFY_PRIVACY_AUDIT_ACTIONS.exportDiscardRequested]);

      // The real sweep deletes it, as it does every expired export.
      const deleted: string[] = [];
      await cleanupExpiredShopifyPrivacyArtifacts({
        db: db as never,
        now: () => SHOPIFY_PRIVACY_ARTIFACT_DISCARDING,
        deleteObject: async (key: string) => {
          if (!ourObjects.has(key)) throw new Error("not this test's object");
          deleted.push(key);
        },
      });
      expect(deleted).toEqual([oldKey]);
      expect(await artifactOf(requestId)).toMatchObject({ status: "deleted" });

      // Step two: the deleted record goes, and the worker builds a new export.
      expect(await retryShopifyPrivacyRequest({ requestId, actor: staff }, deps())).toEqual({ outcome: "retried" });
      expect(await artifactOf(requestId)).toBeUndefined();
      const uploaded: string[] = [];
      await handleShopifyPrivacyJob(
        { kind: "customer_request", jobId: requestId },
        { db: db as never, now: () => NOW, uuid, decrypt, putObject: async (key: string) => (uploaded.push(key), { key }) },
      );
      const fresh = await artifactOf(requestId);
      expect(fresh).toMatchObject({ status: "ready", deliveryStatus: "pending", objectKey: uploaded[0] });
      expect(fresh.objectKey).not.toBe(oldKey);
      expect(await dataJob(requestId)).toMatchObject({ status: "awaiting_delivery" });
      expect((await auditsOf(requestId)).map((audit) => [audit.action, audit.details.exportRecordRemoved])).toEqual([
        [SHOPIFY_PRIVACY_AUDIT_ACTIONS.exportDiscardRequested, undefined],
        [SHOPIFY_PRIVACY_AUDIT_ACTIONS.retried, true],
      ]);
    });

    it("should wait until no upload of a just-deleted export can still land", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", {
        status: "manual_review",
        completionNote: "artifact_expired",
      });
      await seedCustomerJob(tenant, requestId, "customers/data_request", { status: "manual_review", failureCode: "artifact_expired" });
      const deletedAt = at(-60_000);
      await seedArtifact(tenant, requestId, { status: "deleted", expiresAt: at(-2 * 60_000), deletedAt });

      expect(await retryShopifyPrivacyRequest({ requestId, actor: staff }, deps())).toEqual({ outcome: "export_being_deleted" });
      expect(await artifactOf(requestId)).toMatchObject({ status: "deleted" });
      expect(await dataJob(requestId)).toMatchObject({ status: "manual_review" });
      expect(await auditsOf(requestId)).toEqual([]);
      const listed = (await listShopifyPrivacyRequestsForStaff({}, deps())).rows.find((row) => row.requestId === requestId);
      expect(listed?.exportState).toBe("being_deleted");

      const settled = { db: db as never, now: () => new Date(deletedAt.getTime() + SHOPIFY_PRIVACY_UPLOAD_SETTLE_MS) };
      expect(await retryShopifyPrivacyRequest({ requestId, actor: staff }, settled)).toEqual({ outcome: "retried" });
      expect(await artifactOf(requestId)).toBeUndefined();
    });

    /**
     * Defence in depth: the upload deadline means an old export's upload has
     * ended long before its record can be replaced. Should one still finish,
     * it must not mark the NEW export ready with the old bytes' digest.
     */
    it("should never let the old export's late upload mark the new one ready", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", { status: "received" });
      await seedCustomerJob(tenant, requestId, "customers/data_request", { status: "received" });
      await seedSelector(tenant, requestId, "customer", 0, "enc-customer");
      let newKey = "";

      await expect(
        handleShopifyPrivacyJob(
          { kind: "customer_request", jobId: requestId },
          {
            db: db as never,
            now: () => NOW,
            uuid,
            decrypt,
            putObject: async (oldKey: string) => {
              // While this upload runs, the record is replaced by a new export
              // that another worker is still writing.
              newKey = `org/${tenant.organizationId}/privacy/shopify/${requestId}/${uuid()}.json`;
              await db
                .update(shopifyPrivacyArtifacts)
                .set({ objectKey: newKey, publicId: uuid(), status: "writing", sha256: null, sizeBytes: null })
                .where(and(eq(shopifyPrivacyArtifacts.requestId, requestId), eq(shopifyPrivacyArtifacts.objectKey, oldKey)));
              return { key: oldKey };
            },
            deleteObject: async () => undefined,
          },
        ),
      ).rejects.toThrow("retry required");

      expect(await artifactOf(requestId)).toMatchObject({ objectKey: newKey, status: "writing", sha256: null });
    });

    /**
     * A download of the old export that is still reading from storage when
     * staff replace the export must not mark the new one served, or delivered.
     * If it did, the new export expiring unread would be reported as served but
     * never confirmed, for a file nobody downloaded (Greptile, #272).
     */
    it("should never let a slow download of the old export mark the new one served or delivered", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", { status: "awaiting_delivery" });
      await seedCustomerJob(tenant, requestId, "customers/data_request", { status: "awaiting_delivery" });
      await seedSelector(tenant, requestId, "customer", 0, "enc-customer");
      const oldKey = await seedArtifact(tenant, requestId, { status: "ready", expiresAt: at(3 * DAY) });
      const oldBytes = Buffer.from('{"rehearsal":"the old export"}');
      await db
        .update(shopifyPrivacyArtifacts)
        .set({ sha256: createHash("sha256").update(oldBytes).digest("hex"), sizeBytes: oldBytes.length })
        .where(eq(shopifyPrivacyArtifacts.requestId, requestId));
      const old = await loadPrivacyArtifactForDownload(db as never, (await artifactOf(requestId)).publicId);
      if (!old) throw new Error("the old export should be on offer");
      const merchant = { id: tenant.adminId, organizationId: tenant.organizationId, role: "admin", isActive: true };
      const sweep = (now: Date) =>
        cleanupExpiredShopifyPrivacyArtifacts({
          db: db as never,
          now: () => now,
          deleteObject: async (key: string) => {
            if (!ourObjects.has(key)) throw new Error("not this test's object");
          },
        });

      // The merchant starts downloading the old export, and the read is slow.
      let finishRead: (bytes: Buffer) => void = () => undefined;
      const reading = new Promise<Buffer>((resolve) => {
        finishRead = resolve;
      });
      const download = authorizeAndReadPrivacyArtifact({
        db: db as never,
        actor: merchant,
        artifact: old,
        now: NOW,
        readObject: async () => reading,
        audit: (async () => 1) as never,
      });

      // Meanwhile the export expires and the sweep deletes it, staff retry, and
      // the worker builds a new export under a new name.
      await db
        .update(shopifyPrivacyArtifacts)
        .set({ expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING })
        .where(eq(shopifyPrivacyArtifacts.requestId, requestId));
      await sweep(SHOPIFY_PRIVACY_ARTIFACT_DISCARDING);
      expect(await dataJob(requestId)).toMatchObject({ status: "manual_review", failureCode: "artifact_expired" });
      expect(await retryShopifyPrivacyRequest({ requestId, actor: staff }, deps())).toEqual({ outcome: "retried" });
      await handleShopifyPrivacyJob(
        { kind: "customer_request", jobId: requestId },
        { db: db as never, now: () => NOW, uuid, decrypt, putObject: async (key: string) => (ourObjects.add(key), { key }) },
      );
      const fresh = await artifactOf(requestId);
      expect(fresh).toMatchObject({ status: "ready", deliveryStatus: "pending", downloadedAt: null });
      expect(fresh.objectKey).not.toBe(oldKey);

      // The old download finishes. The merchant gets the file they asked for,
      // but the new export is not marked served...
      finishRead(oldBytes);
      expect((await download)?.bytes.equals(oldBytes)).toBe(true);
      expect(await artifactOf(requestId)).toMatchObject({ objectKey: fresh.objectKey, downloadedAt: null });
      // ...and confirming the old download does not deliver it.
      expect(await confirmPrivacyArtifactDelivery(db as never, old, tenant.adminId, NOW)).toBe("not_confirmed");
      expect(await artifactOf(requestId)).toMatchObject({ deliveryStatus: "pending", downloadedAt: null });
      expect(await dataJob(requestId)).toMatchObject({ status: "awaiting_delivery" });
      expect(await requestRow(requestId)).toMatchObject({ status: "awaiting_delivery" });
      expect(await selectorsOf(requestId)).toHaveLength(1);

      // So when the new export expires unread, it is reported as never downloaded.
      await db
        .update(shopifyPrivacyArtifacts)
        .set({ expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING })
        .where(eq(shopifyPrivacyArtifacts.requestId, requestId));
      await sweep(SHOPIFY_PRIVACY_ARTIFACT_DISCARDING);
      expect(await dataJob(requestId)).toMatchObject({ status: "manual_review", failureCode: "artifact_expired" });
    });
  });

  describe("when staff retry a shop erasure", () => {
    it("should re-arm it without restarting its upload wait, and let the worker finish the erasure", async () => {
      const tenant = await seedTenant({ organization: "redacting", store: "redacting" });
      const requestId = await seedRequest(tenant, "shop/redact", {
        status: "manual_review",
        completionNote: "unmanaged_file_reference",
      });
      const startedAt = at(-10 * 60_000);
      const jobId = await seedShopJob(tenant, requestId, {
        status: "manual_review",
        failureCode: "unmanaged_file_reference",
        attempts: 4,
        dispatches: 2,
        startedAt,
      });

      expect(await retryShopifyPrivacyRequest({ requestId, actor: staff }, deps())).toEqual({ outcome: "retried" });
      expect(await shopJob(jobId)).toMatchObject({ status: "failed_retryable", attempts: 0, failureCode: null, startedAt });
      expect(await requestRow(requestId)).toMatchObject({ status: "failed_retryable", completionNote: "operator_retry" });
      expect(await outboxOf("shop_redact", jobId)).toMatchObject({ status: "pending", attempts: 2 });
      expect(await auditsOf(requestId)).toEqual([
        expect.objectContaining({ action: SHOPIFY_PRIVACY_AUDIT_ACTIONS.retried, organizationId: tenant.organizationId }),
      ]);

      // The unmanaged file has been dealt with: the erasure now runs to the end.
      await handleShopifyShopRedactionJob(jobId, {
        db: db as never,
        now: () => NOW,
        listObjects: async () => [],
        deleteObject: async () => undefined,
      });
      expect(await db.select().from(organizations).where(eq(organizations.id, tenant.organizationId))).toEqual([]);
    });

    it("should refuse to retry one whose job is running", async () => {
      const tenant = await seedTenant({ organization: "redacting", store: "redacting" });
      const requestId = await seedRequest(tenant, "shop/redact", { status: "processing" });
      const jobId = await seedShopJob(tenant, requestId, { status: "processing", startedAt: at(-DAY) });

      expect(await refusalOf(retryShopifyPrivacyRequest({ requestId, actor: staff }, deps()))).toEqual({
        code: "CONFLICT",
        message: SHOPIFY_PRIVACY_REFUSALS.inProgress,
      });
      expect(await shopJob(jobId)).toMatchObject({ status: "processing" });
    });
  });

  // ─── Close ──────────────────────────────────────────────────────────

  describe("when staff close a data request by hand", () => {
    it("should destroy its identifiers, hand any stored export to the sweep, and record the reference", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", {
        status: "blocked_dependency",
        completionNote: "downstream_evidence_present",
      });
      await seedCustomerJob(tenant, requestId, "customers/data_request", {
        status: "blocked_dependency",
        failureCode: "downstream_evidence_present",
      });
      await seedSelector(tenant, requestId, "customer", 0, "enc-customer");
      await seedSelector(tenant, requestId, "order", 0, "enc-order");
      await seedArtifact(tenant, requestId, { status: "ready", expiresAt: at(3 * DAY) });

      expect(
        await closeShopifyPrivacyRequest(
          { requestId, outcome: "handled_outside_system", reference: "ZD-4821", actor: staff },
          deps(),
        ),
      ).toEqual({ outcome: "closed" });

      expect(await selectorsOf(requestId)).toEqual([]);
      expect(await dataJob(requestId)).toMatchObject({
        status: "completed",
        completedAt: NOW,
        selectorDestroyedAt: NOW,
        lastCheckpoint: "operator_closed",
      });
      expect(await artifactOf(requestId)).toMatchObject({ status: "ready", expiresAt: SHOPIFY_PRIVACY_ARTIFACT_DISCARDING });
      expect(await requestRow(requestId)).toMatchObject({
        status: "completed",
        completedAt: NOW,
        completionNote: "operator_closed:handled_outside_system",
      });
      expect(await auditsOf(requestId)).toEqual([
        expect.objectContaining({
          action: SHOPIFY_PRIVACY_AUDIT_ACTIONS.closed,
          organizationId: tenant.organizationId,
          userId: staff.userId,
          details: expect.objectContaining({
            outcome: "handled_outside_system",
            reference: "ZD-4821",
            selectorsDestroyed: 2,
            exportDiscarded: true,
            previousReason: "downstream_evidence_present",
          }),
        }),
      ]);
    });

    it("should close a request admission parked, without inventing a job for it", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", {
        status: "manual_review",
        admissionErrorCode: "invalid_customer_id",
      });

      expect(
        await closeShopifyPrivacyRequest({ requestId, outcome: "nothing_to_act_on", reference: "case#88", actor: staff }, deps()),
      ).toEqual({ outcome: "closed" });
      expect(await requestRow(requestId)).toMatchObject({ status: "completed", completionNote: "operator_closed:nothing_to_act_on" });
      expect(await dataJob(requestId)).toBeUndefined();
    });
  });

  describe("when staff close a customer erasure by hand", () => {
    it("should release the store's fence only if this request holds it", async () => {
      const tenant = await seedTenant();
      const holder = await seedRequest(tenant, "customers/redact", {
        status: "blocked_dependency",
        completionNote: "unsupported_transaction_footprint",
      });
      await seedCustomerJob(tenant, holder, "customers/redact", {
        status: "blocked_dependency",
        failureCode: "unsupported_transaction_footprint",
      });
      const bystander = await seedRequest(tenant, "customers/redact", {
        status: "manual_review",
        completionNote: "selector_integrity_failed",
      });
      await seedCustomerJob(tenant, bystander, "customers/redact", {
        status: "manual_review",
        failureCode: "selector_integrity_failed",
      });
      await db
        .update(shopifyConnectorStores)
        .set({ privacyRedactionState: "customer_redacting", privacyRedactionRequestId: holder })
        .where(eq(shopifyConnectorStores.id, tenant.storeId));

      await closeShopifyPrivacyRequest({ requestId: bystander, outcome: "handled_outside_system", reference: "INC_7", actor: staff }, deps());
      expect(await storeOf(tenant)).toMatchObject({ privacyRedactionState: "customer_redacting", privacyRedactionRequestId: holder });

      await closeShopifyPrivacyRequest({ requestId: holder, outcome: "handled_outside_system", reference: "INC_8", actor: staff }, deps());
      expect(await storeOf(tenant)).toMatchObject({ privacyRedactionState: "active", privacyRedactionRequestId: null });
      expect(await redactJob(holder)).toMatchObject({ status: "completed", lastCheckpoint: "operator_closed" });
    });
  });

  describe("when a staff action is refused", () => {
    it("should refuse to close a shop erasure, and change nothing", async () => {
      const tenant = await seedTenant({ organization: "redacting", store: "redacting" });
      const requestId = await seedRequest(tenant, "shop/redact", { status: "manual_review", completionNote: "tenant_not_fenced" });
      const jobId = await seedShopJob(tenant, requestId, { status: "manual_review", failureCode: "tenant_not_fenced", startedAt: at(-DAY) });

      expect(
        await refusalOf(
          closeShopifyPrivacyRequest({ requestId, outcome: "handled_outside_system", reference: "ZD-1", actor: staff }, deps()),
        ),
      ).toEqual({ code: "CONFLICT", message: SHOPIFY_PRIVACY_REFUSALS.closeShopErasure });
      expect(await shopJob(jobId)).toMatchObject({ status: "manual_review" });
      expect(await requestRow(requestId)).toMatchObject({ status: "manual_review" });
      expect(await auditsOf(requestId)).toEqual([]);
    });

    it("should refuse a customer request while its shop is being erased", async () => {
      const tenant = await seedTenant({ organization: "redacting", store: "redacting" });
      const requestId = await seedRequest(tenant, "customers/data_request", {
        status: "manual_review",
        completionNote: "shop_redaction_in_progress",
      });
      await seedCustomerJob(tenant, requestId, "customers/data_request", {
        status: "manual_review",
        failureCode: "shop_redaction_in_progress",
      });

      for (const attempt of [
        retryShopifyPrivacyRequest({ requestId, actor: staff }, deps()),
        closeShopifyPrivacyRequest({ requestId, outcome: "nothing_to_act_on", reference: "ZD-2", actor: staff }, deps()),
      ]) {
        expect(await refusalOf(attempt)).toEqual({ code: "CONFLICT", message: SHOPIFY_PRIVACY_REFUSALS.shopBeingErased });
      }
      expect(await dataJob(requestId)).toMatchObject({ status: "manual_review" });
    });

    it("should refuse a request under a legal hold", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", { status: "blocked_legal_retention" });
      await seedCustomerJob(tenant, requestId, "customers/data_request", { status: "blocked_legal_retention" });

      expect(await refusalOf(retryShopifyPrivacyRequest({ requestId, actor: staff }, deps()))).toEqual({
        code: "CONFLICT",
        message: SHOPIFY_PRIVACY_REFUSALS.legalHold,
      });
      expect(await dataJob(requestId)).toMatchObject({ status: "blocked_legal_retention" });
    });

    it("should refuse a reference that could carry a name or an address, before touching anything", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", { status: "manual_review", admissionErrorCode: "invalid_customer_id" });

      for (const reference of ["jane@example.com", "Jane Doe", "x"]) {
        expect(
          (await refusalOf(closeShopifyPrivacyRequest({ requestId, outcome: "nothing_to_act_on", reference, actor: staff }, deps())))
            .code,
        ).toBe("BAD_REQUEST");
      }
      expect(await requestRow(requestId)).toMatchObject({ status: "manual_review" });
    });

    it("should answer a request number that does not exist as not found", async () => {
      expect(await refusalOf(retryShopifyPrivacyRequest({ requestId: 2_000_000_000, actor: staff }, deps()))).toMatchObject({
        code: "NOT_FOUND",
      });
    });

    it("should undo the change when its audit record cannot be written", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", {
        status: "manual_review",
        completionNote: "merchant_admin_unavailable",
      });
      await seedCustomerJob(tenant, requestId, "customers/data_request", {
        status: "manual_review",
        failureCode: "merchant_admin_unavailable",
        dispatches: 2,
      });
      // Longer than the audit column holds, so the audit insert itself fails.
      const unrecordable = { ...staff, ipAddress: "9".repeat(46) };

      await expect(retryShopifyPrivacyRequest({ requestId, actor: unrecordable }, deps())).rejects.toThrow();
      expect(await dataJob(requestId)).toMatchObject({ status: "manual_review", failureCode: "merchant_admin_unavailable" });
      expect(await requestRow(requestId)).toMatchObject({ status: "manual_review" });
      expect(await outboxOf("customer_request", requestId)).toMatchObject({ status: "dispatched", attempts: 2 });
      expect(await auditsOf(requestId)).toEqual([]);
    });

    it("should record a browser header longer than the audit column instead of refusing the action", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/data_request", {
        status: "manual_review",
        completionNote: "merchant_admin_unavailable",
      });
      await seedCustomerJob(tenant, requestId, "customers/data_request", {
        status: "manual_review",
        failureCode: "merchant_admin_unavailable",
      });
      const longHeader = { ...staff, userAgent: "Mozilla/5.0 ".repeat(60) };

      await expect(retryShopifyPrivacyRequest({ requestId, actor: longHeader }, deps())).resolves.toEqual({ outcome: "retried" });
      const [entry] = await auditsOf(requestId);
      expect(entry.userAgent).toBe(longHeader.userAgent.slice(0, 500));
    });
  });

  describe("when a retry and a close race", () => {
    it("should let exactly one of them win", async () => {
      const tenant = await seedTenant();
      const requestId = await seedRequest(tenant, "customers/redact", {
        status: "manual_review",
        completionNote: "selector_integrity_failed",
      });
      await seedCustomerJob(tenant, requestId, "customers/redact", { status: "manual_review", failureCode: "selector_integrity_failed" });

      const results = await Promise.allSettled([
        retryShopifyPrivacyRequest({ requestId, actor: staff }, deps()),
        closeShopifyPrivacyRequest({ requestId, outcome: "handled_outside_system", reference: "ZD-9", actor: staff }, deps()),
      ]);

      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      expect(await auditsOf(requestId)).toHaveLength(1);
      const job = await redactJob(requestId);
      expect(["failed_retryable", "completed"]).toContain(job.status);
    });
  });
});
