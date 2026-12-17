#!/usr/bin/env bash
# Full-disk gate (#149 S18).
#
# Runs the production image with a small tmpfs mounted at the media root
# (HONO_STORAGE_ROOT=/app/uploads), fills that tmpfs, and proves the
# behaviour an operator relies on when the media volume runs out of space:
#
#   - POST /v2/media (a real upload, after bootstrap) fails with a 5xx
#     (500 today, 507 accepted) and an error body, never a success;
#   - no File row is left behind and no partial bytes or `.tmp-*` staging
#     file remain under the media root;
#   - reads keep working: /health stays 200, GET of an existing media object
#     still returns the same bytes, and /ready follows its documented
#     semantics (503 while the media-root probe cannot write);
#   - after space is freed, /ready recovers to 200 and the retried upload
#     succeeds, so the failure did not poison the process.
#
# Any unexpected outcome fails this script (and therefore the CI job): the
# workflow runs it without failure masking.
#
# Usage:
#   IMAGE=terrastories-api:production-test bash scripts/ci/full-disk-check.sh
#
# Optional env: GATE_PORT (3002), CONTAINER_NAME
# (terrastories-full-disk), TMPFS_SIZE (2m), READY_ATTEMPTS (12),
# READY_INTERVAL_SECONDS (5), and the JWT_SECRET / SESSION_SECRET /
# AUTH_SERVER_SECRET / BOOTSTRAP_SECRET values (generated with openssl when
# unset; never logged).

set -euo pipefail

IMAGE="${IMAGE:-}"
GATE_PORT="${GATE_PORT:-3002}"
TMPFS_SIZE="${TMPFS_SIZE:-2m}"
READY_ATTEMPTS="${READY_ATTEMPTS:-12}"
READY_INTERVAL_SECONDS="${READY_INTERVAL_SECONDS:-5}"
CONTAINER_NAME="${CONTAINER_NAME:-terrastories-full-disk}"
DB_PATH="/app/data/docker-ci.sqlite"
MEDIA_ROOT="/app/uploads"
BASE_URL="http://127.0.0.1:${GATE_PORT}"

if [ -z "$IMAGE" ]; then
  echo "full-disk gate: IMAGE must name a built image to test" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"

cleanup() {
  # Cleanup runs to completion even when a check already failed.
  set +e
  if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    docker rm -f "$CONTAINER_NAME" >/dev/null
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

fail() {
  echo "full-disk gate: $*" >&2
  if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    echo "--- docker logs ${CONTAINER_NAME} ---" >&2
    docker logs "$CONTAINER_NAME" >&2
    echo "--- media root ---" >&2
    docker exec "$CONTAINER_NAME" df -k "$MEDIA_ROOT" >&2
  fi
  exit 1
}

require_binary() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "full-disk gate: required binary '${1}' is not on PATH" >&2
    exit 1
  fi
}

require_binary docker
require_binary node
require_binary openssl
require_binary curl

if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
  echo "full-disk gate: image '${IMAGE}' is not available (build it first)" >&2
  exit 1
fi

# Fresh throwaway secrets per run; the production config gate refuses
# placeholders and short values, and no value is ever printed.
if [ -z "${JWT_SECRET:-}" ]; then JWT_SECRET="$(openssl rand -hex 32)"; fi
if [ -z "${SESSION_SECRET:-}" ]; then SESSION_SECRET="$(openssl rand -hex 32)"; fi
if [ -z "${AUTH_SERVER_SECRET:-}" ]; then AUTH_SERVER_SECRET="$(openssl rand -hex 32)"; fi
if [ -z "${BOOTSTRAP_SECRET:-}" ]; then BOOTSTRAP_SECRET="$(openssl rand -hex 24)"; fi
export JWT_SECRET SESSION_SECRET AUTH_SERVER_SECRET BOOTSTRAP_SECRET

if docker container inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
  docker rm -f "$CONTAINER_NAME" >/dev/null
fi

# The media root is a small tmpfs so filling it is fast, bounded and never
# touches the database volume. mode=1777 because the mount replaces the
# image's terrastories-owned directory with a root-owned mountpoint.
docker run --name "$CONTAINER_NAME" -d \
  --tmpfs "${MEDIA_ROOT}:rw,size=${TMPFS_SIZE},mode=1777" \
  --cpus=1.0 \
  --memory=512m \
  -p "${GATE_PORT}:3001" \
  -e NODE_ENV=production \
  -e DATABASE_URL="$DB_PATH" \
  -e HONO_PUBLIC_ORIGIN=https://stories.terrastories-host.org \
  -e AUTH_SERVER_SECRET="$AUTH_SERVER_SECRET" \
  -e BOOTSTRAP_SECRET="$BOOTSTRAP_SECRET" \
  -e JWT_SECRET="$JWT_SECRET" \
  -e SESSION_SECRET="$SESSION_SECRET" \
  "$IMAGE" >/dev/null

# The row and leftover-byte assertions read the same SQLite file the app
# serves and list the media root itself, so they cannot be satisfied by
# unrelated state.
if ! docker exec "$CONTAINER_NAME" sh -c 'command -v sqlite3' >/dev/null 2>&1; then
  fail "the image has no sqlite3 binary for the File-row assertion"
fi

http_code() {
  # $1 method, $2 url, $3 output file, remaining args passed to curl.
  local method="$1" url="$2" out="$3"
  shift 3
  local code
  if ! code="$(curl --silent --show-error --max-time 30 \
    --request "$method" --output "$out" --write-out '%{http_code}' \
    "$@" "$url")"; then
    fail "${method} ${url} failed before an HTTP response was received"
  fi
  printf '%s' "$code"
}

ready=false
for _ in $(seq 1 "$READY_ATTEMPTS"); do
  ready_code="$(curl --silent --output /dev/null \
    --write-out '%{http_code}' --max-time 5 "${BASE_URL}/ready" 2>/dev/null)" \
    || ready_code="000"
  if [ "$ready_code" = "200" ]; then
    ready=true
    break
  fi
  state="$(docker inspect --format='{{.State.Running}}' "$CONTAINER_NAME")"
  if [ "$state" != "true" ]; then
    fail "container is not running during startup (state: ${state})"
  fi
  sleep "$READY_INTERVAL_SECONDS"
done
if [ "$ready" != "true" ]; then
  fail "GET /ready did not answer 200 within ${READY_ATTEMPTS} attempts"
fi

# Bootstrap a first community and admin. The password verifier is generated
# material: the derived key is random and the server only stores its hash,
# so no Argon2 dependency is needed in this gate. The session cookie is
# Secure (production origin) but curl talks plain HTTP to the published
# port, so the token is sent explicitly instead of through the cookie jar.
DERIVED_KEY="$(openssl rand -hex 32)"
SALT="$(openssl rand -base64 16)"
cat >"$WORK_DIR/bootstrap.json" <<JSON
{"community":{"name":"Full Disk CI","slug":"full-disk-ci"},"admin":{"username":"full-disk-admin","email":"full-disk@example.test","password":{"algorithm":"client-argon2id+sha256","salt":"${SALT}","params":{"memoryKiB":19456,"iterations":2,"parallelism":1},"derivedKey":"${DERIVED_KEY}"}},"bootstrapSecret":"${BOOTSTRAP_SECRET}"}
JSON
bootstrap_code="$(http_code POST "${BASE_URL}/v2/bootstrap" \
  "$WORK_DIR/bootstrap.out" \
  -H 'Content-Type: application/json' \
  --data-binary "@$WORK_DIR/bootstrap.json" -c "$WORK_DIR/cookies")"
if [ "$bootstrap_code" != "201" ]; then
  fail "POST /v2/bootstrap answered HTTP ${bootstrap_code}, expected 201"
fi
SESSION_TOKEN="$(awk '$6 == "ts_session" { print $7 }' "$WORK_DIR/cookies")"
if [ -z "$SESSION_TOKEN" ]; then
  fail "bootstrap response set no ts_session cookie"
fi
COOKIE_HEADER="Cookie: ts_session=${SESSION_TOKEN}"

# One successful upload first: it is the "existing content" whose read must
# survive the full disk, and it creates the tenant directories.
printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' \
  | base64 -d >"$WORK_DIR/existing.png"
EXISTING_SHA="$(openssl dgst -sha256 -r "$WORK_DIR/existing.png" | cut -d' ' -f1)"
existing_code="$(http_code POST "${BASE_URL}/v2/media?filename=existing.png" \
  "$WORK_DIR/existing.out" \
  -H "$COOKIE_HEADER" -H 'Content-Type: image/png' \
  -H "x-content-sha256: ${EXISTING_SHA}" \
  --data-binary "@$WORK_DIR/existing.png")"
if [ "$existing_code" != "201" ]; then
  fail "seed upload answered HTTP ${existing_code}, expected 201"
fi
EXISTING_ID="$(node -p \
  "JSON.parse(require('fs').readFileSync('$WORK_DIR/existing.out', 'utf8')).data.id")"
if [ -z "$EXISTING_ID" ]; then
  fail "seed upload returned no data.id"
fi

# The failing upload is the same valid PNG plus padding, so header sniffing
# succeeds and the failure comes from the filesystem, not validation.
head -c 65536 /dev/zero >>"$WORK_DIR/existing.png"
UPLOAD_SHA="$(openssl dgst -sha256 -r "$WORK_DIR/existing.png" | cut -d' ' -f1)"

rows_before="$(docker exec "$CONTAINER_NAME" sqlite3 "$DB_PATH" \
  'select count(*) from files;')"
docker exec "$CONTAINER_NAME" find "$MEDIA_ROOT" -type f | sort \
  >"$WORK_DIR/files-before.txt"

# Fill the tmpfs. dd is expected to fail on the last block; a zero exit
# means the mount was not actually bounded and the rest would prove nothing.
set +e
docker exec "$CONTAINER_NAME" dd if=/dev/zero of="${MEDIA_ROOT}/fill.bin" \
  bs=4096 status=none >"$WORK_DIR/fill.out" 2>"$WORK_DIR/fill.err"
fill_status=$?
set -e
if [ "$fill_status" -eq 0 ]; then
  fail "the media tmpfs did not fill (dd exited 0)"
fi
available_kb="$(docker exec "$CONTAINER_NAME" df -k "$MEDIA_ROOT" \
  | awk 'NR == 2 { print $4 }')"
case "$available_kb" in
  '' | *[!0-9]*) fail "could not read free space (got '${available_kb}')" ;;
esac
if [ "$available_kb" -ge 4 ]; then
  cat "$WORK_DIR/fill.err" >&2
  fail "media root still reports ${available_kb} KiB free after filling"
fi

# The upload must fail as a server error, not succeed or be rejected as a
# client error.
upload_code="$(http_code POST "${BASE_URL}/v2/media?filename=full.png" \
  "$WORK_DIR/upload.out" \
  -H "$COOKIE_HEADER" -H 'Content-Type: image/png' \
  -H "x-content-sha256: ${UPLOAD_SHA}" \
  --data-binary "@$WORK_DIR/existing.png")"
case "$upload_code" in
  500 | 507) ;;
  *) fail "upload on a full disk answered HTTP ${upload_code}, expected 500 or 507" ;;
esac
if ! node -e '
  const body = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (!body || typeof body.error !== "string" || body.data) process.exit(1);
' "$WORK_DIR/upload.out"; then
  fail "upload failure body is not a plain error response"
fi

rows_after="$(docker exec "$CONTAINER_NAME" sqlite3 "$DB_PATH" \
  'select count(*) from files;')"
if [ "$rows_after" != "$rows_before" ]; then
  fail "a failed upload left a File row (before ${rows_before}, after ${rows_after})"
fi
docker exec "$CONTAINER_NAME" find "$MEDIA_ROOT" -type f | sort \
  >"$WORK_DIR/files-after.txt"
if ! grep -qx "${MEDIA_ROOT}/fill.bin" "$WORK_DIR/files-after.txt"; then
  fail "the fill file is missing from the media root listing"
fi
grep -vx "${MEDIA_ROOT}/fill.bin" "$WORK_DIR/files-after.txt" \
  >"$WORK_DIR/files-after-without-fill.txt"
if ! diff -u "$WORK_DIR/files-before.txt" \
  "$WORK_DIR/files-after-without-fill.txt" >"$WORK_DIR/files.diff"; then
  cat "$WORK_DIR/files.diff" >&2
  fail "a failed upload left partial bytes under the media root"
fi

# Reads must keep working while the disk is full. /ready is expected to be
# 503: the Node readiness probe writes one byte to the media root, and the
# documented semantics are "exists + writable, failure is 503".
health_code="$(http_code GET "${BASE_URL}/health" "$WORK_DIR/health.out")"
if [ "$health_code" != "200" ]; then
  fail "GET /health answered HTTP ${health_code} on a full disk, expected 200"
fi
if ! node -e '
  const body = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
  if (!body || body.status !== "ok") process.exit(1);
' "$WORK_DIR/health.out"; then
  fail "/health did not report status ok"
fi
ready_code="$(http_code GET "${BASE_URL}/ready" "$WORK_DIR/ready-full.out")"
if [ "$ready_code" != "503" ]; then
  fail "GET /ready answered HTTP ${ready_code} on a full disk, expected the documented 503"
fi
existing_read_code="$(http_code GET "${BASE_URL}/v2/media/${EXISTING_ID}" \
  "$WORK_DIR/existing-read.out" -H "$COOKIE_HEADER")"
if [ "$existing_read_code" != "200" ]; then
  fail "GET of existing media answered HTTP ${existing_read_code} on a full disk, expected 200"
fi
existing_read_sha="$(openssl dgst -sha256 -r \
  "$WORK_DIR/existing-read.out" | cut -d' ' -f1)"
if [ "$existing_read_sha" != "$EXISTING_SHA" ]; then
  fail "GET of existing media returned different bytes on a full disk"
fi

# Recovery: freeing space restores readiness and a retry succeeds.
docker exec "$CONTAINER_NAME" rm -f "${MEDIA_ROOT}/fill.bin"
ready=false
for _ in $(seq 1 "$READY_ATTEMPTS"); do
  ready_code="$(curl --silent --output /dev/null \
    --write-out '%{http_code}' --max-time 5 "${BASE_URL}/ready" 2>/dev/null)" \
    || ready_code="000"
  if [ "$ready_code" = "200" ]; then
    ready=true
    break
  fi
  sleep 1
done
if [ "$ready" != "true" ]; then
  fail "GET /ready did not recover to 200 after the media root was freed"
fi
retry_code="$(http_code POST "${BASE_URL}/v2/media?filename=retry.png" \
  "$WORK_DIR/retry.out" \
  -H "$COOKIE_HEADER" -H 'Content-Type: image/png' \
  -H "x-content-sha256: ${UPLOAD_SHA}" \
  --data-binary "@$WORK_DIR/existing.png")"
if [ "$retry_code" != "201" ]; then
  fail "retried upload after freeing space answered HTTP ${retry_code}, expected 201"
fi

echo "full-disk gate: upload ${upload_code} with no File row or partial bytes, /health 200, /ready 503 on full and 200 after recovery, existing media readable, retry 201 — pass"
