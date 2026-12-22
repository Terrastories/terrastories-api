#!/usr/bin/env bash
# Starts the complete field-kit Compose profile with throwaway values and proves
# one HTTPS login and one Explore read through nginx (GAP-02, GAP-09).
#
# The start and clock-recovery commands are read from the operator docs and run
# as written, so the docs and this check cannot drift apart. Needs ports 80, 443
# and 8080 free. Only the Compose project created here is torn down, volumes
# included.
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

# The documented commands name no project and must not read a local .env.
export COMPOSE_PROJECT_NAME="$PROJECT" COMPOSE_ENV_FILES=/dev/null

compose() {
  docker compose -f docker-compose.yml -f docker-compose.field-kit.yml "$@"
}

# Prints the bash block that follows <!-- $1 --> in the file $2.
documented() {
  awk -v marker="<!-- $1 -->" '
    $0 == marker { found = 1; next }
    found && /^```bash$/ { code = 1; next }
    code && /^```$/ { exit }
    code' "$2"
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

# Fetched up front only to bound the time; on a kit these are loaded or pulled
# once.
timeout 300 docker compose -f docker-compose.yml -f docker-compose.field-kit.yml \
  pull --quiet nginx tileserver

first_start="$(documented field-kit-first-start README.md)"
[ -n "$first_start" ] || fail 'README.md has no field-kit-first-start block'
eval "$first_start"
[ -n "$FIELD_KIT_CA_FINGERPRINT" ] || fail 'the documented steps recorded no CA fingerprint'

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

# Runbook R4, wrong future date: same CA, and nginx serves a certificate again.
recovery="$(documented field-kit-clock-recovery docs/OPERATIONS-GOVERNANCE.md)"
[ -n "$recovery" ] || fail 'the runbook has no field-kit-clock-recovery block'
eval "$recovery"
request -o /dev/null "${BASE}/explore/communities"

echo 'field-kit compose check: HTTPS login, Explore read and clock recovery passed'
