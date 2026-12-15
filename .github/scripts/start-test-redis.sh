#!/usr/bin/env bash
#
# Start the throwaway Redis the Tests job's Redis-backed tests run against.
#
# Used ONLY by the "Run Redis-backed tests" step, which sets REDIS_URL for the
# *.redis.test.ts files alone. The rest of the suite runs without it, because
# production code picks its queue backend from REDIS_URL: set for every test,
# some tests fail and others quietly move their queue work onto BullMQ (see the
# Tests job in .github/workflows/ci.yml).
#
# Started by a step with retries rather than by `services:`, for the reason
# start-test-mysql.sh records: a service container is pulled before any step
# runs, so a registry blip would fail the job with nothing able to retry it.
# The loop is shared with that script (test-container.sh).
#
# The image is pinned to a minor line, as MySQL's is, so the Redis the proofs
# run on changes only when this file does. BullMQ needs Redis 5.0 or later and
# recommends 6.2 or later. Which version production's Redis runs is not
# recorded in this repository; if it becomes known, pin that line here.
#
# Bound to the runner's loopback only, with no password and no persistence: it
# lives for one job and holds nothing but synthetic queues.
set -euo pipefail

IMAGE="${REDIS_IMAGE:-redis:7.4-alpine}"
CONTAINER="${REDIS_CONTAINER:-reconcileai-test-redis}"

# The same window as MySQL's: ~2.5 minutes of waiting on top of the pulls.
PULL_ATTEMPTS="${REDIS_PULL_ATTEMPTS:-5}"
PULL_BACKOFF_SECONDS="${REDIS_PULL_BACKOFF_SECONDS:-15}"
# Redis without persistence starts in well under a second.
READY_ATTEMPTS="${REDIS_READY_ATTEMPTS:-30}"
READY_INTERVAL_SECONDS="${REDIS_READY_INTERVAL_SECONDS:-1}"

LOG_PREFIX="[start-test-redis]"
SERVICE="Redis"

# Compared to PONG rather than trusting the exit status: redis-cli exits 0 on
# an error reply too, so a server still loading, or one demanding a password,
# would otherwise read as ready.
service_answers() {
  [[ "$(docker exec "$CONTAINER" redis-cli ping 2>/dev/null)" == "PONG" ]]
}

# shellcheck source=.github/scripts/test-container.sh
source "$(dirname "${BASH_SOURCE[0]}")/test-container.sh"

pull_image

log "starting $CONTAINER"
docker run --detach \
  --name "$CONTAINER" \
  --publish 127.0.0.1:6379:6379 \
  "$IMAGE" \
  redis-server --save "" --appendonly no >/dev/null

wait_until_ready
log "ready on 127.0.0.1:6379"
