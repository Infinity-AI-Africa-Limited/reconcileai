import { and, asc, eq, inArray } from "drizzle-orm";
import type { MySql2Database } from "drizzle-orm/mysql2";
import { transactions, uploadBatches } from "../../../drizzle/schema";
import { EvidenceError, type EvidenceSourceReader, type MinimalSourceRow } from "./contracts";
import { validateManifest, validateRows } from "./validation";

/** Inject a lazy, authorized DB handle. Never imports server/db or constructs a pool. */
export function createDrizzleEvidenceSourceReader(getDb: () => Promise<MySql2Database | null>): EvidenceSourceReader {
  return {
    async read(input) {
      const manifest = validateManifest(input, input.tenantId);
      const db = await getDb();
      if (!db) throw new EvidenceError("UNAVAILABLE");
      return db.transaction(async tx => {
        const rows: MinimalSourceRow[] = [];
        for (const batch of manifest.batches) {
          const found = await tx.select({ tenantId: uploadBatches.organizationId, batchId: uploadBatches.id, channelId: uploadBatches.channelId })
            .from(uploadBatches).where(and(eq(uploadBatches.organizationId, manifest.tenantId), eq(uploadBatches.id, batch.batchId))).limit(2);
          if (found.length !== 1 || found[0].tenantId !== manifest.tenantId || found[0].batchId !== batch.batchId || found[0].channelId !== batch.channelId) throw new EvidenceError("SOURCE_MEMBERSHIP");
          const selected = await tx.select({ tenantId: transactions.organizationId, batchId: transactions.batchId, id: transactions.id,
            channelId: transactions.channelId, amount: transactions.amount, currency: transactions.currency,
            transactionAt: transactions.transactionDate, valueAt: transactions.valueDate, createdAt: transactions.createdAt,
            debitCredit: transactions.debitCredit })
            .from(transactions).where(and(eq(transactions.organizationId, manifest.tenantId), eq(transactions.batchId, batch.batchId), inArray(transactions.id, [...batch.rowIds])))
            .orderBy(asc(transactions.id)).limit(batch.rowIds.length + 1);
          if (selected.length !== batch.rowIds.length) throw new EvidenceError("SOURCE_MEMBERSHIP");
          for (const row of selected) {
            if (row.tenantId !== manifest.tenantId) throw new EvidenceError("SOURCE_MEMBERSHIP");
            rows.push({ tenantId: row.tenantId, batchId: row.batchId, id: row.id,
              channelId: row.channelId, amount: row.amount, currency: row.currency, debitCredit: row.debitCredit,
              transactionAt: row.transactionAt.getTime(), valueAt: row.valueAt?.getTime() ?? null, createdAt: row.createdAt.getTime() });
          }
        }
        // Prove material content and exact membership before leaving the consistent snapshot.
        validateRows(rows, manifest);
        return rows;
      }, { isolationLevel: "repeatable read" });
    },
  };
}
