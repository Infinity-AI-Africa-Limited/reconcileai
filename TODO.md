# Durable investigation outcomes

- [x] Detailed architecture: SQL authority, immutable input, state machine, transaction boundaries, leases/fences, outbox, retry and unknown outcomes, version compatibility, authorization and release separation documented in `docs/execution/DETERMINISTIC_ARCHITECTURE.md`.
- [x] Deterministic completed-job review-pack workflow: persisted steps and attempts, checkpoints, bounded retries and deadline, no model calls/source mutation/financial decision; immutable resume and cancellation tested.
- [x] Durable store: tenant-bound idempotent admission, atomic aggregate/projections/events/outbox, conflict detection, rollback and persisted recovery demonstrated on isolated synthetic SQL. Twelve real MySQL tests passed through the private no-network socket.
- [x] Application API: disabled-by-default and explicit tenant/actor enrollment, fresh scope/access/source checks, no query writes or import/startup side effects, no production memory fallback.
- [x] Explicit worker/outbox: required durable queue, at-least-once delivery deduplication, fencing and safe resource closure; no automatic startup registration. Production scheduling and runtime behavior remain an activation gate.
- [x] Supervision workspace: existing dashboard routes/nav, list and run details, summary/evidence/timeline, freshness-aware server-confirmed controls; acknowledgment never financial approval or resolution. Static/type and helper/nav/route checks passed; authenticated live rehearsal was not run.
- [x] Review handoff: three incremental feature branches and draft authoritative PRs, exact tests and limitations, no direct main change. Private-mirror push/CI remains blocked pending fresh approval. Claude hardening and owner merge remain pending.
- [ ] Production migration/activation, live pilot, model assistance, full financial-decision binding and later expansion remain NOT RUN and separately approved; Release 1/key/Shopify gates unchanged.

## Final offline evidence

The execution acceptance suite passed **467 tests across 19 files**, including the 12 isolated MySQL cases. Application TypeScript, registered-test TypeScript, affected-client lint and compile-only client/server build passed. The independent review's stale-prerequisite P1 was fixed, checked in 12 independent scenarios and covered by 15 new service regressions.

The broad offline suite ran before the last correction: 5,521 passed, 147 skipped and six failed. The one feature duplicate-key ratchet failure was corrected and its affected selection passed. Five database-absent module failures reproduced on untouched main. That broad suite was not rerun with production configuration. The execution-specific acceptance above is the final focused result.

No production database, migration, model, paid adapter, merge, deployment or private-mirror CI was executed by this implementation.
