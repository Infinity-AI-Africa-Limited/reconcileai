import { describe, expect, it, vi } from "vitest";
const source = vi.hoisted(() => ({ authenticate: vi.fn() }));
vi.mock("./embeddedAuth", () => ({
  authenticateShopifyEmbeddedRequest: source.authenticate,
}));
import { createShopifyLegalAcceptance } from "./legalAcceptance";
import { TestLegalRepository, TEST_NOW } from "./legalContract.testkit";
import type { LegalApproval } from "./legalContractTypes";

describe("when production-default legal acceptance authentication runs", () => {
  it("should use the existing verified-shop live current-staff authority, never caller identity", async () => {
    const repository = new TestLegalRepository();
    const f = repository.fixture;
    source.authenticate.mockResolvedValue(f.identity);
    const api = createShopifyLegalAcceptance({
      repository,
      now: () => new Date(TEST_NOW),
      target: f.record.release.target,
      approvalAuthority: { verifyCurrent: async (_a: LegalApproval) => true },
      documents: { read: async kind => f.documents[kind] },
    });
    await api.challenge("synthetic-authorization");
    expect(source.authenticate).toHaveBeenCalledWith(
      "synthetic-authorization",
      {},
      { freshness: "live" }
    );
    expect(repository.receipts.size).toBe(0);
    f.actor.revokedAt = TEST_NOW;
    await expect(
      api.challenge("synthetic-authorization")
    ).rejects.toMatchObject({ code: "authority_required" });
  });
});
