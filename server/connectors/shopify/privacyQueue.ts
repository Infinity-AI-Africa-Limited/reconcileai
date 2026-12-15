import { createQueue, type JobQueue, type QueueStats } from "../../jobQueue";
import { singleFlight } from "../../singleFlight";
import { loggableError } from "../../dbErrors";
import {
  cleanupExpiredShopifyPrivacyArtifacts,
  dispatchShopifyPrivacyOutbox,
  handleShopifyPrivacyJob,
  type ShopifyPrivacyQueuePayload,
} from "./privacyCompletion";
import { handleShopifyCustomerRedactionJob } from "./customerRedaction";
import { handleShopifyShopRedactionJob } from "./shopRedaction";
import { runShopifyPrivacyDeadlineCheck } from "./privacyDeadlines";
import { runShopifyScopeAEvidenceRetentionIfDue } from "./evidenceRetention";
import { applicationLifecycle, runBackgroundWork } from "../../maintenance/lifecycle";
import { deployedProductionService } from "../../deployedService";

/** Queue-name prefix per job kind: a job id is unique only within its own table. */
export function shopifyPrivacyJobPrefix(kind: ShopifyPrivacyQueuePayload["kind"]): string {
  switch (kind) {
    case "customer_request":
      return "privacy-request";
    case "customer_redact":
      return "privacy-redact";
    case "shop_redact":
      return "privacy-shop-redact";
  }
}

let queuePromise: Promise<JobQueue<ShopifyPrivacyQueuePayload>> | null = null;

function queue(): Promise<JobQueue<ShopifyPrivacyQueuePayload>> {
  if (!queuePromise) {
    queuePromise = createQueue<ShopifyPrivacyQueuePayload>(
      "shopify-privacy",
      async (job) => {
        if (job.data.kind === "customer_redact") {
          return handleShopifyCustomerRedactionJob(job.data.jobId);
        }
        if (job.data.kind === "shop_redact") {
          return handleShopifyShopRedactionJob(job.data.jobId);
        }
        return handleShopifyPrivacyJob(job.data);
      },
      {
        attempts: 6,
        backoffMs: 30_000,
        requireDurable: true,
        uniqueJobNames: true,
      },
    ).catch((error) => {
      queuePromise = null;
      throw error;
    });
  }
  return queuePromise;
}

/**
 * Build the production privacy queue and read its BullMQ counts without adding
 * a request. This is non-merchant runtime evidence only; privacy work still
 * enters through the transactional outbox after its database commit.
 */
export async function verifyShopifyPrivacyQueue(): Promise<QueueStats> {
  return (await queue()).stats();
}

/**
 * Redis receives only `{ kind, jobId }`; authoritative scope stays in MySQL.
 *
 * The queue id is unique per dispatch. A later database re-dispatch must not be
 * swallowed by a settled BullMQ entry for the same job; the database lease keeps
 * duplicate worker delivery harmless.
 */
export async function enqueueShopifyPrivacyJob(
  payload: ShopifyPrivacyQueuePayload,
  dispatchAttempt = 1,
): Promise<void> {
  const durable = await queue();
  await durable.enqueue(`${shopifyPrivacyJobPrefix(payload.kind)}-${payload.jobId}-d${dispatchAttempt}`, payload);
}

/**
 * Replays the transactional outbox. This is safe after any crash boundary and
 * deliberately fails when Redis/BullMQ is unavailable rather than pretending
 * accepted requests have reached an operational queue.
 */
export async function recoverShopifyPrivacyOutbox(): Promise<void> {
  await dispatchShopifyPrivacyOutbox({ enqueue: enqueueShopifyPrivacyJob });
}

let recoveryTimer: NodeJS.Timeout | null = null;
applicationLifecycle.registerStop(stopShopifyPrivacyRecoveryLoop);

/**
 * One recovery sweep: re-dispatch the outbox, clean expired artifacts, report
 * requests nearing Shopify's deadline, then purge selected expired Scope A
 * evidence. Each step contains its own failure so one outage does not stall the
 * others. Retention runs last because it is the one step that can take a while
 * (up to its own time budget), and the privacy obligations go first. It keeps
 * its own daily cadence and durable receipts, so a restart repeats no finished
 * work. Exported for tests; production runs it from the loop below.
 */
export async function runShopifyPrivacyRecoverySweep(deps: {
  recover?: () => Promise<unknown>;
  cleanup?: () => Promise<unknown>;
  retention?: () => Promise<unknown>;
  deadlines?: () => Promise<unknown>;
} = {}): Promise<void> {
  try {
    await (deps.recover ?? recoverShopifyPrivacyOutbox)();
  } catch (error) {
    console.error("[shopify-privacy] durable dispatch unavailable", { code: "durable_queue_unavailable", ...loggableError(error) });
  }
  try {
    await (deps.cleanup ?? cleanupExpiredShopifyPrivacyArtifacts)();
  } catch (error) {
    console.error("[shopify-privacy] artifact cleanup unavailable", { code: "artifact_cleanup_failed", ...loggableError(error) });
  }
  try {
    await (deps.deadlines ?? runShopifyPrivacyDeadlineCheck)();
  } catch (error) {
    console.error("[shopify-privacy] deadline check unavailable", { code: "privacy_deadline_check_failed", ...loggableError(error) });
  }
  // An explicitly injected sweep is a unit-test/diagnostic path. It must not
  // accidentally call the real database just because the caller is testing a
  // different recovery stage. The production loop calls this with no deps.
  if (deps.retention || Object.keys(deps).length === 0) {
    try {
      await (deps.retention ?? runShopifyScopeAEvidenceRetentionIfDue)();
    } catch (error) {
      console.error("[shopify-privacy] Scope A retention unavailable", { code: "shopify_scope_a_retention_unavailable", ...loggableError(error) });
    }
  }
}

/**
 * Start one process-local DB recovery scanner; correctness remains in the DB
 * claims. Answers whether it runs in this process.
 *
 * Only in the deployed production service (deployedService.ts). Each sweep
 * dispatches the privacy outbox, deletes expired artifacts, purges expired
 * evidence and reports deadlines. On a laptop whose `.env` names production's
 * database, or in a Railway PR environment that copied production's variables,
 * it would claim production's privacy requests for that process's own queue,
 * whose worker runs unmerged code (production re-arms a stranded dispatch only
 * after its lease), and delete and purge production's data from that code. A
 * bank's on-premise install has no Shopify store, and egress there is blocked.
 */
export function startShopifyPrivacyRecoveryLoop(intervalMs = 30_000, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!applicationLifecycle.isAcceptingWork()) return false;
  if (recoveryTimer) return true;
  const here = deployedProductionService(env);
  if (!here.deployed) {
    if (!env.VITEST) {
      console.log(`[shopify-privacy] recovery loop not started: ${here.reason}`, { code: "shopify_privacy_recovery_disabled" });
    }
    return false;
  }
  const sweep = singleFlight(() => runShopifyPrivacyRecoverySweep());
  runBackgroundWork(() => sweep());
  if (!applicationLifecycle.isAcceptingWork()) return false;
  recoveryTimer = setInterval(() => runBackgroundWork(() => sweep()), intervalMs);
  recoveryTimer.unref?.();
  return true;
}

/** Stop future sweeps only. The immediate dispatch has no timer; active work stays tracked. */
export function stopShopifyPrivacyRecoveryLoop(): void {
  if (recoveryTimer) clearInterval(recoveryTimer);
  recoveryTimer = null;
}
