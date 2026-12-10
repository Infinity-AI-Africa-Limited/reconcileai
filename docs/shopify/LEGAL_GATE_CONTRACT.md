# Shopify legal gate contract — inactive candidate

This candidate supplies a bounded legal release and merchant-acceptance contract. It supplies no approved legal text, approval, merchant identity, contract-signing authority or release permission. `SHOPIFY_LEGAL_REGISTRATION.enabled` is permanently false in this candidate. No router, bootstrap, install flow, client route, production configuration or migration registers it.

## Exact release and approvals

A release pins a version, canonical UTC effective/expiry interval, source SHA/tree and configuration SHA-256. It pins the individual version and exact UTF-8-byte SHA-256 for the notice, Terms, DPA, completed schedules and Level 1 answers. The digest is SHA-256 of recursively key-sorted compact JSON; arrays preserve their order. The artifact reader must return those exact final bytes. No trimming, rendered-prose equivalence, normalization or draft substitution is allowed. Each artifact is nonempty and at most 1 MiB.

The scope contract is limited to Shopify Scope A, `read_orders`, the 60-day order window, 90-day terminal-financial eligibility, view-only cases, no funds movement, no onward model processing and no launch billing. These are contractual boundaries to enforce in other components, not evidence that all runtime egress or disposition is already controlled.

Every D1–D6 requires one legal and one Richard acceptance: twelve records, no duplicated/missing decision. Each record authorizes publication and merchant acceptance for the exact release digest, carries an opaque `PRV-…` private reference and current, unrevoked UTC interval. Legal and Richard must resolve to distinct current subjects through a trusted private authority verifier. Request-supplied names, roles, booleans or GitHub agent use of the owner's identity cannot implement that verifier. No attestation/submission, merge, deployment or recovery permission is inferred from those two permissions.

## Merchant acceptance and source authentication

The default service authenticator is the existing `authenticateShopifyEmbeddedRequest` with `freshness: "live"`: signed Shopify shop/staff identity, active source store and fresh current-staff order access. It never accepts a caller's store, organization, merchant, installation, actor, authority or timestamp. Order access and installation alone do not confer contract-signing authority.

A separate approved private authority record must bind that source identity to an authorized merchant, store, installation and signing actor. It must supply current authority/revocation and an authority revision, plus exact source Shopify ID and `claimedAt`. The SQL adapter locks current release, then organization, source store, private actor and challenge. Source inactive, redacting or changed-installation state refuses. Every store-local read/write pins both store and organization; identifiers are exact and opaque. Current release/authority replacement writers must acquire the same row locks.

A server-generated UUID challenge binds the exact release digest, merchant/store/installation, staff/actor and authority revision. It expires after five minutes. Acceptance requires the returned challenge ID, exact release version/digest and explicit `agree: true`. Unknown input fields refuse. Server UTC acceptance and receipt insertion share one transaction with conditional NULL-to-consumed nonce update. Replays and stale versions/actors/installations refuse; failed insertion rolls consumption back.

The JSON merchant receipt contains the historical pinned release, actor/installation binding and server UTC acceptance. The service exports it only after current source authentication and private merchant authority checks. Exports are `no-store`, exclude private legal approval records and state that they grant no current access. Withdrawals append a separate revocation, retain the historical receipt, and fail the current-acceptance check. A new release requires a new challenge and explicit acceptance. Revoked actors cannot read or accept; approved support must provide any alternate historical-copy route.

## SQL and publication prerequisites

`legalSqlSchema.ts` declares metadata tables only; no legal document file bytes are stored in SQL. It is outside the application's configured schema exports. There is no migration, pool creation, authority issuer or production adapter selection. Scripted SQL tests prove generated tenant predicates, lock order, replay CAS and modeled rollback, not live MySQL/TiDB isolation, query plans or migration execution.

Production remains blocked pending exact D1–D6 decisions; genuine independent approvals; approved final prose/schedules; private authority/custody integration; durable installation-generation issuance/rotation on reinstall and transfer; approved statement/lock deadlines and cancellation; reviewed migration, indexes and retention/deletion/restore treatment for authority/challenge/receipt/revocation records; live isolated adapter concurrency tests; and separately reviewed wiring to every protected route, worker, install/activation and public policy route. `claimedAt` is an additional source fence, not a substitute for a durable installation-generation writer. A passed legal-slice check returns `grantsFeatureActivation: false`; other release gates remain mandatory.

The optional `createShopifyDpaHandler` is not mounted. Missing configuration returns 503 with static unapproved wording. Valid publication serves only hash-verified final DPA bytes as UTF-8 plain text, never HTML/draft prose. It neither records acceptance nor claims installation is assent. Production `/privacy`, `/terms` and a future `/dpa` must all be pinned through the reviewed publication adapter before registration. The current client pages are unchanged by this workstream.

Approval/artifact reads have three-second wait deadlines; SQL transactions rely on approved backing driver/server deadlines. A timed-out read may continue underneath, so reader implementations must release/cancel resources. No timed-out mutation is run in the background by this service.

## Offline verification

Use the matching existing dependency link. These commands run finite local tests, not the app, migrations, provider calls or paid CI:

```sh
env -i PATH=/home/ubuntu/.nvm/versions/node/v22.13.0/bin:/usr/bin:/bin HOME=/tmp NODE_ENV=test \
  node node_modules/vitest/vitest.mjs run --config tools/shopifyLegal.vitest.config.ts

env -i PATH=/home/ubuntu/.nvm/versions/node/v22.13.0/bin:/usr/bin:/bin HOME=/tmp NODE_ENV=test \
  node node_modules/typescript/bin/tsc -p tools/shopifyLegal.tsconfig.json
```

The dedicated Vitest config selects an empty environment directory. All approval/authority/artifact fixtures are synthetic test-only values. The production and targeted checks require no credentials. Parent integration should add the new test files to the existing tests typecheck ratchet and compose independent legal, privacy, model, runtime, recovery and reviewer holds; do not interpret this candidate as authority to start or activate the app.
