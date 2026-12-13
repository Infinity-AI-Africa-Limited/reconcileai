/**
 * Source coverage contract for OFFLINE evidence review, not a deletion executor.
 * Source anchors describe holdings and gaps, not proof of live custody/erasure.
 * No period, exemption, or lawful retention is selected by this inventory.
 */
export const SHOPIFY_PRIVACY_HOLDINGS = {
  order_refund_projection: {
    sources: [
      "server/connectors/shopify/ingest.ts",
      "server/connectors/shopify/customerRedaction.ts",
    ],
    facets: ["orders", "refunds"],
  },
  settlement_projection: {
    sources: ["server/connectors/shopify/settlementEvidence.ts"],
    facets: [
      "canonical_references",
      "unaligned_original_references",
      "bounded_provenance",
    ],
  },
  transient_merchant_input: {
    sources: ["server/connectors/shopify/settlementEvidence.ts"],
    facets: [
      "parser_memory",
      "proxy_buffers",
      "temporary_files",
      "discarded_columns_and_errors",
    ],
  },
  reconciliation_derivatives: {
    sources: [
      "server/connectors/shopify/evidenceRetention.ts",
      "server/connectors/shopify/shopRedaction.ts",
    ],
    facets: [
      "matches",
      "exceptions",
      "anomalies",
      "governed_outputs",
      "agent_drafts_and_memory",
    ],
  },
  store_metadata_attribution: {
    sources: [
      "drizzle/shopify_schema.ts",
      "server/connectors/shopify/onboarding.ts",
    ],
    facets: ["store_identity", "administrator_and_submitter_attribution"],
  },
  encrypted_credentials: {
    sources: [
      "drizzle/shopify_schema.ts",
      "server/connectors/shopify/tokenStore.ts",
    ],
    facets: ["access_tokens", "refresh_tokens", "rotation_state"],
  },
  operational_state: {
    sources: [
      "server/connectors/shopify/installLease.ts",
      "drizzle/shopify_schema.ts",
    ],
    facets: ["install_leases", "sync_cursors", "sync_requests"],
  },
  privacy_selectors: {
    sources: [
      "server/connectors/shopify/privacySelectors.ts",
      "server/connectors/shopify/customerRedaction.ts",
    ],
    facets: ["encrypted_selectors", "blind_indexes"],
  },
  privacy_artifacts: {
    sources: [
      "server/connectors/shopify/privacyCompletion.ts",
      "drizzle/shopify_schema.ts",
    ],
    facets: [
      "artifact_bytes",
      "artifact_metadata",
      "delivery_and_expiry_state",
    ],
  },
  privacy_work_queues: {
    sources: [
      "server/connectors/shopify/privacyQueue.ts",
      "server/connectors/shopify/privacyCompletion.ts",
    ],
    facets: ["outbox", "durable_queue", "retry_state", "dead_letters"],
  },
  suppression_tombstones: {
    sources: [
      "server/connectors/shopify/privacySuppression.ts",
      "drizzle/shopify_schema.ts",
    ],
    facets: ["keyed_order_digests", "key_generations"],
  },
  ledgers_and_receipts: {
    sources: [
      "drizzle/shopify_schema.ts",
      "server/connectors/shopify/shopRedaction.ts",
    ],
    facets: [
      "webhook_ledger",
      "privacy_parent_and_jobs",
      "redaction_receipts",
      "retention_receipts",
    ],
  },
  service_logs: {
    sources: [
      "server/connectors/shopify/webhooks.ts",
      "server/connectors/shopify/evidenceRetention.ts",
    ],
    facets: ["application_logs", "audit_logs", "proxy_logs", "support_copies"],
  },
  reports_caches_downloads: {
    sources: [
      "server/connectors/shopify/shopRedaction.ts",
      "server/tenantStorage.ts",
      "server/erpExport.ts",
    ],
    facets: [
      "report_json_and_files",
      "caches",
      "download_derivatives",
      "share_links",
    ],
  },
  storage_copies: {
    sources: [
      "server/storage.ts",
      "server/connectors/shopify/shopRedaction.ts",
    ],
    facets: [
      "current_objects",
      "object_versions",
      "replicas",
      "temporary_and_operator_copies",
    ],
  },
  recovery_copies: {
    sources: [
      "server/connectors/shopify/shopRedaction.ts",
      "server/storage.ts",
    ],
    facets: [
      "portable_backups",
      "isolated_restores",
      "deletion_reapplication_before_reuse",
    ],
  },
} as const;

export type ShopifyPrivacyHolding = keyof typeof SHOPIFY_PRIVACY_HOLDINGS;
export const SHOPIFY_PRIVACY_HOLDING_IDS = Object.keys(
  SHOPIFY_PRIVACY_HOLDINGS
) as ShopifyPrivacyHolding[];
