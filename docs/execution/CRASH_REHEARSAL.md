# Synthetic SQL/BullMQ worker-loss rehearsal

The opt-in harness exercises the actual `ExecutionService`, SQL execution store, `createExecutionWorker`, application queue abstraction and BullMQ in separate Node processes. It never imports the application bootstrap. Its financial authority is `none`; all source data and actors are injected synthetic fixtures.

## Exact boundaries

The harness requires `EXECUTION_REHEARSAL=synthetic-only-20261210`, the exact no-network socket `/tmp/rai-exec-mysql/mysql.sock`, and a dedicated loopback Redis fixture on port 16379. Both scripts refuse a `DATABASE_URL`, check the fixture identities before opening a connection, and verify MySQL networking is disabled. An operator prepares these throwaway fixtures; the application must never run this script.

Only `reconcileai_execution_crash_synthetic` is created and dropped. The SQL candidate is applied only inside that synthetic database. The dedicated queue is `deterministic-investigations-v1`; the harness removes only that queue's keys.

**A loopback port proves nothing about which Redis answers.** A forwarded port (`ssh -L`, `socat`, a platform's connect command) on 127.0.0.1:16379 reaches a shared or production Redis just as well, and the harness obliterates its queue and runs real workers on it. So before either script writes to Redis, it checks what the Redis holds (`scripts/execution-crash-fixture.ts`): every key, in every database, must belong to that queue, or the script stops with `REDIS_NOT_DEDICATED`. Production's Redis fails this today: the application creates every queue, this one included, on its one `REDIS_URL`, and BullMQ keeps each queue's meta key. A Redis holding only this queue's keys passes, so the check relies on no real deployment giving this queue a Redis of its own. The parent's inspector and the child's probe are built with `skipMetasUpdate`: a BullMQ `Queue` otherwise writes its meta key as it connects, before anything is checked.

## Five scenarios

The child stops after an acknowledged enqueue before the SQL outbox acknowledgment, after prepared-attempt commit, after dispatched-attempt commit, or after a deterministic checkpoint commit. The parent sends SIGKILL and launches a new real worker process. Synthetic clock advancement expires the former lease without shortening application policy.

Every restart must reach `needs_review`, retain the prior event and evidence prefixes, keep earlier completed checkpoint digests, and publish exactly three successful step receipts. The prepared/dispatched interruptions retain their interrupted attempts. A fifth scenario launches two real workers against the same admitted run and requires exactly one successful outcome per step.

The review pack still reports the completed job's existing results. It does not rerun matching or resolve an exception. A human acknowledgment is separate from a financial approval.

## Reproduce

Prepare the two throwaway fixtures. One way, as root, with Docker and `redis-server` installed:

```sh
mkdir -p /tmp/rai-exec-mysql && chmod 700 /tmp/rai-exec-mysql
docker run -d --name rai-exec-mysql --entrypoint bash -v /tmp/rai-exec-mysql:/sock mysql:8.0 -c \
  'mysqld --no-defaults --initialize-insecure --user=root --datadir=/var/lib/rai && exec mysqld --no-defaults --user=root --datadir=/var/lib/rai --skip-networking --mysqlx=OFF --socket=/sock/mysql.sock --pid-file=/var/lib/rai/mysqld.pid'
redis-server --port 16379 --bind 127.0.0.1 --save '' --appendonly no --daemonize yes
```

`--no-defaults` matters: the image's configuration sets `user=mysql`, which cannot create the socket in a directory owned by root. The scripts require the socket and its directory to be owned by the user running them, so run the rehearsal as that same user.

Then, from the review worktree (`env -i` clears the environment; the outer shell finds Node first):

```sh
env -i PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" HOME=/tmp NODE_ENV=test \
  EXECUTION_REHEARSAL=synthetic-only-20261210 \
  EXECUTION_TEST_MYSQL_SOCKET=/tmp/rai-exec-mysql/mysql.sock \
  REDIS_URL=redis://127.0.0.1:16379 \
  ./node_modules/.bin/tsx scripts/execution-crash-rehearsal.ts
```

Remove the fixtures afterwards with `docker rm -f rai-exec-mysql` and `redis-cli -p 16379 shutdown nosave`.

The parent bounds child waits, kills remaining child processes in cleanup, closes queue/pool connections and drops its synthetic database. Permanent guard tests check the opt-in and `DATABASE_URL` refusals, the Redis check and that both scripts run it before their first write, and compile both scripts through type-only imports.

## Remaining recovery coverage

This is a first actual process-loss gate, not the entire roadmap rehearsal. Redis server interruption/restart, loss of retained Redis storage, mixed worker versions, late-source authorization changes, pause/cancel races, long-running matching renewal and model receipt consumption remain separate scenarios. Production startup, grants, pooling, maintenance drain and deployment validation remain unapproved.

Richard alone approves and performs merges. Key adoption precedes the next main merge. Release 1 stays recipe-only and held for accepted portable backup plus successful isolated restore. Shopify submission and supervised rollout retain their separate gates. This harness authorizes no production connection, credentials, paid model, migration registration or deployment.
