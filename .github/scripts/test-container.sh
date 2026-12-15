# shellcheck shell=bash
#
# Pulling and starting a throwaway service container for the Tests job.
# Sourced by start-test-mysql.sh and start-test-redis.sh; never run on its own.
#
# Each service is started by a step rather than by `services:`, because a
# service container is pulled BEFORE any step runs: a registry blip then fails
# the job outright, and no step can retry it. start-test-mysql.sh records the
# outage that taught this. The pull below retries over a window several times
# longer than GitHub's own.
#
# One loop for every service, so a fix to it reaches them all.
#
# The caller sets these before sourcing:
#   LOG_PREFIX   how each log line starts, e.g. "[start-test-mysql]"
#   SERVICE      how the log names the service, e.g. "MySQL"
#   IMAGE, CONTAINER
#   PULL_ATTEMPTS, PULL_BACKOFF_SECONDS, READY_ATTEMPTS, READY_INTERVAL_SECONDS
# and defines `service_answers`, which succeeds once the service inside
# CONTAINER answers.

log() { printf '%s %s\n' "$LOG_PREFIX" "$*"; }

pull_image() {
  local attempt
  for ((attempt = 1; attempt <= PULL_ATTEMPTS; attempt++)); do
    if docker pull "$IMAGE"; then
      log "pulled $IMAGE on attempt $attempt"
      return 0
    fi
    if ((attempt == PULL_ATTEMPTS)); then break; fi
    local backoff=$((attempt * PULL_BACKOFF_SECONDS))
    log "pull attempt $attempt of $PULL_ATTEMPTS failed; retrying in ${backoff}s"
    sleep "$backoff"
  done
  log "could not pull $IMAGE after $PULL_ATTEMPTS attempts"
  return 1
}

wait_until_ready() {
  local attempt
  for ((attempt = 1; attempt <= READY_ATTEMPTS; attempt++)); do
    if service_answers; then
      log "$SERVICE answered after $((attempt * READY_INTERVAL_SECONDS))s"
      return 0
    fi
    # A container that has exited will never answer; say so rather than
    # spending the whole window on it.
    if [[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER" 2>/dev/null)" != "true" ]]; then
      log "container is no longer running; its log follows"
      docker logs "$CONTAINER" || true
      return 1
    fi
    sleep "$READY_INTERVAL_SECONDS"
  done
  log "$SERVICE did not become ready; its log follows"
  docker logs "$CONTAINER" || true
  return 1
}
