import { canonicalDigest } from "../activities";
import { RETAINED_SCHEMA_VERSION, RETENTION_CLASS, type AdmittedEvidenceManifest, type MinimalSourceRow, type RetainedRow } from "./contracts";

export const TENANT = 41;
export const ACTOR = 23;
export const NOW = Date.parse("2026-12-10T12:00:00.000Z");
export const OPAQUE = "a".repeat(32);
export function sourceRow(id: number, batchId = 907): MinimalSourceRow {
  return { tenantId: TENANT, batchId, id, channelId: 12, amount: "123.45", currency: "NGN",
    transactionAt: NOW - 60000, valueAt: null, createdAt: NOW - 50000, debitCredit: "credit" };
}
export function expectedRow(id: number, batchId = 907): RetainedRow {
  return { tenantId: TENANT, batchId, id, channelId: 12, amountMinor: 12345, currency: "NGN",
    transactionAt: NOW - 60000, valueAt: null, createdAt: NOW - 50000, debitCredit: "credit" };
}
export function admission(): AdmittedEvidenceManifest {
  return { schemaVersion: 1, admissionId: "admission-1", tenantId: TENANT,
    sourceSchemaVersion: RETAINED_SCHEMA_VERSION, sourceContractVersion: "approved-ledger-7",
    capturedAt: NOW, policyDigest: canonicalDigest({ evidencePolicy: 7 }), materialDigest: canonicalDigest([expectedRow(101), expectedRow(108)]),
    retentionClass: RETENTION_CLASS, expiresAt: NOW + 600000,
    batches: [{ batchId: 907, channelId: 12, rowIds: [101, 108] }] };
}
