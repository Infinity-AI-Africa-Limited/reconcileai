# Deploying ReconcileAI to Railway

**Status (offline documentation review, 7 December 2026):** production is documented at
`https://www.reconcileaiafrica.com`. **Release 1 remains held; the recipe cutover is not completed;
December-key adoption is not proved.** This candidate removes the repository recipe, not the
running deployment's file-defined Nixpacks/`pnpm start` configuration. Settings adoption,
merge and deployment each need their own evidence; this document proves none of them.
`reconcileai.vip` is historical; do not configure it.

**Release prerequisites:** accepted portable backup AND successful isolated restore, plus
completed independent December key renewal before any new `main` merge. Richard, the owner,
personally performs all merges. Neither Manus nor Claude merges, auto-merges or queues a merge.
Green tests/reviews are technical evidence, not acceptance of these gates or production approval.
Keep the key-only operation separate from this recipe-only release. No feature or schema change
is included. Historical November renewal evidence does not establish December adoption or a
renewed-key fallback; require current private, screened proof under the separate key card.

> ⚠️ **This runbook describes the production service only.** Do not copy its values into a
> second Railway service (staging, a disaster-recovery copy). A second service needs its own
> database, storage bucket, Redis, `APP_URL` and domain, and **no** SHOPLINE or Shopify
> credentials unless it has its own registered app: the App Store callbacks and webhooks
> point at the production domain, so a copy would share production data while connector
> traffic keeps reaching production.

**Stack:** Node 22 · Express + tRPC · Vite/React · Drizzle ORM · MySQL-compatible managed database.
The older TiDB Cloud label is historical, not engine/version or recovery-compatibility proof.
**Build:** `pnpm build` → `dist/index.js` (server) + `dist/public/` (static client).
**Proposed Release 1 start:** `NODE_ENV=production exec node dist/index.js`, launched directly and not through
`pnpm start` (§1), reading `PORT` from the environment.

---

## 0. Existing-service reference (not provisioning approval)

| Service | Purpose | Notes |
|---|---|---|
| **Railway** | App host (push deploys historically disabled; recheck before execution) | https://railway.app |
| **TiDB Cloud** | `DATABASE_URL` (main DB) | MySQL-compatible |
| **Railway Redis** | `REDIS_URL` (durable job queue) | **Required before any Shopify merchant installs** (see §2) |
| **Cloudflare R2** | File storage (S3-compatible) | Required; storage has no local fallback |
| **Resend** | Transactional email (magic links, CFO reports) | Domain `reconcileaiafrica.com` (SPF/DKIM/DMARC) |
| **Anthropic** | Claude LLM | |
| **Cloudflare DNS** | `reconcileaiafrica.com` zone | Proxied, SSL mode Full (strict) |

---

## 1. Held Release 1 service-settings recipe

Use the existing production service only; do not create another service, add Redis, change DNS,
set `PORT` or copy production variables into a restore target for this recipe release. The
account/variable references below are not a change checklist for Release 1.

1. Identify the authorized existing service/environment and exact approved merged SHA before
   any production action. The authoritative repository is `Infinity-AI-Africa-Limited/reconcileai`.
2. The following is the **proposed**, not verified active, service-settings recipe. This candidate
   deletes root `railway.json`; it does not remove it from the running deployment. The documented
   planning cutoff for Railway to stop reading `railway.json` / `railway.toml` is **1 January 2027**
   (superseding 1 December 2026). The timezone, unlock timing, removal-from-main-only effect and
   mandatory-platform-deployment behavior remain uncertain. Do not deploy to force unlock,
   clear a Config File path or guess unreadable settings. Stop for operator review if fields
   remain file-locked or unreadable. Any settings change needs its own owner approval and
   an update to this record and CLAUDE.md §12.

   | Setting | Value |
   |---|---|
   | Builder | Railpack |
   | Build command | `pnpm build` |
   | Pre-deploy command | `pnpm db:migrate` |
   | Start command | `NODE_ENV=production exec node dist/index.js` |
   | Healthcheck path / timeout | `/api/healthz` / 120 s |
   | Restart policy | On failure, up to 10 retries |
   | Draining / overlap | 120 s / 0 s |

   Separately approve the non-secret pin **`RAILPACK_VERSION=0.43.0`**; no secret/key change is
   part of this settings batch. A pre-deploy timeout of **600 seconds** is a recommendation,
   not a known editable field. Use it only if independently validated as visible and editable,
   and separately approved. Do not invent a variable or claim it is active. If an approved card
   requires it and it cannot be validated/set, stop; omission requires a revised reviewed card.

   The 120 s healthcheck timeout is for the incoming deployment to become healthy, not an
   outgoing shutdown allowance. Draining is separately 120 s with zero intentional overlap.

   Railpack takes Node from [`.nvmrc`](../.nvmrc) (22) and pnpm from `packageManager` in
   `package.json` (10.4.1). Two things would silently change the build, and
   `tools/deployRecipe.test.ts` refuses both:
   - a root `Dockerfile`, which Railway always uses when present;
   - `pnpm` as a project dependency, which puts a second pnpm ahead of the pinned one.

   Start the app directly, not through `pnpm start`. Only then does the app receive
   SIGTERM and run its graceful shutdown, which waits up to 90 s by default, inside the
   120 s draining allowance. The evidence is an idle shutdown in Docker: it does not show
   that live work always completes, or how Railway's teardown behaves.

   Under a separately approved settings-only card, record old non-secret values and inspect
   staged changes' **Details**. Stop for any foreign, secret or unknown staged item; do not
   discard it by inference. Richard personally holds **Alt** while clicking the native
   **Deploy** control to save without redeploying, only after its modifier behavior is reliably
   evidenced in an approved non-production context. Do not substitute plain Deploy, Alt+Enter
   or browser-console simulation. Reload and verify every approved value persisted, no file
   labels remain and no new deployment appeared. A failure stops progression; a save is not
   deployment approval. If draining/overlap are saved later, repeat these checks for that batch.

   To go back, Redeploy reuses the original deployment's code and configuration, and
   Restart its image. Rollback restores the image and the variables, old credentials
   included, and only within the plan's image retention. None of them reverses database
   writes, and each is still an approved production action.

   **Automatic deploys — historical observation, not a fresh check:** on 17 November 2026
   they were disabled with owner approval. Settings then showed *Connect Environment to Branch*,
   the repository still attached. Require fresh read-only observation before execution.
   - Disabled push deploys do not stop manual deployments, staged-change Deploy or mandatory
     Railway-initiated replacements; queued work and whether platform actions re-read settings
     remain uncertain. Do not promise that disabling auto-deploy prevents all replacements.
   - **Deploy Latest Commit with a disconnected branch has uncertain source semantics.** Railway's
     recorded descriptions conflict between default and connected branch; support did not confirm
     the disconnected case. Exact `main` equality is necessary but insufficient: **stop** unless
     the native control, service/environment and approved candidate source are certain. Obtain an
     operator-reviewed, owner-approved resolution before the action; do not reconnect a branch or
     experiment with a deployment to discover the source. A staged variable Deploy has the same
     uncertainty and is not a substitute. Test-only #244/#245 remain **NEVER MERGE**.
   - Watch a separately approved deployment from before it starts; check its exact SHA as soon as
     it appears. **Abort is permitted only if explicitly approved** for that deployment while it
     certainly remains **Initializing or Building**. Wrong/unreadable source or missed monitoring
     means stop and escalate; neither late Abort nor rollback is inferred. Migrations run after
     build, and none of these actions reverses earlier database writes.
   - Reconnecting a branch or enabling automatic deploys is a separate owner-approved action after
     controlled verification/observation, not a required cosmetic repair. Reconnection may deploy
     immediately. Require the branch head to equal the already-running approved SHA, quiet-work
     safeguards and current fallback proof. Same code can still run migrations, replace the process
     and select a newer Node 22 patch. Leave controls unchanged if approval/evidence is missing.

   Before a controlled replacement, require a watched quiet window, zero waiting/active/delayed
   queue work and no unexplained unfinished accepted work in the approved inventory. Account for
   existing external schedules without invoking or pausing them by inference. A quiet queue is not
   a recovery writer freeze. Bind fallback to the working renewed December key and retained image;
   November-key fallback history does not clear this gate. These are execution-card prerequisites,
   not actions authorized here.

---

## 2. Set environment variables (Railway → Variables)

Generate every secret **in the Railway dashboard** and never transcribe it into chat,
a document or a tracked file (CLAUDE.md §18). Full annotations for each variable are in
[`env.example.md`](env.example.md); this section is the Railway checklist.

### 2a. Required — the app does not work without these

```bash
NODE_ENV=production
DATABASE_URL=mysql://USER:PASS@HOST:4000/reconcileai?ssl={"rejectUnauthorized":true}
JWT_SECRET=                      # 64+ random chars; see the key-derivation warning in 2d
APP_URL=https://www.reconcileaiafrica.com

DIRECT_LLM_API_KEY=sk-ant-...
DIRECT_LLM_API_URL=https://api.anthropic.com
DIRECT_LLM_MODEL=claude-sonnet-5
DIRECT_LLM_PROVIDER=anthropic
# DIRECT_LLM_MODEL_AGENT=claude-opus-4-8   # optional: stronger model for the Super Agent only

RESEND_API_KEY=re_...
EMAIL_FROM=noreply@reconcileaiafrica.com
EMAIL_FROM_NAME=ReconcileAI
OWNER_EMAIL=ops@reconcileaiafrica.com

AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
AWS_REGION=auto
AWS_S3_BUCKET=reconcileai-prod                                  # AWS_BUCKET_NAME also accepted
AWS_S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com  # AWS_ENDPOINT_URL also accepted

REDIS_URL=${{Redis.REDIS_URL}}
```

> ⚠️ **`REDIS_URL` is not optional while the Shopify connector is live.** Shopify order
> sync, manual sync and privacy (GDPR) webhooks create their queues with
> `requireDurable: true` (`server/connectors/shopify/syncQueue.ts`, `privacyQueue.ts`) and
> refuse to run without Redis. Order webhooks degrade to the 15-minute backstop; privacy
> requests are acknowledged to Shopify and parked in a retryable outbox, so they are
> **not actioned until Redis is provisioned** — the 30-day obligation keeps running meanwhile. Verify with the boot
> log line `[boot] Shopify durable queues confirmed` (see §6), not by webhooks returning 200.
> See CLAUDE.md §10.

### 2b. Required for a connector that is live

```bash
# Scheduler auth (Woodcore mirror + SHOPLINE sync). OIDC is preferred; the secret is
# the fallback for Railway Cron. Unset GITHUB_OIDC_REPOSITORIES disables OIDC.
GITHUB_OIDC_AUDIENCE=https://www.reconcileaiafrica.com   # must match OIDC_AUDIENCE in the workflows
GITHUB_OIDC_REPOSITORIES=Infinity-AI-Africa-Limited/reconcileai
GITHUB_OIDC_REFS=refs/heads/main
CRON_SECRET=                     # dedicated value; unset falls back to JWT_SECRET
# CRON_SECRET must ALSO exist as a GitHub Actions secret of the same name, with the same
# value. Both scheduler workflows send it alongside the OIDC token, and exit before
# syncing if they have neither. On rotation, change Railway and GitHub together, then
# delete the legacy SHOPLINE_SYNC_SECRET / WOODCORE_SYNC_SECRET (CLAUDE.md §18).

# SHOPLINE App Store (CLAUDE.md §2B.9). Missing secret = every install, webhook and
# GDPR delivery fails signature checks.
SHOPLINE_APP_KEY=...
SHOPLINE_APP_SECRET=...
SHOPLINE_WEBHOOK_SECRET=...      # same value as SHOPLINE_APP_SECRET

# Shopify App Store
SHOPIFY_CLIENT_ID=...
SHOPIFY_CLIENT_SECRET=...
SHOPIFY_WEBHOOK_DIGEST_KEY=      # 64 hex chars (openssl rand -hex 32 equivalent)
SHOPIFY_PRIVACY_SUPPRESSION_KEYS=v1:<64 hex>   # keep old keys on rotation: v1:...,v2:...

# Woodcore live tenant (POC live view)
WOODCORE_DB_HOST=203.123.87.130
WOODCORE_DB_PORT=3306
WOODCORE_DB_USER=reconcileai
WOODCORE_DB_PASSWORD=...
WOODCORE_DB_NAME=fineract_default
```

### 2c. Optional

| Variable | Effect when set |
|---|---|
| `CLOUDFLARE_ORIGIN_SECRET` | Origin trusts forwarded client IPs only on requests carrying the Cloudflare-injected header; see `env.example.md` for the Transform Rule |
| `TRUSTED_PROXY_HOPS` | Override the proxy-hop default (2 in cloud production) |
| `SESSION_TTL_MINUTES` | Session lifetime, 15–1440 (default 480) |
| `RESEND_WEBHOOK_SECRET`, `EMAIL_INBOUND_DOMAIN` | Email-forward ingestion; inert until Resend receiving is enabled (CLAUDE.md §19.4) |
| `GOOGLE_CLIENT_ID/SECRET`, `MICROSOFT_CLIENT_ID/SECRET/TENANT_ID` | Per-org SSO buttons on `/login` |
| `CBN_SIGNING_PRIVATE_KEY` | Stable Ed25519 key for signed CBN reports (unset = ephemeral per process) |
| `SFTP_ENCRYPTION_KEY` | Only if SFTP ingestion is used |
| `SHOPLINE_SIG_DEBUG=true` | Redacted OAuth signature diagnostics |

**Do not set** on Railway: the Manus-only `BUILT_IN_FORGE_API_KEY`, `BUILT_IN_FORGE_API_URL`,
`VITE_FRONTEND_FORGE_API_KEY`, `VITE_APP_ID`, `OAUTH_SERVER_URL`, `VITE_OAUTH_PORTAL_URL`; and
the on-premise-only `DEPLOYMENT_MODE=on_premise`, `EGRESS_ALLOWLIST`, `AUDIT_IMMUTABILITY_MODE`,
`RECONCILIATION_REQUIRE_DURABLE_QUEUE` (see `docs/on-prem/`).

### 2d. ⚠️ `JWT_SECRET` is the root of four other keys

When their dedicated variable is unset, these keys are **derived from `JWT_SECRET`**:

| Key | Dedicated variable | Protects |
|---|---|---|
| Tenant master key (`server/_core/tenantKeys.ts`) | `TENANT_MASTER_KEY` | Every tenant's wrapped data key, Shopify tokens and privacy selectors |
| Connector secret key (`server/connectors/woodcore/secrets.ts`) | `CONNECTOR_ENCRYPTION_KEY` | Stored CBS connector credentials |
| SHOPLINE token key (`server/connectors/shopline/tokenStore.ts`) | none | Stored SHOPLINE OAuth tokens |
| Cron secret | `CRON_SECRET` | Scheduler endpoints |

So rotating `JWT_SECRET` does not only sign everyone out: it makes everything in that
table that was encrypted under the derived key **undecryptable**. Setting a fresh random
`TENANT_MASTER_KEY` or `CONNECTOR_ENCRYPTION_KEY` today has the same effect.

**Before the first `JWT_SECRET` rotation** (CLAUDE.md §19.1), pin the current derived keys
as their own variables so the rotation leaves them alone. Compute them in a Railway shell
so no value leaves Railway:

```bash
node -e 'const c=require("crypto"),s=process.env.JWT_SECRET;
console.log("TENANT_MASTER_KEY="+c.createHash("sha256").update(s+":tenant-master").digest("hex"));
console.log("CONNECTOR_ENCRYPTION_KEY="+c.createHash("sha256").update(s+":wc-connector").digest("hex"))'
```

Set both, redeploy, confirm a Woodcore connector and a Shopify store still sync, and only
then rotate `JWT_SECRET`. SHOPLINE tokens have no dedicated key and must be reconnected
after rotation either way.

---

## 3. Database schema (one-time)

You're keeping **TiDB Cloud**, which already has the schema and data, so normally there is
nothing to do. If you point at a fresh DB, sync the schema once:

```bash
DATABASE_URL="mysql://..." pnpm db:migrate
```

> ⚠️ **Never run `pnpm db:push` against production.** It is
> `drizzle-kit generate && drizzle-kit migrate` — the `generate` half writes a NEW
> migration from whatever `schema.ts` is in your working tree, then applies it.
> Run it with an unmerged branch checked out and that branch's schema lands in the
> live database, which is how migrations 0084, 0085 and 0090 reached production
> before their pull requests merged and left deploys failing on
> `ER_TABLE_EXISTS` / `ER_DUP_KEYNAME`.
>
> Use **`pnpm db:migrate`** — it applies committed migrations and generates
> nothing. Railway already runs it as `preDeployCommand`, so a manual run should
> be rare.

---

## 4. Controlled replacement verification — separate approval required

Do not infer deployment from a merge or settings save. Only a separately approved execution
card may start the identified native action at the exact approved merged SHA, after recovery,
key, source-identity, persisted-recipe, fallback and quiet-window gates pass (§1).

Watch for Railpack 0.43.0, `pnpm build`, `pnpm db:migrate`, then the exact direct launcher.
This candidate adds no migrations; existing migrations still execute during pre-deploy and
can have database side effects. Require exact schema/journal equality with the approved tree,
not just an entry count. No drift query, manual migration or repair is authorized here.

Any `/api/healthz` and `/api/health` requests need endpoint/count/timing/output limits in the
card. `/api/health` may create/delete storage probe objects; it is not side-effect-free because
it is a GET and requires bounded approval. Liveness success is not dependency readiness or
proof that the new process/December key served a response. Use screened native deployment,
recipe, migration and separately approved readiness/job evidence for that same deployment ID.
Normal post-deploy queue work may be non-zero; distinguish progressing work from stuck or
unknown work rather than reapplying the idle-baseline gate. No broad feature smoke writes.

After verification, record the separately approved 72-hour observation with coverage and failure
criteria. Keep routine variables quiet during it; this does not forbid or authorize incident/security
response. Richard or the separately authorized incident operator decides emergency actions.

---

## 5. Historical provisioning reference — domain/DNS (not Release 1)

The existing production domain is unchanged. The following is historical provisioning guidance,
not permission to alter the current service, DNS or variables.

<details>
<summary>Historical domain and DNS setup</summary>

1. Railway → service → **Settings → Networking → Custom Domain** → add `www.reconcileaiafrica.com`
   (and the apex `reconcileaiafrica.com`).
   Railway shows a target like `xxxx.up.railway.app`.
2. Cloudflare DNS for `reconcileaiafrica.com`:
   - Update the apex/root record to **CNAME → `xxxx.up.railway.app`** (Cloudflare supports CNAME
     flattening at the apex). Update `www` the same way.
   - Proxy status: **Proxied** (orange cloud). SSL/TLS mode: **Full (strict)**.
   - Lower TTL to 300s shortly before cutover for a fast switch/rollback.
3. Verify `https://www.reconcileaiafrica.com/api/healthz` resolves to Railway, then restore normal TTL.

---

</details>

## 6. Historical feature smoke checklist — not Release 1

These historical feature checks can send email, read external sources, incur model costs or write
permanent rows/storage. Do not run them for the held recipe-only release. Any future use needs
its own bounded permission and appropriate isolated test inputs.

<details>
<summary>Historical feature-release checks</summary>

- **Magic-link auth:** open `/login`, request a link, confirm the Resend email arrives and login lands on `/dashboard`.
- **Woodcore POC:** open `/woodcore-poc` — the "Live Woodcore Test Tenant" cards + GL/Savings/Loan
  reconciliation tabs should populate (proves `WOODCORE_DB_*` + outbound `:3306` work). The default
  14-day GL window surfaces the ₦4.64M imbalance on 2026-05-22.
- **LLM:** trigger an exception classification or the Super Agent; confirm a Claude response.
- **Storage:** generate/share a report; confirm upload + download via R2.
- **Queue:** the boot log must show `[boot] Shopify durable queues confirmed`, and
  `GET /api/health` must report `checks.queue.durable: true`. Both come from an actual count
  read against Redis. Do **not** rely on `[queue:…] BullMQ backend active`: it prints when the
  queue object is built, before Redis has answered, so it appears even when Redis is
  unreachable. Failure looks like `[boot] Shopify durable queues unavailable` with reason
  `queue_timeout` (Redis set but unreachable) or `queue_unavailable`. With `REDIS_URL`
  unset the boot probe prints nothing at all, so a missing "confirmed" line is itself the
  signal.

---

</details>

## 7. CI evidence is not deployment authority

- [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) runs **Typecheck & Build** (typecheck,
  test typecheck, lint, build) and **Tests** (full suite against a throwaway MySQL; blocking)
  on every PR and push to `main`.
- Automatic deployments were historically disabled for this held cutover; verify the current
  state under the approved card. A merge is not evidence of deployment or settings adoption.
- Do not enable Wait for CI, reconnect a branch or change deployment controls without separate
  owner approval. Current repository protection/reviews/checks must be verified before an owner
  merge; dated protection descriptions and green checks are not owner permission.
- Local offline tests/typechecks/builds are preparation only. Do not trigger hosted CI or incur
  incremental CI costs without permission; infrastructure-dependent suites need isolated synthetic
  services and must never inherit production environment variables.

---

## 8. Failure actions are separately approved

Redeploy, Restart and Rollback are distinct production changes (§1), not automatic failure
responses or guaranteed instant recovery. Require a reviewed failure card naming full deployment
IDs, retained images, renewed December-key linkage/validity and permitted actions. An old key's
receipt or a green deployment alone is insufficient. Rollback may restore old custom variables.
No action undoes database writes; migration compatibility and any failure need explicit review.
Stop and escalate rather than running drift queries, manual migrations or speculative retries.

---

## Notes / known follow-ups

- **Storage was migrated off Manus** to S3/R2 in `server/storage.ts` (+ `storageProxy.ts`). It needs
  the `AWS_*` vars above; without them, storage calls and `/api/health` report an error.
- **Full Layer 1–3 Woodcore engine** (Claude exception analysis, persisted runs) additionally needs
  the `wc_*` tables loaded into `DATABASE_URL`. The live POC view does not.
- **Analytics:** the Manus umami snippet was removed from `client/index.html`; add PostHog/Plausible
  there if you want product analytics (see `docs/CONTEXT_HANDOFF.md` §3.6).
- **Large client bundle** (~2.6 MB) — consider route-level code-splitting later; non-blocking.
