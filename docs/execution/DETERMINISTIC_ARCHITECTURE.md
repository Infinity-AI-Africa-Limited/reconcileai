# Deterministic durable execution: architecture and state management

ReconcileAI's execution database owns investigation progress. Redis delivers wake-ups, the worker performs only registered deterministic activities, and the dashboard displays committed state. Queue completion, browser state and model output never establish financial truth.

The first implemented workflow is `completed-job-review/v1`. It captures a minimized snapshot of an already-completed reconciliation job, verifies that snapshot, validates aggregate result structure and prepares an internal review pack. It does not rerun matching, verify underlying payment truth, close exceptions, approve resolutions or call a model. This narrow adapter avoids the legacy whole-job artifact reset path.

## Components and ownership

`shared/durableExecution.ts` defines versioned input, run, step, attempt, evidence and event contracts. `server/execution/core.ts` contains state transitions. It accepts explicit timestamps and identifiers, has no database/network imports and cannot execute tools. `activities.ts` contains the three pure registered activities. The service coordinates these components through an injected repository and source/access adapters.

`execution_runs` holds a bounded serialized aggregate as the recovery authority. Tenant-scoped step, attempt and evidence rows are queryable projections updated with it. Events are append-only; outbox delivery metadata changes separately. This deliberate first-version aggregate design avoids partial updates between steps and checkpoints. Never let a projection become an independent state writer. A later normalized-storage refactor must preserve the repository contract and migrate existing versions explicitly.

The SQL repository locks one tenant/run for each short transition and uses revisions to reject stale results. Admission is unique by tenant/request key and digest. Normalized projections, new immutable events and outbox intents commit in that same transaction. No transaction spans an activity, network call or waiting human.

The application router is disabled by default. An explicit configuration enrolls tenants and named human operators. Role alone, including super-admin, does not activate it. Every API operation and worker invocation reloads current account/tenant eligibility. A read-only account cannot mutate. Query handlers do not create runs, dispatch work or repair state. While no worker has started in the serving process, `access` reports the feature as not running and every operation is refused. The worker's own checks read enrollment and role directly, so a worker that is stopping never blocks a run as access revoked.

## Input identity and immutability

A snapshot includes the owning tenant, completed job ID, aggregate result counts, currency, bounded exception IDs, a material source revision and the producer/engine identity. Its digest uses canonical structured serialization. Admission pins both the snapshot and workflow version. The snapshot is a result-evidence manifest, not an export of underlying transaction payloads or a claim of source completeness.

The source reader uses tenant predicates for the job and exceptions. It rejects missing, unowned, unfinished or oversized sources instead of truncating. Re-reading the material source produces the same revision only if the reviewed result is unchanged. Before activity execution and review acknowledgment, the service checks the source against the pinned digest. Source drift blocks progress; it never rewrites the original evidence. A new source version needs a new request/run.

Financial source records remain read-only. The service writes only its new execution tables. Financial decisions continue through the established exception workflow. Review-pack acknowledgment records that a person saw the investigative result; it confers no financial approval and consumes no existing exception decision.

## Run, step and attempt states

A new run is `queued`. A successful worker claim changes it to `running` and advances its fence. The worker prepares and dispatches one activity attempt. A committed intermediate checkpoint returns the run to `queued`. The final checkpoint yields `needs_review`. An authorized human acknowledgment then yields `completed`.

`paused` means no new activity may dispatch. A running pause request may first be `pausing`; the current pure operation is accounted for and a safe checkpoint acknowledges the pause. A pause that finds an attempt prepared but not yet dispatched, while its worker still holds the lease, retires it as `PAUSED_BEFORE_DISPATCH`: nothing ran, so it is not one of the step's tries. `resume` revalidates current scope, evidence, deadline and version before returning the recorded frontier to `queued` or `needs_review`. It never resets completed steps.

Cancellation fences future commits. `cancelling` can represent remaining attempt accounting; `cancelled` is terminal and preserves history. Late results cannot publish under an old fence. Cancellation is not deletion or reversal. `blocked` records a prerequisite or evidence/version failure. `failed` records an exhausted or nonretryable activity. Terminal completed/cancelled records do not acquire new work.

Each step is pending, running, completed, failed or unknown. Each attempt records prepared intent, dispatch and succeeded/failed/unknown outcome. A checkpoint binds the committed output digest to its input, step and workflow version. It is not a progress percentage. All prior attempts and checkpoints remain available.

## Lease, fence and revision checks

A claim is allowed only for eligible queued work or a reviewed expired-lease recovery path. It records a worker identity, expiry and larger fence token. A rival cannot use the same active lease. Result publication verifies tenant, run ID, worker, fence, lease validity, workflow version, step and expected revision.

The fence invalidates stale workers even when their computation finishes after a new owner takes over. The revision protects optimistic client commands and state transitions. Event sequences order committed activity; timestamps provide human context rather than concurrency arbitration.

Long-running future activities would require bounded heartbeat renewal and a different tested timeout contract. The current activities are pure bounded transformations and do not require an external long-running process. Never extend a lease merely because a browser is open.

## Crash and retry boundaries

Admission atomically writes the queued run and initial event/outbox. If the process stops before Redis enqueue, the outbox remains eligible. If it stops after enqueue but before acknowledgment, the same event can be delivered twice. A worker reloads SQL and claims eligible work, so duplicate delivery cannot publish duplicate steps.

Persist prepared intent before activity dispatch. On restart, an expired prepared attempt is safely recoverable because dispatch was not recorded. An expired dispatched attempt is unknown until its adapter's recovery policy resolves it. The initial registry permits replay only because all three activities are pure, deterministic and write no external state. Do not reuse that policy for a model call, outbound communication or case mutation.

A stopped worker after local computation but before commit may repeat computation; its committed output is selected once by the repository/fence contract. A stopped worker after commit resumes at the next incomplete step. A queue job marked complete does not change SQL state by itself.

Retries are finite. Nonretryable input corruption or material source drift blocks/fails safely. Unknown provider outcomes in future paid adapters retain budget reservations and require provider idempotency/status evidence or human verification. There is no production memory-store fallback.

## Commands and event replay

Each mutation includes a stable request key, expected run revision and expected snapshot digest. The server binds its actor and tenant from current authentication, never from client claims. A repeated identical command returns its existing result; the same key with altered parameters is a conflict. Compare-and-swap failures return a safe conflict and require refresh.

The run detail returns committed events and a high-water mark from the same aggregate. The UI disables controls during refresh or detected history gaps. Commands show success only after the server returns a committed state. No simulated thinking messages or optimistic financial-completion labels are used.

Execution events record minimized metadata and safe summaries. They do not replace the financial audit chain or claim immutable infrastructure. Each change a person makes (start, pause, resume, cancel, acknowledge) is also filed in the tenant's Audit Trail through `logAudit`, against the job (`reconciliation_job`), with the run id, revision and any reason. It is filed once, after the change commits, and only by the call that made it: a replayed request key files nothing. Existing exception decisions are linked through the Exceptions workspace; this slice creates no competing approval table. Full exact-decision binding, independent maker/checker review and resolution-consumption integration remain later increments because this workflow performs no financial decision.

## Schema and migration boundary

`docs/execution/SCHEMA_REVIEW.sql` is the one schema candidate: additive tables, intentionally absent from the deployment migration journal and from `drizzle.config.ts`. A parallel Drizzle declaration was removed: no code read it, and two hand-kept copies of one schema drift apart. Nothing creates these tables on import or startup. A disabled feature flag does not make a registered migration harmless; production migration approval remains a separate action.

The isolated test database applies only this new schema. A production migration must first be reconciled with then-current authoritative migrations, backed up, restored in isolation and reviewed by Claude. No automatic destructive down migration is supplied.

Budget account/reservation tables are deliberately not added in this slice. The activity allowlist has zero paid-tool capability. Paid adapters require a later reviewed schema and tested reservation admission and settlement before activation. Model assistance, external calls and arbitrary tools remain unavailable even if the deterministic feature is enabled.

## Worker deployment boundary

The worker/outbox entry is explicit and is not added to existing application bootstrap. It requires the feature, enrolled scope, database schema and durable BullMQ configuration. Operations must choose and approve where it runs, bind current versions and prove safe maintenance/shutdown before production activation. No service, cron, Redis instance or cloud resource is created by this code change.

Outbox replay and expired-run recovery need a bounded operator-owned tick. The explicit worker lifecycle exposes that tick; it is not a detached Manus polling loop. A test-only memory repository is injected only by tests and never selected by production configuration.

## Review and release separation

Review this work in three stacked increments: contracts/core/schema candidate; SQL/service/API/worker; supervision UI. Each branch remains unmerged. Release 1 remains recipe-only and gated by accepted portable backup plus successful isolated restore. Separate key adoption precedes the next main merge. Shopify Scope A and its privacy/runtime/reviewer/submission gates remain unchanged.

The current build implements the deterministic first slice and its supervision interface. The broader roadmap's model assistance, real tenant shadow pilot, production migration/activation, full decision binding and external audit anchoring are not completed by synthetic tests or this design.

## Concrete storage contract

The SQL candidate contains six new tables. All business rows carry `organization_id`. Foreign keys include tenant identity so a projection cannot refer to a different tenant's run. IDs and request keys use case-sensitive ASCII collation. Millisecond timestamps and revisions use unsigned integers; JSON is restricted to the bounded contract.

| Table | Stored fields and keys | Write rule |
| --- | --- | --- |
| `execution_runs` | Composite tenant/run primary key; unique tenant/request key; request digest; revision; state; authoritative JSON aggregate; creation/update/deadline/lease/wake timestamps | Insert once, then locked revision-checked updates. Immutable source/request/owner identity. |
| `execution_steps` | Tenant/run/step key; status; input/output digests; completion timestamp | Created with admission. Only the corresponding run transition can update it. |
| `execution_attempts` | Tenant/attempt primary key; run/step; attempt number; fence; unique tenant/invocation key; outcome; start/end; allowlisted error code | Persist prepared intent before dispatch. Preserve identity and terminal outcomes. |
| `execution_evidence` | Tenant/evidence primary key; run/optional step; kind; digest; timestamp; minimized summary | Append only in the run transaction. |
| `execution_events` | Tenant/run/sequence primary key; unique event ID; event type; timestamp; optional actor; safe summary | Append only with a contiguous sequence. |
| `execution_outbox` | Unique event intent; tenant/run/event sequence; creation and dispatch timestamps | Insert atomically with each new event. Change only dispatch bookkeeping after enqueue acceptance. |

The JSON aggregate includes steps, attempts, evidence, events, command receipts, the review pack and acknowledgment metadata. The repository rejects edits to historical events, evidence or receipts. It rejects altered terminal attempts. SQL failures roll back the aggregate and all projections together.

This is **snapshot-based durable state**, not a full event-sourced database. Events explain transitions and support UI ordering. Their minimized summaries are not sufficient to reconstruct an aggregate after its loss. Database recovery therefore needs a tested backup and isolated restore of the execution tables as well as the existing application tables. Application-level append rules do not provide tamper-proof storage against an administrator.

## API and session binding

The `execution` tRPC router adds five protected procedures. `access` reports activation and operating permission. `list` returns a bounded tenant inbox. `get` returns the aggregate, event high-water mark and source freshness. The page refreshes every ten seconds; the freshness answer is reused for up to a minute while the run's revision is unchanged, and a failed read is never reused. It only informs the page: resume, acknowledge and the worker always check the source afresh. `create` accepts only a completed job ID and request key. `command` accepts only a run ID, allowlisted command, request key, expected revision, expected snapshot digest and optional short reason.

Payloads are strict; an extra organization field is rejected. The original signed-in actor is selected from `ctx.actor`, with `ctx.user` as the non-portal fallback. A portal rebound to another tenant is refused. The service then reloads the actor from the database, including current membership, role, guest/read-only flags and active account/organization status. An organization in the existing terminal `redacting` lifecycle is ineligible.

Activation uses three non-secret controls: `RECONCILE_EXECUTION_ENABLED`, `RECONCILE_EXECUTION_TENANTS` and `RECONCILE_EXECUTION_OPERATORS`. The last is a set of tenant/user pairs. Only named, active, non-guest, non-read-only `admin` or `operations` users may operate. An enrolled active viewer may inspect. Super-admin, CFO and compliance roles do not acquire writing authority by implication.

A command receipt binds its actor, command, expected revision, expected source digest and optional reason. A matching replay returns current committed state without another transition. A changed payload under the same key conflicts. Current authorization is still checked on replay. Source revalidation applies to a new resume or acknowledgment, not a replay of an already-committed receipt.

## Exact activity and recovery sequence

Each queue handler loads one tenant/run and performs at most one activity. It checks the owner, version, deadline and fresh source. A live lease causes a no-op. An expired lease is accounted for in its own transaction before any new claim. The claim uses the previously observed revision and records a new fence.

A second transaction writes the prepared attempt. Fresh prerequisites are checked again before dispatch is recorded. The pure adapter runs outside SQL. Prerequisites are checked once more before the checkpoint transaction. The reducer verifies the worker identity, fence, unexpired lease, current state, exact attempt and allowlisted deterministic output. A cancellation or safe pause that won the race prevents late publication. A pause after recorded dispatch permits that existing pure activity to reach a checkpoint, then yields `paused`.

Only positive evidence blocks a run. A job that stopped being an eligible completed source, or outgrew the 500-exception bound, blocks as `SOURCE_DRIFT`; a snapshot that no longer validates blocks as `INVALID_SNAPSHOT`; drift in the pinned evidence blocks as `SNAPSHOT_CHANGED`. A source that cannot be READ (a dropped connection, a lock timeout, a changed credential) says nothing about whether it changed, so the run retries instead (#261): before the claim the delivery fails and the queue tries again on a later tick; after the claim the attempt closes as `TRANSIENT_FAILURE`, which uses one of the step's three attempts. The deadline bounds the wait. Each such failure is logged with identifiers and the driver's error code only. A revoked owner blocks.

Freshness covers what the job found, not how the work on it is going. The pinned revision digests the job's completion, engine configuration, currency and counts, and each exception's id, category, severity and currency. An exception's status, owner and resolution are not read: resolving or reopening one does not stale a review, because the review pack reports none of them (#261; `source.db.test.ts` proves it through the platform's own update and close paths).

A worker step that no longer fits in the run's history blocks the run as `CAPACITY_EXCEEDED` at once, using the slots kept for ending a run, rather than failing every delivery until the deadline. There is no automatic reassignment, evidence rebasing, approval or financial repair. An operator must investigate and use a new eligible run when the source has legitimately changed.

The explicit worker's bounded `tick()` reads up to 50 pending outbox entries, then up to 50 due run wake-ups. Enqueue acceptance precedes outbox acknowledgment. A timeout leaves the intent pending and acceptance unknown. Retrying uses the same event job name. Due recovery names also bind the run revision. The existing queue requires durable BullMQ and bounds each delivery attempt cycle. Domain attempts remain separately bounded in SQL.

The dispatcher coalesces concurrent ticks within one controller. It tracks each tick through the application lifecycle. A stop fences new ticks and handler acquisitions. Resource closure awaits in-flight dispatch and closes the queue through the existing maintenance contract. The normal app drain must finish before resource closure. No global queue pause, purge or removal of business evidence is used.

## Version-one limits and failure behavior

A snapshot contains at most 500 exception identifiers. The source adapter reads a 501st-row sentinel and rejects oversized jobs instead of returning a partial pack. The workflow has three fixed steps. Each step permits at most three tries, and a run holds at most nine attempts. An attempt retired by a pause before dispatch is not a try but takes one of the nine, so a run whose nine are spent can have a step with tries left; the worker then ends it with `CAPACITY_EXCEEDED`. A lease lasts at most 30 seconds. Each run retains at most 128 events, 64 command receipts and four evidence records. The last four event slots and the last two receipt slots are kept for the transitions that end a run (cancel, acknowledge, block, fail), so a run can always be closed however much history it holds. Progress, pause and resume stop short of them and are refused with `CAPACITY_EXCEEDED`. Admission sets an operation deadline seven days ahead.

Paused and human-review states do not automatically expire through the recovery scan. After the deadline, resume and acknowledgment are refused; cancellation remains a human control. This deadline is not a retention policy. No historical record cleanup is implemented by this slice.

Only the compiled workflow version is accepted. An unsupported serialized version is refused rather than silently reinterpreted. Before a later runner changes version, add explicit compatible readers/runners or a reviewed migration. Current reducer timestamps are explicit inputs supplied by the service clock. Multi-host clock skew is an activation consideration; future external-effect adapters need a stronger time/lease contract and cannot inherit pure replay assumptions.

## Build sequence and later roadmap

The first review increment provides contracts, pure activities/reducer, focused tests and the unregistered schema candidate. The second provides SQL storage, the minimized source reader, enrollment/service/router composition and the explicit worker lifecycle. Its SQL evidence comes from a private synthetic MySQL instance and, since #261, from CI's own MySQL on every run. The store is raw SQL, which the repository's Drizzle-reading tenancy ratchets cannot see; `storeTenancyRatchet.test.ts` checks that every statement it sends names the tenant, apart from three listed cross-tenant worker statements. The third provides the dashboard inbox, run detail, evidence/timeline views and server-confirmed supervision controls.

Claude's hardening review follows these increments. Richard retains merge authority. The next production stage must register and reconcile the migration, prove backup/restore and safe deployment, select the worker runtime, configure durable dispatch and perform a separately approved synthetic rehearsal. A real-tenant shadow pilot comes after that evidence. Exact financial-decision binding and maker/checker consumption are a later feature; model assistance and paid/external activities require their own policy, budget and unknown-outcome contracts.

## Production hardening checks that remain open

The source adapter issues only explicit SELECT projections, inside a read transaction. It currently uses the application's existing database factory. Its read-only behavior is a code boundary, not evidence of database-enforced SELECT-only grants. The execution store necessarily writes its own tables. Before activation, assess whether a separate SELECT-only source principal and an execution-table-scoped writer are available. Do not claim those privileges already exist.

The SQL rehearsal proves the candidate on isolated MySQL 8, not the hosted provider's exact engine/version, foreign-key behavior or production schema. Check those privately under a separately approved operator plan. Unknown stored workflow versions fail closed; there is no compatibility migration or historical-reader registry yet. Source changes can occur after a freshness read; this slice has no financial effect to authorize from that race. Later financial approval or external-effect workflows require exact decision/input binding and stronger atomic consumption controls.

The worker is a callable integration module, not a deployed job service. The SQL store runs on the server's own database pool, looked up through `getDb` at each use, so the feature opens no connections of its own and follows the pool when the server replaces it. Its tick has bounded row counts; it relies on the approved runtime's database/queue timeout and shutdown configuration. Enabling an API flag alone does not start processing or demonstrate runtime durability. A production activation must prove queue connectivity, scheduling ownership, bounded connection behavior, backlog/recovery observability and graceful stop/drain on the chosen runtime.

Prerequisite failures are also fenced transitions. A failed asynchronous source/access read may block only the exact revision, fence and lease that requested it. The locked failure transition returns unchanged if another worker or human command has advanced that frontier, or if the observed worker lease has expired. Expired work is accounted for by recovery first. This prevents an obsolete failure from blocking a newer checkpoint, human pause or review-ready run.

The shared DTO reserves `cancelling` for a future asynchronous-effect contract. This pure implementation cancels directly to `cancelled`, fences the worker and marks a dispatched attempt `unknown`. It does not wait for, reverse or reconcile an external effect.
