#!/usr/bin/env bash
# Starts the complete field-kit Compose profile with throwaway values and proves
# one HTTPS login and one Explore read through nginx (GAP-02, GAP-09).
#
# The start and clock-recovery commands are read from the operator docs and run
# as written, so the docs and this check cannot drift apart. Needs ports 80 and
# 8080 free. HTTPS is published on a free port, not 443: CI runners have had 443
# taken ("address already in use"). Only the Compose project created here is
# torn down, volumes included.
set -euo pipefail
cd "$(dirname "$0")/../.."

PROJECT="terrastories-fk-ci-$$"
HOST=fieldkit.terrastories-host.org
# Below the Linux ephemeral range, so no outgoing connection can take it first.
for _ in $(seq 1 20); do
  HTTPS_PORT=$((20000 + RANDOM % 10000))
  [ -n "$(ss -Hltn "sport = :${HTTPS_PORT}")" ] || break
done
BASE="https://${HOST}:${HTTPS_PORT}"
WORK="$(mktemp -d)"

export HONO_PUBLIC_ORIGIN="$BASE" HONO_ALLOW_PLAIN_HTTP=false
export FIELD_KIT_HTTPS_PORT="$HTTPS_PORT"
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
  docker rm -f "${PROJECT}-ip-holder" >/dev/null 2>&1 || true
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

# Evidence for the next port clash: what already listens before the start.
echo "HTTPS port ${HTTPS_PORT}; listeners on 80 and 443 before the start:"
sudo -n ss -ltnp 'sport = :80 or sport = :443' ||
  ss -ltn 'sport = :80 or sport = :443'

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
    --resolve "${HOST}:${HTTPS_PORT}:127.0.0.1" "$@"
}

# Status of a plain-HTTP request to :80.
status_80() {
  curl -sS --max-time 30 --resolve "${HOST}:80:127.0.0.1" \
    -o /dev/null -w '%{http_code}' "http://${HOST}$1"
}

# Default: :80 only redirects, apart from the public CA for enrolling devices.
redirect="$(curl -sS --max-time 30 --resolve "${HOST}:80:127.0.0.1" \
  -o /dev/null -w '%{http_code} %{redirect_url}' "http://${HOST}/v2/bootstrap")"
[ "$redirect" = "301 ${BASE}/v2/bootstrap" ] || fail ":80 did not redirect to HTTPS: ${redirect}"
curl -fsS --max-time 30 --resolve "${HOST}:80:127.0.0.1" \
  -o "$WORK/ca-80.crt" "http://${HOST}/ca.crt"
request -o "$WORK/ca-443.crt" "${BASE}/ca.crt"
cmp -s "$WORK/ca-80.crt" "$WORK/ca-443.crt" || fail '/ca.crt differs between :80 and :443'

# nginx's own redirect must keep the port the client used.
root="$(request -L -o /dev/null -w '%{url_effective}' "${BASE}/")"
[ "$root" = "${BASE}/v2/bootstrap" ] || fail "/ redirected to ${root}"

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

# Offline map. As started, the kit has no map data and tiles still answer. Then
# synthetic files are put in its tiles folder, as an operator would, and every
# URL tileserver generates for them must resolve.
request -o /dev/null "${BASE}/tiles/styles.json"
python3 scripts/ci/field-kit-tiles.py fixture "$WORK/map"
cat >"$WORK/map.yml" <<YAML
services:
  tileserver:
    volumes:
      - $WORK/live:/data/tiles:ro
YAML
# Every later compose call keeps the map, or Compose recreates tileserver
# without it.
compose() {
  docker compose -f docker-compose.yml -f docker-compose.field-kit.yml -f "$WORK/map.yml" "$@"
}
# Waits until nginx has resolved a recreated tileserver. $@ fetches one URL.
wait_for_map() {
  for attempt in $(seq 1 30); do
    "$@" 2>/dev/null | grep -qF '"syn"' && return
    sleep 1
  done
  fail 'nginx did not reach tileserver with map data'
}
# The operator's steps: start with empty folders, copy the files in, restart.
mkdir -p "$WORK"/live/{fonts,mbtiles,sprites,styles}
chmod -R a+rX "$WORK/live"
compose up -d --no-deps --wait --wait-timeout 240 tileserver
cp -a "$WORK/map/tiles/." "$WORK/live/"
compose restart tileserver
wait_for_map request "${BASE}/tiles/styles.json"
python3 scripts/ci/field-kit-tiles.py check "$BASE" --cacert "$WORK/ca.crt" \
  --resolve "${HOST}:${HTTPS_PORT}:127.0.0.1"

# Runbook R4, wrong future date. Create the fault: a certificate issued while the
# clock ran ten days fast, already loaded by nginx.
compose run --rm -T --entrypoint rm tls-init /tls/server.crt
compose run --rm -T -e FIELD_KIT_NOW="$(($(date -u +%s) + 864000))" tls-init
compose exec -T nginx nginx -s reload
sleep 3
if request -o /dev/null "${BASE}/explore/communities" 2>/dev/null; then
  fail 'the not-yet-valid certificate was not served'
fi
refusal="$(compose run --rm -T tls-init 2>&1)" && fail 'tls-init accepted a clock behind the last issue'
case $refusal in
  *'clock is behind'*) ;;
  *) fail "tls-init refused for another reason: ${refusal}" ;;
esac

recovery="$(documented field-kit-clock-recovery docs/OPERATIONS-GOVERNANCE.md)"
[ -n "$recovery" ] || fail 'the runbook has no field-kit-clock-recovery block'
eval "$recovery"
# Same CA: the copy saved above must still verify the new certificate.
request -o /dev/null "${BASE}/explore/communities"

# A recreated api with a new address: hold the old one so it cannot be reused.
network="${PROJECT}_terrastories-network"
api_ip() {
  docker inspect -f "{{(index .NetworkSettings.Networks \"${network}\").IPAddress}}" \
    "$(compose ps -q api)"
}
old_ip="$(api_ip)"
nginx_id="$(compose ps -q nginx)"
compose rm -sf api
docker run -d --name "${PROJECT}-ip-holder" --network "$network" --ip "$old_ip" \
  --entrypoint sleep nginx:1.30-alpine 600 >/dev/null
compose up -d --no-deps --wait --wait-timeout 240 api
[ "$(api_ip)" != "$old_ip" ] || fail 'api kept its address; nothing was proved'
for attempt in $(seq 1 30); do
  request -o /dev/null "${BASE}/v2/bootstrap" 2>/dev/null && break
  [ "$attempt" -lt 30 ] || fail 'nginx did not follow the recreated api'
  sleep 1
done
[ "$(compose ps -q nginx)" = "$nginx_id" ] || fail 'nginx was recreated; nothing was proved'

# The explicit plain-HTTP opt-in serves the API on :80.
export HONO_PUBLIC_ORIGIN="http://${HOST}" HONO_ALLOW_PLAIN_HTTP=true
compose up -d --wait --wait-timeout 240
[ "$(status_80 /v2/bootstrap)" = 200 ] || fail 'the plain-HTTP opt-in did not answer on :80'
# The documented recovery block above names no map file and may have recreated
# tileserver without it; the `up` above then recreated it again.
wait_for_map curl -fsS --max-time 30 --resolve "${HOST}:80:127.0.0.1" \
  "http://${HOST}/tiles/styles.json"
python3 scripts/ci/field-kit-tiles.py check "http://${HOST}" --no-raster --resolve "${HOST}:80:127.0.0.1"

echo 'field-kit compose check: HTTPS, redirect, login, Explore read, clock recovery, new api address, tile URLs and plain-HTTP opt-in passed'
