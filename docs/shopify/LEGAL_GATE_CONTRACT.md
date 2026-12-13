# Shopify legal gate contract — inactive candidate

This candidate supplies a bounded legal release and merchant-acceptance contract. It supplies no approved legal text, approval, merchant identity, contract-signing authority or release permission. `SHOPIFY_LEGAL_REGISTRATION.enabled` is permanently false in this candidate. No router, bootstrap, install flow, client route, production configuration or migration registers it.

## Exact release and approvals

A release pins a version, canonical UTC effective/expiry interval, source SHA/tree and configuration SHA-256. It pins the individual version and exact UTF-8-byte SHA-256 for the notice, Terms, DPA, completed schedules and Level 1 answers. The digest is SHA-256 of recursively key-sorted compact JSON; arrays preserve their order. The artifact reader must return those exact final bytes. No trimming, rendered-prose equivalence, normalization or draft substitution is allowed. Each artifact is nonempty and at most 1 MiB.

The scope contract is limited to Shopify Scope A, `read_orders`, the 60-day order window, 90-day terminal-financial eligibility, view-only cases, no funds movement, no onward model processing and no launch billing. These are contractual boundaries to enforce in other components, not evidence that all runtime egress or disposition is already controlled.

Every D1–D6 requires one acceptance from each approver role, `legal` and `business_owner`: twelve records, no duplicated or missing decision. The roles are named for what they do, so a delegate or a new owner needs no schema change. Each record authorizes publication and merchant acceptance for the exact release digest, carries an opaque `PRV-…` private reference and a current, unrevoked UTC interval. Each role is answered by one subject across all six decisions, and the two roles by distinct subjects, through a trusted private authority verifier. Request-supplied names, roles, booleans or GitHub agent use of the owner's identity cannot implement that verifier. No attestation/submission, merge, deployment or recovery permission is inferred from those two permissions.

## Merchant acceptance and source authentication

The default service authenticator is the existing `authenticateShopifyEmbeddedRequest` with `freshness: "live"`: signed Shopify shop/staff identity, active source store and fresh current-staff order access. It never accepts a caller's store, organization, merchant, installation, actor, authority or timestamp. Order access and installation alone do not confer contract-signing authority.

A separate approved private authority record must bind that source identity to an authorized merchant, store, installation and signing actor. It must supply current authority/revocation and an authority revision, plus exact source Shopify ID and `claimedAt`. For a signer's action, the SQL adapter locks current release, then organization, source store, private actor and challenge. Source inactive, redacting or changed-installation state refuses. Every store-local read/write pins both store and organization; identifiers are exact and opaque. Current release/authority replacement writers must acquire the same row locks.

A server-generated UUID challenge binds the exact release digest, merchant/store/installation, staff/actor and authority revision. It expires after five minutes and can be used only by the person it was issued to. Acceptance requires the returned challenge ID, exact release version/digest and explicit `agree: true`. Unknown input fields refuse. Server UTC acceptance and receipt insertion share one transaction with conditional NULL-to-consumed nonce update. Replays and stale versions/actors/installations refuse; failed insertion rolls consumption back.

An installation holds at most one current agreement per release. While one stands, a further acceptance refuses with `already_accepted` and leaves its challenge unused. After a withdrawal, a new release or a reinstall, the merchant can accept again.

The JSON merchant receipt contains the historical pinned release, actor/installation binding and server UTC acceptance. The service exports it only after current source authentication and private merchant authority checks. Exports are `no-store`, exclude private legal approval records and state that they grant no current access. Withdrawals append a separate revocation and retain the historical receipt; withdrawing again returns the first revocation unchanged. A new release requires a new challenge and explicit acceptance. Signers whose authority is revoked or expired cannot request a challenge, accept, export or withdraw; approved support must provide any alternate historical-copy route.

**Who may withdraw is an owner decision.** As built, any current signer for the merchant may withdraw the merchant's agreement, not only the person who accepted it. That is the recommended rule, because the agreement is the merchant's and the person who accepted may have left. If only the accepting person should withdraw, `revoke` must also compare the receipt's actor with the caller's.

## The merchant-level check

`assertCurrentAcceptance({ storeId, organizationId })` answers whether a store's current installation is bound by the current release. It is for protected routes and workers, so it takes the tenant pair they already hold and needs no session and no signer. The agreement is the merchant's: any signer's acceptance binds the merchant, and a later change to that person's authority does not undo it. A withdrawal, a new release, a reinstall (a new Shopify shop id or claim time), an inactive or redacting store, or an organization being deleted each make it refuse. It uses plain reads and takes no lock. A passed check returns `grantsFeatureActivation: false`; other release gates remain mandatory.

## Verifying the release

The approval authority and the artifact store are calls outside the database. They are never made while a store lock is held: a request verifies the release first, then takes the lock and confirms the stored record is unchanged, digest for digest, approvals included. A record replaced in between refuses with `legal_release_held`, and the caller tries again.

A verification of one stored record is reused for at most five minutes (`LEGAL_RELEASE_VERIFICATION_TTL_MS`), and never past the release's or any approval's expiry. Any change to the stored record verifies again. So an approval withdrawn at the authority, with no change to the record, takes effect within five minutes; and at once when an acceptance runs, because acceptance always verifies afresh and a refused verification ends the reuse. Concurrent requests share one verification. A slow verification that started earlier cannot replace the result of a newer one. The DPA handler reuses verifications the same way, so a public page does not reach the authority on every request.

## SQL and publication prerequisites

`legalSqlSchema.ts` declares metadata tables only; no legal document file bytes are stored in SQL. Receipts carry the release digest, Shopify shop id, claim time and acceptance time as indexed columns, copied from the receipt, so the merchant-level check finds a store's current agreement without reading JSON. The schema is outside the application's configured schema exports. There is no migration, pool creation, authority issuer or production adapter selection. Scripted SQL tests prove generated tenant predicates, lock order, replay CAS and modeled rollback, not live MySQL/TiDB isolation, query plans, ordering or migration execution.

Production remains blocked pending exact D1–D6 decisions; genuine independent approvals; approved final prose/schedules; private authority/custody integration; durable installation-generation issuance/rotation on reinstall and transfer; approved statement/lock deadlines and cancellation; reviewed migration, indexes and retention/deletion/restore treatment for authority/challenge/receipt/revocation records; live isolated adapter concurrency tests; and separately reviewed wiring to every protected route, worker, install/activation and public policy route. `claimedAt` is an additional source fence, not a substitute for a durable installation-generation writer.

The optional `createShopifyDpaHandler` is not mounted. Missing configuration returns 503 with static unapproved wording. Valid publication serves only hash-verified final DPA bytes as UTF-8 plain text, never HTML/draft prose. It neither records acceptance nor claims installation is assent. Production `/privacy`, `/terms` and a future `/dpa` must all be pinned through the reviewed publication adapter before registration. The current client pages are unchanged by this workstream.

Approval/artifact reads have three-second wait deadlines; SQL transactions rely on approved backing driver/server deadlines. A timed-out read may continue underneath, so reader implementations must release/cancel resources. No timed-out mutation is run in the background by this service.

## Offline verification

Run from the repository root with dependencies installed. These commands run finite local tests, not the app, migrations, provider calls or paid CI. The empty environment keeps any local `.env` out of the run:

```sh
env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" HOME=/tmp NODE_ENV=test \
  node node_modules/vitest/vitest.mjs run --config tools/shopifyLegal.vitest.config.ts

env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" HOME=/tmp NODE_ENV=test \
  node node_modules/typescript/bin/tsc -p tools/shopifyLegal.tsconfig.json
```

The dedicated Vitest config selects an empty environment directory. All approval/authority/artifact fixtures are synthetic test-only values. The production and targeted checks require no credentials. Parent integration should add the new test files to the existing tests typecheck ratchet and compose independent legal, privacy, model, runtime, recovery and reviewer holds; do not interpret this candidate as authority to start or activate the app.
