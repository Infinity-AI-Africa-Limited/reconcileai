# Model investigation contracts and atomic budget control

## Scope and dependency

Build an additive, disabled-by-default backend foundation for model-assisted diagnosis and internal draft suggestions. This correction uses the model increment from #263 plus the hardened execution foundation at `9de96b7`. Preserve `completed-job-review/v1` and its pure recomputation validator. Its second step is `record_results`. The old draft's `validate_results` key is not silently reinterpreted; no execution schema or worker has been activated by this increment.

This increment has no production adapter, application route, startup registration, financial decision, external write tool or model credential. All invocations in acceptance tests use injected synthetic providers. SQL declarations are review candidates, not registered migrations. No application bootstrap runs during validation.

## Atomic spending mechanism

Use SQL as the accounting authority. A tenant-period account owns shared limits and held/consumed totals. Each tenant/run has one lifetime allowance independent of tenant periods. Each reservation records its original admission period; settlement and release charge that period even after rollover. A new invocation uses the current tenant period without resetting the run's allowance. Cost is an integer micro-USD amount; tokens and calls are nonnegative safe integers. Financial-source records are never part of this accounting transaction.

An admission transaction locks the tenant-period row first, then the run row, then the invocation reservation. This order serializes competing requests against the same allowance and avoids lock-order inversions. Admission requires `consumed + held + requested <= limit` in every dimension for both scopes. A reservation is not a provider charge; it removes capacity available to other investigations. The provider call happens only after the dispatch transaction commits and after all SQL locks are released.

For example, with a shared limit of 100 units and two concurrent requests for 70, only one reservation can commit. A process-local mutex is useful in tests but cannot enforce this boundary across production replicas. The SQL store must demonstrate this with independent connections to an isolated no-network MySQL instance.

### Reservation flow

1. Provision the account and run limits through explicit internal operations. Account creation is not available to an agent or public API. The period has a fixed start and end; admission must occur within it. Settlement may occur later against the original period.
2. Validate the activity, authorized evidence envelope, immutable identities and conservative maximum usage. Reserve at most one provider call per logical invocation, including any provider-side retries in the admitted bound. No automatic transport retries are supplied by this increment.
3. Atomically admit the reservation. Repeating the same invocation and identical input returns the existing reservation. Reusing an identity with changed input is a conflict, not another allowance.
4. Commit `dispatched`, with the dispatch time, before invoking the provider. A crash after this checkpoint is uncertain even if the network request never left the process. Recovery retains the entire hold and never blindly repeats dispatch.
5. On a valid provider receipt, calculate cost deterministically from the pinned price schedule and measured usage. Rates are integer micro-USD per million tokens; use BigInt intermediates and round the combined charge upward once to a whole micro-USD. The input price schedule must match the policy-bound schedule. Atomically remove the hold, add consumption and persist the receipt digest and accepted structured receipt. Repeated identical settlement changes nothing. Conflicting settlement fails closed.
6. Charge observed usage even when the model output is invalid or the result is stale. Accounting success and activity-result acceptance are separate facts.
7. A timeout, cancellation after dispatch, missing usage or a receipt reporting prompt-cache tokens becomes `unknown`. Keep the full reservation. An unknown call is never released. Twenty-four hours after dispatch it is closed at its full reserved amount (see "Calls whose cost no receipt confirmed" below), and a later verified receipt replaces that amount once.
8. Release only a reservation that provably remains undispatched. A dispatched invocation cannot use that release operation, even after cancellation.

### Logical identity and recovery

The invocation key is the authoritative core attempt's `invocationKey`, never a run-wide key. `prepareAttempt` generates a new key for each attempt number. Every stored core transition advances revision; `recoverExpiredRun` and `claimRun` are separate transitions. A takeover cannot reuse the old key and unchanged revision. `modelRequestDigest` validates the complete input before excluding only attempt, fence, lease owner, lease ID and lease expiry; it keeps the attempt-scoped key, semantic revision, evidence, policy, activity/version, route, prices and deadline. `recoverReserved` is a same-attempt checkpoint retry, not ownership transfer to a new core attempt.

Dispatch requires a valid full input digest as `dispatchDigest` before any state transition or SQL acquisition and persists it atomically. Receipt ingestion requires that original digest, so a later owner cannot relabel an earlier dispatched call. Stored dispatched/unknown/settled rows without a digest fail closed rather than inventing provenance. The reservation CAS grants at most one local dispatch. Unknown and dispatched holds never redispatch. Current authorization remains injected, not a transactionally locked application run transition.

A stale, failed or timed-out pre-dispatch observation is not proof of closure and never releases a hold. `createAttemptBudgetReconciler(executions, budgets)` re-reads one authoritative tenant/run and visits its bounded attempt history (at most 9). It releases only a matching hold whose attempt has non-null `finishedAt` and whose model reservation is still `reserved`. This covers completion, failure, lease recovery, block, pause, cancel and future closure paths by the durable state rule, not a list of event names. A pause still waiting on a dispatched core attempt is not closure. Missing model holds are normal for deterministic attempts. Dispatched, unknown, settled and closed model holds are never released. The reconciler's `retained` count includes only dispatched and unknown holds: the calls still holding budget until a receipt arrives or the 24-hour close.

The closed attempt's immutable key plus the reserved-state CAS is the ownership fence. Release and dispatch lock tenant-period, lifetime run and reservation in the same order; only one can change the row out of `reserved`. If release wins, late dispatch is refused before provider I/O. If dispatch wins, release refuses and retains the hold for a receipt. A new attempt has a different key and cannot be released by cleanup of the old one. A crash after core commit, or a failed release transaction, is retried from durable attempt history without a new core transition or budget admission. Store failures surface to the caller; idempotent release permits retry after an uncertain commit too. Call reconciliation after a committed core closure or a later authoritative read, outside the core transaction. No call site, sweeper or startup registration is added by this correction.

`createAttemptBudgetSweep` defines an explicit one-page retry contract independent of model invocation. Injected discovery must enumerate retained run IDs, including terminal and paused runs, in a stable tenant-scoped inventory. The existing `listRecoverable` is unsuitable because terminal runs have no wake time. Each page has at most 100 unique runs, each reconciled by a fresh authoritative read; the caller advances its durable cursor only after the whole page succeeds and retries that page after a failure or crash. The bounded cursor and next-page result support later review of a worker integration without opening connections or scheduling work here. Production discovery, checkpoint storage, sweep cadence and runtime activation remain separate work.

### SQL acceptance lanes

`budgetStore.db.test.ts` runs on either the guarded no-network socket or a `DATABASE_URL` classified as local, matching ordinary CI. It always creates and drops only `reconcileai_model_budget_synthetic`, never the URL-selected database. Remote targets skip before connection. The SQL lock-race regression observes the lifetime run's current counters after a plain locator snapshot and demonstrates the lost hold when the run's `FOR UPDATE` is removed. Tenant-scoping checks include the budget SQL store.

The SQL store accepts `ExecutionPoolSource`, a pool or an asynchronous source resolved at each use, with no client or connection creation at import/construction. Future runtime composition must use the server's existing pool source so reset follows the same authority as the execution store. The tenancy scanner discovers execution source files recursively and inspects every raw-SQL call it finds; new stores are not a fixed-list exemption. It refuses `SELECT` inside writes, including `INSERT SELECT` and sub-selects in update/upsert `SET` clauses.

Actual usage can exceed its estimate if a future provider breaks its contract. Record the observed consumption rather than erase it. Subsequent admission must be blocked where the resulting totals exceed a limit. If actual usage cannot be represented safely, retain uncertainty instead of accepting overflow. Provider admission bounds remain necessary: an internal ledger cannot undo a provider charge already incurred.

## Calls whose cost no receipt confirmed (owner decision, December 2026)

A dispatched call may never be confirmed: the response is lost, the worker dies between dispatch and recording the outcome, or the receipt cannot be used. Anthropic cannot return a lost response later, and its usage reporting is aggregate (by model, API key and workspace), never per request. So nothing can later prove what such a call cost. These rules decide how it is counted and who is told.

### Closing them at the maximum, after 24 hours

- **Which calls:** holds in `unknown`, and holds still `dispatched` 24 hours after `dispatched_at` (`UNCONFIRMED_CLOSE_AFTER_MS`). A hold that was reserved but never dispatched cost nothing; attempt closure releases it, and the close refuses it.
- **The close** (`closeUnconfirmed`) moves the full `requested` amount from held to consumed on the tenant period and the run, in one transaction, under the usual tenant → run → reservation locks. The row becomes `closed_unconfirmed` with `actual = requested` and no receipt. Admission already counts `consumed + held`, so the close takes nothing extra; it makes the books final.
- **Never at zero.** If a fault loses responses after the provider has charged for them, counting them at zero would switch the limit off exactly when it is needed.
- **A late receipt replaces the maximum once.** It must carry the original dispatch provenance, as today. `closed_unconfirmed` → `settled` lowers consumed by `requested` and adds the measured amount. The same receipt then replays; a different one is `SETTLEMENT_CONFLICT`.
- **Who closes them:** `createUnconfirmedMonitor(...).run()` (`server/execution/model/unconfirmed.ts`). It reads at most 100 due calls per state per pass, oldest first, and closes each one under its tenant's locks. Two monitors may run at once; each call is counted once.

### The platform-wide pause

When five calls (`UNCONFIRMED_PAUSE_THRESHOLD`) became unconfirmed within the last hour, across all tenants, every new reservation is refused with `PAUSED_FOR_UNCONFIRMED_CALLS`. The pause lifts as those calls leave the hour.

- **Why platform-wide:** each tenant's limit protects only that tenant. A fault that loses every tenant's responses has no other cap. With the pause, about five calls an hour can go astray while someone investigates.
- **Why five:** above the one or two calls a normal deploy restart can leave behind.
- **The count comes from the database** (`unconfirmed_at`), so every instance shares it. A call counts from the moment it first became unconfirmed. That time never changes, so a late receipt does not take it out of the hour.
- **Replays are never refused.** Repeating an admitted reservation adds no spend.
- The check is a plain read inside the admission transaction, not a locking one. It is a circuit breaker; a locking count would serialise every tenant's admissions on one range.

### Who is told

| When | What happens |
|---|---|
| A call becomes unconfirmed | A structured log line (`model_call_unconfirmed`): tenant, run, invocation key, reserved amount, cause. No email |
| A call is closed at its maximum | A log line (`model_call_closed_at_maximum`) |
| The pause trips | One email to the owner per clock hour while it holds |
| Once a day, if any call became unconfirmed the previous UTC day | One email to the owner: count, tenants (up to 100), total at the maximum |

- **Once across every instance:** each email is claimed in `model_budget_alert_claims`, a platform table with no tenant data. A failed send gives the claim back and the next pass retries. A sender that dies mid-send leaves a claim that lapses after its sending window (10 minutes for the pause, 30 for the daily email).
- **So an email can repeat, never vanish.** It repeats when a send succeeds but is not recorded, or outlasts its sending window.
- **Never in a tenant's Audit Trail.** Tenants can read and export theirs, and these carry cost figures. Logs and the owner's email only. The model code imports no audit, router or email module; it is handed `log` and `notifyOwner`. A test pins this.
- The coordinator reports each call once, after the unknown state is committed, through its required `unconfirmed` dependency (wire it to the monitor's `onUnconfirmed`). A failing hook changes no accounting.

### Correcting an outage: top-ups, never edits

If an outage unfairly uses up a tenant's allowance, an operator raises that tenant's limit for the period with `raiseTenantModelBudget`, with a reason. Reservation rows are never rewritten: they stay the record of what was dispatched.

- **Raise only, compare-and-set.** Every limit must stay the same or rise, and at least one must rise. The operator passes the limits they saw. A concurrent change is refused (`REQUEST_CONFLICT`), never overwritten. A retry of a top-up that already landed changes nothing.
- **Audited in the platform's own chain** (`organizationId: null`), naming the tenant, through an audit function that propagates failure (`logAuditStrict`). The raise commits first; if the audit then fails the operator sees the error, and the retry is recorded with `replayed: true`.
- **Provisioning the same period again afterwards returns `PROVISION_CONFLICT`,** because its limits no longer match. Whatever provisions periods must use the current limits or treat that conflict as expected.

### Prompt caching is off

Anthropic reports cache writes and reads in their own usage fields, and prices them differently from input (writes cost 1.25× the input price for a 5-minute cache, 2× for a 1-hour cache). The price schedule and the reserved maximum carry neither, so with caching on the reserved maximum would not bound a call's cost.

- The provider is told `promptCaching: "off"`; an adapter must send no `cache_control`, at the top level or on any block.
- A receipt must report `cacheCreationInputTokens` and `cacheReadInputTokens`, both 0. A missing value is `MISSING_USAGE`; a non-zero one is `PROMPT_CACHE_USED`. Either way the call stays unconfirmed and is closed at its maximum.
- Turning caching on first needs both fields priced in the reserved maximum and in the settled cost.

### Before activation

- **Nothing here runs yet.** No timer calls the monitor, nothing is registered at startup, and the coordinator has no production caller. A future worker must call `run()` on a timer (every few minutes) and wire `notifyOwner` to the owner's email only.
- **Give this feature its own Anthropic API key,** separate from `DIRECT_LLM_API_KEY`, so Anthropic's usage reporting shows its spend on its own.
- **Once a month, compare our recorded spend with Anthropic's figure for that key, by hand,** in the Anthropic Console. Ours should be equal or slightly higher, because unconfirmed calls count at their maximum. If Anthropic's figure is clearly higher, something is spending outside the limits: treat it as an incident.
- **Do not automate that check.** Reading usage through the API needs an organisation-admin Anthropic key, which should not sit on the production server.

## Minimal model-compatible activity contract

Create a separate `model-investigation/v1` contract. Permit only `diagnose_exception` and `draft_investigation`; both have `financialAuthority: none` and effect class `model_read_only`. They can return hypotheses and internal draft suggestions, not executable payment instructions, source mutations, exception closure or human approval.

An invocation binds organization, run, logical invocation, attempt/fence, activity version, adapter version, prompt version, policy digest, evidence digest, allowed model route and price version. The caller supplies current authorization and a minimized immutable evidence manifest. The manifest contains tenant-owned versioned evidence IDs/content digests and typed numeric facts. It is bounded and validated before dispatch. This is an envelope contract, not a production evidence reader or proof that the existing metadata-only snapshot supplies transaction-level investigation evidence.

Use an injected asynchronous provider interface. Imports do not create clients or perform I/O. Provider dispatch receives the immutable envelope, admitted input/output token limits and an AbortSignal. A timeout signals abort but cannot assume provider cancellation prevented a charge. An unknown outcome remains reserved. Synthetic adapters need no live model catalog, SDK or credential.

## Non-deterministic completion validator

Validate the response without re-executing the model. Reject non-plain JSON, extra fields, malformed versions, excessive text/arrays, executable action fields and invalid enumerations. Require explicit hypothesis/draft labeling and `financialAuthority: none`. Bound the whole structured output to 32 KiB of UTF-8 JSON so the normalized accounting receipt remains within the store’s 64 KiB limit. Each referenced evidence item must belong to the exact authorized manifest with its exact content digest. Typed numeric claims must reproduce manifest facts exactly; the model does not calculate or approve reconciliation amounts.

A receipt records actual provider/model identity, provider request reference, input/evidence/policy digests, prompt/adapter/price identities, measured input/output tokens, deterministic cost, structured-output digest and completion disposition. Persist the canonical digest of the accepted structured output. Two different valid model responses are allowed; deterministic validation and persisted receipts provide reproducibility, not regenerating identical text.

Separate receipt accounting from result acceptance. After a timeout, the harness retains uncertainty and does not automatically write a late promise result. Explicit receipt ingestion accounts for a later verified response without invoking the provider again. Completion requires the current invocation, fence, lease, input, evidence and policy identities. Cancellation, changed authorization, expired lease or a newer fence must prevent the response from becoming an accepted activity result. Exact repeated receipts are idempotent, including concurrent ingestion under different current observations. Compare stable provider/output/provenance facts on replay and preserve the first committed disposition. Contradictory receipts cannot replace the first committed result.

## Integration boundary

The new coordinator connects the budget store, injected provider and completion validator. It persists dispatch before calling the provider and snapshots allowed provider usage/output descriptors before any asynchronous receipt processing. The bounded timeout and caller cancellation govern both the provider wait and the current-authority read. If usage is already captured, a stop settles a stale receipt; if no receipt was captured, the reservation remains unknown. Late authority-read promises never write state. It records static error codes only. It does not pass upstream errors, credentials or raw provider payloads to logs or callers. The reservation record retains the structured validated receipt atomically with settlement. Its `accepted` disposition records contract validation against a supplied current-state observation, not an atomic transition of the application’s execution run. The final synchronous current/stop check is the local acceptance linearization point. A later client signal cannot retract a SQL commit already submitted; datastore operation/connection bounds remain an activation requirement. A future worker must validate ownership again inside its authoritative workflow transaction. This increment does not alter the existing completed-review aggregate or add model steps to its registry.

A future application integration must bind these primitives to durable worker ownership, current tenant/source authorization, immutable evidence storage and exact human proposals. It must consume the accounting and result-acceptance facts atomically with its workflow transitions. Production provider idempotency/status capabilities require separate validation; this design assumes neither exactly-once provider execution nor universal cancellation support.

## Project structure

`server/execution/model/budget.ts` owns vectors, account/reservation state, transitions and the store contract. `budgetStore.ts` owns injected SQL and test-memory stores. `unconfirmed.ts` owns the owner alerts, the close pass and the operator top-up for calls whose cost no receipt confirmed. `attemptClosure.ts` owns bounded authoritative closed-attempt reconciliation. `contracts.ts` and `validator.ts` own model input, output and receipt validation. `coordinator.ts` composes admission, dispatch, completion and unknown recovery without startup side effects. Tests sit beside these modules and join the isolated execution suite and registered-test typecheck. `docs/execution/MODEL_BUDGET_SCHEMA_REVIEW.sql` is the unregistered SQL candidate.

## Review and operational holds

Continue through feature branches and Claude hardening; Richard alone approves and performs merges. The separate key-adoption gate applies before a new main merge. Release 1 remains held for portable backup and successful isolated restore. Shopify submission retains its privacy, protected-data, reviewer, runtime and rehearsal gates. Paid model validation, customer-data routes, production migrations and deployment each require separate approval. Prior private-mirror CI budgets are exhausted authorizations, not permission for this increment.
