# Synthetic SQL/BullMQ worker-loss rehearsal

The opt-in harness exercises the actual `ExecutionService`, SQL execution store, `createExecutionWorker`, application queue abstraction and BullMQ in separate Node processes. It never imports the application bootstrap. Its financial authority is `none`; all source data and actors are injected synthetic fixtures.

## Exact boundaries

The harness requires `EXECUTION_REHEARSAL=synthetic-only-20261210`, the exact no-network socket `/tmp/rai-exec-mysql/mysql.sock`, and a dedicated loopback Redis fixture on port 16379. It refuses a `DATABASE_URL`. Both scripts check the fixture identities before opening a connection. The parent verifies MySQL networking is disabled. An operator prepares these throwaway fixtures; the application must never run this script.

Only `reconcileai_execution_crash_synthetic` is created and dropped. The SQL candidate is applied only inside that synthetic database. The dedicated queue is `deterministic-investigations-v1`; the harness removes only that queue's keys. Never point it at a shared Redis instance.

## Five scenarios

The child stops after an acknowledged enqueue before the SQL outbox acknowledgment, after prepared-attempt commit, after dispatched-attempt commit, or after a deterministic checkpoint commit. The parent sends SIGKILL and launches a new real worker process. Synthetic clock advancement expires the former lease without shortening application policy.

Every restart must reach `needs_review`, retain the prior event and evidence prefixes, keep earlier completed checkpoint digests, and publish exactly three successful step receipts. The prepared/dispatched interruptions retain their interrupted attempts. A fifth scenario launches two real workers against the same admitted run and requires exactly one successful outcome per step.

The review pack still reports the completed job's existing results. It does not rerun matching or resolve an exception. A human acknowledgment is separate from a financial approval.

## Reproduce

From the review worktree, after preparing the dedicated fixtures:

```sh
env -i PATH=/trusted/node22/bin:/usr/bin:/bin HOME=/tmp NODE_ENV=test \
  EXECUTION_REHEARSAL=synthetic-only-20261210 \
  EXECUTION_TEST_MYSQL_SOCKET=/tmp/rai-exec-mysql/mysql.sock \
  REDIS_URL=redis://127.0.0.1:16379 \
  ./node_modules/.bin/tsx scripts/execution-crash-rehearsal.ts
```

The parent bounds child waits, kills remaining child processes in cleanup, closes queue/pool connections and drops its synthetic database. Permanent guard tests check opt-in rejection and compile both scripts through type-only imports.

## Remaining recovery coverage

This is a first actual process-loss gate, not the entire roadmap rehearsal. Redis server interruption/restart, loss of retained Redis storage, mixed worker versions, late-source authorization changes, pause/cancel races, long-running matching renewal and model receipt consumption remain separate scenarios. Production startup, grants, pooling, maintenance drain and deployment validation remain unapproved.

Richard alone approves and performs merges. Key adoption precedes the next main merge. Release 1 stays recipe-only and held for accepted portable backup plus successful isolated restore. Shopify submission and supervised rollout retain their separate gates. This harness authorizes no production connection, credentials, paid model, migration registration or deployment.
