# Durable investigation outcomes

- [x] Detailed architecture: SQL authority, immutable input, state machine, transaction boundaries, leases/fences, outbox, retry and unknown outcomes, version compatibility, authorization and release separation documented in `docs/execution/DETERMINISTIC_ARCHITECTURE.md`.
- [x] Deterministic completed-job review-pack workflow: persisted steps and attempts, checkpoints, bounded retries and deadline, no model calls/source mutation/financial decision; immutable resume and cancellation tested.
- [x] Durable store: tenant-bound idempotent admission, atomic aggregate/projections/events/outbox, conflict detection, rollback and persisted recovery demonstrated on isolated synthetic SQL. Twelve real MySQL tests passed through the private no-network socket.
- [x] Application API: disabled-by-default and explicit tenant/actor enrollment, fresh scope/access/source checks, no query writes or import/startup side effects, no production memory fallback.
- [x] Explicit worker/outbox: required durable queue, at-least-once delivery deduplication, fencing and safe resource closure; no automatic startup registration. Production scheduling and runtime behavior remain an activation gate.
- [x] Supervision workspace: existing dashboard routes/nav, list and run details, summary/evidence/timeline, freshness-aware server-confirmed controls; acknowledgment never financial approval or resolution. Static/type and helper/nav/route checks passed; authenticated live rehearsal was not run.
- [x] Review handoff: three incremental feature branches and draft authoritative PRs, exact tests and limitations, no direct main change. The three original mirror heads and their standard CI completed on 10 December. Claude hardening and owner merge remain pending.
- [ ] Production migration/activation, live pilot, model assistance, full financial-decision binding and later expansion remain NOT RUN and separately approved; Release 1/key/Shopify gates unchanged.

## Final offline evidence

The execution acceptance suite passed **467 tests across 19 files**, including the 12 isolated MySQL cases. Application TypeScript, registered-test TypeScript, affected-client lint and compile-only client/server build passed. The independent review's stale-prerequisite P1 was fixed, checked in 12 independent scenarios and covered by 15 new service regressions.

The broad offline suite ran before the last correction: 5,521 passed, 147 skipped and six failed. The one feature duplicate-key ratchet failure was corrected and its affected selection passed. Five database-absent module failures reproduced on untouched main. That broad suite was not rerun with production configuration. The execution-specific acceptance above is the final focused result.

No production database, migration, model, paid adapter, merge or deployment was executed. The separately approved later publication completed one standard CI attempt on each original mirror head.

## Model-budget component outcomes — 10 December 2026

- [x] Atomic spending control: shared tenant-period and per-run cost/token/call limits; stable idempotent invocation reservation; dispatch-before-provider checkpoint; verified settlement; unknown holds without time-based release; undispatched-only release; observed overage preserved.
- [x] Model-compatible contract: separate versioned diagnose/draft activities, minimized immutable tenant evidence envelope, restricted model routes, bounded strict JSON outputs, evidence/numeric checks and provider/model/prompt/adapter/usage/price provenance; no deterministic model recomputation.
- [x] Coordinator: injected synthetic provider, no import/startup I/O; bounded timeout/abort; no blind retry; accounting independent of output validity/current lease; stale/cancelled responses never accepted; receipt and accounting persisted together.
- [x] Synthetic verification: independent MySQL reservation contention and rollback/restart behavior, fake-provider races and malformed-output cases, application/test types and compile-only build. No production configuration or paid model calls.
- [ ] Claude hardening, owner merge and operational activation remain pending. The tested additive review branch has exact parent/limitations for authoritative draft handoff. Private-mirror publication requires a new CI budget; do not reuse an earlier approval.

## Model-budget final offline evidence

The final isolated execution acceptance passed 641 tests across 26 files, including 174 new component tests and 30 actual isolated MySQL tests (18 new budget cases). Application and registered-test TypeScript, repository lint, compile-only client/server build and diff checks passed. All five independently reproduced findings were corrected; the independent fix verification passed 153 tests. No real model, production access, registered migration, route/startup activation or deployment was performed.
