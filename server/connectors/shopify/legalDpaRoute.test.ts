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
    expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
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
      expect(headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(headers.get("Cache-Control")).toBe("no-store");
    } finally {
      vi.useRealTimers();
    }
  });
  it("should verify the release once for many requests", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(TEST_NOW));
    try {
      const f = legalFixture();
      const verifyCurrent = vi.fn(async () => true);
      const handler = createShopifyDpaHandler({
        currentRelease: async () => structuredClone(f.record),
        target: f.record.release.target,
        approvalAuthority: { verifyCurrent },
        documents: {
          read: async (kind: (typeof LEGAL_DOCUMENTS)[number]) =>
            f.documents[kind],
        },
      });
      for (let i = 0; i < 3; i += 1) {
        const { res, record } = response();
        await handler({} as Request, res);
        expect(record.status).toBe(200);
      }
      expect(verifyCurrent).toHaveBeenCalledTimes(12);
    } finally {
      vi.useRealTimers();
    }
  });
  it.each(["record", "authority", "artifact"])(
    "should answer the static refusal when the %s read fails with private text",
    async failing => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date(TEST_NOW));
      try {
        const f = legalFixture();
        const secret = new Error("synthetic-private-dependency-detail");
        const { res, record, headers } = response();
        await createShopifyDpaHandler({
          currentRelease: async () => {
            if (failing === "record") throw secret;
            return f.record;
          },
          target: f.record.release.target,
          approvalAuthority: {
            verifyCurrent: async () => {
              if (failing === "authority") throw secret;
              return true;
            },
          },
          documents: {
            read: async (kind: (typeof LEGAL_DOCUMENTS)[number]) => {
              if (failing === "artifact") throw secret;
              return f.documents[kind];
            },
          },
        })({} as Request, res);
        expect(record.status).toBe(503);
        expect(record.body).toEqual({
          status: "unapproved",
          message: "DPA publication is held pending approved configuration.",
        });
        expect(JSON.stringify(record.body)).not.toContain("synthetic-private");
        expect(headers.get("Content-Type")).toBeUndefined();
        expect(headers.get("X-ReconcileAI-DPA-SHA256")).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    }
  );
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
