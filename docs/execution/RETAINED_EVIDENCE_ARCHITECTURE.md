# Retained investigation evidence review increment

This increment captures one explicitly admitted, bounded transaction population and replays its original minimized facts from a private immutable artifact. It does not match transactions, call a model, approve an exception, move funds, or introduce another financial-decision system. All dependencies are injected. Nothing is registered with bootstrap, routers, workers, or the Drizzle schema.

The increment was created from fresh authoritative main and developed against integration parent `382a161`. The review branch incorporates the hardened model parent `5eb69bf4e2dd3e0bc8aa3a1b79e17ce8e2bae069` from draft #263 without rewriting it. The existing completed-job source in `server/execution/source.ts` describes result metadata. Completed jobs do **not** contain immutable row membership. No count, date range, channel selection, or inferred job population is accepted as a substitute here.

## Explicit admission authority

`EvidenceAdmissionReader.admitted(tenantId, admissionId)` must resolve a separately approved immutable manifest. The primitive accepts no caller-supplied manifest as authority. Missing admission, missing membership, unrecorded versions, and changed admission all fail closed.

The manifest records an admission ID, tenant, source schema and contract versions, capture time, policy digest, material digest, retention class, expiry, and explicit batches. Each batch records its channel and exact transaction IDs. IDs are positive safe integers. Duplicate batch IDs and duplicate row IDs are rejected, including rows repeated across batches. The maximum is sixteen batches and 256 total rows.

`transactions-minimal/v1` is the source schema version. The injected reader must be configured with the exact approved source-contract version. Neither an empty version nor a legacy placeholder is usable. The policy digest is pinned as admission provenance; this primitive does not author or evaluate reconciliation policy.

The material digest is the existing canonical SHA-256 digest of sorted retained rows. Admission must have observed and approved exactly that material before capture. Capture never recalculates and blesses a replacement digest. The admission capture timestamp identifies that material observation; it is not proof of a database historical snapshot. A future timestamp or expired retention window is rejected. Expiry is exclusive: a read at the expiry time fails.

Production admission creation, approval, persistence, source-version ownership, and policy/retention authorization remain to be integrated. There is no production admission writer in this increment.

## Scoped source capture

`createDrizzleEvidenceSourceReader` receives a lazy database supplier. Importing or constructing it does not obtain a handle, import `server/db`, create a pool, or read data. The current adapter reads `upload_batches` and `transactions` in one repeatable-read transaction using only SELECT operations. It does not request SQL `READ ONLY` mode, which the repository's TiDB compatibility ratchet forbids. Database SELECT-only grants remain a separate activation requirement.

Each batch lookup is scoped by its `organizationId` and `id`. It proves the batch belongs to the admitted tenant and channel. Each transaction query pins `organizationId`, `batchId`, and the admitted `id` list. The cap includes one sentinel beyond the expected count. Exact membership is checked again after projection, so a faulty injected reader cannot supply duplicates, missing rows, extra rows, the wrong batch, or another tenant's row.

The exact source allowlist is tenant ID, batch ID, row ID, channel ID, decimal amount, currency, transaction time, nullable value time, row creation time, and debit/credit direction. Dates become UTC epoch milliseconds. The table amount remains a string until conversion. Raw data, transaction references, customer names, counterparties, descriptions, provider payloads, Shopify lifecycle status, reconciliation status, match IDs, and resolution prose are not selected or retained.

The returned source projection is built explicitly, even if a test driver returns wider objects. The retained row replaces `amount` with `amountMinor`. Rows are sorted by batch ID and row ID, detached, and frozen. Resolution, match, and status changes are outside the material digest. A change to an admitted numeric/time/currency/provenance fact before capture causes `SOURCE_CHANGED`. No source write exists.

## Exact money conversion

Amounts use strict decimal strings and `BigInt`; there is no `parseFloat`, exponent support, rounding, or binary-float scaling. The grammar follows the existing `DECIMAL(18,2)` table contract. Values outside JavaScript's safe integer minor-unit range fail with `DECIMAL_OVERFLOW`. Negative amounts are preserved, and zero is normalized.

The v1 currency allowlist is deliberately limited to NGN and USD, whose minor-unit exponent is two. Other currencies fail closed. Table scale two alone cannot establish a currency's minor-unit exponent. Broader currency support requires a reviewed contract/version change; this code does not guess, rescale, convert currencies, or infer direction from prose.

## Private versioned artifacts and checkpoints

`PrivateImmutableArtifactStore` exposes only create-only writes and exact-version private reads. No storage SDK or implementation for production is included. The locator must be exactly `org/<tenant>/execution-evidence/<32 lowercase hex characters>`. It is opaque and tenant-prefixed. URLs, query strings, bearer tokens, traversal, and arbitrary paths are rejected.

The artifact contains the normalized admitted manifest and sorted retained rows. JSON keys are recursively sorted, encoded as UTF-8, and byte-limited to 256 KiB. The metadata contains the locator, immutable storage version, tenant, SHA-256 byte digest, byte length, retention class, and expiry. Large content stays behind the injected store, not in a database column or execution event.

Capture checks current access before source reads, again before the immutable write, and before its verification reread. It verifies the stored version and bytes before issuing a checkpoint. It also reloads admission and checks access/expiry before returning. A checkpoint contains only admission identity/digest and artifact metadata. It is not yet persisted into the existing execution store.

Replay checks current access before storage. It reloads the authoritative admission and verifies the checkpoint's admission digest. It reads only the named private version and verifies exact tenant, locator, version, length, byte digest, retention class, expiry, canonical encoding, manifest equality, row membership, and material digest. It rechecks admission, access, and expiry before returning.

Replay does not read mutable transaction rows. Later source edits or deletion cannot replace the original evidence. A missing artifact, version, or retention record blocks replay rather than falling back to current rows. Revoked access blocks reread even when the checkpoint was valid at capture.

`createTestMemoryArtifactStore` is explicitly test-only and refuses outside `NODE_ENV=test`. It copies bytes, refuses locator overwrite, and requires an exact version. It demonstrates the injected contract in synthetic tests. It provides no durability, provider object lock, deletion lifecycle, legal-hold enforcement, or production retention guarantee.

## Existing authorization and model boundaries

The primitive obtains the actor through the current `ExecutionSource.actor` gateway and uses the existing `executionAccess` calculation with current enrollment. Capture requires a currently enrolled named operator. Replay allows currently enabled tenant viewers, including read-only viewers, consistent with the existing service. Actor identity is checked as well as tenant membership. Inactive accounts, guests, foreign tenants, tenant shutdown, and enrollment revocation are refused.

These checks bracket asynchronous I/O. A revocation immediately after the final check is not atomically fenced by this standalone primitive. Production admission/checkpoint acceptance needs the existing lifecycle and tenant deletion barriers. An artifact write can complete before a later check refuses publication. Such an unreferenced artifact must be accounted for by the approved retention/erasure and orphan-cleanup design.

`replayForModel` requires an explicit unique selection of one to 64 retained row IDs. It never truncates the population silently. Each item contains an opaque transaction ID, the immutable row content digest, and typed numeric facts for amount and time/provenance IDs. It passes the unchanged `validateEvidence` validator and produces `AuthorizedEvidenceManifest`. No free-form evidence text, model provider, API call, prompt expansion, model-output acceptance, or financial action is added.

## Synthetic checks

Run the bounded suite with no inherited environment or database:

```sh
env -i PATH=/home/ubuntu/.nvm/versions/node/v22.13.0/bin:/usr/bin:/bin HOME=/tmp NODE_ENV=test \
  ./node_modules/.bin/vitest run --config vitest.execution.config.ts server/execution/evidence
```

The test files are `validation.test.ts`, `retained.test.ts`, and `sourceReader.test.ts`. They cover cross-tenant and wrong batch/channel/row scopes, duplicate/missing/extra membership, pre-capture drift, immutable replay after mutable source deletion, current status changes, absent admission/version, retained-content substitution, missing artifact/version, access revocation around I/O, retention expiry, decimal bounds, and the existing model-manifest limit.

The Drizzle suite compiles real predicates with `MySqlDialect` and runs them against a scripted selector. It verifies projections, bound values, ordering, limits, and transaction options. It starts no database. Query-plan performance, real SQL isolation/provider behavior, database grants, and production object storage remain unverified.

`sourceReader.db.test.ts` adds a real SQL proof against prepared loopback MySQL. It is skipped when `DATABASE_URL` is absent or non-loopback. It discards the URL's database and connection options, then uses only the fixed `reconcileai_retained_evidence_synthetic` database. It refuses to create over an existing database. It injects `drizzle(pool)` through the UTC-pinned pool helper and never imports `server/db` or environment files. Its minimal tables prove actual SELECT projection, foreign tenant/batch/membership refusal, amount drift, and stability under match/status/prose changes. The parent executed this suite on the isolated fixture at loopback port 13307.

All four evidence test paths are appended to `tsconfig.tests.json`. No existing test path or production configuration is changed.

The environment-isolated evidence command without a database passed 118 tests and skipped eight SQL cases. The actual loopback run passed all 126 tests across four files, including all eight SQL cases and six target-guard tests. SELECT assertions verify exact tenant, batch and row predicates, projection, bound values and limits. Separate assertions verify repeatable-read setup, commit on success and rollback on membership refusal. These checks cover synthetic MySQL, not production grants or provider-specific performance.

The UTC-session, database-import and TiDB transaction compatibility ratchets passed all 33 tests. The source adapter uses SELECT-only operations in repeatable-read and does not request unsupported SQL `READ ONLY` mode. Application and registered-test typechecks passed during preparation. Final-head combined checks and compile-only builds are recorded in the review handoff.

## Remaining integration and release holds

Before production use, approve the admission authority and its immutable membership/material observation transaction. Integrate metadata checkpoint persistence and idempotent capture recovery with existing execution fencing. Provide a private version-addressable immutable artifact adapter through the approved tenant-storage boundary. Prove retention, residency, encryption, legal holds, expiry, tenant erasure, late-write barriers, private read authorization, bounded I/O, and orphan cleanup. Existing generic private upload helpers alone do not prove version-specific immutable reread or object-lock retention.

Review source database SELECT-only privileges and run isolated real-SQL scope/isolation tests against the then-current schema. Decide migration/index needs only after checkpoint integration is designed. No evidence SQL candidate is necessary for this injection-only increment, and none is registered or applied.

Matching and decision consumption remain in the existing reconciliation and governed exception systems. Production composition, production database access, paid dispatch, deployment and main merges remain outside this review increment. Claude review and Richard's owner-only merge authority remain separate. The key-renewal prerequisite, portable-backup and successful-isolated-restore gates, Release 1 hold, Shopify submission holds, and PRs #244/#245 NEVER MERGE restrictions remain in force.
