import type { Request, Response } from "express";
import {
  boundedLegalRead,
  validateLegalRelease,
  type LegalReleaseDependencies,
} from "./legalRelease";

export interface LegalDpaDependencies extends LegalReleaseDependencies {
  /** Reads locked, current approved-policy record from private configuration; no query-string version selection. */
  currentRelease(): Promise<unknown>;
}
/**
 * Candidate stable /dpa handler, NOT mounted anywhere. Missing configuration
 * refuses. Never serves the private draft or guesses a binding effective date.
 * Approved artifacts must be final UTF-8 Markdown; no HTML or links invented here.
 */
export function createShopifyDpaHandler(deps?: LegalDpaDependencies) {
  return async (_req: Request, res: Response): Promise<void> => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    try {
      if (!deps) throw new Error("held");
      const approved = await validateLegalRelease(
        await boundedLegalRead(deps.currentRelease()),
        new Date().toISOString(),
        deps
      );
      const dpa = approved.record.release.documents.dpa;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("X-ReconcileAI-DPA-Version", dpa.version);
      res.setHeader("X-ReconcileAI-DPA-SHA256", dpa.sha256);
      res.status(200).send(Buffer.from(approved.bytes.dpa));
    } catch {
      // A single static refusal: no private approval/source content or provider error.
      res
        .status(503)
        .json({
          status: "unapproved",
          message: "DPA publication is held pending approved configuration.",
        });
    }
  };
}
