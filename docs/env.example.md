# ReconcileAI — Environment Variables Reference

This file documents all environment variables required to run ReconcileAI in production.
Copy and adapt these for your hosting platform (Rocket.new secrets panel, Railway, etc.).
**Never commit real secrets to version control.**

## Database

```bash
DATABASE_URL=mysql://user:password@host:4000/reconcileai?ssl={"rejectUnauthorized":true}
```
MySQL-compatible connection string. Supported: TiDB Cloud, PlanetScale, AWS RDS MySQL, Supabase (MySQL mode).

## Job queue (optional — activates durability)

```bash
REDIS_URL=redis://default:password@host:6379
```
When set, reconciliation runs and webhook deliveries execute as durable BullMQ
jobs (survive restarts, retry with backoff across instances). When unset, the
in-process retry queue is used — correct for single-instance deployments; a
crash mid-run is caught by the boot sweep, which fails jobs stuck >2h.
Provision on Railway: project → New → Database → Redis, then reference its
`REDIS_URL` in the app service variables. Required before scaling horizontally.

## Authentication

```bash
JWT_SECRET=<32+ character random string>
# Generate: openssl rand -hex 32
```
Used to sign and verify JWT session cookies. Must be kept secret and rotated if compromised.

> **Manus-specific variables to REMOVE in production:**
> `VITE_APP_ID`, `OAUTH_SERVER_URL`, `VITE_OAUTH_PORTAL_URL`, `BUILT_IN_FORGE_API_KEY`,
> `BUILT_IN_FORGE_API_URL`, `VITE_FRONTEND_FORGE_API_KEY`, `VITE_FRONTEND_FORGE_API_URL`

## LLM Provider (replaces Manus Forge)

```bash
# Recommended: Anthropic Claude (native Messages API adapter)
DIRECT_LLM_API_KEY=sk-ant-...
DIRECT_LLM_API_URL=https://api.anthropic.com
DIRECT_LLM_MODEL=claude-sonnet-5
# OPTIONAL second model, used ONLY for genuinely agentic work — the Super
# Agent's diagnosis, action drafting and conversational query. Everything else
# (exception classification, anomaly narratives, reports, compliance
# assessment) stays on DIRECT_LLM_MODEL, per the table in CLAUDE.md §4.
# Unset => agentic calls use DIRECT_LLM_MODEL, so leaving it out changes nothing.
DIRECT_LLM_MODEL_AGENT=claude-opus-4-8
# Optional explicit selector: "anthropic" | "openai".
# Auto-detected from the model name ("claude…") or URL when omitted.
DIRECT_LLM_PROVIDER=anthropic
```

`/api/health` reports both under `checks.llm`: `model`, `agentModel`, and
`agentModelConfigured`. The last distinguishes "deliberately set to the same
model" from "never set" — `agentModel` alone cannot.

When `DIRECT_LLM_API_KEY` is set, the Manus Forge gateway is bypassed automatically.
`DIRECT_LLM_API_URL` is a **base URL** — the correct path (`/v1/messages` for Anthropic,
`/v1/chat/completions` for OpenAI) is appended for you. Values that already include a
trailing `/v1` or the full path are also accepted.

| Provider | `DIRECT_LLM_API_URL` (base) | Model |
|---|---|---|
| Anthropic (recommended, cloud) | `https://api.anthropic.com` | `claude-sonnet-5` (Super Agent: `claude-opus-4-8`) |
| OpenAI | `https://api.openai.com` | `gpt-4o-mini` or `gpt-4o` |
| OpenAI-compatible proxy (LiteLLM) | `https://your-litellm-proxy.com` | provider-prefixed model |
| **Local Anthropic-compatible** (on-prem) | `http://llm.internal:8080` + `DIRECT_LLM_PROVIDER=anthropic` | self-hosted Claude-compatible gateway |
| **Local OpenAI-compatible** (on-prem) | `http://localhost:11434` + `DIRECT_LLM_PROVIDER=openai` | Ollama / vLLM model |

**Anthropic is now first-class:** `server/_core/llm.ts` ships a **native Anthropic Messages
adapter** (no LiteLLM proxy required). It translates the OpenAI-shaped request/response so all
existing call sites are unchanged, and maps structured-output requests (`response_format` /
`outputSchema`) onto Anthropic tool-use automatically.

## Data Residency / On-Premise Mode

For customers (e.g. Premium Trust Bank) who require that transaction data **never leaves their
infrastructure**, the app enforces residency in code — it is not just a deployment convention.

```bash
# "cloud" (default) keeps current behaviour. "on_premise" hard-blocks all outbound
# calls except to loopback/private hosts and the EGRESS_ALLOWLIST.
DEPLOYMENT_MODE=on_premise
# Comma-separated hostnames explicitly permitted to receive outbound calls in
# on_premise mode (e.g. an in-VPC LLM gateway, an internal SMTP relay, or the
# ReconcileAI Exception Intelligence pool).
EGRESS_ALLOWLIST=llm.internal,smtp.internal
```

In `on_premise` mode:
- **LLM** must be a local endpoint — set `DIRECT_LLM_API_KEY` + `DIRECT_LLM_API_URL` to an
  in-VPC Anthropic-compatible (`DIRECT_LLM_PROVIDER=anthropic`) or OpenAI-compatible
  (`DIRECT_LLM_PROVIDER=openai`, e.g. Ollama/vLLM) server. Manus Forge and `api.anthropic.com`
  are **blocked**.
- **Email** (Resend), **webhooks**, and the legacy Forge relays are blocked unless their host
  is on `EGRESS_ALLOWLIST`. Email degrades to a logged no-op rather than throwing.
- The server **refuses to start** if it detects a leaky config (Forge key set, or an external
  `DIRECT_LLM_API_URL`). The enforced posture is logged at boot and exposed via
  `system.residencyStatus` (an "On-Premise · Egress Blocked" badge appears in the app header).
- **Background loops** run only in the built server (`NODE_ENV=production`, which the Docker
  image sets): the scheduler, SFTP and bucket polling, SLA alerts and the exception-workflow
  due monitor. The Shopify loops, the SHOPLINE schedules and the demo timeline roll never run
  on premise, and a dev server (`pnpm dev`) in on_premise mode runs none of them. Each logs
  `not started:` and why (`server/deployedService.ts`).

The egress guard lives in `server/_core/egress.ts`; every outbound call site routes through it.

## Company POC pages (public)

The Woodcore and Salad Africa POC pages (`/woodcore-poc`, `/salad-africa-poc`)
are **public (no login)** by design, so prospects can use them directly — the
super-admin **POC Hub** (`/admin/poc`) indexes them. POC data is isolated in the
`poc_*` tables and never touches real tenant data.

The Salad Africa POC extracts transactions from any file (Excel/CSV/PDF, incl.
scans) using **Claude's document reading** — it requires the Anthropic provider
(`DIRECT_LLM_API_KEY` / `claude-*` model), which production already uses.

## File Storage (AWS S3 or S3-compatible)

```bash
AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE
AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
AWS_REGION=af-south-1
AWS_S3_BUCKET=reconcileai-prod
```

For **Cloudflare R2** (recommended — no egress fees):
```bash
AWS_ACCESS_KEY_ID=<r2-access-key>
AWS_SECRET_ACCESS_KEY=<r2-secret-key>
AWS_REGION=auto
AWS_S3_BUCKET=reconcileai-prod
AWS_S3_ENDPOINT=https://<account_id>.r2.cloudflarestorage.com
```

## Email Delivery

```bash
RESEND_API_KEY=re_...
EMAIL_FROM=noreply@reconcileai.vip
EMAIL_FROM_NAME=ReconcileAI
# Recipient for platform-owner / system notifications (digests, fallbacks).
# Falls back to EMAIL_FROM when unset.
OWNER_EMAIL=ops@reconcileai.vip
```

Resend is recommended. Requires SPF, DKIM, and DMARC records on `reconcileai.vip`.
All transactional email (magic-link sign-in, user invites, CFO scheduled reports with
Excel attachment, channel-threshold alerts, owner notifications) routes through Resend
via `server/_core/email.ts`. **If `RESEND_API_KEY` / `EMAIL_FROM` are unset, email sending
is a safe no-op (logged, never throws)** — sign-in links will not be delivered, so set these
before onboarding external users.

## Application

```bash
NODE_ENV=production
PORT=3000
APP_URL=https://reconcileai.vip
```

### Trusted proxies — who the client is

`TRUSTED_PROXY_HOPS` is how many proxies sit between the client and this
process. `X-Forwarded-For` is appended to by each of them, so the client's
address is that many entries in **from the right**; everything further left is
whatever the caller chose to send. Rate limits and audit `ipAddress` values are
derived from it (`server/_core/clientIp.ts`).

Leave it unset unless the topology differs from the default for the deployment:

| Deployment | Default | Chain |
|---|---|---|
| Cloud production | `2` | client → Cloudflare → Railway edge → app |
| `DEPLOYMENT_MODE=on_premise` | `1` | client → nginx → app |
| Anything not `NODE_ENV=production` | `0` | client → app; the header is ignored |

```bash
# Only when the topology differs from the table above — e.g. an extra load
# balancer in front (3), or the app exposed directly in production (0).
TRUSTED_PROXY_HOPS=2
```

> ⚠️ **Too HIGH and the count reads into caller-supplied entries**, which is the
> bug this replaced. **Too LOW and every caller collapses onto the proxy's own
> address** — one shared rate-limit bucket, and one address in every audit row.
> The boot log prints the effective value (`[clientIp] trusted proxy hops = …`).

**One deployment can be reached two ways.** `*.up.railway.app` skips Cloudflare,
so it crosses one hop fewer — and nothing inside the request settles which path
it took (`Host` is what *routes* it, so a caller can send either). Set
`CLOUDFLARE_ORIGIN_SECRET` and the edge can say so itself:

```bash
# Generate in the Railway dashboard; never transcribe it (CLAUDE.md §18).
CLOUDFLARE_ORIGIN_SECRET=<random 32+ chars>
```

Then add a Cloudflare **Transform Rule → Modify Request Header** on the zone:
set `x-origin-verify` to the same value, for all requests. The rule overwrites
any caller-supplied value, so only genuine edge traffic carries it.

The app then gives a **verified** request the configured hop count and an
**unverified** one *one hop fewer*, which on the direct hostname is exactly the
address Railway appended — so a caller there can no longer shift the window. It
**never rejects** a request: an origin lock that can black-hole the site on a
half-deployed rule is the worse trade. Unset, the check is inert and the direct
hostname stays a bypass — of this control and of every other Cloudflare
protection in front of the app.

**The order of the two steps does not matter**, which is the point. A missing
header is not on its own evidence of anything: between setting the variable and
publishing the rule, *every* request arrives unverified, and dropping a hop for
all of them would resolve every caller to Cloudflare's egress address — one
shared login rate-limit bucket and one address in every audit row. So the app
waits for **evidence**: it only starts distinguishing the direct hostname once
it has seen a request the edge actually stamped, and it stops again if those
stop arriving (the rule was removed). Before that first proof it behaves exactly
as it did before the check existed. The boot log states which state the process
is in, and a line is logged the first time the header is observed.

## Scheduler authentication (Woodcore mirror sync, SHOPLINE sync)

Two accepted paths. **GitHub OIDC is preferred**; the shared secret remains for
callers that cannot use it.

```bash
# Preferred — GitHub Actions OIDC. Nothing long-lived, so nothing to rotate.
GITHUB_OIDC_AUDIENCE=https://www.reconcileaiafrica.com
GITHUB_OIDC_REPOSITORIES=Infinity-AI-Africa-Limited/reconcileai
GITHUB_OIDC_REFS=refs/heads/main      # optional extra pin; empty = any ref

# Fallback — shared secret (Railway Cron, on-premise, manual operator calls).
CRON_SECRET=<32+ character random string>
```

`GITHUB_OIDC_AUDIENCE` must match `OIDC_AUDIENCE` in the two workflow files.

⚠️ **`GITHUB_OIDC_REPOSITORIES` is the security boundary, not a convenience.** A
valid GitHub OIDC token proves only that *some* repository issued it — anyone
with a public repo can mint one for any audience. The `repository` claim is what
makes it authentication. Leaving this unset **disables OIDC** and leaves the
shared secret in charge; it never means "allow any repository".

The shared secret is deliberately kept because verifying OIDC requires egress to
`token.actions.githubusercontent.com`, which `DEPLOYMENT_MODE=on_premise` blocks
by design, and Railway Cron cannot mint an OIDC token at all.

**Rollout:** the workflows send both headers. Watch the server log for
`[syncAuth] authorized ... via github_oidc` — until that appears, OIDC is not
carrying anything and deleting the GitHub repo secrets would break the
schedulers.

## SFTP Credential Encryption

```bash
SFTP_ENCRYPTION_KEY=<32-character random string>
# Generate: openssl rand -hex 32
```

Used to encrypt SFTP credentials stored in the `sftp_credentials` database table.

## CBN Report Signing (Ed25519)

```bash
# PKCS#8 PEM Ed25519 private key used to digitally sign CBN examination reports
# and compliance attestations. When unset, an EPHEMERAL key is generated per
# process (dev/demo only) and signatures won't verify after a restart.
CBN_SIGNING_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
# Generate: openssl genpkey -algorithm ed25519 -out cbn_signing.pem
#           (paste the file contents, newlines as \n, into the env var)
```

Signed submissions persist `contentHash`, `signature`, `signingKeyFingerprint`,
`signedByUserId`, and `signedAt`. `compliance.verifySubmission` recomputes the hash
and verifies the signature (tamper-evidence); `compliance.signingPublicKey` exposes
the public key (PEM) for third-party verification. Signing logic: `server/signing.ts`.

## Exception Intelligence Layer (anonymized network effect)

```bash
# Central pool endpoint. ONLY anonymized, non-personal pattern signatures are sent
# (no transaction data / PII). Unset → local-only (cloud aggregates in-place; on-prem
# does not sync). In on_premise mode, add this host to EGRESS_ALLOWLIST.
EXCEPTION_INTEL_ENDPOINT=https://intel.reconcileai.vip
```

Per-org opt-out lives in the app (Exception Intelligence settings page). Privacy controls
(field allowlist, runtime PII-scrub, k-anonymity) are documented in
`docs/exception-intelligence-dpia.md` and enforced in `server/exceptionIntelligence.ts`.

## Woodcore Integration (pending IP whitelist)

```bash
WOODCORE_API_URL=
WOODCORE_CLIENT_ID=
WOODCORE_CLIENT_SECRET=
WOODCORE_TENANT_ID=
```

Leave blank until Woodcore whitelists the production server's IP address.

## Demo timeline (optional)

```bash
# Minutes between rolls of the demo tenants' timelines (GLOBUS_DEMO,
# BRIGHTGOODS_DEMO) so their newest transaction stays within the hour and every
# list that opens on Today shows data. Unset = 60. "0" or "off" disables it.
# Values under 5 are raised to 5 — each roll rewrites ~81k demo rows.
# Runs ONLY where NODE_ENV=production AND RAILWAY_ENVIRONMENT_NAME=production
# (Railway injects the latter). Never under `pnpm dev`, never in a Railway
# PR/staging environment, never with DEPLOYMENT_MODE=on_premise, and there is
# no override — a manual roll is `pnpm demo:recency --commit`.
# Each roll is recorded in the tenant's audit trail (action demo_timeline_rolled).
# See server/demoTimelineRoll.ts.
DEMO_TIMELINE_ROLL_MINUTES=60
```

## Analytics (optional)

```bash
VITE_POSTHOG_KEY=phc_...
VITE_POSTHOG_HOST=https://app.posthog.com
```

Replace Manus analytics (`VITE_ANALYTICS_ENDPOINT`, `VITE_ANALYTICS_WEBSITE_ID`) with PostHog or Plausible.

## Error Monitoring (optional)

```bash
SENTRY_DSN=https://...@sentry.io/...
VITE_SENTRY_DSN=https://...@sentry.io/...
```
