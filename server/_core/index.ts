import "dotenv/config";
import express from "express";
import { createServer, type Server } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerOAuthRoutes } from "./oauth";
import { registerStorageProxy } from "./storageProxy";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { assertResidencyStartupConfig, describeResidencyPosture } from "./egress";
import { getLlmProviderInfo } from "./llm";
import { authorizeSyncRequest, describeSyncAuthFailure, expectedSyncSecret } from "./syncAuth";
import { verifyGitHubOidcToken, describeOidcFailure } from "./githubOidc";
import { getDb } from "../db";
import { seedDefaultResolutionTemplates, seedNigerianExceptionDefaults } from "../seedResolutionTemplates";
import { sql } from "drizzle-orm";
import { checkStorageHealth } from "../storageHealth";
import { sdk } from "./sdk";
import { applyPortalView } from "./portalView";
import { asyncHandler } from "./asyncHandler";
import { clientIpOrUnknown, describeTrustedProxyConfig } from "./clientIp";
import { ENV } from "./env";
import { shopifyWebhookRawBody } from "../connectors/shopify/webhookBody";
import { loggableError } from "../dbErrors";
import { errorSummary, logProcedureFailure } from "../errorText";
import { applicationLifecycle, MaintenanceAdmissionError, runBackgroundWork } from "../maintenance/lifecycle";
import { maintenanceAdmission } from "../maintenance/httpAdmission";
import { attachShutdownSignals } from "../maintenance/shutdown";
import { listenUnlessFenced } from "../maintenance/startup";
import { readDrainTimeout } from "../maintenance/config";

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

/**
 * Queues first (a worker may still acknowledge a job), then the pools. Each
 * step re-checks the drain proof: a late queue event can invalidate it while an
 * earlier close is still running.
 */
async function closeApplicationResources(isStillDrained: () => boolean): Promise<void> {
  const { closeAllQueues } = await import("../jobQueue");
  await closeAllQueues();
  if (!isStillDrained()) throw new Error("drain_proof_invalidated");
  const { closeWoodcorePools } = await import("../woodcoreDb");
  if (!isStillDrained()) throw new Error("drain_proof_invalidated");
  await closeWoodcorePools();
  const { closeAppPools } = await import("../dbSession");
  if (!isStillDrained()) throw new Error("drain_proof_invalidated");
  await closeAppPools();
}

async function startServer(app: express.Express, server: Server) {
  // Data residency: log the enforced posture and fail fast if on-premise mode is
  // misconfigured in a way that would leak data off-box (e.g. Forge enabled).
  const posture = describeResidencyPosture();
  console.log(
    `[residency] mode=${posture.mode}` +
      (posture.enforced
        ? ` (enforced; egress allowlist: ${posture.egressAllowlist.length ? posture.egressAllowlist.join(", ") : "none"})`
        : ""),
  );
  assertResidencyStartupConfig();

  // How many proxies this process believes sit in front of it. Logged because
  // every rate limit and audit address depends on it, and a wrong value is
  // otherwise only visible as strange addresses in the audit trail.
  console.log(describeTrustedProxyConfig());

  // Before parsers, auth, GET routes with audit effects, and health's storage probe.
  app.use(maintenanceAdmission());
  app.get("/api/readyz", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const ready = applicationLifecycle.isAcceptingWork();
    res.status(ready ? 200 : 503).json({ status: ready ? "accepting" : "maintenance" });
  });
  // Shopify webhooks are read as bytes under their own limit BEFORE the global
  // JSON parser below, which would otherwise parse an unauthenticated body up to
  // 50 MB before the webhook's HMAC could refuse it. Having consumed the body,
  // this parser makes the global one skip the request.
  app.use(shopifyWebhookRawBody());
  // Configure body parser with larger size limit for file uploads.
  // `verify` captures the raw body bytes so webhook HMAC signatures can be
  // checked against exactly what was sent (JSON re-serialization is not
  // byte-stable and would break signature verification).
  app.use(
    express.json({
      limit: "50mb",
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  // ── Liveness probe ─────────────────────────────────────────────────────────
  // GET /api/healthz — returns 200 whenever the process is alive. Used as the
  // platform healthcheck (e.g. Railway) so a degraded dependency (storage, LLM)
  // never causes an endless deploy/restart loop. Deep readiness is /api/health.
  app.get("/api/healthz", (_req, res) => {
    res.status(200).json({ status: "ok", uptime: Math.floor(process.uptime()) });
  });
  // ── Health check ─────────────────────────────────────────────────────────
  // GET /api/health
  // Returns DB connectivity, LLM provider mode/model, and app version.
  // Useful for Rocket.new deployment verification and uptime monitoring.
  app.get("/api/health", asyncHandler(async (_req, res) => {
    const startedAt = Date.now();
    const checks: Record<string, unknown> = {};

    // 1. Database connectivity
    try {
      const db = await getDb();
      if (!db) throw new Error("Database connection unavailable");
      await db.execute(sql`SELECT 1`);
      checks.database = { status: "ok", latencyMs: Date.now() - startedAt };
    } catch (err) {
      checks.database = {
        status: "error",
        message: errorSummary(err),
      };
    }

    // 2. Storage (S3) — write a probe, make its download URL, and LIST its
    // folder: shop redaction deletes a tenant's files by listing, so a write-only
    // credential must show here rather than in a stalled privacy request.
    // A failed listing is "degraded", not "error" (see 5. below).
    try {
      checks.storage = await checkStorageHealth();
    } catch (err) {
      checks.storage = {
        status: "error",
        message: errorSummary(err),
      };
    }

    // 3. LLM provider
    try {
      const llm = getLlmProviderInfo();
      checks.llm = { status: "ok", ...llm };
    } catch (err) {
      checks.llm = {
        status: "error",
        message: errorSummary(err),
      };
    }

    // 4. Job queue — WHICH backend is actually live, and its depth.
    //
    // Durable processing is a pilot blocker (go-live plan Phase 1 item 2), and
    // its exit criterion asks for "Redis/BullMQ health evidence". Without this
    // an instance running the in-process fallback and one running BullMQ look
    // identical from outside — so nobody could tell whether reconciliation runs
    // survive a restart.
    //
    // "degraded", not "error", when the fallback is live: the platform works,
    // it is simply single-instance and loses queued work on restart. That is a
    // correct state for a demo deployment and a blocking one for a bank, and
    // the distinction belongs to the reader, not to this endpoint.
    try {
      const { allQueueStats } = await import("../jobQueue");
      const queues = await allQueueStats();
      const names = Object.keys(queues);

      // The rule lives in one place (server/queueDurability.ts), shared with the
      // corporate-B2B pilot gate. `durable` means CONFIRMED: every queue on
      // BullMQ AND answering a count read. A queue built on BullMQ whose Redis
      // stopped answering is "unreachable", never "confirmed"; REDIS_URL set
      // with nothing built yet is "configured_unverified", never evidence.
      const { classifyQueueDurability } = await import("../queueDurability");
      const report = classifyQueueDurability(queues, process.env.REDIS_URL);

      checks.queue = {
        ...report,
        ...(names.length === 0
          ? {
              note:
                report.durability === "configured_unverified"
                  ? "REDIS_URL is set, but no queue has been built yet, so Redis connectivity is unverified — configured, not confirmed."
                  : "REDIS_URL is not set — the in-process fallback will be used.",
            }
          : { queues }),
      };
    } catch (err) {
      checks.queue = {
        status: "error",
        message: errorSummary(err),
      };
    }

    // 5. App metadata
    // "degraded" is reported, not alarmed on. Production runs the in-process
    // queue today, so treating degraded as failure would flip this endpoint to
    // 503 the moment the queue check shipped — turning a known, accepted state
    // into a page. The durability evidence is in `checks.queue.durable` for
    // whoever needs it; only a genuine error (a broken dependency) is fatal.
    //
    // Existing checks emit only "ok" or "error", so their behaviour is
    // unchanged. Railway's own probe is /api/healthz, which is untouched.
    const allOk = Object.values(checks).every(
      (c) => (c as { status: string }).status !== "error"
    );

    const body = {
      status: allOk ? "healthy" : "degraded",
      timestamp: new Date().toISOString(),
      uptime: Math.floor(process.uptime()),
      environment: process.env.NODE_ENV ?? "unknown",
      version: process.env.npm_package_version ?? "unknown",
      checks,
    };

    res.status(allOk ? 200 : 503).json(body);
  }));

  // ── Scheduled: weekly assessment digest ─────────────────────────────────
  app.post("/api/scheduled/weeklyAssessmentDigest", asyncHandler(async (req, res) => {
    try {
      const db = await getDb();
      if (!db) throw new Error("DB unavailable");

      const { complianceAssessments } = await import("../../drizzle/schema");
      const { sql: drizzleSql } = await import("drizzle-orm");
      const { notifyOwner } = await import("./notification");

      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

      // Fetch all assessments from the past 7 days
      const recent = await db
        .select()
        .from(complianceAssessments)
        .where(drizzleSql`${complianceAssessments.createdAt} >= ${sevenDaysAgo}`);

      const total = recent.length;
      const avgScore = total > 0
        ? Math.round(recent.reduce((s, r) => s + (r.overallScore ?? 0), 0) / total)
        : 0;
      const highRisk = recent.filter(r => r.riskLevel === "critical" || r.riskLevel === "high").length;
      const pendingInvites = recent.filter(r => r.consentToContact && !r.demoInviteSent).length;

      if (total === 0) {
        return res.json({ ok: true, skipped: "no assessments this week" });
      }

      const content = [
        `**Weekly Compliance Assessment Digest — ${new Date().toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" })}**`,
        "",
        `📊 **New assessments this week:** ${total}`,
        `📈 **Average score:** ${avgScore}/100`,
        `🚨 **High/Critical risk:** ${highRisk} institution${highRisk !== 1 ? "s" : ""}`,
        `📧 **Pending demo invites:** ${pendingInvites} (consented but not yet invited)`,
        "",
        "View all assessments at reconcileai.vip/admin/assessments",
      ].join("\n");

      await notifyOwner({
        title: `ReconcileAI Weekly Digest — ${total} new assessment${total !== 1 ? "s" : ""}`,
        content,
      });

      res.json({ ok: true, total, avgScore, highRisk, pendingInvites });
    } catch (err) {
      console.error("[weeklyAssessmentDigest] error:", loggableError(err));
      res.status(500).json({
        error: errorSummary(err),
        timestamp: new Date().toISOString(),
      });
    }
  }));

  // ── Scheduled: weekly CFO channel metrics report ──────────────────────────
  app.post("/api/scheduled/weeklyChannelReport", asyncHandler(async (req, res) => {
    try {
      // Authenticate the cron caller via task UID header (no §5c patches needed)
      const taskUid = req.headers["x-manus-cron-task-uid"] as string | undefined;
      if (!taskUid) return res.status(403).json({ error: "cron-only" });

      // Look up the schedule row by task UID
      const schedule = await (await import("../db")).getCfoReportScheduleByTaskUid(taskUid);
      if (!schedule) return res.json({ ok: true, skipped: "orphan" });
      if (!schedule.isActive) return res.json({ ok: true, skipped: "inactive" });

      const { sendWeeklyChannelReport } = await import("../cfoReportService");
      const result = await sendWeeklyChannelReport(schedule.userId, schedule.reportPeriod);
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error("[weeklyChannelReport] error:", loggableError(err));
      res.status(500).json({
        error: errorSummary(err),
        context: { url: req.url, taskUid: req.headers["x-manus-cron-task-uid"] },
        timestamp: new Date().toISOString(),
      });
    }
  }));

  // ── Scheduled: daily threshold breach check ─────────────────────────────
  app.post("/api/scheduled/channelThresholdCheck", asyncHandler(async (req, res) => {
    try {
      const taskUid = req.headers["x-manus-cron-task-uid"] as string | undefined;
      if (!taskUid) return res.status(403).json({ error: "cron-only" });

      // Run for all users who have alert settings configured
      const dbModule = await import("../db");
      const users = await dbModule.getAllUsers();
      const { checkChannelThresholdBreaches } = await import("../cfoReportService");

      let totalBreaches = 0;
      let totalAlerts = 0;
      for (const user of users) {
        const result = await checkChannelThresholdBreaches(user.id);
        totalBreaches += result.breachesFound;
        totalAlerts += result.alertsSent;
      }

      res.json({ ok: true, totalBreaches, totalAlerts, usersChecked: users.length });
    } catch (err) {
      console.error("[channelThresholdCheck] error:", loggableError(err));
      res.status(500).json({
        error: errorSummary(err),
        context: { url: req.url, taskUid: req.headers["x-manus-cron-task-uid"] },
        timestamp: new Date().toISOString(),
      });
    }
  }));

  // ── Scheduled: daily S3 CSV export cleanup ──────────────────────────────
  // Heartbeat cron: runs daily (e.g. "0 0 2 * * *" — 02:00 UTC)
  // Deletes CSV files from S3 whose age exceeds their configured retentionDays.
  app.post("/api/scheduled/s3CsvCleanup", asyncHandler(async (req, res) => {
    try {
      const taskUid = req.headers["x-manus-cron-task-uid"] as string | undefined;
      if (!taskUid) return res.status(403).json({ error: "cron-only" });

      const { purgeExpiredCsvExports } = await import("../s3CleanupService");
      const result = await purgeExpiredCsvExports();

      console.log(`[s3CsvCleanup] checked=${result.checked} deleted=${result.deleted} failed=${result.failed}`);
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error("[s3CsvCleanup] error:", loggableError(err));
      res.status(500).json({
        error: errorSummary(err),
        context: { url: req.url, taskUid: req.headers["x-manus-cron-task-uid"] },
        timestamp: new Date().toISOString(),
      });
    }
  }));

  // ── Magic-link login ─────────────────────────────────────────────────────
  // GET /api/magic-login?token=<hex>
  // Consumes a single-use welcome token, creates a session cookie, and
  // redirects the user to the dashboard. On error, redirects to /?error=...
  // PCI remediation (WS-2): per-IP throttle — tokens are high-entropy and
  // single-use, but auth endpoints must still be rate-limited.
  const { createRateLimiter } = await import("../rateLimiter");
  const magicLoginLimiter = createRateLimiter({ windowMs: 15 * 60_000, max: 20 });
  app.get("/api/magic-login", asyncHandler(async (req, res) => {
    const reqIp = clientIpOrUnknown(req);
    if (!magicLoginLimiter.check(`ip:${reqIp}`).allowed) {
      return res.status(429).send("Too many attempts. Please try again in a few minutes.");
    }
    const token = typeof req.query.token === "string" ? req.query.token.trim() : "";
    if (!token) {
      return res.redirect(302, "/?error=invalid_magic_link");
    }
    try {
      const { consumeMagicLinkToken } = await import("../magicLinkService");
      const { getUserById, upsertUser, createAuditLog } = await import("../db");
      const { COOKIE_NAME } = await import("@shared/const");

      const userId = await consumeMagicLinkToken(token);
      if (!userId) {
        return res.redirect(302, "/?error=expired_magic_link");
      }

      const user = await getUserById(userId);
      if (!user || !user.isActive) {
        return res.redirect(302, "/?error=account_inactive");
      }

      // Tenant gate: members of a deactivated organization cannot sign in.
      const { isOrgLoginAllowed } = await import("./tenancy");
      if (!(await isOrgLoginAllowed(user.organizationId))) {
        return res.redirect(302, "/login?error=org_suspended");
      }

      // Create a JWT session token using the user's openId (same as OAuth flow)
      const sessionToken = await sdk.createSessionToken(user.openId, {
        name: user.name || "",
        expiresInMs: ENV.sessionTtlMs,
      });

      // Update lastSignedIn
      await upsertUser({ openId: user.openId, lastSignedIn: new Date() });

      // Audit log
      try {
        const ip = clientIpOrUnknown(req);
        await createAuditLog({
          userId: user.id,
          organizationId: user.organizationId ?? null,
          action: "magic_link_login",
          entityType: "user_session",
          details: JSON.stringify({ email: user.email }),
          ipAddress: ip,
          userAgent: (req.headers["user-agent"] || "unknown").substring(0, 500),
        });
      } catch (_) { /* audit logging must never crash the login flow */ }

      const { getSessionCookieOptions } = await import("./cookies");
      const cookieOptions = getSessionCookieOptions(req);
      res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: ENV.sessionTtlMs });
      // /home, not /dashboard: the client resolves the vertical's own starting
      // page there (a merchant lands on Settlement Monitor). Keeping the choice
      // client-side means this route does not need to load the organisation just
      // to pick a redirect.
      return res.redirect(302, "/home");
    } catch (err) {
      console.error("[magic-login] error:", loggableError(err));
      return res.redirect(302, "/?error=login_failed");
    }
  }));

  // GET /api/reviewer-access?key=<token>
  //
  // Signs an external reviewer into ONE tenant as a read-only user. This is the
  // narrow form of the merchant identity hand-off that ShoplineConnect.tsx flags
  // as a P0 gate: an App Store reviewer (and today, a real merchant) completes
  // the OAuth install and lands on a welcome page with no session, holding an
  // admin identity at `<handle>@shopline.merchant` that no email can reach.
  //
  // Unlike a magic link this is multi-use and long-lived, because a review runs
  // for weeks across several people. Everything that makes that safe lives in
  // reviewerAccess.ts: read-only enforced globally in _core/trpc.ts, the
  // operations role, one pinned organisation, a hard expiry, and revocation.
  const reviewerAccessLimiter = createRateLimiter({ windowMs: 15 * 60_000, max: 20 });
  app.get("/api/reviewer-access", asyncHandler(async (req, res) => {
    const reqIp = clientIpOrUnknown(req);
    if (!reviewerAccessLimiter.check(`ip:${reqIp}`).allowed) {
      return res.status(429).send("Too many attempts. Please try again in a few minutes.");
    }
    const key = typeof req.query.key === "string" ? req.query.key.trim() : "";
    try {
      const { resolveReviewerLink } = await import("../reviewerAccess");
      const { createAuditLog } = await import("../db");
      const { COOKIE_NAME } = await import("@shared/const");

      const resolved = await resolveReviewerLink(key);
      if (!resolved.ok) {
        // One message for every rejection. Which of "no such token", "revoked"
        // and "expired" applies is the operator's business, on their list — not
        // something this endpoint will confirm to whoever holds the URL.
        console.warn(`[reviewer-access] refused (${resolved.reason})`);
        return res.redirect(302, "/login?error=reviewer_link_invalid");
      }

      const { isOrgLoginAllowed } = await import("./tenancy");
      if (!(await isOrgLoginAllowed(resolved.organizationId))) {
        return res.redirect(302, "/login?error=org_suspended");
      }

      const sessionToken = await sdk.createSessionToken(resolved.openId, {
        name: resolved.name,
        expiresInMs: ENV.sessionTtlMs,
      });

      try {
        await createAuditLog({
          userId: resolved.userId,
          organizationId: resolved.organizationId,
          action: "reviewer_link_login",
          entityType: "user_session",
          details: JSON.stringify({ linkId: resolved.linkId }),
          ipAddress: reqIp,
          userAgent: (req.headers["user-agent"] || "unknown").substring(0, 500),
        });
      } catch (_) { /* audit logging must never crash the login flow */ }

      const { getSessionCookieOptions } = await import("./cookies");
      const cookieOptions = getSessionCookieOptions(req);
      res.cookie(COOKIE_NAME, sessionToken, { ...cookieOptions, maxAge: ENV.sessionTtlMs });
      // A platform reviewer is here for the operator view — the organisation
      // list is where the three verticals are reachable from. /home resolves a
      // starting page per vertical, which is right for a tenant reviewer and
      // would drop a platform one somewhere arbitrary.
      return res.redirect(302, resolved.scope === "platform" ? "/admin/super-admin" : "/home");
    } catch (err) {
      console.error("[reviewer-access] error:", loggableError(err));
      return res.redirect(302, "/login?error=reviewer_link_invalid");
    }
  }));

  // ── Woodcore live → mirror sync ────────────────────────────────────────────
  // POST /api/woodcore/sync  — start a full mirror refresh (async; poll GET for progress)
  // GET  /api/woodcore/sync  — current sync state
  // Guarded by a shared secret (header x-sync-secret == CRON_SECRET, falling back
  // to JWT_SECRET). Lets a scheduler (Railway Cron) or an operator trigger it
  // without an authenticated session.
  // Constant-time, and it LOGS why it refused. A bare 403 cannot distinguish a
  // drifted caller secret from a server with no secret configured at all — that
  // ambiguity is what left the Woodcore mirror sync failing silently for three
  // days after the 2026-08-02 rotation. The response stays a uniform 403; only
  // the log says which. See _core/syncAuth.ts.
  //
  // Two accepted paths, OIDC preferred: a `Authorization: Bearer <github oidc
  // jwt>` minted per workflow run, or the legacy `x-sync-secret`. The secret
  // stays because on-premise mode blocks the egress OIDC verification needs and
  // Railway Cron cannot mint a token at all. See _core/githubOidc.ts.
  const syncAuthorized = async (req: import("express").Request) => {
    const bearer = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") || null;
    const result = await authorizeSyncRequest(
      {
        bearerToken: bearer,
        secretHeader: req.headers["x-sync-secret"] as string | undefined,
      },
      {
        expectedSecret: expectedSyncSecret(),
        verifyOidc: async (token) => {
          const outcome = await verifyGitHubOidcToken(token, {
            audience: ENV.githubOidcAudience,
            allowedRepositories: ENV.githubOidcRepositories.split(",").map((s) => s.trim()).filter(Boolean),
            allowedRefs: ENV.githubOidcRefs.split(",").map((s) => s.trim()).filter(Boolean),
          });
          return outcome.ok
            ? { ok: true as const, repository: outcome.repository }
            : { ok: false as const, reason: outcome.reason, detail: describeOidcFailure(outcome.reason, outcome.detail) };
        },
      },
    );
    if (result.ok) {
      // The rollout signal. Until this says github_oidc for the scheduled runs,
      // OIDC is not carrying anything and the GitHub secrets cannot be deleted.
      console.log(
        `[syncAuth] authorized ${req.method} ${req.path} via ${result.via}${result.detail ? ` (${result.detail})` : ""}`,
      );
    } else {
      console.warn(
        `[syncAuth] refused ${req.method} ${req.path}: ${describeSyncAuthFailure(result.reason)}` +
          (result.oidcDetail ? ` | oidc: ${result.oidcDetail}` : ""),
      );
    }
    return result.ok;
  };
  app.post("/api/woodcore/sync", asyncHandler(async (req, res) => {
    if (!(await syncAuthorized(req))) return res.status(403).json({ error: "forbidden" });
    const { syncWoodcoreMirror, syncState } = await import("../woodcoreSync");
    // The state stays out of this answer: the scheduler workflow's log is public,
    // and the state holds per-table row counts and error text. GET below has it.
    if (syncState.running) return res.status(409).json({ error: "already running" });
    runBackgroundWork(() => syncWoodcoreMirror().catch((e) => console.error("[woodcoreSync] trigger error:", loggableError(e))));
    res.status(202).json({ started: true });
  }));
  app.get("/api/woodcore/sync", asyncHandler(async (req, res) => {
    if (!(await syncAuthorized(req))) return res.status(403).json({ error: "forbidden" });
    const { syncState } = await import("../woodcoreSync");
    res.json(syncState);
  }));

  // ── CBS connector: inbound webhooks (all core-banking platforms) ──────────
  // POST /api/webhooks/cbs/:configId       — canonical path (any CBS type)
  // POST /api/webhooks/woodcore/:configId  — kept alias (pre-multi-CBS)
  // Real-time transaction ingestion. HMAC-verified against the raw body;
  // idempotent on event id; failures are dead-lettered (we own the retry, so
  // the CBS always gets a fast 2xx once the signature checks out).
  const cbsWebhookHandler = async (req: express.Request, res: express.Response) => {
    try {
      const configId = parseInt(req.params.configId, 10);
      if (!Number.isFinite(configId) || configId <= 0) {
        return res.status(400).json({ ok: false, status: "bad_config_id" });
      }
      const rawBody =
        (req as express.Request & { rawBody?: Buffer }).rawBody ??
        Buffer.from(JSON.stringify(req.body ?? {}));
      const { handleWoodcoreWebhook } = await import("../connectors/woodcore/webhooks");
      const result = await handleWoodcoreWebhook({
        configId,
        rawBody,
        headers: req.headers,
      });
      res.status(result.httpStatus).json(result.body);
    } catch (err) {
      console.error("[cbs-webhook] error:", loggableError(err));
      res.status(500).json({ ok: false, status: "internal_error" });
    }
  };
  app.post("/api/webhooks/cbs/:configId", asyncHandler(cbsWebhookHandler));
  app.post("/api/webhooks/woodcore/:configId", asyncHandler(cbsWebhookHandler));

  // ── Developer REST API (gap-closure plan WS-4) ─────────────────────────────
  // /api/v1/* — X-API-Key auth, rate-limited, request-logged; translates REST
  // onto the existing tRPC procedures (server/api/gateway.ts). /developers
  // serves the interactive API reference (Redoc over docs/openapi.yaml).
  app.use("/api/v1", asyncHandler(async (req, res, next) => {
    try {
      const { getApiGateway } = await import("../api/gateway");
      getApiGateway()(req, res, next);
    } catch (err) {
      console.error("[api-gateway] mount error:", loggableError(err));
      res.status(500).json({ code: "INTERNAL", message: "API unavailable" });
    }
  }));
  app.get("/developers", asyncHandler(async (_req, res) => {
    const { developerDocsHtml } = await import("../api/developerDocs");
    res.type("html").send(developerDocsHtml());
  }));

  // ── WoodCore connector: scheduled tick (daily batch sync + DLQ retries) ───
  // POST /api/scheduled/woodcoreConnectorSync — guarded by x-sync-secret, same
  // scheme as /api/woodcore/sync. Point a Railway/host cron at this hourly;
  // each connector's own batchSyncHourUtc decides when it actually pulls.
  app.post("/api/scheduled/woodcoreConnectorSync", asyncHandler(async (req, res) => {
    if (!(await syncAuthorized(req))) return res.status(403).json({ error: "forbidden" });
    try {
      const { runConnectorTick } = await import("../connectors/woodcore");
      const result = await runConnectorTick();
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error("[woodcoreConnectorSync] error:", loggableError(err));
      res.status(500).json({ error: errorSummary(err) });
    }
  }));

  // ── Inbound email (Tier A email-forward ingestion) ──────────────────────────
  // Resend posts `email.received` here. Verification, address resolution and
  // the sender allow-list all live in handleInboundEmail; only a SIGNATURE
  // failure returns non-2xx, because Resend retries non-2xx for hours and a
  // business rejection will never succeed on retry. Answering 200 also refuses
  // to reveal whether an address exists, so this cannot be probed.
  app.post("/api/webhooks/email/inbound", asyncHandler(async (req, res) => {
    try {
      const rawBody =
        (req as express.Request & { rawBody?: Buffer }).rawBody ??
        Buffer.from(JSON.stringify(req.body ?? {}), "utf8");
      const { handleInboundEmail } = await import("../ingest/emailIngestionService");
      const result = await handleInboundEmail(rawBody, {
        id: req.headers["svix-id"],
        timestamp: req.headers["svix-timestamp"],
        signature: req.headers["svix-signature"],
      });
      if (result.status === 401) {
        console.warn(`[emailIngestion] rejected delivery: ${result.reason}`);
        return res.status(401).json({ error: "invalid signature" });
      }
      return res.status(200).json({ ok: true });
    } catch (err) {
      // Still 200: an unhandled fault here must not trigger a retry storm.
      console.error("[emailIngestion] handler threw:", loggableError(err));
      return res.status(200).json({ ok: true });
    }
  }));

  // ── SHOPLINE Scheduled Sync Handlers ────────────────────────────────────────
  // POST /api/scheduled/shoplineSyncCycle — 15-min incremental sync for all stores
  app.post("/api/scheduled/shoplineSyncCycle", asyncHandler(async (req, res) => {
    if (!(await syncAuthorized(req))) return res.status(403).json({ error: "forbidden" });
    const { handleShoplineSyncCycle } = await import("../connectors/shopline/scheduledSync");
    return handleShoplineSyncCycle(req, res);
  }));
  // POST /api/scheduled/shoplineDailyBatch — daily full 24h reconciliation
  app.post("/api/scheduled/shoplineDailyBatch", asyncHandler(async (req, res) => {
    if (!(await syncAuthorized(req))) return res.status(403).json({ error: "forbidden" });
    const { handleShoplineDailyBatch } = await import("../connectors/shopline/scheduledSync");
    return handleShoplineDailyBatch(req, res);
  }));
  // POST /api/scheduled/shoplineWebhookReconciler — daily webhook health check
  app.post("/api/scheduled/shoplineWebhookReconciler", asyncHandler(async (req, res) => {
    if (!(await syncAuthorized(req))) return res.status(403).json({ error: "forbidden" });
    const { handleShoplineWebhookReconciler } = await import("../connectors/shopline/scheduledSync");
    return handleShoplineWebhookReconciler(req, res);
  }));

  // ── Live monitoring stream (SSE) ───────────────────────────────────────────
  // GET /api/monitoring/stream — relays reconciliation job-progress events to the
  // dashboard in real time (replaces timer polling). Auth via session cookie.
  //
  // Scoped to the viewer's organisation. This endpoint authenticated the caller
  // and then subscribed them to the PROCESS-WIDE emitter, so every connected
  // dashboard received every tenant's job progress — phase messages included,
  // which carry match counts, exception counts and match rates. Authentication
  // is not authorisation, and a stream needs the tenant check as much as a query
  // does.
  app.get("/api/monitoring/stream", asyncHandler(async (req, res) => {
    let viewerOrganizationId: number | null;
    try {
      const user = await sdk.authenticateRequest(req);
      // The same portal rule as every tRPC call (server/_core/portalView.ts).
      // EventSource cannot set request headers, so the portal tenant arrives as
      // a query parameter; it is honoured only for a super admin, and an
      // unknown tenant yields no organisation rather than the operator's own.
      const { getOrganizationById } = await import("../db");
      const view = await applyPortalView(
        user,
        typeof req.query.portalOrg === "string" ? req.query.portalOrg : undefined,
        async (id) => Boolean(await getOrganizationById(id)),
      );
      viewerOrganizationId = view.user?.organizationId ?? null;
    } catch {
      res.status(401).end();
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // don't let any proxy buffer the stream
    });
    res.write("retry: 5000\n\n");
    res.write(`data: ${JSON.stringify({ type: "connected" })}\n\n`);

    const { jobEvents, mayReceiveJobEvent } = await import("../jobEvents");
    const onProgress = (payload: unknown) => {
      const event = payload as import("../jobEvents").JobProgressEvent;
      if (!mayReceiveJobEvent(event, viewerOrganizationId)) return;
      res.write(`data: ${JSON.stringify({ type: "progress", ...event })}\n\n`);
    };
    jobEvents.on("progress", onProgress);
    const heartbeat = setInterval(() => res.write(": ping\n\n"), 25000);

    const stopStream = () => {
      clearInterval(heartbeat);
      jobEvents.off("progress", onProgress);
      res.end();
    };
    const unregisterStop = applicationLifecycle.registerStop(stopStream);
    req.on("close", () => {
      unregisterStop();
      stopStream();
    });
  }));

  // Storage proxy — serves /manus-storage/* assets via signed S3 URLs
  registerStorageProxy(app);
  // Legacy Manus OAuth callback under /api/oauth/callback (redirects to /login)
  registerOAuthRoutes(app);
  // Enterprise SSO: Google OAuth2 + Microsoft Entra ID
  // (/api/oauth/{google|microsoft}/{start|callback})
  const { registerSsoRoutes } = await import("./sso");
  registerSsoRoutes(app);
  // SHOPLINE App Store connector routes (OAuth install, webhooks, GDPR)
  const { createShoplineRouter } = await import("../connectors/shopline/routes");
  app.use(createShoplineRouter());
  // Shopify public-app foundation: route-level OAuth and HMAC-verified webhooks
  // stay outside tRPC because Shopify initiates both without a ReconcileAI session.
  const { createShopifyAppHomeRouter } = await import("../connectors/shopify/appHomeRoutes");
  const { createShopifyRouter } = await import("../connectors/shopify/routes");
  const { createShopifyWebhookRouter } = await import("../connectors/shopify/webhooks");
  // Includes a frame policy scoped to /shopify/app; it must run before either
  // the production static handler or Vite's HTML fallback writes the response.
  app.use(createShopifyAppHomeRouter());
  app.use(createShopifyRouter());
  app.use(createShopifyWebhookRouter());

  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
      // A procedure that failed unexpectedly is logged once, by its code and
      // where it was thrown, never its text. Until this, such a failure
      // reached the client (see errorFormatter in trpc.ts) and no log at all.
      onError: logProcedureFailure,
    })
  );
  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  // Shutdown may have begun while the routes above were imported. Every launch
  // below would be refused anyway (startup lends no admission, see runRoot);
  // stopping here also skips their imports and the listen.
  if (!applicationLifecycle.isAcceptingWork()) {
    console.log("[boot] startup_fenced", { stage: "before_background_work" });
    return;
  }

  // Shopify durable-queue evidence: build the live order and privacy queues and
  // read their BullMQ counts, so /api/health has evidence on a Redis-configured
  // instance. It adds no job and no merchant data to Redis.
  //
  // NOT awaited, deliberately. An unreachable Redis does not fail a count read,
  // it holds it (BullMQ waits for a connection that its retry strategy never
  // gives up on), so awaiting it here would keep the server from ever
  // listening: /api/healthz could not answer, and the deploy's health check
  // would fail.
  // Nothing needs the result before traffic; the OAuth routes check readiness
  // themselves, bounded, on every request.
  runBackgroundWork(() => import("../connectors/shopify/runtimeQueueReadiness")
    .then((readiness) => readiness.startShopifyQueueEvidence())
    .catch((error) =>
      console.error("[boot] Shopify durable queue readiness failed", {
        code: "shopify_durable_queue_readiness_failed",
        ...loggableError(error),
      }),
    ));

  // Boot sweep: in development/test on a local database only, mark jobs stuck
  // in pending/running >2h as failed. Everywhere else it defers: silence is not
  // proof that retained work was abandoned (see server/reconciliationQueue.ts).
  runBackgroundWork(() => import("../reconciliationQueue")
    .then((q) => q.recoverStuckReconciliationJobs())
    .catch((e) => console.error("[boot] stuck-job sweep failed:", loggableError(e))));

  // Reconciliation runs retained in Redis through a restart resume now, not
  // when someone next creates a run. Fire-and-forget, like the SHOPLINE worker.
  runBackgroundWork(() => import("../reconciliationQueue")
    .then((q) => q.startReconciliationWorker())
    .catch((e) => console.error("[boot] reconciliation worker unavailable:", loggableError(e))));

  // Shopify privacy admission writes a transactional outbox row. Redis is only
  // touched after commit; this recovery loop closes the commit/enqueue crash gap.
  // Failure is visible and leaves the outbox pending/retryable — it never turns
  // an accepted request into a false queued/completed state.
  runBackgroundWork(() => import("../connectors/shopify/privacyQueue")
    .then((q) => q.startShopifyPrivacyRecoveryLoop())
    .catch((e) => console.error("[boot] Shopify privacy outbox recovery unavailable:", loggableError(e))));

  // Scheduled Shopify order sync: the backstop behind webhooks, which Shopify
  // does not guarantee. Without REDIS_URL an order webhook cannot be queued and
  // is answered 503, so until Redis is provisioned this is the only automatic
  // order sync. Starts only when Shopify app credentials are configured.
  runBackgroundWork(() => import("../connectors/shopify/orderBackstop")
    .then((b) => b.startShopifyOrderBackstopLoop())
    .catch((e) => console.error("[boot] Shopify order sync backstop unavailable:", loggableError(e))));

  // SHOPLINE realtime syncs are delayed jobs that outlive a restart. Start this
  // instance's worker now, so saved ones resume without waiting for the next
  // webhook. Fire-and-forget: BullMQ connects in the background.
  runBackgroundWork(() => import("../connectors/shopline/realtimeSync")
    .then((r) => r.startShoplineRealtimeWorker())
    .catch((e) => console.error("[boot] SHOPLINE realtime worker unavailable:", loggableError(e))));

  // The SHOPLINE safety-net poll, every 15 minutes, run by the server, in the
  // deployed production service only: one booked job on the shared queue with
  // Redis (once across instances), a timer without it. The scheduler workflow
  // is now its secondary trigger, because GitHub ran its 15-minute schedule one
  // to four times a day. Fire-and-forget, like the worker above.
  runBackgroundWork(() => import("../connectors/shopline/pollSchedule")
    .then((p) => { p.startShoplinePollSchedule(); })
    .catch((e) => console.error("[boot] SHOPLINE poll schedule unavailable:", loggableError(e))));

  // The SHOPLINE daily batch (02:20 UTC) and webhook reconciler (every 6 hours
  // from 01:40 UTC), on the same footing as the poll above, and for the same
  // reason: GitHub missed a day of the batch and ran the reconciler one to three
  // times a day against four. The workflow stays their secondary trigger; both
  // are safe to run twice at once (the GDPR reminder's daily claim, each store's
  // webhook lease).
  runBackgroundWork(() => import("../connectors/shopline/dailyBatchSchedule")
    .then((d) => { d.startShoplineDailyBatchSchedule(); })
    .catch((e) => console.error("[boot] SHOPLINE daily batch schedule unavailable:", loggableError(e))));
  runBackgroundWork(() => import("../connectors/shopline/webhookReconcilerSchedule")
    .then((w) => { w.startShoplineWebhookReconcilerSchedule(); })
    .catch((e) => console.error("[boot] SHOPLINE webhook reconciler schedule unavailable:", loggableError(e))));

  // Outbound webhook deliveries and Shopify manual syncs retained in Redis
  // through a restart resume now, not when the next one is dispatched or
  // requested. Durable queues only; fire-and-forget, like the worker above.
  runBackgroundWork(() => import("../webhookDelivery")
    .then((m) => m.startWebhookDeliveryWorker())
    .catch((e) => console.error("[boot] webhook delivery worker unavailable:", loggableError(e))));
  runBackgroundWork(() => import("../connectors/shopify/syncQueue")
    .then((m) => m.startShopifyManualSyncWorker())
    .catch((e) => console.error("[boot] Shopify manual sync worker unavailable:", loggableError(e))));

  // Seed global default resolution templates (idempotent; fire-and-forget so a
  // DB hiccup never blocks startup or the healthcheck).
  runBackgroundWork(() => seedDefaultResolutionTemplates()
    .then((r) => { if (r.inserted > 0) console.log(`[seed] inserted ${r.inserted} default resolution template(s)`); })
    .catch((e) => console.error("[seed] resolution templates failed:", loggableError(e))));

  // Seed Nigerian payment channel exception templates (idempotent; fire-and-forget).
  runBackgroundWork(() => seedNigerianExceptionDefaults()
    .then((r) => { if (r.inserted > 0) console.log(`[seed] inserted ${r.inserted} Nigerian channel exception template(s)`); })
    .catch((e) => console.error("[seed] Nigerian exception templates failed:", loggableError(e))));

  // Seed retail / e-commerce (SHOPLINE vertical) exception templates (idempotent).
  runBackgroundWork(() => import("../seedResolutionTemplates")
    .then((m) => m.seedRetailExceptionDefaults())
    .then((r) => { if (r.inserted > 0) console.log(`[seed] inserted ${r.inserted} retail exception template(s)`); })
    .catch((e) => console.error("[seed] retail exception templates failed:", loggableError(e))));

  // Seed Uganda market-pack exception templates (BoU framework; idempotent).
  runBackgroundWork(() => import("../seedResolutionTemplates")
    .then((m) => m.seedUgandaExceptionDefaults())
    .then((r) => { if (r.inserted > 0) console.log(`[seed] inserted ${r.inserted} Uganda exception template(s)`); })
    .catch((e) => console.error("[seed] Uganda exception templates failed:", loggableError(e))));

  const preferredPort = parseInt(process.env.PORT || "3000");
  const port = await findAvailablePort(preferredPort);

  if (port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  // Bind all container interfaces; Docker publishes this only through the
  // Compose-controlled host loopback mapping in on-premise deployments.
  // A signal during the port search must not be followed by a listen, and a
  // listen in flight must finish before startup (tracked work) settles.
  if (!(await listenUnlessFenced(server, port, "0.0.0.0"))) {
    console.log("[boot] startup_fenced", { stage: "before_listen" });
    return;
  }
  console.log(`Server running on http://localhost:${port}/`);
}

const app = express();
const server = createServer(app);
// Attached before startup begins: a signal from here on fences admission, then
// waits for startup, like any other tracked work, before anything is closed.
const shutdownHook = attachShutdownSignals(server, {
  timeoutMs: readDrainTimeout(process.env.RECONCILEAI_DRAIN_TIMEOUT_MS),
  closeResources: closeApplicationResources,
});

// Tracked, so the drain cannot report idle or close the pools while startup is
// still importing, choosing a port or binding.
void applicationLifecycle.runRoot("startup", () => startServer(app, server)).catch((error: unknown) => {
  // Shutdown began before startup could: nothing was launched.
  if (error instanceof MaintenanceAdmissionError) return;
  console.error("[boot] startup_failed", loggableError(error));
  process.exitCode = 1;
  // A server that will never listen must not leave writers running behind it:
  // routers.ts starts its producer loops at import, before startup runs.
  void shutdownHook.shutdown().then(result => {
    console.log(`[shutdown] ${result.status}; scope=tracked_process_only`);
  });
});
