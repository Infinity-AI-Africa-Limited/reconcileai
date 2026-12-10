# Model investigation contracts and atomic budget control

## Scope and dependency

Build an additive, disabled-by-default backend foundation for model-assisted diagnosis and internal draft suggestions. Preserve `completed-job-review/v1` and its pure recomputation validator from the hardened stack at `6f939a7888daacd43f0054c919d9335a640581b7`. Its second step is `record_results`. The old draft's `validate_results` key is not silently reinterpreted; no execution schema or worker has been activated by this increment. Authoritative main remains `4efaac2a1e4d35f9aaa448b2daba4652e7e58dee`.

This increment has no production adapter, application route, startup registration, financial decision, external write tool or model credential. All invocations in acceptance tests use injected synthetic providers. SQL declarations are review candidates, not registered migrations. No application bootstrap runs during validation.

## Atomic spending mechanism

Use SQL as the accounting authority. A tenant-period account owns shared limits and held/consumed totals. Each tenant/run has one lifetime allowance independent of tenant periods. Each reservation records its original admission period; settlement and release charge that period even after rollover. A new invocation uses the current tenant period without resetting the run's allowance. Cost is an integer micro-USD amount; tokens and calls are nonnegative safe integers. Financial-source records are never part of this accounting transaction.

An admission transaction locks the tenant-period row first, then the run row, then the invocation reservation. This order serializes competing requests against the same allowance and avoids lock-order inversions. Admission requires `consumed + held + requested <= limit` in every dimension for both scopes. A reservation is not a provider charge; it removes capacity available to other investigations. The provider call happens only after the dispatch transaction commits and after all SQL locks are released.

For example, with a shared limit of 100 units and two concurrent requests for 70, only one reservation can commit. A process-local mutex is useful in tests but cannot enforce this boundary across production replicas. The SQL store must demonstrate this with independent connections to an isolated no-network MySQL instance.

### Reservation flow

1. Provision the account and run limits through explicit internal operations. Account creation is not available to an agent or public API. The period has a fixed start and end; admission must occur within it. Settlement may occur later against the original period.
2. Validate the activity, authorized evidence envelope, immutable identities and conservative maximum usage. Reserve at most one provider call per logical invocation, including any provider-side retries in the admitted bound. No automatic transport retries are supplied by this increment.
3. Atomically admit the reservation. Repeating the same invocation and identical input returns the existing reservation. Reusing an identity with changed input is a conflict, not another allowance.
4. Commit `dispatched` before invoking the provider. A crash after this checkpoint is uncertain even if the network request never left the process. Recovery retains the entire hold and never blindly repeats dispatch.
5. On a valid provider receipt, calculate cost deterministically from the pinned price schedule and measured usage. Rates are integer micro-USD per million tokens; use BigInt intermediates and round the combined charge upward once to a whole micro-USD. The input price schedule must match the policy-bound schedule. Atomically remove the hold, add consumption and persist the receipt digest and accepted structured receipt. Repeated identical settlement changes nothing. Conflicting settlement fails closed.
6. Charge observed usage even when the model output is invalid or the result is stale. Accounting success and activity-result acceptance are separate facts.
7. A timeout, cancellation after dispatch or missing usage becomes `unknown`. Keep the full reservation. Only a later verified usage receipt can settle it. There is no time-based release of unknown calls.
8. Release only a reservation that provably remains undispatched. A dispatched invocation cannot use that release operation, even after cancellation.

### Logical identity and recovery

`modelRequestDigest` validates the complete input before excluding only attempt, fence, lease owner, lease ID and lease expiry. It keeps semantic revision, evidence, policy, activity/version, route, prices and deadline. A renewed lease or new owner at the same semantic revision can recover the original `reserved` hold through `recoverReserved`, without another admission. A changed semantic revision conflicts.

Dispatch atomically persists the full input digest as `dispatchDigest`. Receipt ingestion requires that original digest, so a later owner cannot relabel an earlier dispatched call. The reservation CAS grants at most one local dispatch. Unknown and dispatched holds never redispatch. Current authorization remains injected, not a transactionally locked application run transition.

A stale, failed or timed-out pre-dispatch observation leaves a reserved hold available for recovery. It does not automatically release it. A key-only release plus a prior current-state read cannot fence application ownership atomically. Ended-run cleanup therefore needs a separately reviewed ownership-fenced release contract. No sweeper or release route is registered here.

### SQL acceptance lanes

`budgetStore.db.test.ts` runs on either the guarded no-network socket or a `DATABASE_URL` classified as local, matching ordinary CI. It always creates and drops only `reconcileai_model_budget_synthetic`, never the URL-selected database. Remote targets skip before connection. The SQL lock-race regression observes the lifetime run's current counters after a plain locator snapshot and demonstrates the lost hold when the run's `FOR UPDATE` is removed. Tenant-scoping checks include the budget SQL store.

Actual usage can exceed its estimate if a future provider breaks its contract. Record the observed consumption rather than erase it. Subsequent admission must be blocked where the resulting totals exceed a limit. If actual usage cannot be represented safely, retain uncertainty instead of accepting overflow. Provider admission bounds remain necessary: an internal ledger cannot undo a provider charge already incurred.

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

`server/execution/model/budget.ts` owns vectors, account/reservation state, transitions and the store contract. `budgetStore.ts` owns injected SQL and test-memory stores. `contracts.ts` and `validator.ts` own model input, output and receipt validation. `coordinator.ts` composes admission, dispatch, completion and unknown recovery without startup side effects. Tests sit beside these modules and join the isolated execution suite and registered-test typecheck. `docs/execution/MODEL_BUDGET_SCHEMA_REVIEW.sql` is the unregistered SQL candidate.

## Review and operational holds

Continue through feature branches and Claude hardening; Richard alone approves and performs merges. The separate key-adoption gate applies before a new main merge. Release 1 remains held for portable backup and successful isolated restore. Shopify submission retains its privacy, protected-data, reviewer, runtime and rehearsal gates. Paid model validation, customer-data routes, production migrations and deployment each require separate approval. Prior private-mirror CI budgets are exhausted authorizations, not permission for this increment.
