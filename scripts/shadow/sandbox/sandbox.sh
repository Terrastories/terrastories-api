#!/usr/bin/env bash
# Start, check and stop the V1/V2 sandbox. See README.md.
set -euo pipefail
started_in=$PWD
cd "$(dirname "$0")"

export SANDBOX_WAIT_SECONDS="${SANDBOX_WAIT_SECONDS:-600}"
# One Compose project per worktree, so that "down" never removes another one.
# -p wins over an exported COMPOSE_PROJECT_NAME.
project="shadow-sandbox-$(pwd -P | cksum | cut -d ' ' -f 1)"

compose() { docker compose -p "$project" -f compose.yml "$@"; }

# Where "compare" and "prove" write their records.
out="${SANDBOX_OUT:-${TMPDIR:-/tmp}/$project}"
# A relative path means: from where the command was started.
[[ $out == /* ]] || out="$started_in/$out"
# The one difference that the planted fault must add: route "place", field
# data.typeOfPlace, a changed string.
fault_fingerprint=1300436c242f
fault_route=/explore/communities/rio_verde/places/50

fail() {
  echo "sandbox: $1" >&2
  compose ps -a >&2 || true
  compose logs --tail 100 >&2 || true
  exit 1
}

# V1 must reach its database and nothing outside. The database connection is the
# control: it shows that the probe itself works.
check_egress() {
  compose exec -T v1 ruby -rsocket -e '
    Socket.tcp("db", 5432, connect_timeout: 5).close
    ["1.1.1.1", "s3.us-east-2.amazonaws.com"].each do |host|
      begin
        Socket.tcp(host, 443, connect_timeout: 5).close
        abort "egress is open: #{host}"
      rescue SystemCallError, SocketError => error
        puts "egress blocked: #{host} (#{error.class})"
      end
    end
    abort "AWS variables are set" if ENV.keys.any? { |key| key.start_with?("AWS_") }
  ' || fail 'egress check failed'
}

# The host has no address on the internal network. Docker then gives the first
# address of the subnet to a container; a host that holds it would accept or
# refuse a connection there.
check_host() {
  compose exec -T v1 ruby -rsocket -e '
    own = Socket.ip_address_list.find { |a| a.ipv4? && !a.ipv4_loopback? }.ip_address
    first = own.sub(/\d+\z/, "1")
    peers = %w[db v1 v2 proxy].map { |name| IPSocket.getaddress(name) }
    if peers.include?(first)
      puts "no host address: a container holds #{first}"
      exit
    end
    begin
      Socket.tcp(first, 1, connect_timeout: 5).close
      abort "the host is reachable at #{first}"
    rescue Errno::ECONNREFUSED
      abort "the host is reachable at #{first}"
    rescue SystemCallError => error
      puts "no host at #{first} (#{error.class})"
    end
  ' || fail 'host check failed'
}

# The address that the running proxy of this worktree publishes for a port. The
# port variables of this shell may not be the ones that "up" was given.
published() {
  local address
  address="$(compose port proxy "$1")" && [[ $address == 127.0.0.1:* ]] ||
    fail "the proxy of this worktree does not publish port $1; run: $0 up"
  echo "http://$address"
}

# The rows that the transform did not put into V2.
print_left_out() {
  compose exec -T v2 node -e '
    for (const row of require("/tmp/out/manifest.json").manual)
      console.log("left out of V2:", row.table, row.id, row.code);
  ' || fail 'cannot read the list of left-out rows'
}

# The answer must be 200 and hold the given text. No retries: an error that
# goes away on the second request is still a difference.
check_route() {
  local url=$1 expected=$2 answer status
  answer="$(curl --silent --show-error --max-time 60 --write-out '\n%{http_code}' "$url")" ||
    fail "no answer from $url"
  status="${answer##*$'\n'}"
  if [[ $status != 200 ]]; then
    echo "not ok: $url answered $status" >&2
    failed=1
  elif ! grep -qF -- "$expected" <<<"$answer"; then
    echo "not ok: $url does not hold $expected" >&2
    failed=1
  else
    echo "ok: $url"
  fi
}

# Rows of edge-cases.sql that are not public. The comparison cannot see a leak
# that both sides share, so each side is checked on its own.
check_hidden() {
  local url=$1 status
  status="$(curl --silent --show-error --max-time 60 --output /dev/null --write-out '%{http_code}' "$url")" ||
    fail "no answer from $url"
  if [[ $status != 404 ]]; then
    echo "not ok: $url answered $status, not 404" >&2
    failed=1
  else
    echo "ok: $url is hidden"
  fi
}

check_no_marker() {
  local url=$1 answer
  answer="$(curl --silent --show-error --fail --max-time 60 "$url")" || fail "no answer from $url"
  if grep -qF RESTRICTED-MARKER <<<"$answer"; then
    echo "not ok: $url holds a restricted row" >&2
    failed=1
  else
    echo "ok: $url holds no restricted row"
  fi
}

# The five public read routes on both sides, with ids from the fixtures:
# community rio_verde, story 30 and place 50.
check_routes() {
  local base
  failed=0
  for base in "$v1/api" "$v2/explore"; do
    check_route "$base/communities" '"slug":"rio_verde"'
    check_route "$base/communities/rio_verde" '"slug":"rio_verde"'
    check_route "$base/communities/rio_verde/stories" '"id":30'
    check_route "$base/communities/rio_verde/stories/30" '"id":30'
    check_route "$base/communities/rio_verde/places/50" '"id":50'
    check_no_marker "$base/communities"
    check_no_marker "$base/communities/muitas_vozes"
    check_no_marker "$base/communities/muitas_vozes/stories?limit=100&sort_by=created_at&sort_dir=desc"
    check_hidden "$base/communities/muitas_vozes/stories/1203"
    check_hidden "$base/communities/muitas_vozes/stories/1204"
    check_hidden "$base/communities/so_membros"
    check_hidden "$base/communities/so_membros/stories"
    check_hidden "$base/communities/so_membros/stories/1205"
  done
  [[ $failed == 0 ]] || fail 'a public route failed'
}

check() {
  published_ports
  check_egress
  check_host
  print_left_out
  check_routes
}

published_ports() {
  v1="$(published 3000)"
  v2="$(published 3001)"
}

# Every public community of the database, on both sides. $1 is the records file.
run_compare() {
  [[ -x ../../../node_modules/.bin/tsx ]] || fail 'the comparison needs the Node packages: npm ci'
  # --captured-at: "changed" excuses rows that are newer than the copy. Both
  # sides hold the same rows, so a time after every row excuses nothing.
  # --mapbox-hidden: no community has a public (pk.*) token to expose.
  # No --v1-default-style: this V1 has none configured.
  (cd ../../.. && npm run --silent shadow:compare -- \
    --v1 "$v1" --v2 "$v2" \
    --community rio_verde --community lago_azul \
    --community muitas_vozes --community sem_nada \
    --mapbox-hidden rio_verde --mapbox-hidden lago_azul \
    --mapbox-hidden muitas_vozes --mapbox-hidden sem_nada \
    --captured-at 9999-01-01T00:00:00Z \
    --out "$1")
}

# Makes the proxy alter one field of one V2 answer. Only the proxy of this
# sandbox changes: there is no switch for it in the application.
plant_fault() {
  compose exec -T proxy sh -ec 'mkdir -p /tmp/fault
    cat >/tmp/fault/place.conf
    nginx -s reload' <<CONF
location = $fault_route {
  proxy_pass http://v2:3001;
  proxy_set_header Host \$http_host;
  proxy_set_header Accept-Encoding "";
  sub_filter_types application/json;
  sub_filter '"typeOfPlace":"village"' '"typeOfPlace":"planted-fault"';
}
CONF
}

remove_fault() {
  compose exec -T proxy sh -ec 'rm -f /tmp/fault/place.conf && nginx -s reload'
}

# A second run against the faulty V2 must fail, and differ from the run of
# "compare" by exactly one record with the expected fingerprint.
prove() {
  local status=0 added gone
  [[ -f $out/records.jsonl ]] || fail "no records of a normal run in $out; run: $0 compare"
  trap 'remove_fault' EXIT
  plant_fault
  # The reload is asynchronous.
  for _ in $(seq 30); do
    curl --silent --max-time 10 "$v2$fault_route" | grep -qF planted-fault && break
    sleep 1
  done
  run_compare "$out/records-fault.jsonl" || status=$?
  remove_fault
  trap - EXIT
  added="$(comm -13 <(sort "$out/records.jsonl") <(sort "$out/records-fault.jsonl"))"
  gone="$(comm -23 <(sort "$out/records.jsonl") <(sort "$out/records-fault.jsonl"))"
  echo "added by the fault: ${added:-nothing}"
  if [[ $status == 1 && -z $gone && $added != *$'\n'* &&
    $added == *"\"fingerprint\":\"$fault_fingerprint\""* &&
    $added == *'"verdict":"unexplained"'* ]]; then
    echo "proved: the planted fault is reported as $fault_fingerprint"
  else
    echo "sandbox: the planted fault was not reported as expected (exit $status, gone: ${gone:-nothing})" >&2
    return 1
  fi
}

case "${1:-}" in
  up)
    # Start from empty, so that V1 and V2 hold the same data.
    compose down --volumes --remove-orphans
    compose build
    compose up --detach --wait --wait-timeout "$SANDBOX_WAIT_SECONDS" || fail 'a service did not become ready'
    check
    echo "V1: $v1  V2: $v2  Stop with: $0 down"
    ;;
  check) check ;;
  compare)
    published_ports
    mkdir -p "$out"
    # A run that does not finish must not leave old records behind.
    rm -f "$out/records.jsonl"
    status=0
    run_compare "$out/records.jsonl" || status=$?
    echo "records: $out/records.jsonl"
    exit "$status"
    ;;
  prove)
    published_ports
    prove
    ;;
  down) compose down --volumes --remove-orphans ;;
  *)
    echo "usage: $0 up|check|compare|prove|down" >&2
    exit 2
    ;;
esac
