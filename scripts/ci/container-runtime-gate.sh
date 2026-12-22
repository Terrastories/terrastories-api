#!/usr/bin/env bash
# Container runtime gate (#142 S11).
#
# Proves against a locally built image (the same image Docker CI builds):
#   MODE=production  GET /ready and /health answer 200 and /v2/bootstrap is
#                    well-formed (under the Compose production api limits,
#                    1.0 CPU / 512M); a request held in flight (headers
#                    sent, body incomplete) is completed only after the
#                    gate confirms via a `docker exec` loopback probe that
#                    SIGTERM shutdown has begun (the listener refuses new
#                    connections), while `docker stop` drains the
#                    container, and the container exits 0 within
#                    STOP_TIMEOUT_SECONDS (default 20s, past the app's
#                    default 10s drain deadline) with the graceful-shutdown
#                    log line. Any non-200 readiness, a failed `docker
#                    stop`, or a non-zero container exit fails this script.
#   MODE=field-kit   The same image starts with `--network none` (no
#                    external network at all, under the Compose field-kit
#                    api limits, 0.5 CPU / 256M) and answers /ready and
#                    /v2/bootstrap over container loopback via
#                    `docker exec`, then stops with exit code 0.
#
# Usage:
#   MODE=production IMAGE=terrastories-api:production-test \
#     bash scripts/ci/container-runtime-gate.sh
#   MODE=field-kit IMAGE=terrastories-api:production-test \
#     bash scripts/ci/container-runtime-gate.sh
#
# Optional env: GATE_PORT (3001), CONTAINER_NAME, STOP_TIMEOUT_SECONDS (20),
# READY_ATTEMPTS (12), READY_INTERVAL_SECONDS (5),
# and the JWT_SECRET / SESSION_SECRET / AUTH_SERVER_SECRET /
# BOOTSTRAP_SECRET values (generated with openssl when unset; never logged).

set -euo pipefail

MODE="${MODE:-}"
IMAGE="${IMAGE:-}"
STOP_TIMEOUT_SECONDS="${STOP_TIMEOUT_SECONDS:-20}"
READY_ATTEMPTS="${READY_ATTEMPTS:-12}"
READY_INTERVAL_SECONDS="${READY_INTERVAL_SECONDS:-5}"
GATE_PORT="${GATE_PORT:-3001}"

case "$MODE" in
  production | field-kit) ;;
  *)
    echo "container gate: MODE must be 'production' or 'field-kit' (got '${MODE}')" >&2
    exit 1
    ;;
esac
if [ -z "$IMAGE" ]; then
  echo "container gate: IMAGE must name a built image to test" >&2
  exit 1
fi

CONTAINER_NAME="${CONTAINER_NAME:-terrastories-gate-${MODE}}"
WORK_DIR="$(mktemp -d)"
HOLDER_PID=""

cleanup() {
  # Cleanup must run to completion even when the holder already exited:
  # a failing kill or docker rm here must not skip the remaining removal.
  set +e
  if [ -n "$HOLDER_PID" ]; then
    kill "$HOLDER_PID" 2>/dev/null
  fi
  if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    docker rm -f "$CONTAINER_NAME" >/dev/null
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

fail() {
  echo "container gate (${MODE}): $*" >&2
  if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    echo "--- docker logs ${CONTAINER_NAME} ---" >&2
    docker logs "$CONTAINER_NAME" >&2
  fi
  exit 1
}

require_binary() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "container gate: required binary '${1}' is not on PATH" >&2
    exit 1
  fi
}
require_binary docker
require_binary node
require_binary openssl
if [ "$MODE" = "production" ]; then
  require_binary curl
fi

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "container gate: image '${IMAGE}' is not available (build it first)" >&2
  exit 1
fi

# Fresh throwaway secrets per run; the production/field-kit config gate
# refuses placeholders and short values, and no value is ever printed.
if [ -z "${JWT_SECRET:-}" ]; then JWT_SECRET="$(openssl rand -hex 32)"; fi
if [ -z "${SESSION_SECRET:-}" ]; then SESSION_SECRET="$(openssl rand -hex 32)"; fi
if [ -z "${AUTH_SERVER_SECRET:-}" ]; then AUTH_SERVER_SECRET="$(openssl rand -hex 32)"; fi
if [ -z "${BOOTSTRAP_SECRET:-}" ]; then BOOTSTRAP_SECRET="$(openssl rand -hex 24)"; fi
export JWT_SECRET SESSION_SECRET AUTH_SERVER_SECRET BOOTSTRAP_SECRET

if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
  docker rm -f "$CONTAINER_NAME" >/dev/null
fi

# Assert the container stopped with exit code 0 and the graceful-shutdown
# log line; a SIGKILL (137) or a forced drain-deadline exit (1) fails here.
assert_clean_stop() {
  local stop_status="$1"
  local started_at="$2"
  if [ "$stop_status" -ne 0 ]; then
    fail "docker stop exited ${stop_status}, expected 0"
  fi
  local elapsed=$(( $(date +%s) - started_at ))
  if [ "$elapsed" -gt "$STOP_TIMEOUT_SECONDS" ]; then
    fail "docker stop took ${elapsed}s, past the ${STOP_TIMEOUT_SECONDS}s stop timeout"
  fi
  local exit_code
  exit_code="$(docker inspect --format='{{.State.ExitCode}}' "$CONTAINER_NAME")"
  if [ "$exit_code" != "0" ]; then
    fail "container exited ${exit_code} after docker stop, expected 0 (SIGTERM drain)"
  fi
  local logs
  logs="$(docker logs "$CONTAINER_NAME" 2>&1)"
  case "$logs" in
    *"shutdown: database closed"*) ;;
    *) fail "container logs lack the graceful 'shutdown: database closed' line" ;;
  esac
}

stop_container() {
  # Sets STOP_STATUS for assert_clean_stop.
  set +e
  docker stop --time "$STOP_TIMEOUT_SECONDS" "$CONTAINER_NAME" \
    >"$WORK_DIR/docker-stop.log" 2>&1
  STOP_STATUS=$?
  set -e
}

assert_container_running() {
  local state
  state="$(docker inspect --format='{{.State.Running}}' "$CONTAINER_NAME")"
  if [ "$state" != "true" ]; then
    fail "container is not running during startup (state: ${state})"
  fi
}

# Fetch one URL and require exactly HTTP 200. curl's fail-on-error flag
# alone accepts any status below 400 (for example 201), so the status is
# captured with --write-out and compared to 200; the body is left in the
# file named by $3 for the caller's body assertions. A transport failure
# (no HTTP response at all) fails the gate with the container logs, via
# fail(), instead of exiting silently under errexit.
fetch_exact_200() {
  local label="$1"
  local url="$2"
  local out_file="$3"
  local code
  if ! code="$(curl --silent --show-error --max-time 5 \
    --output "$out_file" --write-out '%{http_code}' "$url")"; then
    fail "GET ${label} failed before an HTTP response was received"
  fi
  if [ "$code" != "200" ]; then
    fail "GET ${label} answered HTTP ${code}, expected 200"
  fi
}

if [ "$MODE" = "production" ]; then
  docker run --name "$CONTAINER_NAME" -d \
    --cpus=1.0 \
    --memory=512m \
    -p "${GATE_PORT}:3001" \
    -e NODE_ENV=production \
    -e DATABASE_URL=/app/data/docker-ci.sqlite \
    -e HONO_PUBLIC_ORIGIN=https://stories.terrastories-host.org \
    -e AUTH_SERVER_SECRET="$AUTH_SERVER_SECRET" \
    -e BOOTSTRAP_SECRET="$BOOTSTRAP_SECRET" \
    -e JWT_SECRET="$JWT_SECRET" \
    -e SESSION_SECRET="$SESSION_SECRET" \
    "$IMAGE" >/dev/null

  ready=false
  for _ in $(seq 1 "$READY_ATTEMPTS"); do
    # Require exactly 200, not merely below 400: capture the HTTP status
    # and compare it. A transport failure counts as a 000 attempt and the
    # loop still retires into the explicit fail below.
    ready_code="$(curl --silent --output /dev/null \
      --write-out '%{http_code}' --max-time 5 \
      "http://127.0.0.1:${GATE_PORT}/ready" 2>/dev/null)" \
      || ready_code="000"
    if [ "$ready_code" = "200" ]; then
      ready=true
      break
    fi
    assert_container_running
    sleep "$READY_INTERVAL_SECONDS"
  done
  if [ "$ready" != "true" ]; then
    fail "GET /ready did not answer 200 within ${READY_ATTEMPTS} attempts"
  fi

  # Explicit post-startup assertions (no retry masking): /ready must be
  # exactly 200 with status "ready", /health and /v2/bootstrap exactly
  # 200 and well-formed.
  fetch_exact_200 "/ready" "http://127.0.0.1:${GATE_PORT}/ready" \
    "$WORK_DIR/ready.json"
  fetch_exact_200 "/health" "http://127.0.0.1:${GATE_PORT}/health" \
    "$WORK_DIR/health.json"
  fetch_exact_200 "/v2/bootstrap" \
    "http://127.0.0.1:${GATE_PORT}/v2/bootstrap" "$WORK_DIR/bootstrap.json"
  ready_json="$(cat "$WORK_DIR/ready.json")"
  health_json="$(cat "$WORK_DIR/health.json")"
  bootstrap_json="$(cat "$WORK_DIR/bootstrap.json")"
  READY_JSON="$ready_json" HEALTH_JSON="$health_json" \
    BOOTSTRAP_JSON="$bootstrap_json" node --input-type=module <<'NODE'
      const ready = JSON.parse(process.env.READY_JSON);
      const health = JSON.parse(process.env.HEALTH_JSON);
      const bootstrap = JSON.parse(process.env.BOOTSTRAP_JSON);
      if (!ready || ready.status !== 'ready') {
        process.stderr.write('/ready did not report status "ready"\n');
        process.exit(1);
      }
      if (ready.plainHttp !== false) {
        process.stderr.write('/ready did not report plainHttp false\n');
        process.exit(1);
      }
      if (!health || health.status !== 'ok') {
        process.stderr.write('/health did not report status "ok"\n');
        process.exit(1);
      }
      if (!bootstrap || typeof bootstrap.open !== 'boolean') {
        process.stderr.write('/v2/bootstrap response is malformed\n');
        process.exit(1);
      }
NODE

  # Production images must not expose the development seed endpoint.
  docker exec "$CONTAINER_NAME" node --input-type=module -e '
    for (const method of ["GET", "HEAD"]) {
      const response = await fetch("http://127.0.0.1:3001/dev/seed", {
        method,
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status !== 404) process.exit(1);
    }'

  # Hold one request in flight with an incomplete body, then complete it
  # only once shutdown has begun, while `docker stop` is draining. This
  # mirrors the in-process drain proof in
  # tests/hono/runtime-readiness.test.ts through the container boundary
  # (dumb-init -> node SIGTERM -> server.close -> handler settles).
  cat >"$WORK_DIR/holder.mjs" <<'NODE'
import net from 'node:net';
import { existsSync, writeFileSync } from 'node:fs';

const [portRaw, readyFile, resultFile, releaseFile] = process.argv.slice(2);
const port = Number(portRaw);
let response = '';

const socket = net.connect(port, '127.0.0.1');
socket.setEncoding('utf8');
socket.on('data', (chunk) => {
  response += chunk;
});
const closed = new Promise((resolve) => {
  socket.on('close', resolve);
});
let timedOut = false;
const gaveUp = setTimeout(() => {
  timedOut = true;
  socket.destroy();
}, 15_000);

function finishHeldRequest() {
  writeFileSync(
    resultFile,
    timedOut ? `timeout\n${response}` : response
  );
  const drained =
    /^HTTP\/1\.1 400 /.test(response) &&
    response.includes('{"error":"Invalid request"}');
  process.exit(drained && !timedOut ? 0 : 1);
}

socket.on('error', () => {
  // A reset socket mid-drain means the request was cut, not drained.
  clearTimeout(gaveUp);
  writeFileSync(resultFile, `error\n${response}`);
  process.exit(1);
});
await new Promise((resolve) => socket.on('connect', resolve));
socket.write(
  'POST /v2/auth/prelogin HTTP/1.1\r\nHost: x\r\n' +
    'Content-Type: application/json\r\nContent-Length: 2\r\n' +
    'Connection: close\r\n\r\n{'
);
writeFileSync(readyFile, 'in-flight\n');
// Complete the body only after the gate confirms SIGTERM shutdown has
// begun (its loopback probe is refused by the closing listener) and
// touches the release file; a fixed timer here could false-pass on a
// slow runner by finishing before the signal ever arrives.
while (!existsSync(releaseFile) && !timedOut) {
  await new Promise((resolve) => setTimeout(resolve, 50));
}
if (!timedOut) socket.write('}');
await closed;
clearTimeout(gaveUp);
finishHeldRequest();
NODE

  node "$WORK_DIR/holder.mjs" "$GATE_PORT" "$WORK_DIR/inflight" \
    "$WORK_DIR/holder-result" "$WORK_DIR/release-holder" &
  HOLDER_PID=$!

  inflight=false
  for _ in $(seq 1 100); do
    if [ -f "$WORK_DIR/inflight" ]; then
      inflight=true
      break
    fi
    sleep 0.1
  done
  if [ "$inflight" != "true" ]; then
    fail "in-flight request holder never established the held request"
  fi

  stop_started_at="$(date +%s)"
  set +e
  docker stop --time "$STOP_TIMEOUT_SECONDS" "$CONTAINER_NAME" \
    >"$WORK_DIR/docker-stop.log" 2>&1 &
  STOP_PID=$!

  # Confirm shutdown has begun before releasing the held request: probe
  # /ready over container loopback via docker exec (bypassing the
  # published-port proxy) until new connections are refused twice in a
  # row, which is server.close() taking effect. Only an ECONNREFUSED
  # (probe exit 2) counts: any other probe failure (a non-200, a fetch
  # timeout, or an exec error) resets the count instead of releasing
  # the holder early, and requiring two refusals keeps a single
  # transient refusal from releasing it before SIGTERM lands. If the
  # holder dies first, the loop breaks and the holder-status check
  # below fails the gate.
  shutdown_begun=false
  probe_failures=0
  for _ in $(seq 1 100); do
    if ! kill -0 "$HOLDER_PID" 2>/dev/null; then
      break
    fi
    probe_status=0
    docker exec "$CONTAINER_NAME" node --input-type=module -e '
        try {
          const probe = await fetch("http://127.0.0.1:3001/ready", {
            signal: AbortSignal.timeout(5_000),
          });
          if (probe.status !== 200) process.exit(1);
        } catch (error) {
          const cause = error?.cause;
          const refused =
            cause?.code === "ECONNREFUSED" ||
            cause?.errors?.some((entry) => entry?.code === "ECONNREFUSED");
          process.exit(refused ? 2 : 1);
        }' >/dev/null 2>&1 || probe_status=$?
    if [ "$probe_status" -eq 0 ]; then
      probe_failures=0
    elif [ "$probe_status" -eq 2 ]; then
      probe_failures=$((probe_failures + 1))
      if [ "$probe_failures" -ge 2 ]; then
        shutdown_begun=true
        break
      fi
    else
      probe_failures=0
    fi
    sleep 0.2
  done
  if [ "$shutdown_begun" = "true" ]; then
    touch "$WORK_DIR/release-holder"
  fi

  wait "$HOLDER_PID"
  holder_status=$?
  HOLDER_PID=""
  wait "$STOP_PID"
  stop_status=$?
  set -e

  if [ "$holder_status" -ne 0 ]; then
    if [ -f "$WORK_DIR/holder-result" ]; then
      cat "$WORK_DIR/holder-result" >&2
    fi
    fail "in-flight request did not complete during SIGTERM drain (holder exit ${holder_status})"
  fi
  if ! grep -q 'HTTP/1.1 400' "$WORK_DIR/holder-result"; then
    fail "in-flight request did not receive its drained 400 response"
  fi
  assert_clean_stop "$stop_status" "$stop_started_at"
  echo "container gate (production): /ready 200, SIGTERM drain exit 0 within ${STOP_TIMEOUT_SECONDS}s — pass"
  exit 0
fi

# MODE=field-kit: no network at all. Published ports cannot exist under
# `--network none`, so readiness is probed over container loopback.
docker run --name "$CONTAINER_NAME" -d \
  --cpus=0.5 \
  --memory=256m \
  --network none \
  -e NODE_ENV=field-kit \
  -e OFFLINE_MODE=true \
  -e FIELD_KIT_MODE=true \
  -e HONO_ALLOW_PLAIN_HTTP=true \
  -e HONO_PUBLIC_ORIGIN=http://192.168.4.1 \
  -e DATABASE_URL=./data/field-kit.db \
  -e ERASURE_RECORDS_ROOT=/app/erasure-records \
  -e HONO_HOST=0.0.0.0 \
  -e HONO_PORT=3001 \
  -e HONO_STORAGE_ROOT=/app/uploads \
  -e AUTH_SERVER_SECRET="$AUTH_SERVER_SECRET" \
  -e BOOTSTRAP_SECRET="$BOOTSTRAP_SECRET" \
  -e JWT_SECRET="$JWT_SECRET" \
  -e SESSION_SECRET="$SESSION_SECRET" \
  "$IMAGE" >/dev/null

network_mode="$(docker inspect --format='{{.HostConfig.NetworkMode}}' "$CONTAINER_NAME")"
if [ "$network_mode" != "none" ]; then
  fail "field-kit container network mode is '${network_mode}', expected 'none'"
fi

check_offline() {
  docker exec "$CONTAINER_NAME" node --input-type=module -e '
    try {
      const ready = await fetch("http://127.0.0.1:3001/ready", {
        signal: AbortSignal.timeout(5_000),
      });
      if (ready.status !== 200) process.exit(1);
      const readyBody = await ready.json();
      if (!readyBody || readyBody.status !== "ready") process.exit(1);
      const health = await fetch("http://127.0.0.1:3001/health", {
        signal: AbortSignal.timeout(5_000),
      });
      if (health.status !== 200) process.exit(1);
      const bootstrap = await fetch("http://127.0.0.1:3001/v2/bootstrap", {
        signal: AbortSignal.timeout(5_000),
      });
      if (bootstrap.status !== 200) process.exit(1);
      const bootstrapBody = await bootstrap.json();
      if (!bootstrapBody || typeof bootstrapBody.open !== "boolean") {
        process.exit(1);
      }
    } catch {
      process.exit(1);
    }'
}

ready=false
for _ in $(seq 1 "$READY_ATTEMPTS"); do
  if check_offline; then
    ready=true
    break
  fi
  assert_container_running
  sleep "$READY_INTERVAL_SECONDS"
done
if [ "$ready" != "true" ]; then
  fail "offline field-kit container did not answer /ready 200 and bootstrap within ${READY_ATTEMPTS} attempts"
fi

# Final explicit assertion outside the retry loop: any failure here is a
# gate failure, not another retry.
if ! check_offline; then
  fail "offline field-kit container failed its final /ready + bootstrap check"
fi

stop_started_at="$(date +%s)"
stop_container
assert_clean_stop "$STOP_STATUS" "$stop_started_at"
echo "container gate (field-kit): offline start (--network none), /ready 200, bootstrap ok, clean stop — pass"
