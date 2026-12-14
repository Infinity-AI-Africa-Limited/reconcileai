/**
 * What a member of staff may do about a Shopify privacy request that has
 * stopped: retry it, close it, or neither — and why.
 *
 * Shared on purpose. The staff page decides which buttons to offer and the
 * server decides what to accept, under its row locks, from the same function.
 * If the two read different rules, the result is a button that is always
 * refused, or a refusal that no button explains.
 *
 * Nothing here ever sees request content. The inputs are statuses and bounded
 * codes, never a selector, payload or customer identifier.
 */

export type ShopifyPrivacyTopic = "customers/data_request" | "customers/redact" | "shop/redact";

/** What staff can record when they close a customer request by hand. */
export const SHOPIFY_PRIVACY_CLOSE_OUTCOMES = ["handled_outside_system", "nothing_to_act_on"] as const;
export type ShopifyPrivacyCloseOutcome = (typeof SHOPIFY_PRIVACY_CLOSE_OUTCOMES)[number];

/**
 * Where the evidence for a closure is kept: a ticket number or a link. No
 * spaces and no `@`, so a name or an email address cannot be typed in as one;
 * the reference is shown in the merchant's own audit trail.
 */
export const SHOPIFY_PRIVACY_CLOSE_REFERENCE = /^[A-Za-z0-9._:/#-]{3,120}$/;

/** The reference rule as staff read it, on the page and in the server's refusal. */
export const SHOPIFY_PRIVACY_CLOSE_REFERENCE_RULE =
  "The reference must be a ticket number or link: 3 to 120 characters, with no spaces and no @.";

/** Where staff see and act on these requests; the owner's reminder email links here. */
export const SHOPIFY_PRIVACY_STAFF_PAGE_PATH = "/admin/shopify-privacy";

/** The request's own note while a staff retry waits for the worker. */
export const SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE = "operator_retry";

/** The request's own note once staff have closed it. */
export function shopifyPrivacyOperatorCloseNote(outcome: ShopifyPrivacyCloseOutcome): string {
  return `operator_closed:${outcome}`;
}

/** A job no worker will pick up again by itself: a person has to act. */
export const SHOPIFY_PRIVACY_PARKED_JOB_STATUSES = ["manual_review", "blocked_dependency", "failed_terminal"] as const;
const PARKED_JOB: ReadonlySet<string> = new Set(SHOPIFY_PRIVACY_PARKED_JOB_STATUSES);

/** Request statuses that admission alone can leave behind, with no job. */
const PARKED_WITHOUT_JOB: ReadonlySet<string> = new Set(["manual_review", "failed"]);

/** Reasons a retry cannot help: the worker would only park the request again. */
const RETRY_CANNOT_HELP: ReadonlySet<string> = new Set(["selectors_unavailable"]);

/**
 * Where a data request's export stands. Anything still stored is deleted before
 * a retry builds a new one: a retry never offers the merchant a stale file.
 */
export type ShopifyPrivacyExportState = "none" | "being_written" | "on_offer" | "being_deleted" | "deleted" | "delivered";

export interface ShopifyPrivacyRequestSnapshot {
  topic: ShopifyPrivacyTopic;
  requestStatus: string;
  admissionErrorCode: string | null;
  completionNote: string | null;
  /** The topic's job, or null when none exists (admission parked the request, or a shop erasure job is unlinked). */
  job: { status: string; failureCode: string | null } | null;
  /** The request names an organisation and a store, and both still exist. */
  hasTenant: boolean;
  /** The organisation is being erased by a shop/redact, or the store is fenced for it. */
  tenantFenced: boolean;
}

export type ShopifyPrivacyVerdict = { allowed: true } | { allowed: false; why: string };

const ALLOWED: ShopifyPrivacyVerdict = { allowed: true };
const refuse = (why: string): ShopifyPrivacyVerdict => ({ allowed: false, why });

export const SHOPIFY_PRIVACY_REFUSALS = {
  noTenant: "The request's merchant or store is missing. An engineer must resolve it.",
  legalHold: "A legal hold applies. Only someone with legal authority can lift it, and not from this page.",
  completed: "This request is already complete.",
  inProgress: "This request is still being worked on.",
  shopBeingErased: "This shop is being erased, and the erasure ends this request too.",
  nothingToRetry: "Nothing was stored that a retry could use. Meet the request another way, then close it.",
  retryCannotHelp: "A retry cannot help: no customer identifiers were ever stored for this request.",
  closeShopErasure: "A shop erasure ends only when the erasure itself runs. Fix the cause, then retry it.",
  unlinkedShopErasure: "This request has no erasure job linked to it. An engineer must resolve it.",
  coveredByFirstErasure: "The shop's first erasure request covers this one. Act on that one instead.",
  inconsistent: "This request's records disagree with each other. An engineer must resolve it.",
} as const;

const SELECTORS_UNAVAILABLE = "selectors_unavailable";

/**
 * The bounded code that says why the request stopped, if one was recorded.
 *
 * A request admission stored without customer identifiers fails every later
 * step for that one reason, whatever the job recorded afterwards: a customer
 * erasure parks as `selector_integrity_failed`, which on its own would read as
 * a key problem a retry might fix.
 */
export function shopifyPrivacyReason(snapshot: Pick<ShopifyPrivacyRequestSnapshot, "job" | "admissionErrorCode" | "completionNote">): string | null {
  if (snapshot.admissionErrorCode === SELECTORS_UNAVAILABLE) return SELECTORS_UNAVAILABLE;
  return snapshot.job?.failureCode ?? snapshot.admissionErrorCode ?? snapshot.completionNote ?? null;
}

function common(snapshot: ShopifyPrivacyRequestSnapshot): ShopifyPrivacyVerdict | null {
  if (!snapshot.hasTenant) return refuse(SHOPIFY_PRIVACY_REFUSALS.noTenant);
  if (snapshot.requestStatus === "blocked_legal_retention" || snapshot.job?.status === "blocked_legal_retention") {
    return refuse(SHOPIFY_PRIVACY_REFUSALS.legalHold);
  }
  if (snapshot.requestStatus === "completed" || snapshot.job?.status === "completed") {
    return refuse(SHOPIFY_PRIVACY_REFUSALS.completed);
  }
  return null;
}

/**
 * May staff send this request back to its worker?
 *
 * Only a job no worker will pick up again by itself (parked for a person, or
 * out of attempts). The worker then repeats every one of its checks, so a
 * retry can never skip a safeguard: if the cause has not been fixed, the
 * request parks again with the same reason.
 */
export function canRetryShopifyPrivacyRequest(snapshot: ShopifyPrivacyRequestSnapshot): ShopifyPrivacyVerdict {
  const refused = common(snapshot);
  if (refused) return refused;
  if (snapshot.topic === "shop/redact") {
    if (!snapshot.job) {
      return shopifyPrivacyReason(snapshot) === "covered_by_existing_shop_redaction"
        ? refuse(SHOPIFY_PRIVACY_REFUSALS.coveredByFirstErasure)
        : refuse(SHOPIFY_PRIVACY_REFUSALS.unlinkedShopErasure);
    }
    // The tenant is fenced by definition; the worker refuses an unfenced one itself.
    return PARKED_JOB.has(snapshot.job.status) ? ALLOWED : refuse(SHOPIFY_PRIVACY_REFUSALS.inProgress);
  }
  if (snapshot.tenantFenced) return refuse(SHOPIFY_PRIVACY_REFUSALS.shopBeingErased);
  if (!snapshot.job) {
    return PARKED_WITHOUT_JOB.has(snapshot.requestStatus)
      ? refuse(SHOPIFY_PRIVACY_REFUSALS.nothingToRetry)
      : refuse(SHOPIFY_PRIVACY_REFUSALS.inconsistent);
  }
  if (!PARKED_JOB.has(snapshot.job.status)) return refuse(SHOPIFY_PRIVACY_REFUSALS.inProgress);
  const reason = shopifyPrivacyReason(snapshot);
  if (reason !== null && RETRY_CANNOT_HELP.has(reason)) return refuse(SHOPIFY_PRIVACY_REFUSALS.retryCannotHelp);
  return ALLOWED;
}

/**
 * May staff close this request by hand, recording what was done?
 *
 * Customer requests only, and only once they have stopped. A shop erasure is
 * never closed by hand: closing it would claim a tenant's data was erased when
 * nothing erased it.
 */
export function canCloseShopifyPrivacyRequest(snapshot: ShopifyPrivacyRequestSnapshot): ShopifyPrivacyVerdict {
  const refused = common(snapshot);
  if (refused) return refused;
  if (snapshot.topic === "shop/redact") return refuse(SHOPIFY_PRIVACY_REFUSALS.closeShopErasure);
  if (snapshot.tenantFenced) return refuse(SHOPIFY_PRIVACY_REFUSALS.shopBeingErased);
  if (!snapshot.job) {
    return PARKED_WITHOUT_JOB.has(snapshot.requestStatus) ? ALLOWED : refuse(SHOPIFY_PRIVACY_REFUSALS.inconsistent);
  }
  return PARKED_JOB.has(snapshot.job.status) ? ALLOWED : refuse(SHOPIFY_PRIVACY_REFUSALS.inProgress);
}

/**
 * What closing by hand does, and does not do, shown before staff confirm it.
 * Null for a topic that cannot be closed by hand.
 */
export function shopifyPrivacyCloseConsequence(topic: ShopifyPrivacyTopic): string | null {
  if (topic === "customers/data_request") {
    return "Closing records that the request was met outside ReconcileAI. The stored customer identifiers are deleted, and so is any export still stored.";
  }
  if (topic === "customers/redact") {
    return "Closing records that the erasure was handled outside ReconcileAI. The stored customer identifiers are deleted. It does not stop this customer's orders being synced again: only a retry that succeeds does that.";
  }
  return null;
}

export interface ShopifyPrivacyGuidance {
  /** What happened, in plain words. */
  meaning: string;
  /** What a person should do about it. */
  whatToDo: string;
}

const ENGINEER = "An engineer should look at it. Retry once it is fixed.";
const TECHNICAL: ShopifyPrivacyGuidance = {
  meaning: "It failed repeatedly for a technical reason.",
  whatToDo: "Check that the system is healthy (database, file storage and queue), then retry.",
};
const SHOP_ERASURE: ShopifyPrivacyGuidance = {
  meaning: "The merchant's shop is being erased, which removes this request with it.",
  whatToDo: "Nothing to do here. Follow the shop's own erasure request on this page.",
};
const MALFORMED: ShopifyPrivacyGuidance = {
  meaning: "Shopify's request had missing or malformed details, so nothing from it was stored.",
  whatToDo:
    "Ask the merchant what was requested and meet it another way, then close it as handled outside ReconcileAI. If nothing was requested, close it as nothing to act on.",
};

/** Plain-English guidance per reason code. A code missing here gets a safe default. */
const GUIDANCE: Record<string, ShopifyPrivacyGuidance> = {
  // Admission: nothing was stored.
  invalid_shop_domain: {
    meaning: "The request named a different shop from the one it arrived for, so nothing from it was stored.",
    whatToDo: "Check with the merchant. If it was not meant for this shop, close it as nothing to act on.",
  },
  invalid_shop_id: {
    meaning: "The request named a different shop from the one it arrived for, so nothing from it was stored.",
    whatToDo: "Check with the merchant. If it was not meant for this shop, close it as nothing to act on.",
  },
  invalid_data_request_id: MALFORMED,
  invalid_customer_id: MALFORMED,
  invalid_order_selectors: MALFORMED,
  too_many_order_selectors: {
    meaning: "The request named more orders than ReconcileAI accepts, so nothing from it was stored.",
    whatToDo: "Ask the merchant to handle it in Shopify, then close it as handled outside ReconcileAI.",
  },
  selectors_unavailable: {
    meaning: "The request arrived before ReconcileAI stored customer identifiers, so there is nothing to work from.",
    whatToDo: "Meet the request another way with the merchant, then close it as handled outside ReconcileAI.",
  },

  // Customer data export.
  merchant_admin_unavailable: {
    meaning: "The shop has no active administrator to receive the export.",
    whatToDo: "Ask the merchant to sign in and claim the store as an administrator, then retry.",
  },
  downstream_evidence_present: {
    meaning: "The customer's orders appear in reconciliation results that the automatic export cannot include yet.",
    whatToDo:
      "Prepare the export by hand with an engineer and give it to the merchant, then close it as handled outside ReconcileAI.",
  },
  artifact_expired: {
    meaning: "The export was ready, but the merchant did not download it within 7 days, so it was deleted.",
    whatToDo: "Tell the merchant, then retry to build a fresh export.",
  },
  delivery_unconfirmed: {
    meaning: "The merchant started downloading the export, but it was never confirmed as received, and it has now expired.",
    whatToDo:
      "Ask the merchant whether they have the file. If they do, close it as handled outside ReconcileAI. If not, retry to send a fresh export.",
  },
  artifact_integrity_failed: {
    meaning: "The stored export no longer matches the orders it was built from.",
    whatToDo: "Retry to build a fresh export.",
  },
  artifact_storage_failed: TECHNICAL,
  delivery_evidence_failed: TECHNICAL,
  request_state_unavailable: TECHNICAL,
  durable_queue_unavailable: TECHNICAL,
  worker_failed: TECHNICAL,

  // Customer erasure.
  suppression_key_unavailable: {
    meaning: "The key that stops erased orders being synced again is not configured.",
    whatToDo: "An engineer must configure it. Then retry.",
  },
  unsupported_transaction_footprint: {
    meaning: "Stored records hold more about this customer than ReconcileAI can erase automatically.",
    whatToDo:
      "An engineer must erase the extra details by hand, then retry. A retry that succeeds also stops these orders being synced back in; closing by hand does not.",
  },
  store_fence_busy: {
    meaning: "It is waiting for another customer's erasure on the same shop to finish.",
    whatToDo: "This usually clears by itself. If it has not cleared after a day, an engineer should look.",
  },

  // Either customer topic.
  invalid_request_scope: { meaning: "The request's records do not agree with each other.", whatToDo: ENGINEER },
  selector_integrity_failed: {
    meaning: "The customer identifiers stored for this request could not be read.",
    whatToDo:
      "An engineer should check the merchant's encryption key. Retry once it is fixed, or meet the request another way and close it.",
  },
  shop_redaction_in_progress: SHOP_ERASURE,

  // Shop erasure.
  manifest_version_unsupported: {
    meaning: "This erasure was recorded by an older version of the software.",
    whatToDo: ENGINEER,
  },
  unmanaged_file_reference: {
    meaning: "The shop's data points at a file outside the storage that ReconcileAI erases.",
    whatToDo: "An engineer must remove or move that file. Then retry.",
  },
  tenant_not_fenced: {
    meaning: "The merchant's workspace is no longer locked for erasure, so nothing will be erased.",
    whatToDo: "An engineer must find out why before anything else. Then retry.",
  },
  legacy_request_unresolved: {
    meaning: "This erasure was recorded before jobs were linked to their requests, and its request could not be identified.",
    whatToDo: "An engineer must resolve it.",
  },
  covered_by_existing_shop_redaction: {
    meaning: "Shopify sent this shop's erasure again. The first request covers it.",
    whatToDo: "Nothing to do here. Follow the shop's first erasure request on this page.",
  },
  object_deletion_failed: TECHNICAL,
  export_in_flight: TECHNICAL,
  storage_inventory_changed: TECHNICAL,
  uploads_settling: TECHNICAL,

  // Staff actions.
  [SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE]: {
    meaning: "Staff sent it back to be worked on. It should move within a minute.",
    whatToDo: "Nothing yet. If it has not moved after an hour, an engineer should check the privacy worker.",
  },
};

const UNKNOWN: ShopifyPrivacyGuidance = {
  meaning: "It stopped for a reason this page does not recognise.",
  whatToDo: "An engineer should look at it.",
};

/** What happened and what to do, for one request. */
export function shopifyPrivacyGuidance(snapshot: ShopifyPrivacyRequestSnapshot): ShopifyPrivacyGuidance {
  if (snapshot.requestStatus === "blocked_legal_retention" || snapshot.job?.status === "blocked_legal_retention") {
    return { meaning: "A legal hold applies to this request.", whatToDo: SHOPIFY_PRIVACY_REFUSALS.legalHold };
  }
  const jobStatus = snapshot.job?.status ?? snapshot.requestStatus;
  if (jobStatus === "awaiting_delivery") {
    return {
      meaning: "The export is ready and waiting for the merchant to download it.",
      whatToDo: "Remind the merchant to download it from ReconcileAI. It is deleted 7 days after it was made.",
    };
  }
  const reason = shopifyPrivacyReason(snapshot);
  if (["received", "processing", "failed_retryable"].includes(jobStatus) && reason !== SHOPIFY_PRIVACY_OPERATOR_RETRY_NOTE) {
    if (reason === "store_fence_busy") return GUIDANCE.store_fence_busy;
    return {
      meaning: "It should have moved on by itself but has not.",
      whatToDo: "An engineer should check the privacy worker and its queue.",
    };
  }
  return (reason !== null ? GUIDANCE[reason] : undefined) ?? UNKNOWN;
}

/** Every reason code the guidance names: the server's codes are tested against it. */
export const SHOPIFY_PRIVACY_KNOWN_REASONS: readonly string[] = Object.keys(GUIDANCE);

const DAY_MS = 24 * 60 * 60_000;
/** Shopify's limit for completing a compliance request, in days from receipt. */
export const SHOPIFY_PRIVACY_DEADLINE_DAYS = 30;

/**
 * When the request is due, and how many whole days are left: once overdue,
 * minus the whole days it has been overdue (0 during its first day).
 *
 * Whole days in both directions, so the count agrees with the dates staff can
 * see: a request due on 8 December is 5 days overdue on 13 December, not 6.
 * Overdue means strictly past the due time, as the owner's reminder counts it
 * (privacyDeadlines.ts), so the page and the email agree.
 */
export function shopifyPrivacyDeadline(receivedAt: Date, now: Date): { dueAt: Date; daysLeft: number; overdue: boolean } {
  const dueAt = new Date(receivedAt.getTime() + SHOPIFY_PRIVACY_DEADLINE_DAYS * DAY_MS);
  const msLeft = dueAt.getTime() - now.getTime();
  const overdue = msLeft < 0;
  // `0 -` rather than a bare minus, so the first day overdue is 0 and never -0.
  const daysLeft = overdue ? 0 - Math.floor(-msLeft / DAY_MS) : Math.floor(msLeft / DAY_MS);
  return { dueAt, daysLeft, overdue };
}

/** Within this many whole days of its deadline, a request is due soon. */
export const SHOPIFY_PRIVACY_DUE_SOON_DAYS = 7;

export type ShopifyPrivacyUrgency = "overdue" | "due_soon" | "on_time";

/** How urgent a request is, from its deadline (shopifyPrivacyDeadline). */
export function shopifyPrivacyUrgency(deadline: { daysLeft: number; overdue: boolean }): ShopifyPrivacyUrgency {
  if (deadline.overdue) return "overdue";
  return deadline.daysLeft <= SHOPIFY_PRIVACY_DUE_SOON_DAYS ? "due_soon" : "on_time";
}

/**
 * The same urgency as receipt times, so the database can count requests by it:
 * one received before `overdueBefore` is overdue, and one received from then
 * until `dueSoonBefore` is due soon. They agree with shopifyPrivacyDeadline and
 * shopifyPrivacyUrgency at every instant (privacyResolution.test.ts).
 */
export function shopifyPrivacyUrgencyBounds(now: Date): { overdueBefore: Date; dueSoonBefore: Date } {
  // Overdue: due strictly before now. Due soon: fewer than DUE_SOON_DAYS + 1
  // whole days left, that is, due less than that many days from now.
  const overdueBefore = new Date(now.getTime() - SHOPIFY_PRIVACY_DEADLINE_DAYS * DAY_MS);
  return {
    overdueBefore,
    dueSoonBefore: new Date(overdueBefore.getTime() + (SHOPIFY_PRIVACY_DUE_SOON_DAYS + 1) * DAY_MS),
  };
}
