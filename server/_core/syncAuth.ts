/**
 * Shared-secret auth for the scheduler endpoints (`x-sync-secret`).
 *
 * These routes let GitHub Actions and Railway Cron trigger work without a
 * session — the Woodcore mirror refresh, the SHOPLINE sync cycle, the webhook
 * reconciler. They are internet-facing and unauthenticated apart from this
 * header, so the comparison matters.
 *
 * Extracted from the request handler in `_core/index.ts` for two reasons: the
 * comparison there was `provided === secret`, a non-constant-time compare on an
 * exposed endpoint, out of step with every other verifier in this codebase
 * (`ingest/svixSignature.ts`, `connectors/shopline/signature.ts`); and a closure
 * inside `startServer()` cannot be tested.
 *
 * Fails closed. An unset secret rejects everything rather than accepting
 * anything — the same rule as the inbound-email verifier, and the opposite of
 * the SHOPLINE install outage where a missing secret was treated as "nothing to
 * check".
 */
import { timingSafeEqual } from "crypto";
import type { NextFunction, Request, Response } from "express";
import { ENV } from "./env";

/**
 * The expected secret: `CRON_SECRET`, falling back to `JWT_SECRET`.
 *
 * The fallback is a convenience that should be retired. While it is in place,
 * rotating `JWT_SECRET` silently invalidates every scheduler caller that has
 * not also been updated — which is exactly what happened on 2026-08-02 and left
 * the Woodcore mirror sync failing for three days.
 */
export function expectedSyncSecret(): string {
  return ENV.cronSecret || ENV.cookieSecret;
}

/** Why a sync request was refused. Never leaves the server; for logs only. */
export type SyncAuthFailure = "no_secret_configured" | "missing_header" | "mismatch";

export type SyncAuthResult =
  | { ok: true }
  | { ok: false; reason: SyncAuthFailure };

/**
 * Constant-time comparison of the supplied header against the expected secret.
 *
 * `expected` is a PARAMETER rather than read from ENV inside, so this is a pure
 * function of its inputs. That is what lets it be tested without touching
 * process.env — and `vi.stubEnv` would not have helped here anyway, since ENV is
 * a frozen snapshot taken at import: stubbing after the fact changes nothing,
 * while mutating process.env before import leaks into every other test in the
 * run. Injection removes the problem instead of scoping it.
 *
 * The three failure reasons are distinguished for the LOG, not the response —
 * the HTTP layer answers a uniform 403 either way. That distinction is the
 * difference between "the GitHub secret drifted" and "the server has no secret
 * configured at all", which from a bare 403 are indistinguishable, and which
 * cost three days of silent failure to tell apart by hand.
 */
export function checkSyncSecret(
  provided: string | undefined | null,
  expected: string,
): SyncAuthResult {
  if (!expected) return { ok: false, reason: "no_secret_configured" };
  if (!provided) return { ok: false, reason: "missing_header" };

  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  // timingSafeEqual throws on differing lengths, so the length check has to come
  // first. It leaks only the length of a secret the caller already supplied.
  if (a.length !== b.length) return { ok: false, reason: "mismatch" };
  return timingSafeEqual(a, b) ? { ok: true } : { ok: false, reason: "mismatch" };
}

/**
 * Authorize a scheduler request by EITHER path: GitHub OIDC, or the shared secret.
 *
 * OIDC is tried first and the secret is the fallback, deliberately in that
 * order and deliberately both:
 *
 *   - OIDC removes the thing that broke. The token is minted per run and signed
 *     by GitHub, so no long-lived value is copied between two dashboards and
 *     there is nothing to rotate out of step.
 *   - The secret cannot be removed yet. Verifying OIDC needs egress to
 *     token.actions.githubusercontent.com, which on-premise mode blocks by
 *     design, and Railway Cron cannot mint an OIDC token at all. Both still
 *     have to be able to trigger a sync.
 *
 * `verifyOidc` is injected rather than imported so this stays testable without
 * a network call — the same reason `expectedSecret` is a parameter.
 *
 * Returns which path succeeded. That goes in the log and is the whole rollout
 * signal: until a line says `via=github_oidc`, OIDC is not actually carrying
 * anything and deleting the GitHub secrets would take the schedulers down.
 */
export type SyncAuthVia = "github_oidc" | "shared_secret";

export type SyncAuthOutcome =
  | { ok: true; via: SyncAuthVia; detail?: string }
  | { ok: false; reason: SyncAuthFailure; oidcDetail?: string };

export async function authorizeSyncRequest(
  input: { bearerToken?: string | null; secretHeader?: string | null },
  deps: {
    expectedSecret: string;
    verifyOidc: (token: string | undefined | null) => Promise<
      { ok: true; repository: string } | { ok: false; reason: string; detail?: string }
    >;
  },
): Promise<SyncAuthOutcome> {
  // Only attempt OIDC when a bearer token was actually presented, so a
  // secret-only caller never pays for a JWKS lookup and never logs an OIDC
  // failure that means nothing.
  let oidcDetail: string | undefined;
  if (input.bearerToken) {
    const oidc = await deps.verifyOidc(input.bearerToken);
    if (oidc.ok) return { ok: true, via: "github_oidc", detail: oidc.repository };
    // Not fatal on its own — the caller may still hold a valid secret. Carried
    // through so the log can say why the preferred path did not take.
    oidcDetail = `${oidc.reason}${oidc.detail ? `: ${oidc.detail}` : ""}`;
  }

  const secret = checkSyncSecret(input.secretHeader, deps.expectedSecret);
  if (secret.ok) return { ok: true, via: "shared_secret" };
  return { ok: false, reason: secret.reason, oidcDetail };
}

/** Human-readable remedy for a refusal, for the server log. Never includes the secret. */
export function describeSyncAuthFailure(reason: SyncAuthFailure): string {
  switch (reason) {
    case "no_secret_configured":
      return "neither CRON_SECRET nor JWT_SECRET is set on this deployment — every scheduler call will be refused";
    case "missing_header":
      return "request carried no x-sync-secret header";
    case "mismatch":
      return "x-sync-secret did not match; the caller's stored secret has probably drifted from CRON_SECRET (see the rotation runbook in CLAUDE.md §18)";
  }
}

/**
 * Express middleware: answer a uniform 403, before any route handler runs, to
 * every request the scheduler authorizer refuses.
 *
 * `_core/index.ts` mounts it once in front of the whole `/api/scheduled/*`
 * prefix, so the check belongs to the prefix rather than to each route: a
 * scheduled endpoint added later is covered without anyone remembering it.
 * Until that gate existed, four scheduled routes were authenticated by nothing
 * stronger than a header any caller can send.
 *
 * `authorize` is injected, for the same reason `expectedSecret` and
 * `verifyOidc` are above: so this is testable without ENV or a network call.
 * Fails closed. If `authorize` throws, `next()` is never reached, and
 * `asyncHandler` answers 503 for a scheduled path.
 */
export function requireSyncAuthorization(
  authorize: (req: Request) => Promise<boolean>,
): (req: Request, res: Response, next: NextFunction) => Promise<void> {
  return async (req, res, next) => {
    if (!(await authorize(req))) {
      res.status(403).json({ error: "forbidden" });
      return;
    }
    next();
  };
}
