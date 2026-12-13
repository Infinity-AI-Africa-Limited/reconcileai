import {
  index,
  int,
  json,
  mysqlTable,
  primaryKey,
  uniqueIndex,
  varchar,
} from "drizzle-orm/mysql-core";
import type {
  LegalChallenge,
  LegalReleaseRecord,
  MerchantAuthority,
  MerchantLegalReceipt,
  MerchantLegalRevocation,
} from "./legalContractTypes";

/**
 * Candidate metadata-only schema. NOT included in drizzle.config/schema exports
 * and NO migration is applied/generated here. Approved migration, custody,
 * retention and authority writer are prerequisites to any production use.
 */
export const legalCurrentRelease = mysqlTable("shopify_legal_current_release", {
  id: int("id").primaryKey(), // single id=1; replacement/revocation writers must take this row lock
  record: json("record").$type<LegalReleaseRecord>().notNull(),
});
export const legalMerchantAuthorities = mysqlTable(
  "shopify_legal_merchant_authorities",
  {
    storeId: int("storeId").notNull(),
    organizationId: int("organizationId").notNull(),
    shopifyUserId: varchar("shopifyUserId", { length: 96 }).notNull(),
    record: json("record").$type<MerchantAuthority>().notNull(),
  },
  t => [primaryKey({ columns: [t.storeId, t.organizationId, t.shopifyUserId] })]
);
export const legalChallenges = mysqlTable("shopify_legal_challenges", {
  id: varchar("id", { length: 36 }).primaryKey(),
  storeId: int("storeId").notNull(),
  organizationId: int("organizationId").notNull(),
  consumedAt: varchar("consumedAt", { length: 24 }),
  record: json("record").$type<LegalChallenge>().notNull(),
});
/**
 * The release digest and the installation (Shopify's shop id and the store's
 * claim time) are columns, copied from the receipt, so the merchant-level check
 * finds a store's current agreement by index rather than by reading JSON.
 */
export const legalReceipts = mysqlTable(
  "shopify_legal_receipts",
  {
    id: varchar("id", { length: 36 }).primaryKey(),
    storeId: int("storeId").notNull(),
    organizationId: int("organizationId").notNull(),
    challengeId: varchar("challengeId", { length: 36 }).notNull(),
    releaseDigest: varchar("releaseDigest", { length: 64 }).notNull(),
    sourceShopId: varchar("sourceShopId", { length: 20 }).notNull(),
    sourceClaimedAt: varchar("sourceClaimedAt", { length: 24 }).notNull(),
    acceptedAt: varchar("acceptedAt", { length: 24 }).notNull(),
    record: json("record").$type<MerchantLegalReceipt>().notNull(),
  },
  t => [
    uniqueIndex("uq_shopify_legal_receipt_challenge").on(t.challengeId),
    index("idx_shopify_legal_receipt_installation").on(
      t.storeId,
      t.organizationId,
      t.releaseDigest,
      t.sourceShopId,
      t.sourceClaimedAt
    ),
  ]
);
export const legalRevocations = mysqlTable("shopify_legal_revocations", {
  receiptId: varchar("receiptId", { length: 36 }).primaryKey(),
  storeId: int("storeId").notNull(),
  organizationId: int("organizationId").notNull(),
  record: json("record").$type<MerchantLegalRevocation>().notNull(),
});
