# Durable execution review and activation handoff

`completed-job-review/v1` is a disabled-by-default completed-result review workflow. It prepares a review pack without rerunning reconciliation, changing source records, closing exceptions or calling a model. Acknowledgment records receipt only.

## Review the increments in order

Review contracts/core/schema first. Review SQL/source/service/API/worker against that exact parent. Review the supervision workspace last. Keep the draft stack unmerged until Claude finishes hardening and Richard approves and personally performs the permitted merges.

The schema candidate is not registered with Drizzle. The execution worker is not registered with application startup. API activation flags do not schedule work. Until a worker has started in the serving process, the service reports the feature as not running and refuses every operation, so the flags alone cannot admit a review that nothing will process. The existing application startup has legacy writer behavior, so do not boot it against production merely to inspect this feature.

Users see nothing until enrollment. The sidebar links Investigations only when `execution.access` reports the feature on for the signed-in account's own tenant (never inside another tenant's portal), and the page at its address says when it is off.

## Reproduce synthetic checks

Use a fresh environment with no production credentials or project environment files. The execution-specific Vitest configuration sets `envDir: false`. With only a trusted Node 22 toolchain on PATH, the basic command is:

```sh
env -i PATH="$PATH" HOME=/tmp NODE_ENV=test \
  ./node_modules/.bin/vitest run --config vitest.execution.config.ts
```

By default, SQL integration tests skip before connecting. They have two opt-ins, and either way the store suite creates and drops only `reconcileai_execution_synthetic`, never the database a URL names. Never redirect these tests to a production connection.

- `EXECUTION_TEST_MYSQL_SOCKET=/tmp/rai-exec-mysql/mysql.sock`: a new private synthetic MySQL instance with no TCP listener. The suite checks the exact real socket, non-symlink parent and `@@skip_networking=1`.
- A `DATABASE_URL` that names a loopback host, by the rule every `*.db.test.ts` follows (`server/dbTarget.ts` refuses any host it cannot prove is local). This is how CI runs `store.db.test.ts` and `source.db.test.ts` against its own MySQL. Until #261 only the socket opted in, so CI never ran the SQL store against a real database.

```sh
env -i PATH="$PATH" HOME=/tmp NODE_ENV=test \
  EXECUTION_TEST_MYSQL_SOCKET=/tmp/rai-exec-mysql/mysql.sock \
  ./node_modules/.bin/vitest run --config vitest.execution.config.ts \
  --maxWorkers=1 --minWorkers=1
```

Run application and registered-test TypeScript checks in the same fresh environment. Client/server builds compile code only; do not execute the generated server. The repository's full default suite contains existing database-dependent module tests, which fail when no database is supplied. Do not fix that by supplying production configuration. Their baseline failure is separate from execution-feature acceptance.

## What a future activation must prove

1. Claude accepts the hardening review. Richard's separate key-adoption prerequisite is met before the next main merge.
2. The portable-backup and successful-isolated-restore gate is accepted. Reconcile the candidate with then-current migration history and provider behavior; approve the exact migration separately.
3. Assess source and execution-table account privileges. The SELECT-only source code is not proof of SELECT-only database grants.
4. Choose an approved worker runtime and durable Redis/BullMQ configuration. Prove connectivity, bounded connection behavior, scheduling ownership, recovery observation and maintenance drain. Do not select the test memory store. The running check (`server/execution/workerRegistry.ts`) sees only workers in the serving process. A worker in a separate process needs a shared running signal first; until one exists, people see the feature as off.
5. Register exactly one intended lifecycle-owned producer per deployment design. It awaits bounded `tick()` calls and respects stop/drain before queue resource closure. Distributed duplicates remain safe through SQL claims; they are not a substitute for operating ownership.
6. Approve the exact tenant/operator enrollment and a synthetic rehearsal. Rehearse duplicate wake-up, process loss before/after dispatch, lease takeover, pause/cancel races, source drift, access revocation and unknown enqueue acceptance.
7. Approve a real-tenant shadow pilot only after those results. Financial decisions remain in the existing governed exception workflow.

Model calls, arbitrary tools, paid dispatch, exact financial-decision consumption and external-effect recovery are not implemented by this slice. They require separate tested contracts and approvals. This work does not clear Release 1 or any Shopify submission gate. PRs #244/#245 remain NEVER MERGE.
