# Shopify runtime and private recovery gates

In test mode the app is named ReconcileAI Dev Store (owner decision, 13 December 2026). It is embedded, `read_orders` only, with merchant settlement imports and view-only cases. The production name is a later owner decision. The checker pins the name, so renaming the app means a deliberate change to `tools/shopifyGateEvidence.ts`. No Shopify Payments, write scopes, case approval, model dispatch, launch billing or funds movement is added by this package.

## Source and runtime binding

An accepted review candidate must be bound to its exact commit/tree, build and active configuration, and published notice/Terms/DPA digests. An older green run or installed version does not satisfy a newer tree. The screened runtime contract in `tools/shopifyGateEvidence.ts` checks 21 explicit scenarios. It rejects synthetic results, duplicate/missing scenarios, different builds/configuration/documents and future or older-than-24-hour observations. The 24-hour freshness window is an internal proposed acceptance rule, not a Shopify requirement.

The checker judges every time against the clock of the machine it runs on, and prints that time as `checkedAt`. There is no way to give it another time: a back-dated run would pass evidence that is no longer current, and its output would not show it.

All input receipts must be verified separately in the approved private evidence system. A valid-looking opaque reference is not proof of authenticity. The checker returns `EVIDENCE_READY_FOR_PRIVATE_VERIFICATION`, never deployment or submission authorization. Its input schema has no fields for credentials, customer payloads, private URLs or raw logs, and rejects extra fields at every level: the record, the candidate, each observation.

Within one record, every receipt must name a different item: the runtime record's own receipts, each observation's operator and approval, and every receipt in a recovery record. One reference in two fields, such as an approver who is also the operator, is the one sign of missing separation of duties that a structural check can see. Observations may share receipts with each other, for example one approval for the whole rehearsal.

## Controlled runtime rehearsal

Use two owner-approved synthetic development stores and restricted staff identities. Bind the current installed app and final backend first. Reuse the existing reviewer synthetic CSV/order fixtures. Prove installation and expiring offline-token refresh, signed App Bridge identity, current interactive staff entitlement, store isolation, import/match/mismatch/cases and duplicate input. ID-token identity alone must never authorize data access.

The current authorization candidate permits read reuse for under 60 seconds from check start. Imports, including previews, and manual refresh always perform live checks. The owner must accept the maximum read-revocation lag, and the runtime record carries the receipt of that acceptance (`readRevocationWindowAcceptanceReceipt`). Test refusals against actual Shopify, including HTTP 200 GraphQL errors, `THROTTLED`, `ACCESS_DENIED`, logout, expired tokens and multi-instance behavior. Offline transport replies prove application parsing only.

Prove all three configured compliance subscriptions using Shopify-originated deliveries. Manually triggering the CLI does not prove subscription delivery. Verify invalid HMAC=401, durable admission before any 2xx response, replay, crash/partial-failure recovery, actual owner delivery or redaction disposition, storage-copy handling, expiry, uninstall and reinstall fences. Deadlines: every request is due 30 days after we receive it. For whole-store deletion (`shop/redact`, which Shopify sends 48 hours after the uninstall, per its documentation) we also count 30 days from the uninstall, and the earlier deadline applies. That second count is our own stricter choice, not a Shopify requirement, and it needs a reliable uninstall time. Record any law-based variation through qualified legal review.

The in-process HTTP harness executes Express, raw-body HMAC handling, tRPC, signed synthetic JWTs and the real import/case domain code. Its scripted persistence, queue and provider transport remain substitutions. It does not prove installed Shopify, TLS/browser/App Bridge/CDN, real storage or production SQL/Redis.

## Private recovery execution package

The owner's accepted portable backup AND successful isolated restore remain the Release 1 gate. The drill counts only while it is recent: its export must have finished within the last 30 days (owner decision, 13 December 2026; `RECOVERY_EVIDENCE_MAX_AGE_DAYS`). Counting from the export, the drill's earlier half, keeps the restore inside the same 30 days, and a restore cannot be dated in the future. A drill is costly, so 30 days leaves room for a release to slip without repeating it, while an older drill no longer proves the current data and tools. A quote, provider backup claim or synthetic restore cannot close it. A separate execution approval must precede production access, export, writer shutdown, paid engagement, credential handling, resource creation or restore.

The qualified private operator's first proposal must identify exact scope, fixed price/cap, identities/custody, compatible export tool, consistency method, time limits, isolated target, verification and disposal. The project connection is the supported interface. Do not assume a hosted engine, extend global GC settings or rely on superseded platform snapshot guarantees.

Default consistency proposal: verified writer freeze. Account for Railway and other external workers/producers, Auto publish→off and Manus app→Unpublish, plus the ReconcileAI task/preview during freeze. The operator must verify stop/drain privately through the existing connection; row counts alone do not establish no writes. Do not stop any system until the owner approves the exact maintenance window, fallback and abort conditions.

An independently validated snapshot is a possible alternative only after the private operator establishes compatibility, privileges and limits on the actual service, and the owner accepts the method. Only then may freeze checks be marked not applicable; never PASS for a freeze that did not occur. No unvalidated engine-specific command is prescribed by this package.

Export into encrypted owner-controlled private custody. Treat source content as restricted and do not expose it to AI tasks, chat, tickets, screenshots or Git. Verify zero exit and completion, inventory/schema/counts and material invariants; remove partial failed copies privately. Restore into a distinct empty compatible target with no route, integrations or credentials leading to production. Validate schema, scope/counts, tenant boundaries and invariants. Obtain separate business acceptance of the portable copy and successful isolated restore. Record non-secret opaque receipts only.

Any archive exclusion requires the owner's explicit scope acceptance. Do not silently change the gate to live-data-only or presume provider copies cover the exclusion. Keep credentials and sensitive custody references in the approved private system. Remove the target and export copies according to accepted disposal/retention instructions after verifying recovery evidence remains available privately.

## Decisions still required

Counsel and the owner must approve exact legal versions, actual providers/regions/retention and accountable privacy operators. The owner must separately approve key adoption before the next main merge, the recovery scope/operator/spending/execution, Release 1 and Shopify backend releases, controlled runtime rehearsal and final submission. No part of this package grants those permissions.

Sources: [privacy law compliance](https://shopify.dev/docs/apps/build/compliance/privacy-law-compliance), [protected customer data](https://shopify.dev/docs/apps/launch/protected-customer-data), [submission](https://shopify.dev/docs/apps/launch/app-store-review/submit-app-for-review). Checked 10 December 2026.
