import { and, eq, isNull } from "drizzle-orm";
import type { AnyMySqlColumn } from "drizzle-orm/mysql-core";
import { organizations } from "../../../drizzle/schema";
import { shopifyConnectorStores } from "../../../drizzle/shopify_schema";
import type { DbTransaction } from "../../db";
import {
  merchantAuthoritySchema,
  ShopifyLegalGateError,
  type LegalRepository,
  type LegalTransaction,
} from "./legalContractTypes";
import {
  legalChallenges,
  legalCurrentRelease,
  legalMerchantAuthorities,
  legalReceipts,
  legalRevocations,
} from "./legalSqlSchema";

interface TransactionDatabase {
  /** Must be a repository app pool (UTC-pinned), with approved bounded SQL lock/statement deadlines. */
  transaction<T>(work: (tx: DbTransaction) => Promise<T>): Promise<T>;
}
function affected(result: unknown): number {
  if (!Array.isArray(result) || !result[0] || typeof result[0] !== "object")
    return 0;
  return "affectedRows" in result[0] &&
    typeof result[0].affectedRows === "number"
    ? result[0].affectedRows
    : 0;
}
/**
 * Explicit dependency only; never calls getDb, opens a pool, migrates, registers,
 * issues authority, or loads credentials. Records are metadata, not document files.
 */
export function createShopifyLegalSqlRepository(
  db: TransactionDatabase
): LegalRepository {
  return {
    withLockedStore(identity, work) {
      return db.transaction(async tx => {
        const [release] = await tx
          .select({ record: legalCurrentRelease.record })
          .from(legalCurrentRelease)
          .where(eq(legalCurrentRelease.id, 1))
          .limit(1)
          .for("update");
        // Same relative organization/store lock order as source redaction/onboarding.
        const [org] = await tx
          .select({ deletionState: organizations.deletionState })
          .from(organizations)
          .where(eq(organizations.id, identity.organizationId))
          .limit(1)
          .for("update");
        const [store] = await tx
          .select({
            id: shopifyConnectorStores.id,
            organizationId: shopifyConnectorStores.organizationId,
            shopDomain: shopifyConnectorStores.shopDomain,
            shopId: shopifyConnectorStores.shopId,
            claimedAt: shopifyConnectorStores.claimedAt,
            status: shopifyConnectorStores.status,
            privacyRedactionState: shopifyConnectorStores.privacyRedactionState,
          })
          .from(shopifyConnectorStores)
          .where(
            and(
              eq(shopifyConnectorStores.id, identity.storeId),
              eq(
                shopifyConnectorStores.organizationId,
                identity.organizationId
              ),
              eq(shopifyConnectorStores.shopDomain, identity.shopDomain)
            )
          )
          .limit(1)
          .for("update");
        if (
          !org ||
          org.deletionState !== "active" ||
          !store ||
          store.status !== "active" ||
          store.id !== identity.storeId ||
          store.organizationId !== identity.organizationId ||
          store.shopDomain !== identity.shopDomain ||
          store.privacyRedactionState !== "active"
        ) {
          throw new ShopifyLegalGateError("authority_required");
        }
        const [rawAuthority] = await tx
          .select({ record: legalMerchantAuthorities.record })
          .from(legalMerchantAuthorities)
          .where(
            and(
              eq(legalMerchantAuthorities.storeId, identity.storeId),
              eq(
                legalMerchantAuthorities.organizationId,
                identity.organizationId
              ),
              eq(legalMerchantAuthorities.shopifyUserId, identity.shopifyUserId)
            )
          )
          .limit(1)
          .for("update");
        const parsed = merchantAuthoritySchema.safeParse(rawAuthority?.record);
        if (
          !parsed.success ||
          !(store.claimedAt instanceof Date) ||
          parsed.data.sourceShopId !== store.shopId ||
          parsed.data.sourceClaimedAt !== store.claimedAt.toISOString()
        ) {
          throw new ShopifyLegalGateError("authority_required");
        }
        const actor = parsed.data;
        if (
          actor.storeId !== identity.storeId ||
          actor.organizationId !== identity.organizationId ||
          actor.shopDomain !== identity.shopDomain ||
          actor.shopifyUserId !== identity.shopifyUserId
        ) {
          throw new ShopifyLegalGateError("authority_required");
        }
        const binding = {
          storeId: store.id,
          organizationId: store.organizationId,
          shopDomain: store.shopDomain,
          merchantReference: actor.merchantReference,
          installationReference: actor.installationReference,
          sourceShopId: store.shopId,
          sourceClaimedAt: store.claimedAt.toISOString(),
          status: "active" as const,
        };
        const scope = (table: {
          storeId: AnyMySqlColumn;
          organizationId: AnyMySqlColumn;
        }) =>
          and(
            eq(table.storeId, identity.storeId),
            eq(table.organizationId, identity.organizationId)
          );
        let consumedChallenge: string | undefined;
        const api: LegalTransaction = {
          releaseRecord: async () => release?.record,
          binding: async () => binding,
          actorAuthority: async () => actor,
          insertChallenge: async challenge => {
            await tx
              .insert(legalChallenges)
              .values({
                id: challenge.id,
                storeId: identity.storeId,
                organizationId: identity.organizationId,
                record: challenge,
                consumedAt: null,
              });
          },
          challenge: async id => {
            const [row] = await tx
              .select({
                record: legalChallenges.record,
                consumedAt: legalChallenges.consumedAt,
              })
              .from(legalChallenges)
              .where(and(eq(legalChallenges.id, id), scope(legalChallenges)))
              .limit(1)
              .for("update");
            return row ? { ...row.record, consumedAt: row.consumedAt } : null;
          },
          consumeChallenge: async (id, at) => {
            const changed =
              affected(
                await tx
                  .update(legalChallenges)
                  .set({ consumedAt: at })
                  .where(
                    and(
                      eq(legalChallenges.id, id),
                      scope(legalChallenges),
                      isNull(legalChallenges.consumedAt)
                    )
                  )
              ) === 1;
            if (changed) consumedChallenge = id;
            return changed;
          },
          insertReceipt: async receipt => {
            if (!consumedChallenge)
              throw new ShopifyLegalGateError("challenge_invalid");
            await tx
              .insert(legalReceipts)
              .values({
                id: receipt.id,
                storeId: identity.storeId,
                organizationId: identity.organizationId,
                challengeId: consumedChallenge,
                record: receipt,
              });
          },
          receipt: async id => {
            const [row] = await tx
              .select({ record: legalReceipts.record })
              .from(legalReceipts)
              .where(and(eq(legalReceipts.id, id), scope(legalReceipts)))
              .limit(1)
              .for("update");
            return row?.record ?? null;
          },
          revocation: async id => {
            const [row] = await tx
              .select({ record: legalRevocations.record })
              .from(legalRevocations)
              .where(
                and(eq(legalRevocations.receiptId, id), scope(legalRevocations))
              )
              .limit(1)
              .for("update");
            return row?.record ?? null;
          },
          insertRevocation: async revocation => {
            await tx
              .insert(legalRevocations)
              .values({
                receiptId: revocation.receiptId,
                storeId: identity.storeId,
                organizationId: identity.organizationId,
                record: revocation,
              });
          },
        };
        return work(api);
      });
    },
  };
}
