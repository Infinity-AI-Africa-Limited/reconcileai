# Deterministic durable investigation implementation

Build an additive, disabled-by-default investigation layer on authoritative main 4efaac2. Reuse completed reconciliation results without invoking legacy whole-job reset. The first objective is a completed-job review pack, not financial resolution, autonomous matching, a model agent or external execution.

## Architecture and state

SQL owns the committed run aggregate. Steps, attempts and evidence are tenant-scoped projections updated in the same transaction; execution events/outbox preserve replay and dispatch. BullMQ is mandatory for enabled durable dispatch; there is no production memory fallback. No import starts a queue, connection, migration or activity.

Run states: queued -> running -> queued/needs_review -> completed after human pack acknowledgment. Pause requests stop new dispatch; safe checkpoints become paused. Resume revalidates scope, input, versions, lease and deadline. Cancellation fences late commits and preserves history. blocked/failed retain explanation. An unknown dispatched attempt is not a success; only the explicitly pure deterministic adapter can safely replay it.

Compare-and-swap revisions, tenant predicates, immutable snapshot digests, persisted owner leases and monotonic fence tokens guard transitions. Persist attempts before dispatch; do no external work in SQL transactions. State, checkpoint, event and outbox changes commit together. Queue completion is not domain success.

## Increment boundaries

1. Contracts, deterministic core/activity adapters, additive Drizzle declarations and unregistered SQL review candidate. Focused synthetic unit tests. No runtime registration.
2. SQL store, service, tenant/actor enrollment, protected tRPC routes, explicit durable worker/outbox integration and isolated MySQL recovery tests. No startup changes or migration application in production.
3. Supervision inbox/detail/timeline/evidence and server-confirmed controls in existing React dashboard. No financial approvals or closures; existing exception workflow remains authority.

Branches and PRs are stacked review increments, never changes to main. Mirror push/CI waits for fresh budget approval. No deploy, live database, secret handling, Shopify changes or model calls. Production pilot and full roadmap later phases remain separately gated.

## Project structure

shared/durableExecution.ts: DTOs and version identity. server/execution/: reducer, activities, repository, source reader, service and worker. server/routers/execution.ts: authenticated scoped API. drizzle/execution_schema.ts and docs/execution/SCHEMA_REVIEW.sql: additive schema candidate. client/src/pages/Investigations.tsx plus presentation helper: supervision. docs/execution/: architecture and operating handoff.

## UI design

Use existing ReconcileAI dashboard visual language, typography, controls and spacing. No new branding or illustrations. A persistent tenant/run header separates execution state from financial outcome. Inbox prioritizes work needing human attention. Evidence and timeline remain available across reloads. Labels state the exact effect: pause investigation, resume investigation, cancel investigation and acknowledge review pack. Display disabled/denied/error/stale states distinctly; never simulate thinking or optimistic completion.

## Model-contract increment — 10 December 2026

Implement `docs/execution/MODEL_BUDGET_ARCHITECTURE.md`: atomic SQL tenant-period/per-run accounting with one reservation per invocation, unknown-call holds, and independent typed model completion validation without recomputation. Compose these through an injected asynchronous coordinator and synthetic providers. Keep the original pure workflow unchanged; no routes, startup, real adapters or registered migrations. Test competing reservations through independent local MySQL connections, plus timeout, stale-result, invalid-output, duplicate-receipt and unknown-recovery cases. Use compile-only checks in a clean environment. The new branch was created from fresh authoritative main and fast-forwarded through the explicit unmerged #260–#262 dependency, not merged into main. Mirror publication requires new cost approval.
