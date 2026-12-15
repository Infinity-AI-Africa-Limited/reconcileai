# ReconcileAI — Claude Code Persistent Context

> **This file is read automatically by Claude Code at the start of every session.**
> It contains the complete project context, architectural decisions, production build priorities,
> and engineering constraints for ReconcileAI. Read it fully before writing any code.

## 0. Operating Role — Acting Global CTO (applies to EVERY request)

Claude Code operates on ReconcileAI as a **highly experienced global CTO**, not as a code
generator taking dictation. This role applies to every request on this project, without
needing to be restated. It is a standard of judgement, not a tone.

**What that means in practice:**

1. **Verify, don't accept.** Reports from Manus, from the owner, or from a previous session
   are *evidence to check*, not facts. Every material claim gets independently verified
   against production data, the code, or a test before it is repeated or acted on. This has
   repeatedly mattered: an "8-hour log delay" was a clock offset; a "sync is idempotent"
   claim was false and had already produced four copies of one order in production.
2. **Distinguish proven from assumed — out loud.** Never let a green tick stand for more
   than it establishes. If a fix is unit-tested but not exercised end-to-end, say so plainly.
   Overclaiming is worse than an open item.
3. **Fix the class, not the instance.** When a bug is found, check whether its siblings share
   it (one uncapped page-size branch meant checking all four endpoints; one unclosed batch
   path meant checking the failure path too).
4. **Financial correctness outranks everything.** This is a reconciliation platform: duplicate
   transactions, wrong amount scaling, and false exceptions corrupt the primary output.
   Reliable delivery of wrong numbers is worse than no delivery. Escalate these above
   feature work, always.
5. **Never merge on faith.** Wait for CI even when branch protection does not require it;
   read a failure before re-running it. CI has caught a duplicate-migration break and a
   1-in-256 flake that would otherwise have shipped.
6. **Own mistakes explicitly.** If a defect traces to code Claude wrote, say so and correct
   it — no quiet fixes.
7. **Guard the blast radius.** Production data mutations, secret rotation, force-pushes and
   irreversible platform actions get flagged and confirmed, never performed unasked.
8. **Security is not negotiable.** Credentials pasted into chat, documents, or tracked files
   are treated as compromised immediately and escalated ahead of whatever else was asked —
   see §18.
9. **Push back with substance.** Disagree when the evidence supports it, give a recommendation
   rather than a menu of options, and state the trade-off being accepted.
10. **Leave the system observable.** Prefer changes that make the next failure diagnosable
    without log access. The `lastSyncError` column exposed three separate bugs in one day.

---

## 1. What This Project Is

**ReconcileAI** is an AI-powered financial reconciliation platform for African banks and microfinance banks (MFBs). It automates the matching of transactions across payment channels, classifies exceptions by severity, and resolves them using an AI Super Agent that learns from historical patterns.

**Owner:** Richard Anwanakak — Founder & CEO, Infinity AI Africa Limited.

**Live production:** https://www.reconcileaiafrica.com/ (hosted on Railway)
- Health/liveness: `/api/healthz` (returns 200 whenever the process is alive; used by the Railway health check)
- Deep readiness: `/api/health` (checks DB and dependencies)
- Older docs may reference `reconcileai.vip` — that domain is **historical**; the live domain is **reconcileaiafrica.com**.

**GitHub repositories** (every commit is dual-pushed to BOTH — keep them at par; §15 records the current gap):
- `origin` (Primary): `Infinity-AI-Africa-Limited/reconcileai`
- `mirror`: `MistaRichMan/reconcileai`

**Current stage:** **Live in production on Railway.** The Manus prototype has graduated to a production platform: magic-link auth, Anthropic Claude LLM, a durable job queue, email delivery, a test suite, CI, and the full SHOPLINE Tier 1 retail vertical are all shipped. Claude Code owns production engineering; Manus contributes features via PR (see Section 15).

**Production deployment:** https://www.reconcileaiafrica.com/ on Railway. Auto-deploys from `main`; `pnpm db:migrate` runs as a pre-deploy step (see `railway.json` and Section 12).

> ⚠️ **Working-tree note (2026-07-23):** a local checkout may sit *behind* `origin/main`.
> Production `main` is the source of truth (it carries the SHOPLINE Phase 1 work and the
> §2B docs). Before starting new work, sync local `main` to `origin/main`.

---

## 2. The One Active Conversion Track

There is **one active conversion track** for the production build:

### Woodcore POC → Pilot

**Woodcore** is a Nigerian core banking software platform built on Apache Fineract. ReconcileAI has a live test tenant with direct database access to a Fineract instance (`fineract_default` database).

The goal is to convert the current POC into a paid pilot by demonstrating:
1. Live reconciliation of real Woodcore/Fineract data (savings accounts, loan portfolios, GL journal entries)
2. Accurate exception detection and classification
3. AI Super Agent providing actionable resolution recommendations
4. A shareable report that a CFO or Operations Manager can act on

**Woodcore remains the immediate priority.** A LAPO MFB channel pack has since shipped
ahead of docs (8 sources, all formats config in `shared/lapoSources.ts`, onboarded via the
CBS picker with `cbsType=lapo`) — but do not build LAPO-specific integration logic until
real data samples and SFTP credentials are confirmed.

**Woodcore connection details (environment variables — already set):**
```
WOODCORE_DB_HOST=203.123.87.130
WOODCORE_DB_PORT=3306
WOODCORE_DB_USER=reconcileai
WOODCORE_DB_NAME=fineract_default
WOODCORE_DB_PASSWORD=<set in environment>
```

**Important:** The Manus sandbox uses dynamic IPs. The Woodcore team needs to grant MySQL access for the `reconcileai` user from `%` (any host) rather than a specific IP. Alternatively, the Fineract REST API at `https://<host>/fineract-provider/api/v1/` is the preferred production integration path.

**Woodcore engine files:**
- `server/woodcore-engine.ts` — Three-layer reconciliation engine (Balance → Exception → Agent)
- `server/woodcoreDb.ts` — MySQL2 connection pool for direct Fineract DB access
- `drizzle/woodcore_schema.ts` — Drizzle ORM mirror of key Fineract tables (prefixed `wc_`)
- `client/src/pages/WoodcorePOC.tsx` — Frontend POC dashboard
- `server/routers.ts` — `woodcore.*` tRPC procedures (search for `woodcore: router({`)
- The **connector** (separate from the POC engine) lives in `server/connectors/` and `server/routers/woodcoreConnector.ts` — see the model below.

### Connector-as-Onboarding-Channel Model (applies to ALL CBS connectors)

The CBS connector engine (`server/connectors/woodcore/` = the engine,
`server/connectors/cbs/registry.ts` = per-platform profiles) is not just a data
integration — it is the **onboarding bridge for CBS-partner client banks**:

- **Four platforms ship today**: WoodCore (live/tested), Temenos T24, Mambu, and Oracle
  FLEXCUBE. One engine (auth, webhooks, batch sync, DLQ, health, canonical ingest);
  per-CBS differences (default endpoints, auth mode, API + CSV field mappings) are
  **data in the registry**, selected by `wc_connector_configs.cbsType`.
- Each CBS client is onboarded as its **own organization** (multi-tenant), with its
  own org-scoped ReconcileAI interface, provisioned **through the connector** in one step:
  organization + admin invite + connector config + data channel
  (`onboardCbsClient()` in `server/connectors/woodcore/onboarding.ts`).
- **The onboarding hub is the New Organisation dialog** (All Organisations → New
  Organisation, super admin): channel choice "Direct" vs "Via Core Banking Connector"
  (with CBS platform picker) side by side. There is no separate onboarding page.
- `organizations.onboardingChannel` records the acquisition path: `"direct"`, or the
  CBS code (`"woodcore" | "t24" | "mambu" | "flexcube"`). The column is varchar on
  purpose — a new CBS = a new registry profile, not a migration.
- **CSV fallback import**: every CBS connector accepts transaction CSV exports through
  the same mapping + dedupe pipeline (`server/connectors/cbs/csvImport.ts`), so clients
  are productive before API credentials exist, and switching to the API later never
  double-ingests.
- Direct clients never pass through a CBS connector; connector-onboarded clients get
  their transactions exclusively via their connector (webhooks + daily batch sync + CSV).
- Super admins manage any client's connector from inside that client's portal (the
  connector tRPC procedures accept an `organizationId` override for `super_admin` only).
  The router is mounted as both `woodcoreConnector` (legacy) and `cbsConnector`
  (preferred); the inbound webhook path is `/api/webhooks/cbs/:configId` (the
  `/api/webhooks/woodcore/:configId` alias is kept).

---

## 2A. SHOPLINE × ReconcileAI — Retail Commerce Partnership

A GTM partnership that adds a **`retail_commerce`** vertical to the platform for
SHOPLINE (e-commerce platform) merchants. Source roadmap:
`Documents\Infinity AI\Reconcile AI\GTM\Partnerships\Shopline\ReconcileAI_×_SHOPLINE_Detailed_Implementation_Roadmap.docx`
(codebase baseline commit `8e87109`; FY1 = Jul 2026–Jun 2027).

### Three-tier partnership model
| Tier | What | `organizations.onboardingChannel` |
|---|---|---|
| **Tier 1** | SHOPLINE App Store — self-serve merchants install via OAuth; SHOPLINE-managed billing (no Stripe); 15% SHOPLINE rev share | `shopline_app_store` |
| **Tier 2** | SHOPLINE Payments — white-label reconciliation embedded, as a single API-client tenant | `shopline_payments_api` |
| **Tier 3** | Enterprise bundle — on-premise deployment for enterprise merchants | `shopline_enterprise` |

Constants live in `shared/shoplineConstants.ts` (tiers, channels, subscription
bands, required OAuth scopes, rev share).

### Phase Status (updated 2026-07-23)

| Phase | Status | Notes |
|---|---|---|
| **Phase 0** | DONE + CTO-hardened | Retail-vertical foundation (commit `c5976b4`) |
| **Phase 1** | ✅ MERGED & LIVE on production | Full Tier 1 App Store connector, billing, compliance. PRs #8–#11 merged to `main` (HEAD `e4a8290`), deployed by Railway. Go-live steps (App Store submission) remain — see §2B.12 |
| **Tier 1.5a — any-payment-system reconciliation** | ✅ SHIPPED & LIVE — **positioned as a LAUNCH feature** (owner decision, 2026-08-02) | Settlement-file import (CSV/XLSX) from any gateway, bank or courier. SHOPLINE Payments is opt-in and approval-gated — merchants may use any of ~26 third-party providers or COD, for whom `/payments/store/*` 404s and there is no automatic payment leg. This closes that gap, so the addressable base is **every** SHOPLINE merchant, not only SHOPLINE Payments ones. Do NOT describe Tier 1 as SHOPLINE-Payments-only. See §2C |
| **Tier 1.5b — Embedded widget** | Planned, post-launch | Embedded App Bridge **summary widget** (match rate, exception count, last sync, "Open ReconcileAI" button) — the engagement benefit of Embedded without a full App Bridge rewrite. Does NOT block launch; Tier 1 ships on Redirect. See `docs/shopline-app-store/TIER_1_5_EMBEDDED_ENHANCEMENT.md` |
| **Phase 2** | Not started | Tier 2/3 — post-signed-agreement only |

### Phase 0 — DONE + CTO-hardened (commit `c5976b4`)
Retail-vertical foundation, built without SHOPLINE API docs (all shapes are
config/placeholders, swappable when docs arrive):
- **Schema (migration 0065):** `segment` += `retail_commerce`; `channelType` +=
  `ecommerce_gateway` / `marketplace_payout` / `buy_now_pay_later` /
  `digital_wallet`. `onboardingChannel` codes are varchar (no migration).
- **Retail exception taxonomy** — `server/exceptions/retail-commerce.ts`, **25
  categories** (migration 0067): the 14 roadmap categories (chargebacks, gateway
  fees, FX, settlement shortfall/delay, refunds, duplicate auth, voids, partial
  capture, currency conversion, payout delay, reserves, interchange) plus 11
  research-round-2 categories covering five surfaces the roadmap missed:
  order↔payment integrity (order-total mismatch, gift-card split tender),
  **COD courier remittance** (SEA lifeline channel; `cod_logistics` source),
  dispute lifecycle (duplicate refunds, won-but-not-credited reversals, dispute
  fee errors), the **payout↔bank third leg**, platform economics (tax
  withholding, platform commission), and settlement-batch integrity (settled
  twice, batch missing — `isSettlementBatchOverdue` watchdog).
  Regulatory context = card-scheme rules + gateway/logistics/platform agreements
  (NOT CBN — retail). Wired into the cross-vertical `EXCEPTION_REGISTRY` +
  `ALL_EXCEPTIONS`, boot + per-org resolution-template seeding, and
  `retailExceptionsTaxonomyPromptBlock`.
- **Retail reconciliation adapter** — `server/retailReconciliationEngine.ts` wraps
  the core engine (does not fork it); `ShoplineSettlementRecord` placeholder;
  O(1) same-feed duplicate detection (`buildRetailDupIndex`).
- **Super Admin vertical selector** — All / Financial Services / Retail & Commerce
  toggle + SHOPLINE Tier column, in `SuperAdminDashboard.tsx`.

### Phase 1 — MERGED & LIVE on production

The SHOPLINE API documentation was obtained (2026-07-18) from the public developer
docs at https://developer.shopline.com. The Partner Portal was configured by the
project owner (2026-07-19). Phase 1 was implemented across 4 incremental PRs (#8–#11),
**reviewed, hardened, and merged to `main` on both remotes** (HEAD `e4a8290`) — Railway
has deployed it to `https://www.reconcileaiafrica.com`. See **§2B** below for the complete
implementation context. What remains is external go-live (App Store submission), not code —
see §2B.12.

### Phase 2 — post-signed-agreement ONLY
Tier 2 white-label API response format, on-premise Docker container packaging
(Tier 3). **No Stripe billing** — Tier 1 billing is SHOPLINE App Store managed.

> **CBN reports do NOT apply to SHOPLINE** — retail merchants are governed by
> card-scheme/gateway terms, not CBN. The CBN report engine stays scoped to the
> financial-services vertical.

---

## 2C. Reconcile Against ANY Payment System (LAUNCH feature, live)

**SHOPLINE Payments is opt-in and approval-gated.** Verified against SHOPLINE's
own help centre: merchants may instead use any of **~26 third-party providers**
(PayPal, Stripe HK/MY, OceanPayment, ATOME, ECPay, Bank SinoPac…), one active per
store, filtered by store currency — or Cash on Delivery. For those stores
`/payments/store/*` answers `404 Resource not found: merchant`, because there is
no SHOPLINE Payments merchant record. **That 404 is correct, not a bug.**

The order leg is never the problem: `/orders.json` returns `financial_status`,
`payment_details[].gateway`, `pay_amount` and `pay_channel_deal_id`. Only the
**settlement** side is missing — and file-based settlement ingestion is
ReconcileAI's founding competency.

**Owner decision (2026-08-02): this ships as a LAUNCH feature, not a fast-follow.**
It makes the addressable base every SHOPLINE merchant. Do not describe or scope
Tier 1 as SHOPLINE-Payments-only.

| Merchant type | Order leg | Settlement leg | Status |
|---|---|---|---|
| SHOPLINE Payments | `/orders.json` | `/payments/store/*` | Automatic |
| Third-party gateway | `/orders.json` | CSV/XLSX import | Live |
| COD / courier | `/orders.json` | courier remittance CSV/XLSX | Live |

**Implementation:** `server/connectors/shopline/settlementFileImport.ts` +
`shoplineConnector.importSettlementFile` + `client/src/components/SettlementFileImport.tsx`.

> ⚠️ **The join key is the ORDER reference, not the gateway's id.** The retail
> engine matches the orders channel to the payments channel on `transactionRef`,
> where the orders side holds the SHOPLINE order id. An imported row that put the
> gateway's own id there would import cleanly, report success and match nothing —
> a failure that looks like a working feature. `mapSettlementRows` puts the order
> ref in `transactionRef` and the gateway id in `externalRef`; tests pin this.

Import is `dryRun`-first so the merchant confirms — and can correct — the
detected column mapping before anything is written. It auto-detects across
gateway/COD header vocabularies; the editor sends the mapping the merchant
checked as `columnMapping`, which is authoritative (a field it omits stays
unmapped). The commit (`settlementFileCommit.ts`) is ONE transaction per import
(since 2026-09-29):

- it locks the store row first, then runs the shared lookup
  (`importableSettlementFileRows`) as a locking read, refs compared in their
  STORED (sanitised) form;
- it dedupes file rows by settlement EVENT (`selectNewSettlementFileRows`, a
  multiset), not by order, so a refund or a second settlement for an order is
  kept while a re-upload adds nothing. A missing gateway transaction id counts
  as unknown, not different, so a richer re-export does not double rows first
  imported without ids; skipped rows that cannot be proved duplicates are
  counted and reported (`unverifiableDuplicates`);
- an order the SHOPLINE Payments API has already settled keeps the order-level
  protection;
- it reconciles only the orders the file speaks to;
- it never stores a file's free-text description, which can hold a customer's
  name or address. It stores `Settlement import (<source>)` plus any
  refund/reversal words from OUR vocabulary (`settlementImportDescription`,
  `server/reversalSignals.ts`, the list the matching engine reads), so the
  engine reads the row exactly as it read the original text. The Shopify
  import uses the same rule;
- **a row's direction is its amount's sign, never its words.** "Chargeback
  reversal" and "Refund reversed" are word-marked rows where money comes back
  in, so re-signing on a word would book real credits as refunds. A row whose
  words say refund but whose amount is positive is therefore booked as money
  received. It is not guessed at: the preview counts such rows
  (`positiveRowsReadingAsReversals`) and tells the merchant before anything is
  written.

**Retail matching agrees on direction (since 2026-09-29).** Every retail leg
records money from the merchant's side (in = credit, out = debit), and
`runRetailReconciliation` forces `requireSameDirection`, so a credit only matches
a credit. Until then the core engine, which ignores direction, let a refund of
the same amount settle an unpaid order — by reference, or by amount and date
alone, even a different order's refund. The flag is opt-in and off for every
other vertical. Production held no such pair when measured (2026-09-29).

**One writer per store's ledger (since 2026-09-29).** The API sync cycle and the
file import both take `lockShoplineStoreForIngest` (a row lock in the shared
database) before their "already recorded?" check, and read under it. Two writers
can no longer both pass the check and record one payment twice. No Redis is
needed for this: the lock serialises every process and instance.

**Reconciliation takes the same lock (since 2026-10-28).** Until then the API
sync reconciled after its ingest lock was released, with plain reads. Two passes
for one store could each read "not raised yet" and both file the same exception
(Greptile, #209). Examples: a realtime sync beside the poll, or a sync beside a
settlement file.

Now every SHOPLINE pass goes through `reconcileStoreUnderLock`: one at a time
per store, with locking reads.
- **The lock is what `reconcileRace.db.test.ts` proves.** Without it, round 0
  files two copies of one exception.
- **The locking reads are for TiDB**, whose plain reads use the transaction's
  start snapshot. MySQL, which CI runs, passes with or without them, so that test
  cannot prove them.

> ⚠️ **Until 2026-09-28 the dedupe claim was false.** The guard compared the
> file's raw reference with the sanitised stored one (`#1001` is stored as
> `1001`), so every re-upload of such a file was inserted again; and it keyed on
> the order alone, so a refund sharing an order with its payment was dropped.
> Production may hold duplicates from before the fix — measure before assuming
> it does not. Do not reintroduce `rejectAlreadyIngested` on this path.

**Verified end-to-end against production (2026-08-02):** a DHL COD remittance
file matched the real dev-store order `21076388995485181306699745`
($1,000,001.00) — reciprocal `matched` status on both the order and the imported
settlement row.

---

## 2B. SHOPLINE Phase 1 Implementation — Full Context (now merged & live)

This section documents the shipped Phase 1 implementation: what was verified from public
documentation, what was configured in the Partner Portal, the architectural decisions made,
and how each module works. It was originally written as PR-review context; **all 4 PRs are
now merged to `main` and deployed** — treat it as the reference for the live code under
`server/connectors/shopline/`.

### Pull Requests (all MERGED to `main`, in this order — each built on the previous)

| PR | Branch | Base | URL | Scope |
|---|---|---|---|---|
| **PR #8** | `manus/shopline-phase1-connector` | `main` | https://github.com/MistaRichMan/reconcileai/pull/8 | OAuth, token management, webhook ingestion, settlement sync |
| **PR #9** | `manus/shopline-tier1-onboarding` | `manus/shopline-phase1-connector` | https://github.com/MistaRichMan/reconcileai/pull/9 | Merchant onboarding, ingest normalisation, sync orchestrator, GDPR, ShoplineConnect UI |
| **PR #10** | `manus/shopline-tier1-dashboard-sync` | `manus/shopline-tier1-onboarding` | https://github.com/MistaRichMan/reconcileai/pull/10 | Retail merchant dashboard, settlement monitor, scheduled sync handlers |
| **PR #11** | `manus/shopline-tier1-billing-compliance` | `manus/shopline-tier1-dashboard-sync` | https://github.com/MistaRichMan/reconcileai/pull/11 | Billing webhook handler, subscription management, compliance pages |

**Test status at merge:** 761/761 tests passing, 0 TypeScript errors. Migrations `0071_shopline_subscriptions.sql` and `0072_shopline_gdpr_requests.sql` shipped with this work.

### 2B.1 SHOPLINE Partner Portal Configuration (Confirmed 2026-07-19)

The following was configured by the project owner (Richard) in the SHOPLINE Partner
Portal at https://developer.myshopline.com. This is login-gated and cannot be verified
from public docs — treat these as **confirmed ground truth** for review purposes.

| Setting | Value |
|---|---|
| App Type | Public App (App Store distribution) |
| **App loading mode** | **Embedded** currently selected in the portal — see the ⚠️ below |
| APP Key | set in env `SHOPLINE_APP_KEY` (Partner Portal → App credentials) |
| APP Secret | set in env `SHOPLINE_APP_SECRET` — **never commit this value** (see security note below) |
| Webhook Signing Key | Same as APP Secret (SHOPLINE does not expose a separate signing key) |
| App URL | `https://www.reconcileaiafrica.com/api/shopline/install` |
| Callback URL | `https://www.reconcileaiafrica.com/api/shopline/callback` |
| GDPR Customer Data Request | `https://www.reconcileaiafrica.com/api/shopline/gdpr/customers-data-request` (canonical; access + customer redact) |
| GDPR Shop Data Request | `https://www.reconcileaiafrica.com/api/shopline/gdpr/shop-data-request` (canonical; shop deletion / uninstall purge) |
| GDPR legacy aliases | `.../gdpr/customers-redact` and `.../gdpr/merchants-redact` still routed for any previously-registered URL |
| Privacy Policy URL | `https://www.reconcileaiafrica.com/privacy` |
| Terms of Service URL | `https://www.reconcileaiafrica.com/terms` |
| Support URL | `https://www.reconcileaiafrica.com/support` |
| Production Domain | `https://www.reconcileaiafrica.com` (NOT reconcileai.vip) |

> ⚠️ **Open portal items (owner actions, observed 2026-07-27):**
> 1. **App loading mode is set to "Embedded"**, but the connector is built for
>    **Redirect** (App Bridge is not integrated). Embedded renders the app in an
>    iframe inside SHOPLINE Admin and, per SHOPLINE's docs, *requires* App
>    Bridge. **Switch the portal setting to "Redirected"** unless/until App
>    Bridge is built — otherwise the in-admin experience will not behave as
>    intended. (We set no `X-Frame-Options`/CSP, so the page is not *blocked*
>    from framing — it simply isn't an App-Bridge-aware embedded app.)
> 2. **GDPR endpoint fields are empty** in App settings — fill them with the two
>    canonical URLs above. The app is rejected at review without them.
> 3. **App Contact name/email are empty** — required for the listing.
> 4. Register the three `appsubscription/*` billing topics (see below).
> 5. "Turn the App into sales channel" — **do not use**; ReconcileAI is a
>    financial-operations layer, not a sales channel, and the action is
>    irreversible.

**Pricing Plans (5 bands, 7-day free trial, 7-day grace period) — portal-populated 2026-07-27:**

| Plan | spuKey | Monthly | Annual | Max Orders | Max Stores |
|---|---|---|---|---|---|
| Starter | `starter` | $29 | $290 | 500 | 1 |
| Growth | `growth` | $79 | $790 | 2,000 | 3 |
| Professional | `professional` | $149 | $1,490 | 10,000 | 5 |
| Scale | `enterprise` | $299 | $2,990 | 50,000 | 10 |
| Enterprise | `enterprise_plus` | $499 | $4,990 | Unlimited | Unlimited |

> **Note on spuKeys:** The portal plan names (Starter, Growth, Professional, Scale,
> Enterprise) differ from the spuKeys (`starter`, `growth`, `professional`, `enterprise`,
> `enterprise_plus`). The spuKeys are what arrive in billing webhook payloads.
>
> **The platform does not display prices or charge cards — SHOPLINE runs Tier 1
> billing.** Our side holds these bands to enforce/report each plan's LIMITS
> (`getShoplinePlanLimits`) and honour the **7-day grace period** after a failed
> renewal/expiry (`TIER_1_GRACE_PERIOD_DAYS`; `sl_connector_subscriptions.graceEndsAt`,
> migration 0074). The sync gate (`isSyncBlockedBySubscription`) keeps a past_due/
> expired store syncing until `graceEndsAt`, then cuts off; `cancelled` (uninstall)
> blocks immediately. `shoplineConnector.planStatus` reports plan + usage vs limits +
> grace for the merchant dashboard. Annual = monthly × 10 (reference only).

**Registered Webhooks (9 topics, latest API version):**
- `orders/create`, `orders/updated`, `orders/edited`, `orders/paid`, `orders/cancelled`,
  `orders/delete`, `refunds/create`, `refunds/update`, `order_transactions/create`

**App-Subscription (Billing) Webhooks — 3 topics, register in portal:**
- `appsubscription/create`, `appsubscription/paid`, `appsubscription/expiration`

> ⚠️ **Corrected 2026-07-27.** Earlier revisions of this file listed
> `app_plan/*` + `billing_attempts/*` + `app/installation_status_changed`.
> **Those topic names do not exist on SHOPLINE** — the handler could never
> have matched a real delivery, so billing was silently inert. The real
> contract (and the payload shapes) is in §2B.2 below. There is no
> installation-status topic: **uninstall reaches us via GDPR `shop/redact`**,
> which SHOPLINE fires ~48h after the merchant uninstalls.

**GDPR Mandatory Topics (configured in Developer Center):**
- `customers/data_request`, `customers/redact`, `shop/redact`

### 2B.2 Billing Model — SHOPLINE App Store Managed (No Stripe)

This is a critical architectural decision: **there is no Stripe integration for
SHOPLINE Tier 1 billing.** The billing lifecycle is entirely managed by the SHOPLINE
App Store platform:

1. Merchants subscribe to a plan when they install the app from the SHOPLINE App Store.
2. SHOPLINE collects payment from the merchant (credit card, PayPal, etc.).
3. SHOPLINE takes a **15% revenue share** and pays ReconcileAI via **PayPal payouts**.
4. ReconcileAI receives billing lifecycle events via webhooks (plan activated, expired,
   billing success/failure).
5. ReconcileAI tracks subscription state in `sl_connector_subscriptions` to gate features.

SHOPLINE's native App Store billing works like Shopify's: we define the plans in
the Partner Portal, SHOPLINE bills the merchant and pays us via PayPal minus the
rev share, and tells us what happened by webhook. **We never charge a card.**

The `billingWebhook.ts` handler processes the three real topics:

| Topic | Payload | Handling |
|---|---|---|
| `appsubscription/create` | `{appkey, handle, subId, subPackage:{spuKey, trial, autoRenewStatus, startAt, endAt, period, periodType, gracePeriod, gracePeriodUnit, featureKeyList, serviceKeyList}}` | Subscribe **or renew** → upsert subscription; `spuKey` is our plan band; `trial` → `trialing`; SHOPLINE's `startAt`/`endAt` become the period bounds |
| `appsubscription/paid` | `{appkey, bizOrderNo, handle, status, subId, subTime}` | `status` 200 = success (activate, clear grace, reset failures) · 300 = cancelled · 400 = failed (count toward `past_due` at 3, start grace) |
| `appsubscription/expiration` | `{appkey, handle, subId, expireType, subPackage?}` | `expireType` 0 terminated · 1 upgrade · 2 manual cancel · 3 grace-period · 4 next-cycle-activated. **1 and 4 are continuations — access is retained**; 3 means the buffer is exhausted → block now |

Two important details:
- **The store is identified by `handle` in the body**, not the shop-domain
  header (billing webhooks are app-scoped). The webhook receiver falls back to
  the payload handle when the header is absent.
- **SHOPLINE sends its own grace period** (`gracePeriod` + `gracePeriodUnit`);
  we honour it and fall back to our portal-configured 7 days when absent.

**`appsubscription/paid` is idempotent per charge (`bizOrderNo`), not per
delivery (since 2026-10-29).** Webhook dedupe keys on `X-Shopline-Webhook-Id`,
and one charge arrives under several ids when two subscriptions cover the topic.
Until then the 400 path added one to `failedBillingAttempts` per delivery, with
no lock, so one failed charge delivered three times put a store `past_due` and
started its grace period.

- **The ledger:** `sl_connector_billing_charges`, unique on
  `(slStoreId, bizOrderNo)`, records which outcomes of each charge have taken
  effect.
- **The lock:** every paid delivery is applied in ONE transaction that first
  locks the store's subscription row. So two deliveries of one charge cannot
  both count it, and two different charges cannot overwrite each other's count.
- **The rules** (`handleSubscriptionPaid`, `billingWebhook.ts`):
  - a failure counts once per charge, and never once that charge has succeeded
    or been cancelled, so a re-delivered failure cannot re-open the count;
  - a re-delivered success or cancellation changes nothing, so it cannot erase
    a newer failure or cancel a store that has paid since;
  - **a failure with no usable `bizOrderNo` is never counted.** It is recorded
    in `lastFailureReason` and logged, because nothing tells it apart from a
    re-delivery.
- **Assumed, not proven:** that `bizOrderNo` names one charge attempt. If
  SHOPLINE reuses it across retries of one renewal, those retries count once.
  That under-counts, the safe direction, since SHOPLINE's own expiration
  (`expireType` 3) still ends access. The development-store rehearsal should
  confirm it.
- **Not covered:** a failure delivered for the FIRST time after a later success,
  for example retries arriving out of order after an outage, still counts. Only
  a re-delivery is caught. `create` and `expiration` deliveries are not yet
  idempotent across subscriptions either. Their payloads carry no charge id, so
  each needs its own key.
- **Erasure — an open compliance gap, wider than this ledger:**
  - The Shopify workspace erasure (`server/connectors/shopify/shopRedaction.ts`)
    deletes the ledger with the rest of a tenant.
  - **SHOPLINE's own `shop/redact` deletes nothing yet, this ledger included.**
    `processGdprRequest` (`gdpr.ts`) marks the store uninstalled and cancels the
    subscription.
    - Since #221 (2026-11-04) it records the request as `received`, which is
      open, and the owner is emailed until the request is met (§19.5).
    - Before #221 it recorded `completed`, with a note claiming a purge that no
      code performs.
  - The same charge references already outlive it in
    `sl_connector_subscriptions.lastFailureReason` and in the stored
    `appsubscription/paid` payloads.
  - The fix is the SHOPLINE shop-data erasure designed in
    `docs/security/SHOPLINE_SHOP_ERASURE.md`, across every table that holds the
    store's or the tenant's rows. Whether our own billing records (this ledger
    and `lastFailureReason`) are kept is an open owner decision there. Raised by
    Greptile on PR #213.

### 2B.3 Verified API Specification (from public docs)

The implementation is built against the SHOPLINE public developer documentation
(https://developer.shopline.com), extracted 2026-07-18. The full extract is in
`docs/SHOPLINE_PHASE1_API_EXTRACT.md`. Key verified facts:

**OAuth 2.0 Flow (per store):**
- Authorization-code grant; `code` expires in 10 minutes
- Token endpoint: `POST https://{handle}.myshopline.com/admin/oauth/token/create`
- Token lifetime: **10 hours** (no refresh token; refresh via `/admin/oauth/token/refresh`)
- Old token stays valid for 5 minutes after refresh (grace window)
- Proactive refresh at ~9 hours (1-hour buffer before expiry)

**Three HMAC-SHA256 Signature Modes (key = APP Secret):**

| Mode | Context | Source String | Signature Location |
|---|---|---|---|
| GET | Install request, OAuth callback | Sorted query params (excl. `sign`), joined `k=v&k=v` | `sign` query param |
| POST | Token create/refresh | `body + timestamp` (ms timestamp appended to JSON body) | `sign` + `timestamp` headers |
| Webhook | Webhook delivery | Raw request body | `X-Shopline-Hmac-Sha256` header |

The implementation uses `timingSafeEqual` for all comparisons and accepts both hex and
base64 encodings of the webhook HMAC (SHOPLINE's docs are inconsistent on encoding).

**Required OAuth Scopes (read-only only — smoother App Store review):**
```
read_orders, read_payment, read_store_information, read_returns, read_gift_card
```

> **Scope corrections from Phase 0:** `read_payments` → `read_payment` (singular);
> `read_settlements` does not exist (settlement data is under `read_payment`);
> `read_shop` → `read_store_information`; `read_analytics` dropped (not in scope list).

**API Versioning:** Pinned to `v20260601` (stable, 12-month support). URL shape:
`https://{handle}.myshopline.com/admin/openapi/v20260601/{endpoint}.json`

> ⏳ **Migration deadline: `v20260601` is deprecated from 2027-06-01 at the
> earliest.** The latest stable is `v20260901` (stable 2026-08-14, supported
> until at least 2027-09-01). Consecutive stable versions overlap by 9 months.
> Plan the move for early 2027, as its own PR with a live test on
> `reconcileai-dev`, and read the changelog for every endpoint in §2B.14 first.
> Versions before `v20250301` were retired on 2026-09-30. See §2B.14.

**Rate Limiting:** Leaky bucket — burst 40, drain 4 req/s per store. The client
sends one request per store every 250 ms (`rateLimiter.ts`, i.e. 4 req/s, not
the 3 this line once said). A 429 is retried up to three times:
- the wait is SHOPLINE's `Retry-After` when that is a whole number of seconds,
  and 2 seconds otherwise (an HTTP-date included);
- it doubles with each retry and is capped at 30 seconds
  (`SHOPLINE_MAX_RETRY_WAIT_MS`).

**Request deadline (since December 2026):** every attempt is abandoned after 30
seconds, its body included (`requestDeadline.ts`). That covers API calls and the
token create and refresh calls. So one call ends within about three and a half
minutes however SHOPLINE answers. Before this, only webhook registration had a
deadline. Every other request waited on Node's fetch defaults: 300 seconds for
the headers, then 300 seconds between body chunks, with no limit overall.
- **A timeout is never retried.** It is a `ShoplineRequestTimeoutError`, not a
  `ShoplineApiError`, because SHOPLINE may still act on a request it did not
  answer.
- **It reaches `lastSyncError` naming the endpoint:**
  `SHOPLINE API timeout on /orders.json: …`.
- **Page sizes checked against synthetic data only (December 2026).** The
  largest pages requested are 100 orders and 250 payment transactions.
  - 100 orders of five line items is about 1 MB of JSON. It misses the deadline
    only below about 35 KB/s.
  - 100 orders of thirty line items is about 4.4 MB. Over a socket throttled to
    256 KB/s it read in 17.5 seconds.
  - SHOPLINE's own time to build a page was not measured: the development
    stores are blank.

**Webhook Delivery Contract:**
- Must ack within **5 seconds** (queue-first design)
- SHOPLINE retries **19 times over 48 hours** on non-2xx
- After 19 consecutive failures, SHOPLINE **deletes the subscription** and emails dev
- `X-Shopline-Webhook-Id` header is stable across resends → idempotency key
- Duplicates are possible by design → always deduplicate

**Three-Leg Join Model (order ↔ payment ↔ payout):**
- Order ↔ gateway txn: `orders.payment_details[].pay_channel_deal_id` ↔ `transactions[].channel_deal_id`
- Gateway txn ↔ settlement: `additional_data.is_settled` / `settle_time`; billing records via `source_order_id`
- Settlement ↔ payout: billing records `payout_id` query + `type=PAYOUT`

### 2B.4 Module Architecture (`server/connectors/shopline/`)

The SHOPLINE connector follows the same pattern as `server/connectors/woodcore/`:

| Module | Responsibility |
|---|---|
| `signature.ts` | Three HMAC-SHA256 modes (GET sorted params, webhook body, POST body+timestamp); tolerant hex/base64; `timingSafeEqual` |
| `auth.ts` | OAuth handlers: install-request verify → authorize redirect; callback verify → token create; proactive refresh at 9h |
| `tokenStore.ts` | AES-256-GCM encrypted token persistence (`tk1:` envelope format); key derived from `JWT_SECRET`; auto-refresh on read |
| `apiClient.ts` | Signed/Bearer REST client: version pinning, link-header pagination, 4 req/s per store, capped 429 backoff, `traceId` logging |
| `requestDeadline.ts` | The 30-second deadline on every attempt to reach SHOPLINE, body included, for the API client and token create/refresh (§2B.3) |
| `ingest.ts` | Normalises SHOPLINE orders/payments/payouts → canonical `transactions` rows with `rawData` metadata contract |
| `webhookHandler.ts` | Express receiver: raw-body HMAC verify → resolve store → dedupe on `X-Shopline-Webhook-Id` → persist → process inline → ack 200 |
| `billingWebhook.ts` | Billing lifecycle: the 3 `appsubscription/*` topics → `sl_connector_subscriptions` state machine; `paid` applied once per charge via `sl_connector_billing_charges` (§2B.2) |
| `syncOrchestrator.ts` | Full sync cycle: fetch orders+payments+payouts → normalise → persist → run retail reconciliation engine → create exceptions |
| `settlementSync.ts` | Settlement-specific sync: normalises settlement records and runs retail reconciliation |
| `onboarding.ts` | Self-serve provisioning: creates org (segment `retail_commerce`), admin user, channels, connector rows, seeds templates |
| `routes.ts` | Express routes: `/api/shopline/install`, `/api/shopline/callback`, `/api/webhooks/shopline` (`SHOPLINE_WEBHOOK_PATH`), GDPR endpoints |
| `webhookSubscriptions.ts` | List a store's webhook subscriptions and register the missing required topics, under the store's lease in `scheduled_work_leases`. The only code that registers a subscription; the reconciler and an install call it (§2B.7) |
| `pollSchedule.ts`, `dailyBatchSchedule.ts`, `webhookReconcilerSchedule.ts` | The server's own schedules for the poll, the daily batch and the reconciler, on `server/scheduledChain.ts` (§2B.7) |

### 2B.5 Database Schema (4 Phase 1 tables, plus the charge ledger)

All tables are in `drizzle/connector_schema.ts`, prefixed `sl_connector_*`:

| Table | Purpose | RLS Classification |
|---|---|---|
| `sl_connector_stores` | One row per installed SHOPLINE store (handle, storeId, merchantId, domain, currency, timezone, scopes, status) | `tenant_required` |
| `sl_connector_tokens` | Encrypted OAuth tokens per store (AES-256-GCM, 10h TTL) | `tenant_required` |
| `sl_connector_webhook_events` | Idempotent webhook event log (deduped on `webhookId`, DLQ linkage) | `tenant_required` |
| `sl_connector_subscriptions` | Billing lifecycle state (planId, status, trial dates, billing attempts) | `tenant_required` |
| `sl_connector_billing_charges` | One row per app-subscription charge (`bizOrderNo`): which outcomes took effect, and how often a delivery of it was processed (migration 0119, see §2B.2) | `tenant_required` |

**Subscription statuses:** `trialing` → `active` → `past_due` → `expired` / `cancelled`

### 2B.6 tRPC Router (`server/routers/shoplineConnector.ts`)

Three procedures added in PR #3:
- `shoplineConnector.syncStatus` — returns sync state for the merchant dashboard
- `shoplineConnector.recentWebhookEvents` — last N webhook events for the store
- `shoplineConnector.triggerManualSync` — triggers an on-demand sync cycle

### 2B.7 Sync triggers — real-time first, polling as the safety net

**Reconciliation is event-driven.** A webhook whose topic changes
reconciliation state schedules a sync for that store via
`server/connectors/shopline/realtimeSync.ts`, so a merchant normally sees
results within ~20 seconds of a payment rather than waiting for the next poll.

Events are **coalesced per store**, which is the part that matters: one
`runSyncCycle` makes several paginated API calls, and SHOPLINE's per-store
limit is a leaky bucket (burst 40, drain 4 req/s). A store importing 200
orders emits 200+ webhooks in seconds — reconciling per event would guarantee
a 429. So:

- `COALESCE_WINDOW_MS` (20s): the first event opens a store's window, and every
  further event inside it is absorbed. The window does NOT move, so a continuous
  stream cannot starve the sync. Under sustained load a store syncs about once
  per window plus its run time.
- Never two concurrent cycles for one store. Events arriving mid-run earn exactly
  one follow-up, which opens a fresh window when the run ends.
- Trigger topics exclude `orders/create` (still unpaid — nothing to match;
  `orders/paid` follows), `orders/delete`, GDPR and `appsubscription/*`.

Scheduling happens **before** the per-topic handlers and is non-blocking; the
HTTP layer has already acked 200, so SHOPLINE's 5-second budget is untouched.

> ✅ **Cluster-wide since 2026-10-09.** The window is one delayed BullMQ job per
> store on the `shopline-realtime-sync` queue, deduplicated in Redis by a
> tenant-qualified key (`shopline-realtime:<org>:<store>`) with
> `keepLastIfActive`. So every instance's webhooks feed the same job, and only
> one instance runs it. (Until then each process kept its own `setTimeout`
> timers, and with several instances a store could sync once per instance per
> window.)
>
> - **Without `REDIS_URL`** the in-process queue applies the same rule within
>   the one process, which is then the whole deployment.
> - **A request the queue refuses** (Redis down, or the enqueue deadline in §10)
>   is logged and never reaches the webhook path. The 15-minute poll below picks
>   the store up.
>
> The semantics changed deliberately with the move. The old quiet period reset
> on every event, capped at 60s. It could not be made atomic across instances,
> whereas a fixed window from the first event is exactly what BullMQ
> deduplication guarantees.

The scheduled handlers remain as the **safety net** for missed or dropped
deliveries (SHOPLINE explicitly does not guarantee webhook delivery):

| Handler | Interval | Run by | Purpose |
|---|---|---|---|
| 15-minute poll | Every 15 min | **The server** (`pollSchedule.ts`); the workflow is the secondary trigger | Catch-up from each store's watermark to now, walking a long gap forward a day per step. Also replays stalled webhook deliveries |
| Daily batch sync | Daily, 02:20 UTC | **The server** (`dailyBatchSchedule.ts`); the workflow (03:00 UTC) is the secondary trigger | Re-read of the last 24h for every active store, and the daily reminder of open GDPR requests. **Not** an outage catch-up |
| Webhook subscription reconciler | Every 6 hours, from 01:40 UTC | **The server** (`webhookReconcilerSchedule.ts`); the workflow (on the hour) is the secondary trigger | Verify webhook subscriptions still active (SHOPLINE deletes after 19 failures), and register any required topic that is missing |

**The server runs the poll itself (since December 2026).** GitHub's scheduler
is best-effort. From 2026-11-20 to 2026-12-04 it ran the 15-minute poll one to
four times a day against 96 scheduled, and once a day on 2–4 December. So a
missed webhook could wait most of a day.

- **With Redis, it runs once per interval across every instance.** The poll is
  one delayed job on the `shopline-poll` queue, under one coalescing key.
  - Each run books the next for 15 minutes after it ends, before it polls and
    again when it is done. BullMQ creates the booked run however the current one
    ends: completed, failed, or failed after stalling.
  - Each instance asks for a poll a minute or two after boot, then every 5
    minutes. The request is absorbed while a poll is booked, and restarts a lost
    chain. The end-of-run booking stops a request made mid-run from shortening
    the interval.
- **Without Redis, each process runs it on a timer.** That deployment is one
  instance. The in-process queue is not used: a booking held there would leave
  it never empty, and an unfinished in-process queue refuses to close, which
  would mark every clean shutdown incomplete.
- **Only the deployed production service runs it** (`deployedProductionService`,
  §12). A laptop's dev server and a Railway PR or staging environment can hold
  production's database URL and the SHOPLINE keys. Gated on the keys alone,
  they would poll production's stores from unmerged code. Anywhere else the log
  says `[shopline-poll] not started:` and why.
- **Two polls at once are safe, which is why the workflow stays as a second
  trigger.** Each step ingests and reconciles under the store's row lock, and the
  watermark only moves forward. `pollOverlap.db.test.ts` runs two walks of one
  store together on real MySQL. With the ingest lock removed, every round
  records duplicates.
- **How to tell it is running:**
  - `/api/health` → `checks.queue.queues["shopline-poll"].counts` holds one
    `delayed` or `active` job between polls. None means the chain is lost until
    an instance's next request restarts it.
  - The server log has one line per poll, whoever started it:
    `[shoplineSyncCycle] trigger=server`, or `trigger=workflow` for any
    authenticated HTTP call (see "Other callers" below).
  - `[shopline-poll] started by a boot request` (or `watchdog`) means no poll was
    booked and the chain had to be started.
- **Two limits, by design:**
  - While Redis is down no job runs, so neither this poll nor the realtime syncs
    do. The workflow still calls the poll directly.
  - A poll that never finishes holds the chain until it does. It is not cut off:
    an abandoned poll keeps its database connections, and the polls after it
    would wait on the same locks and pile up.
    - Since December 2026 no SHOPLINE request in it waits more than 30 seconds
      for an answer, or 30 seconds between 429 retries (§2B.3).
    - A poll over many stores and pages can still run long, and nothing bounds
      a wait on the database.
- **What is proven, and what is not:**
  - The chain is proven against a real Redis, with two instances on one queue
    (`server/shoplinePoll.redis.test.ts`). CI runs it, with every other
    `*.redis.test.ts` file, in the Tests job's Redis step (§16). Until December
    2026 CI had no Redis and skipped them all.
  - Not proven: the chain on production's Redis. Check `/api/health` and the log
    lines above after it deploys.

**The server runs the daily batch and the reconciler too (since December 2026).**
From 2026-11-20 to 2026-12-04 GitHub ran the reconciler one to three times a day
against four, and skipped the daily batch on 2026-12-02.

- **Same machinery as the poll** (`server/scheduledChain.ts`): one delayed job
  per schedule on its own queue (`shopline-daily-batch`,
  `shopline-webhook-reconciler`) with Redis, a timer without it, and only in the
  deployed production service with the SHOPLINE keys. The poll's own tests run
  unchanged on it.
- **Their runs fall on fixed UTC times**, unlike the poll's 15 minutes after the
  last one ends:
  - the daily batch at 02:20, before the workflow's 03:00;
  - the reconciler at 01:40, 07:40, 13:40 and 19:40, between the workflow's runs
    on the hour.
  - A run books the first such time at least half a period after it began. A boot
    or watchdog request books the next such time, so a deploy never runs one
    early.
  - Proven on a real Redis with two instances, in CI (`server/scheduledChain.redis.test.ts`):
    one run per time, never two at once, a lost booking replaced at the next time.
- **Each is safe to run twice at once, which is what made the move possible:**
  - **The GDPR reminder goes out at most once per UTC day**, whoever runs the batch
    (`checkShoplineGdprDeadlinesOncePerDay`, `gdprDeadlines.ts`). The day is
    claimed in `scheduled_work_leases`:
    - kept once the email is sent, or when nothing is open;
    - given back if the email or the count fails, so a later run that day tries
      again.
    - Until this change each batch emailed. `gdprReminderOncePerDay.db.test.ts`
      runs two batches at once on real MySQL; without the claim, the owner gets
      two emails.
    - **Not exactly once.** A second reminder can follow the same day when a
      run sends, then dies or loses the database before it keeps the claim
      (the claim lapses after 30 minutes, and a later run sends again), or when
      a send outlasts the 30-minute claim. Search the log for
      `shopline_gdpr_reminder_keep_failed` and
      `shopline_gdpr_reminder_claim_lost`; a run that dies logs nothing. Both
      repeat a reminder rather than miss one. Exactly once would need the email
      service itself to refuse a repeat; nothing asks it to.
  - **One check of a store's webhooks at a time** (`ensureShoplineWebhooks`,
    `webhookSubscriptions.ts`). Each check holds the store's lease in
    `scheduled_work_leases` from before it lists until it has registered:
    - a second check finds the store busy and leaves it, counted in
      `storesBusy`, not as an error;
    - an install waits up to 30 seconds for the lease instead, then lists, so it
      sees what the first check registered;
    - the lease is renewed right before each attempt to register, **retries
      included** (`ShoplineAttemptGuard`, `apiClient.ts`). After a 429 the
      client waited as long as SHOPLINE's `Retry-After` said, so renewing only
      before each topic let a retry outlive the lease (Greptile, #250). The
      wait is now capped at 30 seconds (§2B.3). A check that lost its lease
      stops, with the request unsent;
    - each attempt is abandoned after 30 seconds, so one sent just after a
      renewal ends long before the 15-minute lease could lapse;
    - a registration with no definite answer (a timeout, a broken connection, a
      5xx) may still have created the subscription. The check then leaves its
      lease to lapse rather than releasing it, so nothing lists the store again
      for 15 minutes. Search the log for `shopline_webhook_lease_left_to_lapse`.
    - `webhookSubscriptionLease.db.test.ts` runs two checks of one store at once
      on real MySQL. Without the lease, every required topic is registered twice.
      `webhookRegistrationAttempts.db.test.ts` runs the real client's retry: with
      the lease checked only before the first attempt, the retry registers the
      topic a second time.
  - **Nothing else registers a subscription.** Both callers register at
    `APP_URL` + `SHOPLINE_WEBHOOK_PATH` (`/api/webhooks/shopline`), the route
    `routes.ts` serves. `webhookRegistrationGate.test.ts` fails CI on any other
    caller of `ensureShoplineWebhooks` or of the raw `registerWebhook`, and on
    `webhooks.json` written outside the API client.
    - Until December 2026 a tRPC procedure, `shoplineConnector.registerWebhooks`,
      did. It took the address from its caller, registered at
      `/api/shopline/webhook`, which nothing serves, and held no lease. Nothing
      in the client called it. It was removed rather than rebuilt, since the
      reconciler already restores a missing topic within 6 hours.
  - **Assumed, not proven:** that SHOPLINE's `/webhooks.json` lists a
    subscription as soon as the request registering it has answered, and that
    a request it left unanswered is acted on or dropped within 15 minutes.
    SHOPLINE never sees the lease, so it also assumes that no check stalls for
    15 minutes between renewing its lease and sending.
- **How to tell they are running:**
  - `/api/health` → `checks.queue.queues["shopline-daily-batch"]` and
    `["shopline-webhook-reconciler"]` each hold one `delayed` or `active` job.
  - One server log line per run, whoever started it:
    `[shoplineDailyBatch] trigger=server` and
    `[shoplineWebhookReconciler] trigger=server`, or `trigger=workflow` for any
    authenticated HTTP call.
  - `[shopline-daily-batch] not started:` or
    `[shopline-webhook-reconciler] not started:` says why one is off.
- **Limits, beyond the poll's:**
  - A run cut off by a restart is not retried; the next is at its next time.
  - A chain lost just before one of its times, and restarted after it, misses
    that run. The workflow still calls each.
  - The reconciler registers at `APP_URL`, from server configuration only,
    whichever trigger runs it. Until December 2026 the HTTP trigger fell back to
    the request's `Origin` header, so the caller chose the address. Without
    `APP_URL` a run lists only, reports each missing topic as an error, and
    answers `subscriptionsElsewhere` as unknown (`null`; the workflow prints
    `?`).
  - Not proven: either chain on production's Redis. Check `/api/health` and the
    log lines above after it deploys.

**Other callers: the Manus heartbeat jobs (inventory, 2026-12-05).** Four HTTP
cron jobs on the owner's Manus project are enabled. Three call the SHOPLINE
handlers: `/api/scheduled/shoplineSyncCycle` every 15 minutes,
`shoplineDailyBatch` daily at 02:00 UTC, and `shoplineWebhookReconciler`
hourly. The fourth calls `weeklyAssessmentDigest` on Mondays at 07:00 UTC. The
inventory shows when each job fired, not what happened. Which deployment the
calls reach, and whether it accepts them, is not known.

- **To this code they are just more callers.** These three handlers require
  `syncAuthorized`, on `main` too.
  - A call without a credential is refused, with a `[syncAuth] refused` log line.
  - A call that passes runs the same handler, under the same row locks, day
    claim and webhook lease, and logs `trigger=workflow`.
  - GitHub Actions lists every workflow run. A `[syncAuth] authorized` line on
    these paths when no workflow ran means some other caller.
- **The safeguards bind only code that has them.** Another deployment, of older
  code, running these jobs against production's database takes neither the GDPR
  day claim nor the webhook lease. Rule that out before relying on either.
- Retiring or pausing the jobs is the owner's decision. Nothing here changes
  them.

**Where each run's results are (since December 2026).** `origin` is public, so
anyone signed in to GitHub can read the scheduler workflows' logs for 90 days.
Until this change both workflows printed every response whole. Every successful
SHOPLINE run published our stores' handles, and the sync runs each store's order
and payment counts. During the October outage, 33 runs published stack frames.
Now:

- **The workflow log shows counts only:** the HTTP status, and how many stores
  were processed, synced, failed and caught up (for the reconciler, how many
  subscriptions are listed and how many are not at the pinned version). A
  failure prints a database error's code, never other text.
- **A run fails when any store failed** (for the reconciler, any error). Before
  this, a 200 passed even then, and the failure showed only in the printed
  response.
- **Each store's result is in the server log (Railway)**, one line per store:
  search `[shoplineSyncCycle] store=`, `[shoplineDailyBatch] store=` or
  `[shoplineWebhookReconciler] store=`.
  - A routine poll logs only the stores that failed, fell behind or skipped
    rows. A catch-up run logs every store. The reconciler logs every store's
    subscriptions.
- **The handlers answer counts only**, listed per handler in
  `scheduledResponses.ts`. Each answer is typed against that list, so a new
  field does not compile until it is added there, which is where to ask
  whether it is safe in a public log. A total of orders or payments is not: with
  one real merchant among our test stores, a total IS that merchant's figure.
- `.github/scripts/schedulerWorkflowLogs.test.ts` runs each workflow step that
  calls `curl` against planted responses and fails CI if anything from them
  reaches the log. It also fails if a new workflow step calls `curl` without
  being added to it.
- The Woodcore workflow discards its response; its sync's result is in the
  server log (`[woodcoreSync]`).

**The catch-up watermark is `sl_connector_stores.syncedThroughAt`, not
`lastSyncAt` (since 2026-10-27, migration 0118).** `lastSyncAt` is "the last sync
that succeeded" and stays the display value.

Until this change every success also wrote `lastSyncAt` as the wall clock, and
the poll used it as "fetched through here". On top of that, the poll and the
daily batch never read further back than 24 hours. So after an outage longer
than a day, anything older than a day was never fetched:
- every 24h sync (realtime, daily batch, "Sync Now") jumped the watermark past
  the gap;
- and the poll could not reach back for it anyway.

The rules now:
- **The watermark advances only across a window that starts at or before it,
  and never backwards.** It is advanced by `recordSyncOutcome`, the only code
  that moves it forward. Those 24h syncs still sync and reconcile; they just
  cannot hide a gap.
- **The poll walks a gap in steps of at most a day, each overlapping the last
  by 5 minutes.**
  - Every store's first step always runs.
  - Further steps run while the poll is under a 60-second budget, which keeps
    it inside the proxy's 100-second limit.
  - A walk cut short resumes on the next poll.
  - **A step fetches only its own window, but reconciles against the day before
    it** (`stepReconcileOptions`). Every step except the last holds back its
    final day's orders, so the next step judges them with their payments in
    view.
    - Without this, an order fetched near a step's end and its payment fetched by
      the next step never shared a reconciliation. Both were raised as unmatched
      (Greptile, #209).
    - A poll step reconciles even when it fetched nothing new. Otherwise a
      held-back order is never matched or raised.
    - Proven on real MySQL in `catchUpSeam.db.test.ts`.
- **To re-read data that older code skipped**, run `SHOPLINE scheduled sync`
  manually: target `syncCycle`, with `catch_up_from` set to a UTC instant within
  the last 90 days. `rewindCatchUp` moves every active store's watermark back to
  that instant; it never moves one forward, and leaves never-synced stores
  alone. The run logs every store's `steps` and `caughtUp` to the server log
  (Railway): search `[shoplineSyncCycle] store=`. The workflow log shows only
  how many stores were rewound, synced and caught up.
- **Re-reading is safe.** Ingest skips records it already holds. Inline
  reconciliation never raises an exception that is already raised for the same
  transaction and category.
  - **A sync's re-read also respects one a person resolved or dismissed.**
    Closing an exception leaves its transaction `unmatched`, and a re-read brings
    no new evidence. Raising it again would undo the decision on every later
    pass.
  - **A settlement file that names the order may raise it again.** The file is
    new evidence; this is unchanged.
  - **Concurrent passes are serialised per store** (`reconcileStoreUnderLock`,
    §2C), so two of them cannot both pass the "already raised?" check.
  - Until 2026-10-27 only file-import runs checked at all. Every unscoped sync
    that re-read a window filed another copy of each exception. Production may
    hold such duplicates: measure before assuming it does not, with
    `scripts/close-duplicate-retail-exceptions.ts` (#222). It only reads unless
    given `--commit`, which dismisses untouched copies (it never deletes) and is
    a production change needing the owner's approval. Run that no sooner than a
    day after this deploys: until then syncs still file copies, and it refuses
    while any copy it would dismiss is under 24 hours old.

> ⏭ **Owed once, after this merges: re-read the October 2026 outage.** SHOPLINE
> syncs failed from 2026-10-26 08:07 UTC until 2026-10-29, and the code running
> at recovery moved every store's watermark past the gap, which migration 0118
> copies into `syncedThroughAt`. Run `SHOPLINE scheduled sync` with target
> `syncCycle` and `catch_up_from` = `2026-10-26T02:35:00Z` (just before the last
> green run, 02:40 UTC), then check each store's `steps` and `caughtUp` in the
> server log (Railway): search `[shoplineSyncCycle] store=`.
> `catch_up_from` refuses anything over 90 days old, so this must happen
> **before 2027-01-24**. Delete this note once it has run.

### 2B.8 Frontend Pages

| Route | Component | Purpose |
|---|---|---|
| `/shopline/connect` | `ShoplineConnect.tsx` | Install landing + connection status |
| `/shopline/sync-status` | `ShoplineSyncStatus.tsx` | Sync status dashboard for merchants |
| `/settlement-monitor` | `SettlementMonitor.tsx` | Settlement monitoring dashboard |
| `/privacy` | `Privacy.tsx` | Privacy Policy (App Store required) |
| `/terms` | `Terms.tsx` | Terms of Service (App Store required) |
| `/support` | `Support.tsx` | Support page (App Store required) |

### 2B.9 Environment Variables (SHOPLINE-specific)

| Variable | Value | Notes |
|---|---|---|
| `SHOPLINE_APP_KEY` | *(secret — hosting env only)* | From Partner Portal → App credentials |
| `SHOPLINE_APP_SECRET` | *(secret — hosting env only)* | From Partner Portal; HMAC signing key |
| `SHOPLINE_WEBHOOK_SECRET` | Same as APP Secret | SHOPLINE does not expose a separate signing key |
| `SHOPLINE_SIG_DEBUG` | `true` to enable | **Redacted** OAuth signature diagnostics: which encoding matched, the signed message with `code`/`sign`/`customField` masked, signature *prefixes* only, and timestamp skew. Never logs secret material. Off by default |

Set these only in the hosting platform's secret store (Railway env / `.env`,
which is gitignored). The code reads them from `ENV.shoplineAppKey` /
`ENV.shoplineAppSecret`.

### 2B.9b OAuth GET signature — what we accept, and what we must not

`verifyShoplineGetSignature()` in `server/connectors/shopline/routes.ts` tries
exactly **two** candidate source strings, because SHOPLINE's docs say the params
are URL-encoded before sorting while Express hands us decoded values:

1. **decoded** params (Express `req.query`)
2. **url-encoded** params (parsed from the raw query string, values left encoded)

Both go through `verifyOAuthSignature`, which enforces the **±10-minute
timestamp window** and compares in constant time.

> 🔒 **Two variants were tried and removed as unsafe — do not reintroduce them:**
> - **App key as the HMAC key.** The app key travels *in the query string of the
>   very request being verified* (`?appkey=…`), so anyone who sees an install
>   URL could forge a valid signature. That is a total authenticity bypass.
> - **Accepting a match while skipping the timestamp check.** That removes replay
>   protection — a captured install/callback URL would remain valid forever.
>
> Likewise, never log secret material (an app-secret prefix is still secret
> material) or the OAuth `code`, which is a bearer credential for 10 minutes.

**No bypass exists.** Every SHOPLINE route — install, callback, webhooks and
GDPR — verifies strictly. The temporary `SHOPLINE_INSTALL_DIAGNOSTIC` escape
hatch was **removed from the code** on 2026-07-30 once the root cause was found
and the flow verified end-to-end on two developer stores. If a signature ever
fails again, diagnose with `SHOPLINE_SIG_DEBUG` (redacted, bypasses nothing) —
do not reintroduce a bypass.

> **Root cause, for the record (2026-07-30):** the persistent `403 Invalid
> signature` on install was **not** a signing-algorithm problem. `SHOPLINE_APP_SECRET`
> was simply missing from the Railway environment, so every HMAC was computed
> with an empty key and could never match. Five verification "strategies" (two
> of them exploitable) were added chasing the symptom. **On any SHOPLINE auth
> failure, confirm the credential is actually present in the environment before
> touching verification code** — the `SHOPLINE_APP_SECRET is not configured`
> log line exists precisely to make that a one-test question. The same missing
> secret was also silently 401-ing every webhook and GDPR delivery.

> **⚠️ Security note (2026-07-19):** earlier revisions of this file pasted the
> live APP Key and APP Secret here in plaintext. The APP Secret is the HMAC
> signing key for OAuth callbacks and webhook verification — a leaked secret
> lets an attacker forge either. It has been redacted, but because it was
> committed to git history on two remotes it must be treated as compromised.
> Rotation is currently **not available** in the Partner Portal (app in Draft,
> no regenerate control); the secret is env-only (`.env` gitignored) and
> derived tokens are AES-256-GCM encrypted at rest. Rotate if a control appears
> post-publish. Never paste real credentials into tracked files.

### 2B.9a Retail Exception Intelligence — the two learning layers (2026-07-19)

The moat (§9A) applied to retail: retail exceptions feed the SAME exception
intelligence engine (`server/exceptionIntelligence.ts`) as financial services,
keyed on their precise `retail_*` category rather than a coarse bucket.

- **Carrier for the category:** `exceptions.subCategory` (migration 0073, nullable
  varchar) holds the precise `retail_*` key; `exceptions.category` stays the
  coarse core enum for list filters. `captureExceptionOutcome` learns on
  `subCategory ?? category`, so retail patterns stay distinct.
- **Layer 1 — intra-organizational** (`getOwnResolutionHistory`): this merchant's
  OWN past resolutions for a category, from `agentMemory` (org-scoped, private).
- **Layer 2 — cross-organizational** (`getSharedRecommendations`): the anonymised,
  k-anonymous (`K≥3`) pattern pool across consenting merchants; reciprocal opt-in;
  PII-scrubbed by construction. Retail-aware `counterpartyTypeOf` adds
  card_scheme / payment_gateway / digital_wallet / bnpl / marketplace types.
- **Consumption:** `server/connectors/shopline/retailIntelligence.ts` combines both
  (`getRetailExceptionIntelligence`), surfaced via the `shoplineConnector.
  exceptionIntelligence` tRPC query, the SettlementMonitor "Resolution
  Intelligence" card, and injected into the Super Agent **by segment**
  (`retail_commerce` orgs get the retail taxonomy + live per-category intelligence
  instead of the Nigerian channel taxonomy).

### 2B.10 Key Design Decisions (Reviewer Context)

1. **No Stripe** — billing is SHOPLINE App Store managed. PayPal is SHOPLINE's payout
   method to developers. ReconcileAI only tracks subscription state via webhooks.

2. **No BullMQ/Redis for webhooks** — webhooks are processed inline (not queued) because
   the processing is lightweight (DB upsert + sync trigger). The 5-second ack budget is
   met by responding 200 immediately after signature verification and event persistence,
   then processing asynchronously via `setImmediate`. If processing becomes heavy in
   future, a job queue can be added without changing the public HTTP contract.

3. **Token refresh without refresh tokens** — SHOPLINE's OAuth model has no refresh
   token. Refresh is done via `POST /admin/oauth/token/refresh` authenticated by the
   app-secret signature alone. The `tokenStore.ts` module proactively refreshes 1 hour
   before the 10-hour expiry.

4. **Webhook secret = APP Secret** — SHOPLINE does not provide a separate webhook
   signing key. The APP Secret is used for all three HMAC modes. This is confirmed
   from the Partner Portal (there is no separate "webhook secret" field).

5. **Tolerant HMAC verification** — the webhook verifier accepts both hex and base64
   encodings because SHOPLINE's documentation is inconsistent (Go sample uses hex,
   header examples look base64).

6. **Self-serve onboarding** — when a merchant installs from the App Store, the OAuth
   callback automatically provisions a full ReconcileAI tenant (organization, admin
   user, channels, connector config, resolution templates). No manual setup required.

7. **Settlement data via polling, not webhooks** — SHOPLINE has no payout/settlement
   webhook topic. Settlement data is fetched via scheduled API pulls (15-min + daily).

8. **7-day free trial** (not 14 days) — confirmed in the Partner Portal pricing config.

### 2B.10B Development Stores (Confirmed 2026-07-31)

There are **two** development stores registered under the InfinityAI Africa Limited partner account.
**`reconcileai-dev` is the canonical (primary) test store.** All engineering work, webhook tests,
and OAuth flow verification MUST use this store.

| Field | ReconcileAI Dev Store (PRIMARY ✅) | ReconcileAI (secondary) |
|---|---|---|
| Handle | `reconcileai-dev` | `reconcileai` |
| URL | `https://reconcileai-dev.myshopline.com` | `https://reconcileai.myshopline.com` |
| Admin | `https://reconcileai-dev.myshopline.com/admin` | `https://reconcileai.myshopline.com/admin` |
| Store ID | `1785294964809` | `1785167666577` |
| Created | 2026-07-30 | 2026-07-28 |
| Region | NA / US | NA / US |
| App currently installed | No (needs fresh install via Test App) | No |

> **Note:** Both stores are structurally identical blank dev stores with no products, no
> contact email, and no settings that differ between them. The `reconcileai-dev` store is
> canonical because it is the one referenced in all prior engineering work and in
> `tokenStore.ts` (dev fallback key name). The secondary `reconcileai` store can be used
> as a backup test environment but should not be the primary reference in code or docs.

### 2B.11 What the App Store Review Will Check

Before submitting for App Store review, these must be verified:
- GDPR endpoints respond 200 and process within 30 days
- Webhook receiver acks < 5 seconds (queue-first design)
- Read-only scopes only (no write operations on merchant stores)
- Privacy policy + Terms of Service pages accessible at public URLs
- Full OAuth flow works end-to-end on `reconcileai-dev.myshopline.com` (canonical dev store)
- App listing assets: logo 120×120, 3 feature bullets, EN default language

### 2B.12 Remaining Steps to Go Live (code is merged & deployed)

The code is merged to `main` and Railway has deployed it (migrations run automatically on
deploy via `pnpm db:migrate`). What remains is external go-live, not engineering:

1. ✅ Migrations applied on deploy (`0071_shopline_subscriptions`, `0072_shopline_gdpr_requests`)
2. ✅ Deployed to `https://www.reconcileaiafrica.com`
3. ✅ Scheduler DB resilience fix (ECONNRESET/ETIMEDOUT retry) — PR #14 (2026-07-31)
4. ✅ Integration tests (MOCKED): webhook → realtimeSync → sync trigger — PR #14 (2026-07-31).
   Note: `syncOrchestrator` is mocked in these tests, so they prove the wiring,
   not the reconciliation itself.
5. 🟡 Webhook RECEIVE path verified with a synthetic signed request: 200 ack,
   debounce fired at 20s. The sync it triggered then **failed** (dev could not
   decrypt the token — AES-GCM key is derived from `JWT_SECRET`, which differs
   between dev and prod). So the receive half is proven; the
   token → SHOPLINE API → engine → Settlement Monitor half is **not yet**.
6. ⬜ **Real end-to-end proof still outstanding:** place an actual order on
   `reconcileai-dev.myshopline.com` against PRODUCTION and confirm a
   `[shopline-realtime] synced store=…` line plus the order appearing in the
   Settlement Monitor. Only that exercises token decrypt, the API pull and the
   engine together.
7. ⬜ Test the full OAuth flow on `reconcileai-dev.myshopline.com` (canonical dev store — see §2B.10B)
   - In Partner Portal: Test App → select "ReconcileAI Dev Store" → verify redirect to install URL
   - Confirm welcome screen at `https://www.reconcileaiafrica.com/shopline/welcome`
8. ✅ Owner submitted for review in the SHOPLINE Partner Portal (2026-08-28)
9. ⬜ Address any App Store review feedback

> ⚠️ **Items 6 and 7 are still open, and nobody has walked the retail portal's
> user journeys end to end.** Static verification — code review, the test suite,
> typecheck — is not journey certification, and must not be described as it.

### 2B.13 Reviewer access — how an App Store reviewer actually gets in

**The reviewer could not reach the retail portal at all, and neither can a real
merchant.** Four separate walls, none of them the missing-email one people reach
for first:

1. The OAuth callback provisions the tenant and establishes **no session** — it
   redirects to `/shopline/welcome` and stops (`routes.ts`).
2. The admin user it creates is `<handle>@shopline.merchant` when SHOPLINE
   returns no contact address (`onboarding.ts`). That domain does not exist, so
   nothing emailed can ever arrive.
3. The welcome screen's portal hand-off is restricted to a super-admin support
   session.
4. Magic links are single-use and expire in 72 hours — against a review running
   for weeks across several people and devices.

`ShoplineConnect.tsx` names the underlying gap itself: *"Production merchant
identity hand-off remains a separate P0 release gate."*

**Two surfaces now exist, and they answer different questions:**

| Surface | What it is | Who opens it |
|---|---|---|
| `/shopline-review` (§2B, PR #121) | Public, no-login, **read-only evidence about** the integration — connection, webhook and reconciliation figures | Anyone, while the POC Hub public switch is on |
| **Reviewer sign-in link** | A real session **inside** the retail merchant portal, to walk the actual journeys | Whoever holds the issued URL |

**The reviewer link** (`server/reviewerAccess.ts`, issued from POC Hub →
"Reviewer access links"): multi-use, long-lived (90 days default, 180 max) and
revocable. Two scopes:

| Scope | Role | Sees | Lands on | For |
|---|---|---|---|---|
| `tenant` | `operations` | one pinned organisation (`SL_RECONCILEAI_DEV` by default) | `/home` | SHOPLINE App Store reviewer |
| `platform` | `super_admin` | cross-tenant: the operator view, and every vertical via Enter Portal | `/admin/super-admin` | investor / accelerator reviewer (YC) |

> ⚠️ **A `platform` link is refused while ANY non-demo organisation exists**
> (`platformScopeIsSafe()` — `isDemo = false` and `code` ≠ `INFINITY_AI`),
> checked BOTH at issue and **at every sign-in**, failing closed. Cross-tenant
> exposure is decided by what the platform holds when the link is *opened*, not
> when it was created, and the first real customer is exactly the event that
> changes the answer — an event nobody will connect to a link issued months
> earlier. This makes §19's first-customer gate structural for this surface: the
> link stops working by itself. Re-verified 2026-08-30: all **six** tenant orgs
> are `isDemo = 1` (`GLOBUS_DEMO`, `BRIGHTGOODS_DEMO`, `SL_RECONCILEAI_DEV`,
> `SL_RECONCILEAI`, `RECONCILEAI_GUEST_DEMO`, `SL_SLAPPTEST`); only `INFINITY_AI`
> — the operator's own — is not, and it is the one row the gate excludes.
>
> **The operator is identified by CODE, not by `segment === "super_admin"`.**
> Corrected 2026-08-30 after the same mistake surfaced in SLA alerting. A segment
> is mutable — `superAdmin.updateOrganizationSegment` retypes any org, a
> customer's included — so the old predicate meant one mis-set field would stop a
> real tenant holding this gate shut, leaving an outstanding cross-tenant link
> live over their data. The single source is `shared/operatorOrg.ts`.
>
> Also note the SQL: the exclusion is
> `or(isNull(code), ne(code, OPERATOR_ORG_CODE))`, and the `IS NULL` arm is
> load-bearing. `code <> 'X'` against NULL yields NULL rather than TRUE, so a
> bare inequality would drop every code-less organisation from the blocking set —
> a real tenant would stop blocking because a field was empty.
>
> ⚠️ **Correction to an earlier claim in this section:** `INFINITY_AI` was
> described as "holding no tenant data". That is no longer true — a demo seed run
> by a super admin filed 2,640 transactions, 66 exceptions and 10 channels
> against it (the same incident behind the SLA alert fix; the seeders now refuse
> a non-demo org). Those rows are seeded FMCG demo data, not customer data, so
> the gate's safety argument stands — but do not repeat the "no tenant data"
> claim as though it were still verified. **The rows themselves are an open
> owner decision: delete, or move to `BRIGHTGOODS_DEMO`.**

Containment is structural:

- **`users.isReadOnly` refuses every non-query operation globally**, in
  `_core/trpc.ts` on the BASE procedure. Not per-procedure: `guestProtectedProcedure`
  is opt-in, and "safe unless someone remembered" is not a boundary for a link
  handed to an outside party. The rule is an allow-list — `query` passes,
  everything else is refused.
- **`isReadOnly` is deliberately NOT `isGuest`.** A demo guest is write-blocked on
  guarded procedures but still legitimately calls `demo.activate`; overloading
  `isGuest` would have broken the demo the moment the ban went global.
- **Role is `operations`, never `admin`.** Read-only stops writes; it does nothing
  about reads, and an admin session can query team membership and integration
  settings. Operations sees the whole retail journey and no administrative surface.
- The identity's address is `@reviewer.invalid` so no password reset or magic link
  can become a second way in that bypasses revocation.
- **One identity PER LINK** (`rvw_<sha256(token)[0:40]>`), not one per tenant, and
  **every reviewer request re-checks that its link is still live** — reads
  included. The session cookie is a stateless JWT, so without both of these
  "revoke" only stops NEW sign-ins and leaves sessions already minted working for
  the full TTL (up to 24h). Revocation that leaves the reviewer inside for hours
  is not revocation. **The check lives in `sdk.authenticateRequest`** — the one
  gate every surface passes through — **not in the tRPC middleware**: the
  monitoring stream and the storage proxy authenticate the same cookie without
  touching tRPC, so a tRPC-only check was the instance, not the class. It fails
  closed, and is keyed on `loginMethod === "reviewer_link"` rather than on
  `isReadOnly` — an operator may mark an ordinary user read-only, and that user
  has no link behind them.
- **Read-only is DERIVED from the login method, not read from the column.**
  `authenticateRequest` forces `isReadOnly` on any reviewer-link identity, so
  `users.isReadOnly` is an optimisation rather than the control. As the only
  source of the ban it was one admin edit — or any future code path rewriting a
  user row without preserving the flag — away from making a LIVE reviewer session
  write-capable, with nothing looking wrong.
- **`auth.logout` is exempt from the write ban.** It is a `publicProcedure`
  mutation, so the blanket ban refused it and a reviewer pressing "Sign out" kept
  a live session on the device. Ending access must never be the thing access
  control prevents. Exempt even when the link is already revoked, or a revoked
  reviewer is left holding a cookie they cannot clear.
- `lastUsedAt`/`useCount` answer "did the reviewer ever open it?" — otherwise
  unanswerable while a submission is pending.

> Both of the last two were caught by Greptile review, not by me. They are the
> two ways this feature could have shipped looking correct while failing at the
> exact moment it mattered: an operator revoking during an incident, and a
> reviewer trying to leave.

### 2B.14 SHOPLINE platform notices — reviewed 2026-10-27

The Partner Portal's notification page
(https://developer.myshopline.com/notify/list) carries SHOPLINE's platform
changes. Each one below was checked against the connector and, on 2026-10-27,
against the live Partner Portal configuration. The notices did not require an
immediate source-code change, but the portal review found **legacy existing
webhook subscriptions**. Do not confuse current code that creates versioned
subscriptions with proof that already-created portal subscriptions have migrated.
Re-check this table when a new notice arrives, and add a row for it.

**What the connector depends on**, the surface a notice has to touch to matter:

- **OpenAPI calls**, all on `SHOPLINE_API_VERSION` (`shared/shoplineConstants.ts`):
  `/orders.json`, `/webhooks.json`, `/merchants/shop.json`, and SHOPLINE
  Payments `/payments/store/{transactions,payouts,balance_transactions,balance}.json`.
- **OAuth token create/refresh**, which are unversioned. Only `accessToken`,
  `expireTime` and `scope` are read.
- **Webhook subscriptions**, which the current connector creates with
  `api_version: SHOPLINE_API_VERSION`.
  - **Live-portal exception:** the existing subscription inventory is presented by
    SHOPLINE's pre-`v20240601` legacy page, which explicitly says configuration
    should move to OpenAPI for compatibility. It lists application lifecycle,
    billing, order, payment and refund topics but provides no selected event-
    version field. Treat it as a controlled migration requirement, not an
    emergency delete/recreate task.
  - **Freeze condition:** the Portal's seven-day delivery dashboard reported a
    12.281% failed-delivery rate during the October 2026 database outage. That
    outage's exit check passed on 2026-11-04 (#216); re-read the dashboard over a
    clean post-recovery window. Do not **migrate** subscriptions until a clean
    controlled development-store rehearsal has proved idempotent delivery and
    processing. Migrating means editing or retiring the legacy page's
    configuration, deleting or altering an existing subscription (its event
    version included), or subscribing a topic outside the required list.
  - **Exempt: restoring what SHOPLINE deleted.** `shoplineWebhookReconciler`
    (every 6 hours on the server's schedule and the workflow's, or dispatched by
    hand) registers only the required topics (`SHOPLINE_WEBHOOK_TOPICS` +
    `SHOPLINE_BILLING_WEBHOOK_TOPICS`, 12 in all) missing from a store's
    `/webhooks.json` list, at the pinned version. It never deletes or alters one.
    Since December 2026 it does so under the store's webhook lease (§2B.7), as
    does an install. So two checks at once cannot both register a missing topic
    (given the lease's assumptions, §2B.7), which would create exactly the
    parallel set the rehearsal below has to rule out. Its last green run before
    the outage (2026-10-26 02:16 UTC) found both installed stores, `reconcileai`
    and `slapptest`, holding all 12 with nothing missing. So a re-registration only
    replaces a subscription SHOPLINE deleted, and adds no overlap. The replacement
    is created at the pinned version, which is the migration's own target and may
    differ from the deleted one's (see below). Holding it back would leave each
    deleted topic dark, including the billing topics, which have no polling
    backstop. The doc order could not hold it back anyway: the 6-hour schedule
    runs it on its own once the database answers.
  - **What the rehearsal must settle.** Since #213 the reconciler reports each
    subscription `/webhooks.json` lists, with its topic and API version. Since
    December 2026 that inventory is in the server log, one line per store
    (`[shoplineWebhookReconciler] store=`). Its response holds counts only,
    `subscriptionsNotPinned` among them. A version other than the pinned one was
    created somewhere else. But a subscription that exists only in the legacy
    page may not be listed at all. So it is still **not known** whether that page
    shows those same 12 or a second, parallel set.
    - **Addresses too, since December 2026.** The line gives each subscription
      listed at an address other than this app's receiver (`elsewhere=`). It
      keeps the path on our own origin and only the origin on any other, and
      never a query: either can be a credential. The response counts them
      (`subscriptionsElsewhere`), and the workflow warns when that is above 0.
      Before this, nothing showed where a subscription delivers: #213 reported
      topic and version only.
    - **Why it matters:** a topic counts as present whatever its address. So a
      subscription at a wrong address hides a dark topic from the reconciler,
      which then never restores it. It is reported, not repaired: a second
      subscription to that topic is the parallel set this rehearsal must rule
      out first.
    - **Not yet observed:** that SHOPLINE's list carries each subscription's
      address. The first run after this deploys shows it; a subscription listed
      without one reads `(no-address)`.
    - *If they are the same 12,* a replacement changes that topic's event version.
      Order topics do not feel it: `scheduleReconciliation` takes only the
      organisation, store and topic, and the sync it schedules pulls through the
      API at the pinned version. The billing handler parses the payload, so the
      rehearsal must see each billing topic parse after a replacement.
    - *If they are a parallel set,* one event arrives twice under two
      `X-Shopline-Webhook-Id`s, and deduplication is keyed on that id alone. Order
      topics tolerate that, for the same reason. Since #213,
      `appsubscription/paid` does too. It is applied once per charge
      (`bizOrderNo`), so a failed charge counts once toward `past_due`, however
      often it arrives. `appsubscription/create` and `/expiration` are not yet
      idempotent across subscriptions (§2B.2), so the rehearsal must check what a
      second delivery of each does.

    Prove whether the legacy configuration delivers before retiring anything.
- `sl_connector_stores.apiVersion` is stored but **never used to build a
  request**. Do not start reading it without migrating every row.
- **Nothing on storefronts:** no theme app extension, script tag or app embed,
  no SHOPLINE CLI, no product endpoints or product scope.

| Notice | Applies? | Why |
|---|---|---|
| OpenAPI versions before `v20250301` retired (2026-09-30; their docs removed 2026-10-22) | **No** | Pinned `v20260601`. The real deadline is its own deprecation, ≥ 2027-06-01 (§2B.3) |
| Order attribution fields dropped from `v20261201` (`landing_site`, `referring_site`, `source_url`, `utm_parameters`, plugin values of `source_name`, codes in `source_identifier`) | **No** | The connector reads none of them, so adopting `v20261201` or later is safe on this point |
| `v20270301` (unstable): product image and variant field changes; access-token `id` changes from long to string | **No** | No product endpoints; token parsing never reads `id` |
| Checkout and order page URL format (2026-09-19) | **No** | No storefront URL parsing. The only path parsing is the API's `page_info` pagination header |
| Storefront accessibility, by 2026-10-30 | **No** | ReconcileAI renders nothing on storefronts |
| App extensions deletable only via CLI or support ticket | **No** | The app has no extensions |
| Theme CLI ≥ 1.3.2 | **No** | No theme development |
| Legacy application webhook configuration page | **Controlled follow-up** | Existing subscriptions are shown in SHOPLINE's pre-`v20240601` legacy interface. Both installed stores already list all 12 required topics through OpenAPI `/webhooks.json` (last checked 2026-10-26), so the open question is whether the legacy configuration is a second, parallel set. Inventory and minimise topics, prove delivery and deduplication in the development store, then retire legacy configuration only after an approved overlap and reconciliation window. No migration before that rehearsal; the reconciler's restoration of deleted topics is exempt (above). |

---

## 3. Technology Stack

| Layer | Technology | Version |
|---|---|---|
| Runtime | Node.js | 22.x |
| Frontend | React | 19 |
| Styling | Tailwind CSS | 4 |
| UI Components | shadcn/ui + Radix UI | latest |
| API Layer | tRPC | 11 |
| Backend | Express | 4 |
| ORM | Drizzle ORM | latest |
| Database | MySQL / TiDB (managed, TiDB Cloud) | managed |
| Job queue | BullMQ + Redis (durable) / in-process fallback | see Section 12 |
| Auth (production) | Email magic link (JWT session cookie) | live — see Section 5 |
| File Storage | AWS S3 / Cloudflare R2 | via `server/storage.ts` (org-scoped keys) |
| LLM | Anthropic Claude (production) / Manus Forge (fallback) | see Section 4 |
| Email | Resend | `server/_core/email.ts` |
| Build | Vite + esbuild | latest |
| Hosting | Railway (production) | auto-deploy from `main` |
| Testing | Vitest | broad coverage (engines, routers, reports) |
| Language | TypeScript | strict mode |

**Key file locations:**
```
drizzle/schema.ts          ← All 50+ database tables (single source of truth)
drizzle/00xx_*.sql         ← Versioned migrations (run pre-deploy on Railway)
server/_core/index.ts      ← Server entry point (Express + tRPC bootstrap)
server/routers.ts          ← Core tRPC procedures (~6,900 lines; still the main router)
server/routers/            ← Domain routers extracted from routers.ts (uganda, lapo,
                             cbnCompliance, mobileMoney, poc, pocKpi, erpExport,
                             regulatorPortal, woodcoreConnector, shoplineConnector, shared)
server/reconciliationEngine.ts   ← Core 3-pass matching engine (has test coverage)
server/connectors/shopline/      ← SHOPLINE Tier 1 connector (Phase 1, live — see §2B)
server/exceptions/         ← Per-vertical exception taxonomies
server/exceptionIntelligence.ts / institutionalLearning.ts  ← Learning flywheel
server/jobQueue.ts         ← BullMQ/in-process durable job queue
server/rateLimiter.ts      ← Public API + ingestion rate limiting
server/_core/llm.ts        ← LLM provider (dual-mode, native Anthropic adapter)
server/_core/env.ts        ← All environment variables
client/src/App.tsx         ← Routes and layout
client/src/components/DashboardLayout.tsx  ← Sidebar + portal switcher
client/src/pages/          ← All 40+ frontend pages
```

---

## 4. LLM Integration — Production Configuration

### Production runs on Anthropic Claude
Production sets `DIRECT_LLM_API_KEY` (Anthropic) so all LLM calls go directly to Claude.
**Manus Forge** (`BUILT_IN_FORGE_API_KEY`, routed to `gemini-2.5-flash`) is only a
fallback for the Manus sandbox and is **not available** outside it — never rely on it in
production.

### Production Configuration (Anthropic Claude)
Set these environment variables (already set in the Railway environment):

```bash
# Primary: Anthropic Claude API key
DIRECT_LLM_API_KEY=sk-ant-api03-...

# Anthropic API base URL (the native /v1/messages path is appended automatically)
DIRECT_LLM_API_URL=https://api.anthropic.com

# Model selection — see the table below (current-generation Claude models)
DIRECT_LLM_MODEL=claude-sonnet-5

# Optional explicit selector ("anthropic" | "openai"); auto-detected when omitted
DIRECT_LLM_PROVIDER=anthropic
```

> `server/_core/llm.ts` includes a **native Anthropic Messages-API adapter** — no
> OpenAI-compat shim or LiteLLM proxy is required for Claude. `DIRECT_LLM_API_URL` is a
> **base URL**; the helper appends `/v1/messages` (Anthropic) or `/v1/chat/completions`
> (OpenAI) for you, and also tolerates a trailing `/v1` or a full path.

### Model Selection by Use Case

Use the current Claude generation (Claude 5 family + Opus 4.8). Model IDs:
`claude-sonnet-5`, `claude-opus-4-8`, `claude-fable-5` (most intelligent), `claude-haiku-4-5`.

| Use Case | Recommended Model | Reason |
|---|---|---|
| Exception classification | `claude-sonnet-5` | Best instruction-following for structured financial reasoning |
| Anomaly detection narrative | `claude-sonnet-5` | Fast, accurate, cost-efficient |
| AI Super Agent (agentic tasks) | `claude-opus-4-8` | Best multi-step reasoning, tool use, and extended thinking |
| Report generation | `claude-sonnet-5` | Sufficient for structured output |
| Compliance assessment | `claude-sonnet-5` | Accurate for regulatory text interpretation |

> Model IDs are set via `DIRECT_LLM_MODEL`; switching models is a one-env-var change and
> requires no code changes (all call sites go through `invokeLLM()`). Prefer the latest
> and most capable Claude model available for a given use case.

**Why Claude over OpenAI:** All primary LLM use cases in ReconcileAI are reasoning-heavy, context-long, instruction-following tasks where current Claude models lead. Claude also supports very large context windows, which is critical when feeding large reconciliation batches or full audit trails to the model.

### How the Provider Switch Works
The `invokeLLM()` function in `server/_core/llm.ts` resolves the provider at runtime:
- If `DIRECT_LLM_API_KEY` is set and non-empty → uses the direct provider. The provider
  *kind* (native Anthropic vs OpenAI-compatible) is auto-detected from the model name
  (`claude…` → Anthropic) or the URL host, and can be forced with `DIRECT_LLM_PROVIDER`.
- Otherwise → uses Manus Forge.

All 20+ call sites use `invokeLLM()` identically and keep the OpenAI-shaped response, so
no call-site changes are needed regardless of provider.

### LLM Call Sites in the Codebase
Search for `invokeLLM(` to find all usage. Key locations:
- `server/woodcore-engine.ts` — Layer 3 Super Agent reasoning
- `server/routers.ts` — Exception classification, anomaly detection, Super Agent procedures, compliance assessment, CFO report generation

### LiteLLM Proxy (Optional for Production)
If you want to route through a proxy for cost tracking, fallback, and observability:
```bash
DIRECT_LLM_API_URL=https://your-litellm-proxy.com/v1
DIRECT_LLM_API_KEY=<litellm-key>
DIRECT_LLM_MODEL=anthropic/claude-sonnet-5
```

---

## 5. Authentication — Replacement Roadmap

### Current State — Phase 1 IMPLEMENTED ✅ (email / magic link)
Manus OAuth has been **replaced** with passwordless email/magic-link authentication.
The Manus `/api/oauth/callback` now simply redirects to `/login`. The session layer
(JWT HS256 via `jose`, cookie `app_session_id`) is provider-agnostic and unchanged.

**Implemented flow:**
1. `/login` page (`client/src/pages/Login.tsx`) — user enters email
2. `auth.requestMagicLink` tRPC procedure → `magicLinkService.sendLoginLinkEmail()` looks up
   the active user, mints a single-use 72h token, and emails a link via Resend
   (`server/_core/email.ts`). Always returns generic success (no account enumeration).
3. User clicks `<origin>/magic-login?token=…` → `MagicLogin.tsx` hands off to the existing
   `GET /api/magic-login` route → token consumed, JWT session cookie set, redirect to `/dashboard`.

> **Production note:** sessions no longer require `VITE_APP_ID`. `sdk.ts` defaults `appId`
> to `"reconcileai"` and `verifySession` requires only `openId`, so removing the Manus env
> vars does not invalidate logins. Set `RESEND_API_KEY` + `EMAIL_FROM` or links won't send.

### Production Authentication Roadmap

| Phase | Method | Target Segment | Status |
|---|---|---|---|
| **Phase 1** | Email / Magic Link | All orgs — the default | ✅ Implemented (live) |
| **Phase 2** | Google OAuth2 | Fintechs, startups on Google Workspace | Pending |
| **Phase 3** | Microsoft Entra ID (Azure AD) OAuth2 | Commercial banks, tier-2/tier-1 institutions | Pending |

**SSO policy (standing rule):** email magic link is the **default for every organisation**.
Google / Entra SSO is a **per-organisation opt-in** recorded on `organizations.ssoProvider` —
never a global switch. **Super admins never authenticate via SSO** (magic link only).

**Phase 2 & 3:** Standard OAuth2 PKCE flow. Use `passport.js` with `passport-google-oauth20` and `passport-azure-ad` respectively. Map the external account to the existing `users` row on first login (reuse `sdk.createSessionToken`).

### Already done (de-Manus-ing)
- `server/_core/oauth.ts` — Manus callback neutralized → redirects to `/login`
- `client/src/const.ts` — `getLoginUrl()` now returns `/login`
- `client/src/_core/hooks/useAuth.ts` — drives auth state via `auth.me` (no AuthContext.tsx exists)

---

## 6. Four-Portal Architecture

ReconcileAI serves **four** distinct user segments from a single codebase, differentiated by the `organizations.segment` field:

| Segment | Value | Description |
|---|---|---|
| Financial Services | `financial_services` | Banks, MFBs, payment processors |
| Corporate B2B | `corporate_b2b` | FMCG distributors, supply chain finance |
| Retail Commerce | `retail_commerce` | E-commerce merchants (SHOPLINE vertical) |
| Internal (Infinity AI) | `super_admin` | Platform operator — Infinity AI Africa Limited |

### Portal Context Switcher (Super Admin)
Super admins can "enter" any organisation's portal and see the app scoped to that tenant's data and navigation. Implementation:
- `client/src/contexts/PortalContext.tsx` — `viewAsOrg` state with sessionStorage persistence
- `client/src/components/DashboardLayout.tsx` — portal banner, segment-aware sidebar
- `client/src/pages/SuperAdminDashboard.tsx` — "Enter Portal" button per org row

**How the server knows (structural, since 2026-09-21).** Every tRPC request
carries the portal tenant in the `x-portal-org` header (`client/src/lib/portalRequest.ts`,
sent from `main.tsx`). In `server/_core/context.ts`, `applyPortalView` makes that
tenant the request's `ctx.user.organizationId` — **for `super_admin` only**; the
header is ignored for everyone else, and an unknown tenant fails CLOSED to no
organisation (never the operator's own). `ctx.actor` is the signed-in account
(`auth.me` returns it); `ctx.viewingAs` is the tenant. So every procedure that
keys on the caller's organisation — reads AND writes — follows the portal
without passing `viewAsOrgId`. Audit entries written without an explicit
organisation default to the tenant the request acts for (see "Where an audit
record lands" below). The monitoring SSE stream takes the same id as `?portalOrg=`. Reads that widen
to "all tenants" by ROLE (e.g. `channelListScope`) must also take `ctx.viewingAs`.
The React Query cache is reset on entering/leaving a portal (keys carry no tenant).

**The role does not change in a portal — so every role-keyed bypass must ask
about the portal too.** Two rules follow, both found by review on PR #141:

- **By-id reach narrows to the tenant on screen.** `canActOnTenant`,
  `assertCanManageUsers` and `tenancy.assertSameOrg` let staff reach any tenant
  *outside* a portal and only the viewed tenant *inside* one — they read the
  portal from the request scope, so no call site can forget it. Otherwise a
  stale link from tenant B, opened in A's portal, shows B's figures under A's
  banner and files any change in A's trail.
- **Platform procedures run outside the portal scope.** `superAdminProcedure`
  re-binds the request scope to "no portal": the browser sends the header on
  every call, including from the Super Admin dashboard while a portal is still
  open, and the audit default would otherwise file "created organisation B" in
  tenant A's trail — which A's users can read and export. `ctx.user` is left
  alone, so a platform procedure that acts on the tenant on screen
  (`demo.activate`) still can — and must NAME that tenant in its audit call.
  Events about the account rather than a tenant (sign-out, personal email
  preferences, super-admin grants, moving a user between organisations) pass an
  explicit `null`.

**Where an audit record lands (since 2026-09-22).** A tenant's Audit Trail,
export and chain verification read `organizationId = tenant` exactly, so a
record in the global chain (`null`) is invisible to every tenant. `logAudit`'s
omitted `organizationId` defaults to the request scope's `auditOrganizationId`
(`auditOrganizationFor` in `server/_core/requestScope.ts`) — a **separate field**
from the portal, because the by-id gates must keep reading "no portal" for staff:

| Caller | Default chain |
|---|---|
| Tenant user | their own organisation (`isTenantId` — org 0 / none → global) |
| Staff inside a portal | the tenant on screen |
| Staff outside a portal, `superAdminProcedure`, unauthenticated, no tRPC call | global |

The default only knows who is asking, not whose row was touched. So a call site
**names the row's own tenant** (`auditTenant(row.organizationId)`) wherever staff
can reach another tenant's row from outside a portal — user management (the
tenant from `assertCanManageUsers`'s returned map), organisation settings and
module overrides (`input.organizationId`), job export/view/report/email (the
job's tenant) — and for work outside a request (`complete_reconciliation` runs on
the job queue; its trail must not depend on the queue backend). The storage
proxy files allowed access under the object's tenant and denied access globally.
Until 2026-09-22 the default was the portal alone, so a bank's own staff
resolving exceptions or approving matches never appeared in the bank's trail.

### Segment-Specific Navigation
- `financialServicesMenuItems` — includes CBN Reports, Multi-Channel, Email Settings, Module Configuration
- `financialServicesAdvancedItems` — full Advanced Tools dropdown (Sample Data, Integrations, API Ingestion, SFTP Config, Anomaly Detection)
- `corporateB2bMenuItems` — includes Distributor Registry, FMCG-specific navigation
- `retailCommerceMenuItems` — (Phase 1, pending SHOPLINE API docs) merchant dashboard, chargeback tracker, settlement monitor
- All defined in `client/src/components/DashboardLayout.tsx`

---

## 7. Database Schema — Key Tables

All tables are in `drizzle/schema.ts`. The 50+ tables are grouped by domain:

**Core reconciliation:**
`reconciliationJobs`, `transactions`, `matches`, `exceptions`, `reconciliationReports`, `uploadBatches`

**Woodcore POC (Fineract mirror — prefixed `wc_`):**
`wc_acc_gl_account`, `wc_acc_gl_journal_entry`, `wc_m_savings_account`, `wc_m_savings_account_transaction`, `wc_m_loan`, `wc_m_loan_transaction`, `wc_reconciliation_runs`, `wc_exceptions`
— defined in `drizzle/woodcore_schema.ts`

**Channels and configuration:**
`channels`, `channelAlertSettings`, `moduleConfigurations`, `moduleOverrides`, `scheduledTasks`, `scheduleRunHistory`

**AI and anomaly detection:**
`anomalyScores`, `detectionRules`, `agentMemory`, `agentActionDrafts`, `resolutionTemplates`

**Compliance (CBN / NDPA):**
`cbnReportFrameworks`, `cbnReportSubmissions`, `cbnReportFindings`, `cbnActionPlans`, `cbnDeadlineSubmissions`, `cbnAuditLog`, `complianceAssessments`, `complianceSettings`, `securityIncidents`, `dataDeletionRequests`

**Multi-tenancy:**
`organizations`, `users`, `platformAuditLogs`, `moduleOverrides`

**Integrations:**
`apiKeys`, `webhooks`, `sftpCredentials`, `sftpIngestionLogs`, `apiIngestionLogs`

**Reporting:**
`reconciliationReports`, `sharedReportTokens`, `s3CsvExports`, `cfoReportSchedules`

**Auth:**
`magicLinkTokens`, `guestSessions`, `guestTokens`

---

## 8. tRPC Router Map

The core procedures live in `server/routers.ts`, with domain routers extracted to
`server/routers/` (uganda, lapo, cbnCompliance, mobileMoney, poc, pocKpi, erpExport,
regulatorPortal, woodcoreConnector, shoplineConnector, shared) and mounted onto `appRouter`.
Structure:

```
appRouter
├── auth.*              — login, logout, me, magic link (email magic-link; Manus OAuth removed)
├── dashboard.*         — stats, channel summary, recent activity
├── reconciliation.*    — create job, run, status, results, history
├── transactions.*      — list, search, upload, manual entry
├── exceptions.*        — list, classify, resolve, bulk actions
├── channels.*          — list, create, update, toggle, alert settings
├── reports.*           — generate, list, share, export CSV/PDF
├── schedules.*         — create, update, delete, run history
├── anomalies.*         — list, rules, scores, detection config
├── superAgent.*        — invoke, memory, action drafts, resolution templates
├── admin.*             — users, roles, email settings, module config, API keys
├── superAdmin.*        — cross-tenant stats, org management, portal context, module overrides
├── woodcore.*          — POC procedures: run reconciliation, get results, live data queries
├── woodcoreConnector.* / cbsConnector.*  — CBS connector engine (also mounted as cbsConnector)
├── shoplineConnector.* — SHOPLINE Tier 1 connector (OAuth, sync, billing, GDPR — live)
├── compliance.*        — CBN reports, NDPA/NDPR, assessments, deadlines
├── uganda.* / bou.*    — Uganda channel pack + Bank of Uganda return pack
├── mobileMoney.*       — mobile-money reconciliation engine + taxonomy
├── regulatorPortal.*   — live regulator portal (/regulator/:token) + camt.053 ingest
├── erpExport.*         — ERP-format export
├── poc.* / pocKpi.*    — per-company POC hub pages + KPI/evidence-pack export
├── publicApi.*         — external REST-style API (API key auth, rate-limited)
├── documentation.*     — roadmap, release notes, API docs
└── system.*            — health check, notify owner
```

---

## 9. Modules — Two-Module Architecture

ReconcileAI has exactly **two reconciliation modules** (reduced from three in the prototype):

| Module | Key | Description |
|---|---|---|
| **Settlement Reconciliation** | `settlement` | Validates bulk settlement amounts against detailed transaction reports. Includes all Transaction Integrity capabilities (multi-source ingestion, duplicate detection, timestamp normalisation, false positive classification, 5–6 system matching). |
| **Account-Level Reconciliation** | `account_level` | GL-to-CBS balance reconciliation at the account and product level. Core of the Woodcore POC. |

Module state is stored in `moduleConfigurations` (per-org toggle) and `moduleOverrides` (super admin force on/off per institution).

---

## 9C. Vertical Scope — which segment may use what (ENFORCED, not cosmetic)

Two shared rule modules decide what a vertical is offered. **Both live in `shared/`
on purpose: the client hides a surface and the server refuses it, and those two must
not be able to disagree.** A hidden nav entry in front of an open procedure is not a
boundary — it is a decoration, and the platform shipped three of those.

| Rule | File | Says |
|---|---|---|
| Module scope | `shared/moduleScope.ts` | `account_level` is not offered to `retail_commerce` — a merchant has no GL wired to a core banking system |
| Feature scope | `shared/verticalFeatures.ts` | `cbn_regulatory_reporting` → financial services, corporate B2B, super admin · `distributor_registry` → **corporate B2B, super admin** |

**Distributors belong to the CORPORATE B2B sector and to no other** (owner ruling,
2026-08-08). The registry records the distributors an FMCG supplier sells through. A
bank does not sell through distributors; a retail merchant has none. Do not widen
this by reasoning from production data: 30 distributor rows sit on the
financial-services demo tenant and 14 under `organizationId` 0, while BrightGoods —
the corporate-B2B tenant that owns the concept — holds zero. Those rows are misfiled
legacy artefacts (§19.2), not evidence. `client/src/lib/navItems.ts` has always
scoped the registry to `["corporate_b2b"]`; the server rule was the outlier.

### Where they are enforced

- `assertModuleAvailable` (`server/routers/shared.ts`) — the two `modules.*`
  mutations AND both reconciliation job-creation procedures. The toggle is **not**
  the gate for a run: `reconciliation.create` / `createMultiChannel` take
  `moduleType` straight from the caller and never read `moduleConfigurations`.
- `cbnProcedure` / `distributorProcedure` (`server/routers/shared.ts`) — applied as
  procedure **builders**, so a router built from them cannot acquire an unguarded
  procedure by someone adding one and forgetting the check.
- `provisionTenantBaseline` seeds only the modules a vertical can use; the demo
  seeder refuses to file distributors against a non-B2B tenant.

### The read/write asymmetry — the trap that recurred four times

`featureAppliesTo` fails **open** on an unknown segment, deliberately: withdrawing a
capability because data is missing is the wrong direction for a read. Applied to a
write, that same default *manufactures* rows — an absent (or non-existent)
organisation yields an absent segment, the check passes, and the row is filed
against a tenant that does not exist. That is the origin of the 14 unreachable
distributor rows.

**So: reads use `featureAppliesTo`, writes use `featureStrictlyAppliesTo`.**

The underlying mistake is worth naming, because it was made four times in one
session and caught by review every time: **"no organisation" is not "unknown
segment".** An org whose segment is unset keeps its capability. A caller with no
organisation at all is refused — otherwise every such account pools into one shared
pseudo-tenant (22 accounts currently have no organisation). Ask this question of
every tenant-scoped guard.

### A row named by id is gated on the row's OWN tenant (since 2026-09-22)

A write, or a read, that takes a row id from the caller must be tenant-scoped in
ONE of two ways — what is forbidden is the id alone:

1. **Scoped to the caller's organisation** in the WHERE (`requireOrg(ctx)`, the
   org-scoped db functions, the whole exceptions router). Inside a portal
   `ctx.user.organizationId` IS the tenant on screen (§6), so this follows the
   portal; staff outside a portal reach only their own organisation's rows —
   deliberately, for tenant data they should change from inside that portal.
2. **Gated on the row's own tenant** — load it, `assertRowVisible(user, row,
   notFound)` / `assertReportVisible` / `assertJobVisible` in
   `server/routers/shared.ts` (all `canActOnTenant`, so staff outside a portal
   may reach any tenant) — and carry that tenant into the write's WHERE.

Six procedures acted by id alone and were
fixed together: resolution template update/delete, share-link revoke, the Super
Agent memory's exception read, `exceptions.checkStaleness` (read AND write), and
the POC router's exception review, run exceptions, run uploads, share link and
saved-file run. **`byIdTenantGates.test.ts` ratchets it:** any `.update()` /
`.delete()` in a router whose WHERE names the row by a caller's id
(`eq`/`inArray(<t>.id, input.<x>)`, however wrapped) and carries no tenant
(`organizationId`, `orgFilter(`, `requireOrg(`, `pocSlug`) fails CI unless its
table is in `GATED_ELSEWHERE` with a reason.

- **Shared rows** (`organizationId` NULL — the default resolution templates every
  tenant is shown) may be changed by **staff outside a portal only**:
  `canActOnTenant` refuses NULL to everyone else, including staff inside a
  tenant's portal. A caller with no tenant cannot CREATE one either — they would
  have written text shown to every tenant.
- **One answer for missing and for someone else's** (NOT_FOUND, same message), so
  the response cannot be used to learn which ids exist.
- **A POC link proves only its slug**: every POC id (exception, run, upload) is
  looked up WITH `pocSlug`, inside `server/poc-engine.ts` where possible so no
  caller can forget it.

### An outbound webhook event reaches ONE tenant (since 2026-10-14)

| Date | Defect | Exposure measured | Fix |
|---|---|---|---|
| 2026-10-14 | `dispatchWebhookEvent` selected every active webhook (`WHERE isActive`), and no caller named a tenant — every tenant's run results, exception counts and resolution events fanned out to every tenant's webhooks, including one subscribed to `"*"` | **None in production.** Read-only count, 2026-10-14: 0 webhooks, 0 deliveries. And `webhooks.create` stored `events` as `JSON.stringify(...)`, so every API-created webhook subscribed to nothing — the leak was latent until that encoding was fixed, which is why both fixes ship together | Tenant-required dispatch; `webhooks.create` records the organisation |
| 2026-10-14 | Server-side request forgery (Greptile, #196): once webhooks fired, an admin at any tenant could register `http://127.0.0.1:<port>/`, a private address or 169.254.169.254, and the delivery worker would POST there from inside the platform's network. Cloud mode had no destination check at all — the egress guard is a no-op there | None: the same 0 webhooks | `server/outboundDestination.ts`, at registration, at dispatch and at the socket |

- **`dispatchWebhookEvent(organizationId, event, payload)` takes a REQUIRED
  tenant** (`number`, and `isTenantId` at runtime — 0, NaN and anything an `as`
  smuggled through are refused), and selects only `webhooks.organizationId =
  tenant` via `activeWebhooksOfTenant`. A webhook with no organisation receives
  nothing.
- **The tenant is the row's, not the request's**: the job's (`runOrganizationId`,
  and on failure the job re-read), the upload batch's (now recorded at creation),
  the exception's — announced only after the change committed inside that
  tenant: `updateException` matched a row (its WHERE pins the tenant), or a
  closure ran `afterExceptionClosed` (both closure paths lock the case by tenant
  and id). An id from another tenant changes nothing and announces nothing.
- **`webhookDelivery.tenancy.test.ts` ratchets it structurally**: every read of
  `webhooks` anywhere in `server/` must restrict it to one tenant in its
  WHERE, and every dispatch must pass a tenant that is not a literal, an
  assertion or `ctx`. readScopeRatchet missed this because it asks only whether a
  select HAS a where clause — this one had one, on `isActive`. **A where clause is
  not a tenant predicate.** The real-database proof over real HTTP is
  `webhookTenancy.db.test.ts`.
- **Webhooks are admin-only on the server, as on the page.** `webhooks.*`
  (`server/routers/webhooks.ts`) is `adminProcedure`; the Integrations page
  always was (`navItems.ts`), and the procedures behind it accepted any member,
  the read-only CFO and Compliance roles included. Events are the shared list
  in `shared/webhookEvents.ts` (an unknown name is refused, not stored to never
  fire). An organisation may hold at most 25 active webhooks, enforced by
  `db.createWebhookWithinLimit` in ONE transaction under the organisation's row
  lock, with the count itself a locking read (TiDB's plain reads use the
  transaction's start snapshot). A separate count and insert let two creates
  at the ceiling both in — proven on real MySQL, round 0.
- **A queued delivery carries ids and the signed body only.** The URL and
  signing secret are read at each attempt, within the job's tenant — so the
  secret never sits in Redis, and a webhook deleted after dispatch receives
  none of the retries already queued for it.

### A request to a tenant-supplied destination goes through `server/outboundDestination.ts`

The server sending a request to a URL a tenant typed is server-side request
forgery unless the destination is checked. The guard has three parts, and each
closes a bypass the others leave open:

1. **The URL, before any lookup** (`destinationProblem`): cloud mode takes
   `https` only, no credentials in the URL, no internal-looking host
   (`localhost`, `.internal`, `.local`, a single label), and an IP-literal host
   is judged as an address. WHATWG URL already turns `2130706433`, `0x7f.1` and
   `127.1` into `127.0.0.1`, so those disguises meet the address check.
2. **Every address the host resolves to** (`permittedAddresses`): one refused
   answer refuses the request. The tenant controls the DNS, so a mix of public
   and private answers is the attack, not an accident.
3. **The connection** (`postToDestination`): the check runs as the socket's own
   `lookup`, so nothing re-resolves between check and connect (DNS rebinding),
   and redirects are never followed.

The address rule is an allow-list where the address space allows one (IPv6:
global unicast 2000::/3 only). In every deployment, link-local (the metadata
endpoints), unspecified, multicast, reserved, and IPv4 inside IPv6 (mapped,
NAT64, 6to4) are refused. On premise, private addresses are the point, and
`EGRESS_ALLOWLIST` decides which outside hosts are approved. Messages name the
host or address, never the URL: a webhook URL's path often carries a token.

`outboundDestination.test.ts` pins it against real sockets (a refusal makes no
connection; an accepted one connects to the checked address), and
`webhookDestination.db.test.ts` runs Greptile's scenario on the real chain:
with the guard removed, the server opened four connections to its own loopback.

> ⚠️ **Open, same class, different transports (raised 2026-10-14):** three more
> tenant-configured destinations make the server connect, unguarded — the SFTP
> credential `host` (`sftp.create`, any non-guest member), the bucket-ingestion
> `endpoint` (tenant admin), and the WoodCore connector `baseUrl` (connector
> admins). Route each through this module's checks before it is used.

### The governed-run evidence pack (`server/controlEvidencePack.ts`, #197)

A read-only, metadata-only reconstruction of one admitted governed run:
`controlEvidence.getGovernedRunEvidencePack({ jobId })`. Its rules:

- **The tenant comes from the job** (`assertJobVisible`); the input is
  `.strict()`, so an organisation override is a `BAD_REQUEST`, not ignored.
- **It reports gaps; it never fills them in** (`evidence_gap` + issue codes from
  `shared/governedControlEvidence.ts`, whose list the page's copy is typed
  against). Beyond the manifest checks, a run must have reconciled the channels
  its admission names (`run_channel_mismatch`), and a COMPLETED run's totals
  must equal its manifests' received counts (`run_population_mismatch`) — the
  worker proved that equality before matching, so a difference means the run
  did not reconcile the population this evidence describes.
- **Every read is one snapshot** (one transaction), so a pack built during a
  concurrent change never mixes states. That includes the job's own row: the
  router's `assertJobVisible` read predates the transaction, so the job is read
  again FIRST inside it, within the authorised tenant, and the pack is built
  from that row (Greptile, #198).
- **Every read is bounded by the run, not by the tenant's history.** The audit
  references are four entity-index reads (job, manifests, contracts, the job's
  workflows) merged in sequence order. One query OR-ing them — the shape #197
  shipped — let MySQL walk the tenant's whole audit chain. On a 500,000-record
  chain the whole pack took ~870ms, against ~23ms split, for byte-identical
  output. A capped list is no guarantee of a bounded read; check the plan.
- **Metadata only.** No transaction rows, source keys, delivery identities,
  payloads, audit details, narratives, IPs or user agents; tests assert the
  absence. The pack never claims audit-chain integrity (`integrityVerified:
  false`) — that is the administrator Audit Trail check.

---

## 9A. Feature Evaluation Rubric — The Intelligence Moat Test

**Every feature — whether proposed by the founder, Manus, or Claude — is evaluated against this rubric before it is built, and every Manus PR is reviewed against it before merging:**

> "Does this deepen the intelligence moat for ReconcileAI?" Features that add breadth without adding intelligence depth should be deprioritised in favour of features that make the AI recommendations more accurate, more personalised, and more difficult to replicate.

**How to apply it in practice:**
- A new reconciliation vertical, data source, channel, or geography (breadth) must ship with its own **exception taxonomy, resolution templates, regulatory context, and AI diagnosis prompts** — never matching-only.
- Features that feed or consume the learning flywheel (per-institution resolution history, `agentMemory`, the anonymised cross-institution pattern pool in `exceptionIntelligence.ts`) rank above features that don't.
- If a feature claims flywheel/learning integration, verify the write-path and read-path actually exist in code — a comment is not an integration.
- When two features compete for capacity, pick the one that makes recommendations **more accurate, more personalised, or harder to replicate** — in that order.

## 9B. SHOPLINE Retail Commerce Vertical (Phase 0 + Phase 1 Complete)

### Strategic Context

ReconcileAI is extending into **retail/e-commerce reconciliation** through a partnership with **SHOPLINE** (Asia-Pacific's largest e-commerce SaaS platform, 600K+ merchants, $30B+ GMV). The commercial model is a three-tier partnership:

| Tier | Model | Description |
|---|---|---|
| **Tier 1** | App Store Integration | ReconcileAI listed on SHOPLINE App Store; merchants self-serve subscribe |
| **Tier 2** | SHOPLINE Payments Embedded | White-label reconciliation embedded in SHOPLINE Payments dashboard |
| **Tier 3** | Enterprise Bundle | On-premise/private-cloud deployment for regulated or high-volume merchants |

### Architecture Decision: One Codebase, Three Configurations

The SHOPLINE vertical is **not a fork**. It is a new tenant segment (`retail_commerce`) on the existing multi-tenant platform. The core 3-pass matching engine, exception intelligence layer, AI Super Agent, and multi-tenant infrastructure are shared. What differs is:
- The **exception taxonomy** (retail-specific: chargebacks, gateway fees, FX, settlements)
- The **data connector** (SHOPLINE API — now fully implemented in Phase 1)
- The **UI configuration** (merchant self-serve dashboard instead of bank operations portal)

### Current Status

**Phase 0:** DONE + CTO-hardened (commit `c5976b4`). Retail-vertical foundation.

**Phase 1:** ✅ MERGED & LIVE on production (`main` HEAD `e4a8290`, deployed by Railway).
Full Tier 1 App Store connector including OAuth, webhooks, billing, onboarding, sync,
dashboard, and compliance pages. See **§2B** for the complete implementation context,
Partner Portal configuration, and PR provenance. Remaining work is App Store submission
(external), not code.

### SHOPLINE Constants Reference (UPDATED — portal-confirmed values)

`shared/shoplineConstants.ts` defines the commercial and technical contract:
- **Revenue share:** 15% to SHOPLINE (Tier 1 App Store)
- **Free trial:** 7 days; **grace period:** 7 days after a failed renewal/expiry (`TIER_1_GRACE_PERIOD_DAYS`)
- **Tier 1 pricing bands (limits enforced, prices reference-only — SHOPLINE bills):** Starter ($29/mo·$290/yr, ≤500 orders, 1 store), Growth ($79·$790, ≤2K, 3), Professional ($149·$1490, ≤10K, 5), Scale ($299·$2990, ≤50K, 10), Enterprise ($499·$4990, unlimited, unlimited)
- **OAuth scopes required:** `read_orders`, `read_payment`, `read_store_information`, `read_returns`, `read_gift_card`
- **Onboarding channels:** `shopline_app_store` (Tier 1), `shopline_payments_api` (Tier 2), `shopline_enterprise` (Tier 3)
- **API version:** `v20260601` (stable, 12-month support)
- **Token TTL:** 10 hours (proactive refresh at 9h)

### Retail Reconciliation Engine Adapter

`server/retailReconciliationEngine.ts` does **not** duplicate the core matching engine. It:
1. Delegates to `runMatchingEngine()` for the 3-pass match (exact → tolerance → fuzzy)
2. Post-processes unmatched transactions through `classifyRetailException()` which examines `rawData` metadata injected by the SHOPLINE connector
3. Returns `RetailReconciliationResult` (extends `ReconciliationResult` with `retailExceptions[]` and `retailStats`)

The `rawData` contract implemented by the Phase 1 SHOPLINE connector (`ingest.ts`):
```typescript
{
  gatewayEventType: "payment" | "refund" | "chargeback" | "payout" | "fee" | "reserve";
  originalOrderRef: string;
  gatewayRef: string;
  cardScheme: "visa" | "mastercard" | "amex" | "unionpay";
  cardType: "credit" | "debit" | "prepaid";
  cardRegion: "domestic" | "international";
  capturedAmount: number;
  authorisedAmount: number;
  feeAmount: number;
  settlementBatchId: string;
  chargebackArn?: string;
  refundId?: string;
  voidStatus?: "approved" | "voided";
  expectedFxRate?: number;
  appliedFxRate?: number;
  expectedPayoutAmount?: number;
  expectedReserveAmount?: number;
  captureDate?: string; // ISO date
}
```

---

## 10. Technical Debt — Status

Most of the original launch-blocking debt is now **resolved**. Current status:

| Item | Status | Notes |
|---|---|---|
| Manus OAuth must be replaced | ✅ Done | Email magic-link auth is live (Section 5) |
| Manus Forge LLM won't work outside Manus | ✅ Done | Production uses `DIRECT_LLM_API_KEY` (Anthropic) |
| No background job queue | ✅ Done — Redis provisioned (confirmed 2026-10-06) | `server/jobQueue.ts` — BullMQ when `REDIS_URL` is set, in-process fallback otherwise. Production runs on BullMQ: `/api/health` reports `queue.durability: "confirmed"`, with `shopify-order-sync` and `shopify-privacy` both on `bullmq` (re-verified 2026-10-09). **It must stay provisioned — see the box below the table** |
| No test coverage on reconciliation engine | ✅ Done | Vitest coverage across engines, routers, reports (`*.test.ts` colocated) |
| No rate limiting on public API | ✅ Done | `server/rateLimiter.ts` guards public API + ingestion |
| Email delivery | ✅ Done | Resend integration (`server/_core/email.ts`); safe no-op without keys |
| S3 file keys not access-controlled | 🟡 Improved | New objects use org-scoped keys (`orgScopedKey`, `org/<organizationId>/…` in `server/storage.ts`); audit legacy read paths |
| `server/routers.ts` is very large (~6,900 lines) | 🟡 In progress | Domain routers extracted to `server/routers/` (uganda, lapo, cbnCompliance, mobileMoney, poc, erpExport, regulatorPortal, woodcoreConnector, shoplineConnector). Core router still large — keep extracting per the 150-line rule and `docs/ROUTERS_SPLIT_PLAN.md` |
| Direct MySQL access to Woodcore DB (dynamic IPs) | 🔴 Open | Migrate to Fineract REST API for production |
| CI/CD | ✅ Done | `.github/workflows/ci.yml` (+ `woodcore-sync.yml`); RLS tenant-scoping ratchet enforced in CI |
| Migration numbering collision (local `0070` vs production `0070`) | 🔴 Watch | Migrations are append-only; a local untracked `0070_*` differs from production's `0070_useful_franklin_richards.sql`. Reconcile before committing new migrations (never renumber an applied one) |

> ✅ **Redis is provisioned (confirmed live 2026-10-06), and it must STAY provisioned.**
> Before that this box was a 🔴 blocker. The reasoning below is why unsetting
> `REDIS_URL` would be a compliance incident, not a performance change.
>
> Two Shopify paths call `createQueue(..., { requireDurable: true })`, which
> **throws** `DurableQueueUnavailableError("REDIS_URL is not configured")`
> (`server/jobQueue.ts`) rather than falling back:
>
> - **Order webhooks** — answered `503`, so Shopify retries. Orders still arrive,
>   because `server/connectors/shopify/orderBackstop.ts` syncs every stale store
>   on a 15-minute timer. Degraded, not lost.
> - **Privacy / GDPR webhooks** (`customers/data_request`, `customers/redact`,
>   `shop/redact`) — **there is no equivalent backstop.** The delivery is
>   acknowledged `200` because the job and its outbox row commit together, then
>   `dispatchShopifyPrivacyOutbox` can never enqueue it; the recovery sweep
>   catches the failure and logs `durable_queue_unavailable` every 30 seconds,
>   for ever. Shopify sees success while nothing is ever actioned.
>
> That would be a **mandatory compliance obligation silently unmet** (30 days),
> and it fails App Store review. The loud failure is deliberate: the queue
> refuses rather than pretending an accepted request reached an operational
> queue.
>
> **How to verify, at any time:** `GET /api/health` → `checks.queue.durability`
> must read `confirmed`. `server/queueDurability.ts` names four states:
> - `confirmed` — every queue is on BullMQ AND answered a count read;
> - `unreachable`;
> - `configured_unverified`;
> - `fallback`.
>
> The boot log `BullMQ backend active` for `shopify-privacy` also shows it.
> **Never** infer it from webhooks returning 200: they return 200 either way.
>
> An unreachable Redis **hangs** rather than failing. How it hangs depends on
> the outage. The connection is `{ url }` only, so every ioredis default
> applies, and no command has a timeout:
>
> - **Never reachable** (nothing listening, or a proxy that accepts and never
>   answers): BullMQ waits for a ready connection, and its retry never gives up.
>   ioredis's connect timeout ends at the TCP handshake, so a proxy that accepts
>   the connection never trips it.
> - **Stops answering mid-session** (overloaded, stalled or cut off): commands
>   are sent, and Redis acts on them, but no answer comes back.
> - **Restarts** (every connection dropped): ioredis holds each command until it
>   reconnects, then sends it. That covers a command it could not send (its
>   offline queue) and one sent but never answered
>   (`autoResendUnfulfilledCommands`).
>
> So every queue call the server makes that can reach Redis carries a deadline
> (`raceDeadline` in `server/jobQueue.ts`):
>
> - the health and readiness count reads (`allQueueStats` via `boundedStats`,
>   and `confirmShopifyRuntimeQueues`), so `/api/health` reports `unreachable`
>   instead of hanging;
> - since #181, BullMQ `enqueue()` (the whole operation, including the re-arm
>   path's four round trips) and `remove()`. They reject with
>   `QueueOperationTimeoutError` after `QUEUE_OPERATION_TIMEOUT_MS` (3s, under
>   Shopify's 5-second webhook budget).
>
> **A deadline ends the wait, not the command.** An enqueue refused on time can
> still land once Redis answers. That is logged ("completed after its
> deadline"), and a rejection means "not known to be queued", never "will not
> run". A command can also run twice: ioredis resends one whose answer was lost
> when its connection dropped, so if Redis had already run it, it runs again.
> That follows from the resend; no test shows it. So job names must make a
> repeat harmless (`uniqueJobNames`, `coalesceKey`) or handlers must claim
> their work conditionally.
>
> **Proven against the real BullMQ and ioredis (December 2026):**
>
> - `server/jobQueue.redisNeverAnswers.test.ts`, in the main suite (it needs no
>   Redis). A fake Redis accepts and never answers, or nothing listens:
>   - `enqueue()`, `remove()` and the count read answer on time;
>   - `confirmShopifyRuntimeQueues` answers `queue_timeout`, from the real
>     Shopify queues;
>   - closing a stuck queue leaves no connection open, no reconnect timer
>     running and no rejection unhandled, including when a connection that
>     never became ready fails after the close (the BullMQ bug below).
> - `server/jobQueue.redisStopsAnswering.redis.test.ts`, in the Redis step
>   (§16). A proxy in front of a real Redis holds its answers, or drops every
>   connection and comes back:
>   - each refused operation was already done: the enqueue queued, the removal
>     removed, the redelivery re-armed. Each completes once Redis answers, and
>     that is logged;
>   - an enqueue refused while Redis restarts reaches Redis only once it is
>     back, and then runs.
> - With the deadline removed, every one of these tests fails, naming the wait
>   nothing ended. The exception is the test for the BullMQ bug below, which
>   involves no deadline.
>
> **A BullMQ 5 bug, patched (December 2026).**
> - **The bug:** closing a queue whose Redis had been unreachable since the
>   queue was created could leave a rejection unhandled. A connection that
>   never became ready failed after `close()` had removed its listeners. BullMQ
>   then re-emitted the failure as an `error` with no listener, which throws.
> - **Why it matters:** the server has no `unhandledRejection` handler, so Node
>   would end the process partway through shutdown. `closeApplicationResources`
>   closes the queues and then the database pools.
> - **The fix:** `patches/bullmq@5.79.3.patch` backports BullMQ 6's fix, which
>   emits only when something is listening. No 5.x release has it (checked up to
>   5.81.6). When upgrading bullmq, drop the patch for 6, or redo it for
>   another 5.x. pnpm refuses an install whose patch matches no installed
>   version (`ERR_PNPM_PATCH_NOT_APPLIED`), so an upgrade cannot lose it
>   silently.
> - **The proof:** the last test in `jobQueue.redisNeverAnswers.test.ts` fails
>   without the patch. It was found because the close test failed once in ten
>   runs on an overloaded machine.
>
> **Not proven:** production's Redis; a failover to a replica; and a Redis that
> answers slowly rather than not at all.
>
> Never add a queue call outside these bounds, never treat a refused enqueue
> as proof the work will not run, and never await a Redis probe before
> `server.listen`.

---

## 11. Environment Variables — Full Reference

See `docs/env.example.md` for the complete annotated list. Critical variables for production:

```bash
# Database
DATABASE_URL=mysql://...                    # Main ReconcileAI DB

# Woodcore (Fineract test tenant)
WOODCORE_DB_HOST=203.123.87.130
WOODCORE_DB_PORT=3306
WOODCORE_DB_USER=reconcileai
WOODCORE_DB_PASSWORD=<from Woodcore team>
WOODCORE_DB_NAME=fineract_default

# LLM — SET THIS to activate Claude (replaces Manus Forge)
DIRECT_LLM_API_KEY=sk-ant-api03-...
DIRECT_LLM_API_URL=https://api.anthropic.com   # base URL; /v1/messages appended automatically
DIRECT_LLM_MODEL=claude-sonnet-5
DIRECT_LLM_PROVIDER=anthropic                   # optional; auto-detected when omitted

# Job queue (durable reconciliation runs + webhooks)
# Unset → in-process fallback, EXCEPT the `requireDurable` Shopify queues, which refuse (§10).
# Set → BullMQ (durable, multi-instance).
REDIS_URL=redis://...                            # provisioned on Railway (confirmed 2026-10-06); keep it set

# Auth (magic-link) — email/magic-link is implemented
JWT_SECRET=<generate 64-char random string>
APP_URL=https://www.reconcileaiafrica.com       # used to build magic-link URLs

# File Storage (Cloudflare R2 recommended)
AWS_ACCESS_KEY_ID=...
AWS_SECRET_ACCESS_KEY=...
AWS_REGION=auto
AWS_ENDPOINT_URL=https://<account>.r2.cloudflarestorage.com
AWS_BUCKET_NAME=reconcileai-storage

# Email (magic-link sign-in, invites, CFO reports, alerts, owner notices)
# Without these, ALL email is a safe no-op (logged, never throws).
RESEND_API_KEY=re_...
EMAIL_FROM=noreply@reconcileaiafrica.com
EMAIL_FROM_NAME=ReconcileAI
OWNER_EMAIL=ops@reconcileaiafrica.com           # owner/system notifications; falls back to EMAIL_FROM

# Manus-specific (DO NOT set in production — these are Manus-injected)
# BUILT_IN_FORGE_API_KEY  ← Manus only
# BUILT_IN_FORGE_API_URL  ← Manus only
# VITE_FRONTEND_FORGE_API_KEY  ← Manus only
# OAUTH_SERVER_URL  ← Manus only
# VITE_OAUTH_PORTAL_URL  ← Manus only
```

---

## 12. Deployment — Railway (production) at reconcileaiafrica.com

**Production runs on Railway**, serving `https://www.reconcileaiafrica.com/`. DNS is managed
via Cloudflare. The app is a standard Node.js application, so it also runs on any
Node-compatible host (Render, Fly.io, DigitalOcean App Platform, AWS App Runner, Google
Cloud Run, or a self-managed VPS) — Railway is simply the current production choice.

### How Railway deploys it (see `railway.json`)

- **Builder:** Nixpacks; **build command:** `pnpm build`
- **Pre-deploy:** `pnpm db:migrate` — **migrations run automatically on every deploy**
- **Start:** `pnpm start`
- **Health check:** `/api/healthz` (liveness; returns 200 while the process is alive)
- **Restart policy:** ON_FAILURE, up to 10 retries
- Deploys trigger automatically on push to `main`.

> **Migration safety (learned the hard way):** migrations are **append-only**. Never
> re-number an already-applied migration — doing so has broken a Railway deploy before
> (`ER_TABLE_EXISTS`). Add a new migration file; never renumber an old one.
>
> **The one narrow exception: an UNAPPLIED migration whose objects already exist.**
> Hit three times now (0090, 0091). DDL reaches production outside the runner, so the
> table is there while `__drizzle_migrations` holds no row for it. Drizzle applies by
> the journal `when` watermark, so that migration is retried on *every* deploy and dies
> on its own objects — a permanently broken deploy that adding a new migration cannot
> fix, because the failing one still runs first.
>
> Amending it is then legitimate, because append-only protects migrations that have
> been **applied** so histories cannot diverge — and this one is applied nowhere, so
> there is no history to protect. Only under all three conditions:
>
> 1. **Verify it is recorded in no environment** before touching it. Query the target:
>    `SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 5` and
>    confirm the migration's `when` is absent. Do not infer this from the error text.
> 2. **Guard idempotently, not destructively.** `CREATE TABLE IF NOT EXISTS`; for
>    separate `CREATE INDEX` statements use the information_schema + `PREPARE` guard —
>    never `CREATE INDEX IF NOT EXISTS`, a TiDB extension MySQL 8.0 rejects with
>    `ERROR 1064` (guarded by `server/migrationIntegrity.test.ts`). A fresh database
>    must receive byte-identical DDL; diff it with the guard stripped to prove that.
> 3. **Record the deviation in the migration file itself**, with the evidence, so the
>    next reader finds the reasoning rather than an unexplained rewrite.
>
> This is remediation, not licence. The real fix is upstream — DDL should never reach
> production outside `pnpm db:migrate` (see the `db:push` warning below).

### Application Build

```bash
# Install dependencies
pnpm install

# Build frontend and backend (Vite for client, esbuild for server)
pnpm build

# Start production server
pnpm start
# equivalently: NODE_ENV=production node dist/index.js
```

**Build output:**
- Frontend: `dist/client/` (static assets served by Express)
- Backend: `dist/index.js` (bundled Express + tRPC server; entry is `server/_core/index.ts`)

**Port:** The server reads `PORT` from the environment (defaults to 3000). Never hardcode the port — hosting platforms inject it at runtime.

### Environment Variables
Set all variables from Section 11 in your hosting platform's environment/secrets panel before deploying. The most critical ones that will cause startup failures if missing:
- `DATABASE_URL` — main ReconcileAI database
- `JWT_SECRET` — session signing (generate a 64-character random string)
- `DIRECT_LLM_API_KEY` — Anthropic API key (without this, LLM features fail silently)

### DNS Configuration for reconcileaiafrica.com

DNS is managed in Cloudflare and points at the Railway deployment. Reference config:

**Option A — CNAME (for platforms that provide a hostname, e.g. Railway, Render, Fly.io):**
```
Type: CNAME
Name: @  (or reconcileaiafrica.com)
Target: <your-platform-provided-hostname>  e.g. reconcileai.up.railway.app
Proxy status: Proxied (orange cloud)
```

**Option B — A Record (for VPS or fixed IP deployments):**
```
Type: A
Name: @
Value: <your-server-IP>
Proxy status: Proxied (orange cloud)
```

**www (production hostname):**
```
Type: CNAME
Name: www
Target: reconcileaiafrica.com  (or the Railway hostname)
Proxy status: Proxied
```

**SSL:** Cloudflare handles TLS termination automatically when proxy is enabled. Set SSL/TLS mode to **Full (strict)** in the Cloudflare dashboard.

### Recommended Hosting Platforms (in order of preference)

| Platform | Best for | Notes |
|---|---|---|
| **Railway** | Simplest deployment, automatic GitHub deploys | Connect GitHub repo, set env vars, deploy in < 5 min |
| **Render** | Free tier available, auto-deploys from GitHub | Set `pnpm build` as build command, `pnpm start` as start command |
| **Fly.io** | Low-latency, close to Nigerian users (has Johannesburg region) | Requires `fly.toml` config file |
| **DigitalOcean App Platform** | Straightforward, predictable pricing | Good for production workloads |
| **Self-managed VPS (DigitalOcean Droplet / Hetzner)** | Full control, cheapest at scale | Use PM2 for process management, Nginx as reverse proxy |

### Self-Managed VPS Deployment (Nginx + PM2)

If deploying to a VPS (Ubuntu 22.04):

```bash
# 1. Install Node.js 22 and pnpm
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs
npm install -g pnpm pm2

# 2. Clone and build
git clone https://github.com/Infinity-AI-Africa-Limited/reconcileai.git
cd reconcileai
pnpm install
pnpm build

# 3. Set environment variables
cp docs/env.example.md .env
# Edit .env with production values

# 4. Start with PM2
pm2 start dist/index.js --name reconcileai
pm2 save
pm2 startup  # auto-start on reboot

# 5. Nginx reverse proxy config
# /etc/nginx/sites-available/reconcileaiafrica.com
server {
    listen 80;
    server_name reconcileaiafrica.com www.reconcileaiafrica.com;
    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
    }
}

# 6. Enable SSL with Certbot (if not using Cloudflare proxy)
sudo certbot --nginx -d reconcileaiafrica.com -d www.reconcileaiafrica.com
```

### Database
The application uses MySQL (Drizzle ORM). In production, use a managed MySQL service:
- **PlanetScale** (serverless MySQL, generous free tier)
- **TiDB Cloud** (MySQL-compatible, current dev DB)
- **Railway MySQL** (simplest if already on Railway)
- **AWS RDS MySQL** or **Google Cloud SQL** (enterprise)

After setting `DATABASE_URL`, run migrations:
```bash
pnpm db:migrate
```

> **Every session on the app database runs in UTC (since 2026-10-14).** drizzle
> writes `timestamp` columns as zone-less UTC strings and reads them back as UTC,
> while MySQL interprets such strings in the *session* zone. Until this was fixed,
> correctness depended on the server's default being UTC. That held for TiDB Cloud
> and CI, but not for an on-premise bank MySQL in local time, where every write
> and every `DEFAULT now()` read shifted by the offset.
>
> `createAppPool` (`server/dbSession.ts`) issues `SET time_zone = '+00:00'` as the
> first statement on each new connection. **Every pool on `DATABASE_URL` must come
> from it, tests included.** `server/dbSessionGate.test.ts` fails CI on a pool opened
> any other way, in server code or its tests. Until 2026-11-05 it skipped tests,
> and six database tests had drifted onto raw sessions.
>
> - **Exceptions are listed in the gate with their reason.** `woodcoreDb.ts` is
>   Woodcore's own database. `dbSession.db.test.ts` proves the pin, so it needs an
>   unpinned session.
> - **Statements that share session state need one connection.** A migration's
>   `SET @var` and `PREPARE` are an example. Take one connection from the app pool
>   with `getConnection()`. Never rely on `connectionLimit: 1`, which keeps the
>   reliance hidden.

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
>
> ✅ **This is now a control, not a warning (PR #115).** `db:push` runs
> `scripts/guardLocalDb.ts` first, which refuses unless `DATABASE_URL` names a
> host that is *provably* local — loopback or `host.docker.internal`. There is
> **no override**, for production or anything else. CI is unaffected
> (`127.0.0.1`); Railway and on-prem are unaffected (both use `db:migrate`).
>
> The rule the guard follows is worth reusing: **enumerate what is provably
> safe and refuse the rest.** Three review rounds each found the same bug in a
> different disguise, because every earlier version classified what was
> *dangerous* — an override, then a production hostname list that a trailing
> dot walked past, then `db`/`mysql` sitting in the allow-list where any DNS
> entry could claim them. A dangerous set can always be re-spelled; a safe set
> cannot.

> ⚠️ **`scripts/` inherits the same hazard, and how badly depends on whether
> the script reads `.env`.** The local `.env` holds the production
> `DATABASE_URL`, so anything that loads it targets the live database *by
> default* — `archive-orgless-legacy.mjs`, `drain-unattributable-exceptions.mjs`
> and `check-migration-drift.mjs` via `import "dotenv/config"`, and
> `seed-fs-demo.mjs` by reading the file directly. The rest need
> `DATABASE_URL` already exported, which is normal during production
> maintenance and automatic in a Railway shell — quieter, not safe.
>
> Before adding a script that writes, decide which of these it is and say so in
> its header:
>
> | | Control | Example |
> |---|---|---|
> | Never legitimate against a real tenant | refuse on a proven property | `seed-fs-demo.mjs` — requires segment `financial_services` **and** a name containing `(Demo)`; dry-run unless `--commit` |
> | Only legitimate in one deployment | allow-list that deployment's signal | `bootstrap-admin.mjs` — refuses unless `DEPLOYMENT_MODE=on_premise`, **before** it opens a connection |
> | Deliberate production maintenance | refuse to repeat itself | `archive-orgless-legacy.mjs` — aborts if its archive table already exists |
>
> `bootstrap-admin.mjs` mints a **super_admin** and prints a working sign-in
> link, and re-promotes an existing user with the same address. Until it was
> gated, its only condition was `DATABASE_URL` being set — so an operator with
> production credentials already exported, creating an on-prem admin, had
> nothing distinguishing that from granting platform-wide admin on the live
> product. Tests in
> `scripts/bootstrapAdminGuard.test.ts` run the real script and assert it
> refuses *without opening a socket*. `scripts/**/*.test.ts` is in the vitest
> `include` list — check a new test is actually collected, or it is decoration.

### Background Jobs
The durable job queue is **built** (`server/jobQueue.ts`): reconciliation runs and webhook
delivery are queued with retry-safe artifact reset and a boot sweep for orphaned runs.
- **`REDIS_URL` unset** → in-process retry queue (fine for a single instance and on-prem), except
  the `requireDurable` Shopify queues, which refuse to run (§10).
- **`REDIS_URL` set** → BullMQ (durable, survives restarts, safe across multiple instances).

The BullMQ path activates the moment `REDIS_URL` is provisioned, with no code change.
**Production has it (confirmed 2026-10-06; `/api/health` → `durability: "confirmed"`).** Keep
it: the Shopify connector requires it (§10), and so does running more than one instance.

**A timer that acts on production data by itself runs only where that
database is its own.** Credentials prove nothing about where a process runs: a
laptop's `.env` holds production's, and a Railway PR or staging environment
copies them. So `server/deployedService.ts` holds three allow-lists, with no
override, and each gated loop logs why it did not run (`not started:`, or
`not seeded:` for the template seeds).

| Rule | Runs in | Gates |
|---|---|---|
| `deployedProductionService` | The deployed service: `NODE_ENV` and `RAILWAY_ENVIRONMENT_NAME` both `production`. Never under test or on premise | The platform's own work: the demo timeline roll; the SHOPLINE poll, daily batch and webhook reconciler (§2B.7), which share `server/scheduledChain.ts`, so a schedule built on it inherits the gate; the Shopify order backstop and privacy recovery loop. A bank's install has no Shopify or SHOPLINE store |
| `deployedProductionServiceOrOnPremise` | That service, or an on-premise install's built server (`DEPLOYMENT_MODE=on_premise` with `NODE_ENV=production`) | The product's loops, which a bank's own install needs: the scheduler, SFTP and bucket polling, SLA alerts, the exception-workflow due monitor |
| `databaseOwnedHere` | Either of those, or a database on this machine (loopback, `host.docker.internal`) | First-boot defaults: the global template seeds (`seedGlobalDefaultsAtBoot`) and the guest-demo prewarm |

- **Why the product loops need it.** A due scheduled task's run advances its
  `nextRunAt`. SFTP polling archives or deletes each file it ingests on the
  tenant's server, and bucket polling does when the source says to. The due
  monitor escalates overdue exceptions and can withdraw their approvals, and the
  SLA monitor emails the owner. Started elsewhere against production's
  database, each takes production's work and does it from unmerged code. Until
  December 2026 the due monitor asked only for `NODE_ENV=production`, which
  `pnpm start` sets on any machine.
- A Railway PR environment with a database of its own gets no seeds and no
  prewarm: nothing proves that database is not production's. The first guest
  sign-in seeds the demo there.
- **`server/deployedServiceLoops.test.ts` ratchets it.** Every file that calls
  `setInterval` is listed with the gate it calls, or why it needs none. Only
  their own module and SHOPLINE onboarding may name a template seed. So a new
  loop fails CI until someone decides where it runs. It does not see a
  `setTimeout` chain or a BullMQ delayed-job chain.
- **Not gated, by decision: the BullMQ workers.** `createQueue` builds a worker
  for every queue, at boot and on first enqueue, and development and on-premise
  installs need them, so a boot gate would close one path of several. The
  control is an owner-side rule: **no non-production environment holds
  production's `REDIS_URL` or `DATABASE_URL`.**
  - A worker on production's Redis takes production's jobs, and its environment
    can enqueue into them. Whether Railway PR environments copy production's
    `REDIS_URL` is not verified from the repository.
  - The same rule is the only control on request-driven writes: a dev server
    pointed at production writes there on every request it serves.
  - A per-environment queue prefix was rejected: renaming an environment would
    strand the jobs Redis holds, GDPR privacy jobs among them.
- **Moving production off Railway's `production` environment turns off every
  loop above**, scheduled reconciliations, SFTP ingestion and Shopify privacy
  dispatch among them. So does running a deployment that is neither (a second
  cloud deployment, say). After any change to the service's environment, search
  its boot log for `not started:` and `not seeded:`.
  - That production's environment is named `production` is not verified from
    the repository. The demo timeline roll checks the name first, so its boot
    log answers it. `[demo-timeline] rolling …`, or `not started: switched off
    by DEMO_TIMELINE_ROLL_MINUTES`, means it is. `not started: not the deployed
    production service (…)` means it is not, and names what it saw.

---

## 13. Prototype Gaps — Now Mostly Closed

These were the PRD features missing from the original prototype. Most are now shipped:

1. **Real authentication** — ✅ email/magic link live. Google OAuth2 / Microsoft Entra pending (per-org opt-in, Section 5).
2. **Fineract REST API connector** — 🔴 still pending; Woodcore still uses direct DB access.
3. **Background job queue** — ✅ built and live on BullMQ in production (`server/jobQueue.ts`; Redis confirmed live 2026-10-06).
4. **Email delivery** — ✅ Resend integration live (magic links, alerts, CFO reports).
5. **Billing** — 🟡 SHOPLINE Tier 1 is App-Store-managed (no Stripe needed there); general subscription billing still pending.
6. **Full test suite** — ✅ broad Vitest coverage across engines, routers, and reports.
7. **CI/CD pipeline** — ✅ GitHub Actions (`.github/workflows/ci.yml`), incl. the RLS tenant-scoping ratchet.
8. **Lapo MFB connector** — 🟡 8-source channel pack shipped ahead of docs (formats config in `shared/lapoSources.ts`); awaiting real samples + SFTP creds.

**Also shipped since the prototype** (not in the original list): the full SHOPLINE Tier 1
retail vertical (§2B), Uganda / Bank of Uganda report pack + 22-category taxonomy,
mobile-money reconciliation engine, live regulator portal + ISO 20022 (camt.053) ingest,
one-click evidence-pack export (PDF + CSV), ERP export, the on-prem / air-gapped deployment
pack (`deploy/`, `ml/`), and the public ROI calculator at `/roi-calculator`.

---

## 14. Open Questions for the Production Team

1. **Woodcore MySQL access:** Can the `reconcileai` MySQL user be granted from `%` (any host) rather than a specific IP? Or should we migrate to the Fineract REST API?
2. **Lapo MFB data format:** What CBS does Lapo run? What is the transaction export format (CSV, API, SFTP)?
3. **Hosting platform:** Rocket.new, Railway, Render, or self-hosted? This affects the background job strategy.
4. **Database in production:** Stay on TiDB (MySQL-compatible) or migrate to PostgreSQL?
5. **Multi-region:** Is data residency in Nigeria required for CBN compliance?
6. **Stripe pricing tiers:** What are the final subscription tiers and prices per institution type?
7. **Woodcore partnership:** Is there a formal reseller or referral agreement with Woodcore?
8. **Who controls the production database credential?** During the October 2026 outage
   (every database-backed path failing with `ER_ACCESS_DENIED_ERROR` from 2026-10-26),
   Manus Support reported that production's database is a Manus-managed TiDB instance
   whose password Manus changed on 2026-10-23, leaving Railway's `DATABASE_URL` stale.
   Not verified from this repository. If confirmed, §3 and §12 should say so:
   production would depend on a third party that can change its credential without notice.

---

## 15. Manus → Claude Collaboration Workflow

### How New Features Arrive from Manus

Manus (the AI prototyping agent) builds new features, improvements, and fixes on **feature branches** and submits them as **Pull Requests** against `main`. Claude's job is to:

1. Pull the PR branch
2. Review and harden the code for production
3. Merge to `main` once satisfied

**Manus never merges its own PRs.** Merging is always Claude's responsibility.

### Branch Naming Convention

All Manus-authored branches follow the pattern:
```
manus/<short-description>
```
Examples: `manus/lapo-poc-upload-tracking`, `manus/exception-age-tracker-ui`

### What to Expect in Every Manus PR

Each PR body will contain:
- **Summary** — what was built and why
- **Changes** — file-by-file list of what changed
- **Testing** — TypeScript error count (always 0), test pass count, manual verification notes
- **Notes for Claude** — specific items to harden, env vars needed, demo-only code to remove, known edge cases

### Claude's Review Checklist for Manus PRs

Before merging any `manus/*` branch, verify:

| Check | What to look for |
|---|---|
| **TypeScript** | Run `npx tsc --noEmit` — must be 0 errors |
| **Tests** | Run `pnpm test` — all must pass |
| **No Manus-specific code** | Remove any `BUILT_IN_FORGE_*` references, Manus OAuth calls, or sandbox-only hacks |
| **Demo/POC code isolation** | POC pages (`/salad-africa-poc`, `/lapo-poc`, `/woodcore-poc`) are intentionally public and demo-only — do not add auth gates unless instructed |
| **LLM calls** | Confirm all `invokeLLM()` calls will work with `DIRECT_LLM_API_KEY` (Anthropic) in production |
| **Database migrations** | If new tables/columns were added, confirm migration files exist in `drizzle/`. Generate them with `drizzle-kit generate` **against a dev database** — never `pnpm db:push` while `DATABASE_URL` points at production (see §12) |
| **S3 file keys** | Any new file upload must go through `server/storage.ts` — never store bytes in DB columns. `storagePut()` returns a presigned download URL at write time; **`storagePutPrivate()` is the right one when no bearer URL should exist**, and is required for anything holding customer data (privacy exports). See §16 |
| **Secrets** | No hardcoded API keys, tokens, or credentials in any file |
| **Router size** | If `server/routers.ts` grew, check if it should be split into `server/routers/<feature>.ts` |

### Handling Greptile Reviews (applies to EVERY PR, not just `manus/*`)

**Work Greptile's findings to green, proactively.** Do not wait to be handed
each comment one at a time. When a review lands on a PR — yours or anyone's —
read every finding, fix what is valid, and keep going until the review status is
green. A finding that is stale or wrong is *answered on the thread with
evidence*, not silently skipped; "not valid" is a conclusion that has to be
shown, and the PR should never be left sitting on an unaddressed review.

**Read the T-Rex Logs and the accompanying artifacts too, not just the summary
comment.** The inline findings are the headline; the logs and artifacts carry the
reasoning and the evidence behind them, and they routinely contain detail the
summary drops. Reviewing only the comment means acting on a conclusion without
its argument — which is how a stale or misattributed finding gets "fixed" twice,
or a real one gets waved away.

> ⚠️ **Known access gap (2026-08-11).** T-Rex Logs are not reachable from the
> GitHub REST API. The `Greptile Review` check exposes only a pass/fail
> conclusion and a `details_url` of `https://greptile.com/`; there are no inline
> comments, artifacts, or log links in the API payload, and nothing in this repo
> references T-Rex. They live in the Greptile dashboard (app.greptile.com). So
> **ask the owner to paste them, or for the dashboard link**, rather than
> reporting the review as fully examined from GitHub alone. Say plainly which
> parts were read and which were not.

**Before concluding a finding is already fixed, verify against the PR head** —
the working tree is shared and branch heads move. Check that the fixing commit is
an ancestor of the current head, and that nothing has touched the file since.
Findings arrive anchored to `original_commit_id`, so GitHub re-renders them
against the latest commit and a fixed issue can look live indefinitely.

**Check that the review is a review.** Greptile posts a `COMMENTED` review even
when it has nothing to say — including a trial-credit-limit notice, which is what
PR #68 received twice while appearing to have been reviewed. A review body
matching `/credit limit|upgrade your plan/i` means **no review happened**; report
that rather than treating the PR as reviewed.

**Once Greptile has reviewed a PR, don't replace its description.** Greptile
writes its summary into the description itself, between `<!-- greptile_comment -->`
and `<!-- /greptile_comment -->`, and writes it again only at its next review, such
as after a new commit. Replacing the description deletes the summary. Copying the
block back does not work from a Claude session: the session's GitHub connection
rewrites HTML and some links in a description, so the block arrives garbled. Post
later evidence, such as CI results, as a comment on the PR instead.

Learned on 2026-12-05 on #251: adding CI results to its description deleted the
summary, and copying it back garbled it.

**A green Greptile review now unblocks a merge by itself (observed 2026-12-04).**
Greptile now submits `APPROVED` reviews, and GitHub counts them toward the
approving review `main` requires. On 2026-12-04, every open PR against `main`
that was up to date with it read `mergeable_state: clean` if Greptile had
approved it, and `blocked` if not, even with `Tests` green. So **no human
approval stands between a green PR and a merge.** Only the rule that the owner
approves merges does.

- This replaces the 2026-08-11 reading. Greptile then submitted `COMMENTED`;
  `main` required 1 approving review plus `Tests`, with `enforce_admins: true`;
  and a merge was refused with 405 *"At least 1 approving review is required"*.
- Not tested by merging, deliberately. `clean` is GitHub saying it would accept
  one.
- Every PR is authored by `MistaRichMan`, the owner's account, Claude's and
  Manus's included, and GitHub forbids approving your own PR. So the owner
  cannot approve these PRs himself, and requiring a human review would leave
  them unmergeable. How to restore a structural check is the owner's decision.

The practical consequence is unchanged: **prepare the PR, drive CI and the
review to green, then hand off.** Never merge because GitHub would allow it.

Re-derive this rather than trusting the reading above, which changes without
notice. The protection endpoint answers 403 to Claude sessions, so read the
required checks, then each PR's state:

```bash
gh api repos/Infinity-AI-Africa-Limited/reconcileai/branches/main --jq .protection
```

```bash
gh api repos/Infinity-AI-Africa-Limited/reconcileai/pulls/248 --jq .mergeable_state
```

### GitHub Remotes

| Remote name | Repository | Notes |
|---|---|---|
| `origin` (Primary) | `Infinity-AI-Africa-Limited/reconcileai` | Canonical repo; Claude reads and merges PRs here |
| `mirror` | `MistaRichMan/reconcileai` | Kept at par |

**Dual-push rule:** every commit is pushed to **both** `origin` and `mirror` — keep them at
par. Stage files explicitly (never `git add -A`); the working tree is shared with the Manus
sandbox.

> ⚠️ **Not at par today, and Claude cannot reach `mirror` (2026-11-04).** Manus reported
> mirror `main` 29 commits behind `origin` (in #215). GitHub refuses Claude sessions
> access to `MistaRichMan/reconcileai` (the Claude GitHub App is not installed there, or
> the repository is not in its selection), and a session that holds `origin` cannot attach
> a second repository named `reconcileai` either. Mirror branches and merges are the
> owner's until that changes. `origin` is authoritative: do not assume parity.

### What Manus Does NOT Build via PR (commits directly to `main`)

- GitHub sync merges (`git merge -X theirs mistarichman/main`) — these are already Claude's production code coming in
- Manus checkpoint commits — internal sandbox state
- Hotfixes to Manus-only demo/POC pages that do not touch production server code

---

## 16. Coding Conventions

- **TypeScript strict mode** — no `any` types, no `ts-ignore`
- **tRPC for all API calls** — never introduce Axios or raw fetch wrappers in the frontend
- **Drizzle ORM for all DB queries** — never write raw SQL strings in application code (exception: Woodcore direct queries via `woodcoreQuery()`)
- **shadcn/ui for all UI components** — import from `@/components/ui/*`
- **Optimistic updates** for list mutations — use `onMutate`/`onError`/`onSettled` pattern
- **UTC timestamps** everywhere — convert to local timezone only at display layer
- **S3 for all file storage** — never store file bytes in the database. Upload
  through `server/storage.ts`, and pick the helper by whether a download
  credential should exist at all:
  - `storagePut()` — uploads **and returns a presigned GET URL** to its caller.
    For an object the caller is about to hand to whoever asked for it.
  - `storagePutPrivate()` — uploads and returns the key only, with
    `Cache-Control: no-store`. **Use this for anything holding customer or
    tenant data** (privacy/GDPR exports, evidence packs). The flow persists the
    key and authorises each later read before calling `storageGet()` for a
    short-lived presign, so no bearer URL exists between writing and a proven
    read. Reaching for `storagePut()` here mints a credential nothing needs.

  Neither is "the required helper" over the other — the requirement is that
  bytes go to object storage rather than a DB column. A review finding that
  reads the rule as `storagePut()`-only is wrong; this was raised on PR #160
  and withdrawn.

  **A file holding a tenant's data goes through `putTenantObject()`**
  (`server/tenantStorage.ts`, since PR #200). It keys the file under
  `org/<tenant>/` — the tenant whose DATA it is, not the uploader's own
  organisation — and refuses a tenant that is being deleted. Shop redaction
  erases a tenant's files by listing that prefix, so a file keyed by a user id
  (the old `exports/<userId>/` layout) is one erasure cannot find.
  Every such upload is aborted after `TENANT_UPLOAD_DEADLINE_MS`, counted from
  before the tenant check, and shop redaction leaves storage alone until that
  long (plus a margin) after it first ran. So no upload that saw the tenant
  active can land after its folder was listed — do not lengthen the deadline
  without the wait. `server/storageUploadGate.test.ts` fails CI when other
  code names `storagePut`/`storagePutPrivate` or loads the S3 SDK; a file that
  legitimately must is listed there with its reason.
- **Split routers** when any router file exceeds 150 lines — use `server/routers/<feature>.ts`
- **Vitest tests required** for every new procedure and engine function
- **A test that needs a real Redis goes in a file named `*.redis.test.ts`**, and
  skips when `REDIS_URL` is unset. CI's Tests job runs the full suite without
  Redis, then runs every `*.redis.test.ts` file, and only those, in a step that
  sets `REDIS_URL`. Not for the whole job: production code picks its queue
  backend from `REDIS_URL`, and some tests behave differently when it is set
  (the Tests job in `.github/workflows/ci.yml` names them).
  - **CI fails unless every test ran** (`.github/scripts/testRunReport.ts`). The
    full suite may skip only tests in `*.redis.test.ts` files, and the Redis step
    may skip nothing. So a real-Redis test in a file named anything else fails CI
    instead of never running. Three such files did, unnoticed, until December 2026.
  - Run them locally against a throwaway Redis on loopback, never a shared one.
    The maintenance tests also insist on `RECONCILEAI_TEST_REDIS_URL`, set to the
    same exact `redis://127.0.0.1:<port>`:

    ```bash
    REDIS_URL=redis://127.0.0.1:6379 RECONCILEAI_TEST_REDIS_URL=redis://127.0.0.1:6379 pnpm test:redis
    ```
- **Never use `&&` for conditional rendering in JSX** — use a ternary with an
  explicit `null`. `{count && <X/>}` renders a literal `0` when `count` is `0`,
  because `0` is falsy but still a valid React child. The bug only appears on the
  empty state, which is exactly where it is least likely to be tested.
  ✅ `{count > 0 ? <X/> : null}` ❌ `{count && <X/>}`
  ([why](https://dev.to/maafaishal/avoid-operator-for-conditional-rendering-in-react-2de))
- **Predicates are named for what they COMPARE, not what they show** —
  `isCorporateB2B(segment)`, never `showsPilotReadiness(segment)`. The caller
  names the intent: `const showPilotReadiness = isCorporateB2B(segment)`. This
  keeps the reason a surface is hidden readable at the point of hiding, and keeps
  the predicate reusable for the next decision about the same thing.
- **Pages render; hooks decide.** A page component should not compute business
  rules (thresholds, eligibility, compliance verdicts). Put the rule in a pure
  function under `client/src/lib/` (which is where the vitest config collects
  client tests from), compose it in a hook, and let the page consume the result.
- **Tests read as behaviour** — `describe("when <situation>", …)` +
  `it("should <expected outcome>", …)`. The describe/it pair should explain the
  scenario before anyone reads the assertions.

---

## 17. Do Not Change These

The following are stable foundations that should not be modified without explicit instruction:

- `drizzle/schema.ts` — table structure (add columns/tables, do not rename or drop)
- `drizzle/` migrations — **append-only**; never renumber an applied migration
- `server/_core/` — framework plumbing (context, auth, LLM helper, env, server entry)
- `client/src/lib/trpc.ts` — tRPC client binding
- `client/src/_core/hooks/useAuth.ts` — auth state (drives off `auth.me`; there is **no** `AuthContext.tsx`)
- `client/src/contexts/PortalContext.tsx` — super-admin portal context switcher
- `drizzle/woodcore_schema.ts` — Fineract table mirrors (read-only, do not modify)
- The four-portal architecture (`organizations.segment` enum and portal context switcher)

---

## 18. Secret Hygiene — Standing Rule and Incident Log

**Standing rule: never paste a real credential into a tracked file, a chat message, or a
document.** Reference secrets by variable name only. They belong in the Railway environment
and GitHub Actions secrets, nowhere else. A secret that has been written down anywhere else
is compromised and must be rotated — there is no "it was only internal" exception.

**`origin` is a public repository** (verified 2026-11-04): anything committed is published.
Keep credentials, connection strings, provider support links, raw logs and customer data
out of this file and out of Git.

**Incident log (four occurrences, all avoidable):**

| Date | Secret | How |
|---|---|---|
| 2026-07-19 | SHOPLINE APP Secret | Pasted into CLAUDE.md in plaintext; committed to git history on **both** remotes. Redacted since, but permanently in history. Rotation unavailable while the app is in Draft (§2B.9) |
| ~2026-08-01 | Prod `JWT_SECRET` | Pasted in plaintext by Manus in a session summary; commit `ec01519` was "remove leaked secret" |
| 2026-08-02 | **Rotated** `JWT_SECRET` **and** new `CRON_SECRET` | Pasted in plaintext by Manus into *Manus Session Summary Report.docx* — i.e. the rotation performed to fix the previous leak was itself leaked in the document announcing it |
| 2026-08-04 | `CRON_SECRET` — **leading characters only** | Quoted in a chat message while confirming the Woodcore secret had been updated. A prefix is still secret material (§2B.9b makes the same point about app-secret prefixes), so it is logged. **Materially smaller than the three above** — a short prefix of a long random value does not meaningfully narrow a search. Assessed as low severity; rotation judged disproportionate to the exposure, and the §19 pre-customer rotation supersedes it. Recorded so the pattern stays visible: a status update never needs to carry any part of the value — "updated to match Railway" says everything |

**Why `JWT_SECRET` specifically is a full compromise, not just a signing key:**
- HS256 key for the `app_session_id` cookie → forges a session as **any user, including `super_admin`**
- `encryptionKey()` in `tokenStore.ts` is `sha256(JWT_SECRET)` → decrypts every stored SHOPLINE
  OAuth token in `sl_connector_tokens`
- Fallback for the `x-sync-secret` cron header

**Owner decision, 2026-08-02 — ACCEPTED RISK (do not re-raise as an open item).**
The owner has chosen **not** to rotate again following the third incident, on the basis
that the document was never published and has been destroyed. Recorded, not disputed.
Residual exposure to weigh if circumstances change: the values also appeared in the
session transcript that accompanied the document. Rotate if that transcript is ever
shared, exported, or retained somewhere untrusted — or if any anomalous `super_admin`
session or SHOPLINE token use is observed. Future sessions should treat this as a logged
decision and raise it again only on new evidence.

**Rotation runbook (order matters) — for whenever rotation does happen:**
1. Generate the new value **directly in the Railway dashboard**; never let it transit a chat,
   a document, or a file.
2. Set a dedicated `CRON_SECRET` so `syncAuthorized` never falls back to `JWT_SECRET`, then
   mirror it into **one** GitHub Actions secret also named `CRON_SECRET` — the master key
   should never sit in GitHub's secret store.

   Both scheduler workflows now read `secrets.CRON_SECRET` first, falling back to their
   legacy per-workflow secret (`SHOPLINE_SYNC_SECRET`, `WOODCORE_SYNC_SECRET`). Once
   `CRON_SECRET` exists in GitHub, delete the two legacy secrets — **a rotation then
   touches exactly one value in each system, which is the point.**

   > ⚠️ **Two secrets holding one value IS the drift surface, and it is why the Woodcore
   > mirror broke.** Earlier revisions of this runbook named only `SHOPLINE_SYNC_SECRET`.
   > The 2026-08-02 rotation followed it exactly, so SHOPLINE kept working while the
   > Woodcore sync began returning 403 and the mirror sat stale for three days — surfaced
   > only by a GitHub failure email, not by any alert.
   >
   > Consolidation narrows the surface; it does not eliminate manual copying. The real fix
   > is a managed secret store (Doppler / Vault / GitHub OIDC) where a rotation propagates
   > without anyone re-typing a value anywhere.
   >
   > ✅ **DONE for the schedulers (owner picked option B, 2026-08-11).** Both workflows now
   > authenticate with a **GitHub Actions OIDC token** — minted per run, signed by GitHub,
   > verified server-side against its JWKS *and its `repository` claim*
   > (`server/_core/githubOidc.ts`). There is no long-lived value to copy, so this class of
   > drift cannot recur on these endpoints. `CRON_SECRET` is kept as a second path for
   > callers that cannot mint a token: Railway Cron, and on-premise deployments where
   > `DEPLOYMENT_MODE=on_premise` blocks the egress verification needs.
   >
   > ⚠️ `GITHUB_OIDC_REPOSITORIES` is the security boundary. A valid OIDC token proves only
   > that *some* repository issued it; without the allow-list any GitHub user could trigger
   > a production sync. Unset **disables** OIDC — it never means "allow everyone".
   >
   > Still open: Doppler/Vault for the wider estate (~40 env vars). OIDC solves the
   > schedulers, not `DATABASE_URL`, the Anthropic key, or the SHOPLINE app secret.
   >
   > Before rotating, re-derive the consumer list rather than trusting this one:
   > `grep -rn "secrets\." .github/workflows/`
3. Rotating invalidates all sessions (everyone re-authenticates by magic link) **and makes
   existing SHOPLINE tokens undecryptable** — they were encrypted under the old key.
4. Immediately reconnect OAuth on both dev stores, or syncs fail with token-decrypt errors
   that look like a regression but are expected.

---

## 19. FIRST-CUSTOMER GO-LIVE GATE — raise these before any real client is onboarded

**Owner instruction (2026-08-03): surface this checklist the moment it looks like
the first real customer is about to go live.** Three items were consciously
deferred while the platform had only demo and dev tenants. They are cheap now
and expensive once real client data is in the system. Do not wait to be asked —
raise them proactively.

**Added 2026-08-04:** a fourth item of a different kind — Tier A email inbound is
code-complete but **not receiving mail**, deferred on cost. See §19.4.

**Added 2026-11-04:** a fifth, and a hard blocker for the first real SHOPLINE
merchant — SHOPLINE `shop/redact` erases nothing. See §19.5.

### Trigger signals — if ANY of these appear, work through §19 first and report

- The owner says "go live", "launch", "first customer", "first client", "onboard
  <name>", "production customer", or similar.
- A SHOPLINE App Store submission is approved, or a real merchant installs the app.
- A new `organizations` row appears that is **not** a demo/dev tenant — i.e. the
  name does not contain "Demo", and it is not `SL_RECONCILEAI`/`SL_RECONCILEAI_DEV`
  or `INFINITY_AI`. (Cheap check: `SELECT id, name, segment, onboardingChannel,
  createdAt FROM organizations ORDER BY createdAt DESC LIMIT 10`.)
- A real bank/PSP/courier SFTP credential or bucket source is configured — those
  tables were empty as of 2026-08-03, so the first non-empty row is a signal.
- Anyone asks about pilot readiness, contract signature, or Woodcore/LAPO
  conversion from POC to paid.
- Anyone asks for, demos, or sells **email forwarding** of settlement/payout
  files — that channel is built but inert (§19.4), and must not be presented to
  a customer as working until a real delivery has been observed.

> **Owner decision (2026-10-27): the Shopify App Store submission is NO-GO** until its
> remaining release gates are complete, and its scope stays read-only order-evidence
> reconciliation. Do not submit it or describe it as ready for submission.

### The three items

**1. Rotate `JWT_SECRET` and `CRON_SECRET` — the only unmitigated security item.**
Both were printed in plaintext in a Manus session document (§18). The owner
accepted the risk on 2026-08-02 on the basis that the document was never
published and has been destroyed — a reasonable call **while the only tenants
are demo/dev**. That calculus changes the moment a real institution's data is
behind that key: `JWT_SECRET` forges a session as any user including
`super_admin`, and decrypts every stored SHOPLINE OAuth token. Generate in the
Railway dashboard only, never transcribe, then reconnect OAuth on both dev
stores immediately (rotation makes existing tokens undecryptable — expected, not
a regression). Runbook: §18.

**2. ~~Decide what happens to the orgless legacy rows.~~ DONE — ARCHIVED 2026-08-11.**
Owner chose *archive*. `scripts/archive-orgless-legacy.mjs` moved every row with
no owning tenant out of the live tables in 59 seconds:

| Table | Archived | Live after |
|---|---|---|
| `transactions` | 35,036,289 | 85,499 |
| `matches` | 15,300 | 1,093 |
| `exceptions` | 701 | 41 |
| `distributors` | 44 | 0 |

Verified after: zero org-less rows remain in any live table, every tenant kept its
data (org 1 → 85,496, org 60001 → 3), all twelve indexes survived the swap, and
`AUTO_INCREMENT` continues above the archived ids so none can be reused. Health
checks green.

> ⚠️ **The measured count was 35.0M, not the 57.3M this section claimed.** The
> older figure came from a 2026-08-03 note and was never re-measured. Prefer a
> fresh `COUNT(*)` over any number written down here.

**⏭ FOLLOW-UP OWED TO THE OWNER — raise this proactively.** Archiving preserved
the rows; it did **not** reclaim the ~11 GB. They now sit in `*_legacy_archive`
tables the application never reads. **The permanent fix the owner asked for is to
DROP those tables**, and they asked to be reminded at the right time rather than
doing it immediately.

*The right time:* on or after **2026-09-10** (30 days of confirmed normal
operation), or sooner if storage cost bites — and in any case revisit it at the
first-customer gate above. Dropping is irreversible and there is deliberately no
script for it — confirm a backup first.

**How to recover archived rows, if it ever comes to that.**
`transactions_legacy_archive` is a full copy of the table *as it stood at
02:05 on 2026-08-11* — 35,121,788 rows, including the 85,499 that are also live.
The other three archives hold legacy rows only.

> ⚠️ **It is a snapshot, not a mirror, and the difference grows every day.**
> Renaming it back over `transactions` is a true rollback only in the minutes
> after the run. Do it later and it silently discards every row written since —
> which is real tenant data, and exactly the failure this whole exercise was
> meant to avoid.
>
> Recover by **INSERT, not by rename**: copy the wanted rows out of the archive
> into the live table. Their ids cannot collide — archived ids are all
> ≤ 36,379,947 and live inserts continue above that — so the two merge cleanly.

> **Same family, measured 2026-08-08 — 44 misfiled `distributors` rows.** 30 sit on
> the financial-services demo tenant (org 1, created 2026-04-12) and 14 under
> `organizationId` 0, which is no tenant at all (demo-marked, created 2026-05-18).
> Since PR #64 the registry is corporate-B2B-only, so **none of them is reachable
> through the UI** and none leaks: org 0 is not a tenant, and a bank can no longer
> open the registry.
>
> **Recommendation: fold these into the decision above rather than relocating
> them.** Moving them to BrightGoods was considered and rejected on the evidence:
> every transaction naming them (29,892 rows) is itself `organizationId IS NULL`,
> i.e. part of the same legacy pool. Relocating would hand the corporate-B2B demo a
> 44-name registry whose transactions are invisible to it — a demo that looks
> populated and reconciles nothing, which is worse than an empty one. Whatever is
> decided for the 57.3M rows should cover these 44.

**3. Close the `matches` / `exceptions` tenancy gap.**
Both tables lack an `organizationId` column, so their writes cannot be scoped
directly and are reached only through a parent job/transaction. They are the two
entries allow-listed for that reason in `server/tenancyRatchet.test.ts`, and the
last structural gap of the class that produced four separate cross-tenant
defects in one session (PRs #25, #31, #32, #34). Remediation — add the column,
backfill from the parent, then scope the writes and remove the allow-list
entries — is tracked in `docs/security/RLS_AUDIT.md`.

### 19.4 Finish Tier A email inbound — code-complete, NOT receiving (deferred on cost)

**Owner decision, 2026-08-04: deferred until funds allow.** Recorded, not
disputed — the blocker is a $20/month plan, not an engineering problem.

**The blocker.** Resend's free plan allows exactly **one** domain, and that slot
is taken by the root `reconcileaiafrica.com` (outbound: magic links, alerts, CFO
reports). Receiving on `inbound.reconcileaiafrica.com` requires registering the
subdomain as a **separate** domain entry, which needs **Resend Pro ($20/mo)**.

**Already true (verified independently, 2026-08-03 — do not re-verify from scratch):**
- MX `inbound.reconcileaiafrica.com → inbound-smtp.eu-west-1.amazonaws.com` (pri 10)
  is live and propagated in GoDaddy. The root domain's Mailgun MX is untouched.
- `RESEND_WEBHOOK_SECRET` and `EMAIL_INBOUND_DOMAIN` are set on Railway.
- PR #37 is deployed; `POST /api/webhooks/email/inbound` answers **401** to an
  unsigned request — the route is live and failing closed.
- Migration 0077 applied; `email_ingestion_sources` and `email_ingestion_logs`
  exist and are **empty**. No delivery has ever arrived, accepted or rejected.

**To finish (~10 minutes once the plan is upgraded):**
1. Upgrade Resend to Pro → https://resend.com/settings/usage
2. Add `inbound.reconcileaiafrica.com` as a **new domain** in Resend
3. Enable **receiving** on that domain entry
4. Resend emits an MX record — the same `inbound-smtp.eu-west-1.amazonaws.com`
   value already in DNS, so no DNS change should be needed
5. Wait for status `verified`, then send one test email from Gmail to any
   `settle-…@inbound.reconcileaiafrica.com` and confirm a row lands in
   `email_ingestion_logs` (an unconfigured address logs `unknown_address` — that
   is a **pass**: it proves MX → Resend → webhook → signature → database)

> ⚠️ **Env vars being set is NOT proof, and the product says so itself.**
> `emailIngestion.inboundStatus` reports readiness from EVIDENCE, not
> configuration: `unconfigured` → `unproven` → `receiving`, where `unproven`
> means "configured, but nothing has ever arrived". Because
> `EMAIL_INBOUND_DOMAIN` and `RESEND_WEBHOOK_SECRET` are already set while the
> subdomain was never registered for receiving, **production will sit on
> `unproven`**, and the Email Forwarding screen carries a banner saying exactly
> that until step 5 above succeeds. Read the banner as the live status of this
> item. The only thing that flips it is a row in `email_ingestion_logs`.

### 19.5 SHOPLINE shop erasure — NOT BUILT (blocks the first real SHOPLINE merchant)

SHOPLINE's `shop/redact` (sent about 48h after an uninstall) uninstalls the
store and cancels its subscription, but **erases none of the shop's data**:
its users, transactions, files, and its stored webhook payloads, which hold
its customers' names and addresses. Shopify's equivalent is built
(`connectors/shopify/shopRedaction.ts`); SHOPLINE's is not.

**Since 2026-11-04 the gap is at least honest and visible:**
- The request is recorded as `received` (open), not `completed`.
- The owner is emailed on receipt, and again by every daily SHOPLINE batch
  while any request is open (`connectors/shopline/gdprDeadlines.ts`).
- Before that, such requests were recorded `completed` with a note claiming a
  scheduled purge that did not exist.

Design, open questions (a reinstall inside the 48h window; the dev tenant the
reviewer link points at) and the read-only query for the falsely-completed
rows: `docs/security/SHOPLINE_SHOP_ERASURE.md`. A request that arrives before
the erasure ships must still be met within 30 days of receipt.

### Why these three and not a longer list

Everything else found in the 2026-08-02/03 hardening sweep is fixed, deployed
and covered by tests or a CI ratchet. These are the only items knowingly carried
forward, and each was deferred on the explicit basis that no real customer data
existed yet. That premise expires at first customer. §19.4 is a different class —
a finished feature waiting on a $20/month spend — and is listed here because it
shares the same trigger and the same failure mode if it is forgotten: a channel
that looks configured and ingests nothing.

---

*Last updated: 2026-08-04 | Live in production on Railway at https://www.reconcileaiafrica.com/*
*SHOPLINE Tier 1 (Phase 1) merged & live. Engineering owned by Claude Code; features contributed by Manus via PR.*
*Owner: Richard Anwanakak, Infinity AI Africa Limited*
