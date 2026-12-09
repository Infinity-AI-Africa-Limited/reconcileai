# Durable investigation outcomes

- [ ] Detailed architecture: SQL authority, immutable input, state machine, transaction boundaries, leases/fences, outbox, retry and unknown outcomes, version compatibility, authorization and release separation documented.
- [ ] Deterministic completed-job review-pack workflow: persisted steps and attempts, checkpoints, bounded retries and deadline, no model calls/source mutation/financial decision; tested immutable resume and cancellation.
- [ ] Durable store: tenant-bound idempotent admission, atomic aggregate/projections/events/outbox, conflict detection, rollback and persisted recovery demonstrated on isolated synthetic SQL.
- [ ] Application API: disabled-by-default and explicit tenant/actor enrollment, fresh scope/access/source checks, no query writes or import/startup side effects, no production memory fallback.
- [ ] Explicit worker/outbox: required durable queue, at-least-once delivery deduplication, fencing and safe resource closure; no automatic startup registration.
- [ ] Supervision workspace: existing dashboard routes/nav, list and run details, summary/evidence/timeline, freshness-aware server-confirmed controls; acknowledgment never financial approval or resolution.
- [ ] Review handoff: incremental feature branches/PRs, tests and limitations, no direct main change, mirror blocked pending budget approval if needed.
- [ ] Production migration/activation, live pilot, model assistance and later expansion remain NOT RUN and separately approved; Release 1/key/Shopify gates unchanged.
