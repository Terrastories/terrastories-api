#!/usr/bin/env bash
# Starts the complete field-kit Compose profile with throwaway values and proves
# one HTTPS login and one Explore read through nginx (GAP-02, GAP-09).
#
# Needs terrastories-api:field-kit already built, and ports 80, 443 and 8080
# free. Nothing is built or pulled at start time, as on an offline kit. Only the
# Compose project created here is torn down, volumes included.
set -euo pipefail
cd "$(dirname "$0")/../.."

PROJECT="terrastories-fk-ci-$$"
HOST=fieldkit.terrastories-host.org
BASE="https://${HOST}"
WORK="$(mktemp -d)"

export HONO_PUBLIC_ORIGIN="$BASE" HONO_ALLOW_PLAIN_HTTP=false
export FIELD_KIT_TLS_HOSTS='' FIELD_KIT_CA_FINGERPRINT=''
export JWT_SECRET="$(openssl rand -hex 32)" SESSION_SECRET="$(openssl rand -hex 32)"
export AUTH_SERVER_SECRET="$(openssl rand -hex 32)" BOOTSTRAP_SECRET="$(openssl rand -hex 24)"

compose() {
  docker compose --env-file /dev/null -p "$PROJECT" \
    -f docker-compose.yml -f docker-compose.field-kit.yml "$@"
}

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    compose ps -a || true
    compose logs --no-color --tail 40 || true
  fi
  timeout 120 docker compose --env-file /dev/null -p "$PROJECT" \
    -f docker-compose.yml -f docker-compose.field-kit.yml \
    down -v --remove-orphans --timeout 20 >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

fail() {
  echo "field-kit compose check: $1" >&2
  exit 1
}

# tileserver-gl exits when a configured tile directory is missing.
mkdir -p tiles/fonts tiles/sprites tiles/styles tiles/mbtiles
timeout 300 docker compose --env-file /dev/null -p "$PROJECT" \
  -f docker-compose.yml -f docker-compose.field-kit.yml pull --quiet nginx tileserver

# Documented order: create the CA, record its fingerprint, then start.
tls_log="$(compose run --rm --pull never tls-init 2>&1)" || fail "tls-init failed: ${tls_log}"
FIELD_KIT_CA_FINGERPRINT="$(printf '%s\n' "$tls_log" | sed -n 's/.*Fingerprint=//p' | tr -d '\r')"
[ -n "$FIELD_KIT_CA_FINGERPRINT" ] || fail 'tls-init logged no CA fingerprint'

compose up -d --no-build --pull never --wait --wait-timeout 240
compose exec -T nginx nginx -t
compose exec -T nginx cat /etc/nginx/tls/ca.crt >"$WORK/ca.crt"

request() {
  curl -fsS --max-time 30 --cacert "$WORK/ca.crt" \
    --resolve "${HOST}:443:127.0.0.1" "$@"
}

# Random verifier material: the server stores only its hash.
derived="$(openssl rand -hex 32)"
salt="$(openssl rand -base64 16)"
cat >"$WORK/bootstrap.json" <<JSON
{"community":{"name":"Field Kit CI","slug":"field-kit-ci"},"admin":{"username":"field-kit-admin","email":"field-kit@example.test","password":{"algorithm":"client-argon2id+sha256","salt":"${salt}","params":{"memoryKiB":19456,"iterations":2,"parallelism":1},"derivedKey":"${derived}"}},"bootstrapSecret":"${BOOTSTRAP_SECRET}"}
JSON
request -H "Origin: ${BASE}" -H 'Content-Type: application/json' \
  --data-binary "@$WORK/bootstrap.json" -o "$WORK/bootstrap.out" "${BASE}/v2/bootstrap"
grep -qF "$FIELD_KIT_CA_FINGERPRINT" "$WORK/bootstrap.out" ||
  fail 'the bootstrap response lacks the CA fingerprint'

printf '{"identifier":"field-kit-admin","communitySlug":"field-kit-ci","derivedKey":"%s"}' \
  "$derived" >"$WORK/login.json"
request -H "Origin: ${BASE}" -H 'Content-Type: application/json' \
  --data-binary "@$WORK/login.json" -c "$WORK/cookies" -o /dev/null "${BASE}/v2/auth/login"
request -b "$WORK/cookies" -o /dev/null "${BASE}/v2/auth/me"

request -o "$WORK/explore.json" "${BASE}/explore/communities"
node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$WORK/explore.json"

echo 'field-kit compose check: HTTPS login and Explore read passed'
