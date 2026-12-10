import { describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { createShopifyDpaHandler } from "./legalDpaRoute";
import { legalFixture, TEST_NOW } from "./legalContract.testkit";
import { LEGAL_DOCUMENTS } from "./legalContractTypes";

function response() {
  const headers = new Map<string, unknown>();
  const record: { status?: number; body?: unknown } = {};
  const res = {
    setHeader: (name: string, value: unknown) => {
      headers.set(name, value);
    },
    status: (status: number) => {
      record.status = status;
      return res;
    },
    send: (body: unknown) => {
      record.body = body;
      return res;
    },
    json: (body: unknown) => {
      record.body = body;
      return res;
    },
  };
  return { headers, record, res: res as unknown as Response };
}
describe("when the candidate DPA handler is used without publication", () => {
  it("should refuse missing configuration with no draft text", async () => {
    const { res, headers, record } = response();
    await createShopifyDpaHandler()({} as Request, res);
    expect(record.status).toBe(503);
    expect(record.body).toMatchObject({ status: "unapproved" });
    expect(headers.get("Cache-Control")).toBe("no-store");
    expect(JSON.stringify(record.body)).not.toContain("Addendum supplements");
  });
  it("should serve only exact verified final bytes, pinned version and hash", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(TEST_NOW));
    try {
      const f = legalFixture();
      const { res, headers, record } = response();
      await createShopifyDpaHandler({
        currentRelease: async () => f.record,
        target: f.record.release.target,
        approvalAuthority: { verifyCurrent: async () => true },
        documents: {
          read: async (kind: (typeof LEGAL_DOCUMENTS)[number]) =>
            f.documents[kind],
        },
      })({} as Request, res);
      expect(record.status).toBe(200);
      expect(record.body).toEqual(Buffer.from(f.documents.dpa));
      expect(headers.get("X-ReconcileAI-DPA-SHA256")).toBe(
        f.record.release.documents.dpa.sha256
      );
      expect(headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
    } finally {
      vi.useRealTimers();
    }
  });
  it("should refuse draft, altered artifact or failed approval without private errors", async () => {
    const f = legalFixture();
    f.record.release.status = "draft";
    const { res, record } = response();
    await createShopifyDpaHandler({
      currentRelease: async () => f.record,
      target: f.record.release.target,
      approvalAuthority: {
        verifyCurrent: async () => {
          throw new Error("private-test-only");
        },
      },
      documents: { read: async () => new TextEncoder().encode("altered-test") },
    })({} as Request, res);
    expect(record.status).toBe(503);
    expect(JSON.stringify(record.body)).not.toContain("private-test-only");
  });
});
