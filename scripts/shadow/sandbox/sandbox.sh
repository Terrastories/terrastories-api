#!/usr/bin/env bash
# Start, check and stop the V1/V2 sandbox. See README.md.
set -euo pipefail
cd "$(dirname "$0")"

export SANDBOX_WAIT_SECONDS="${SANDBOX_WAIT_SECONDS:-600}"
# One Compose project per worktree, so that "down" never removes another one.
# -p wins over an exported COMPOSE_PROJECT_NAME.
project="shadow-sandbox-$(pwd -P | cksum | cut -d ' ' -f 1)"

compose() { docker compose -p "$project" -f compose.yml "$@"; }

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
  done
  [[ $failed == 0 ]] || fail 'a public route failed'
}

check() {
  v1="$(published 3000)"
  v2="$(published 3001)"
  check_egress
  check_host
  print_left_out
  check_routes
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
  down) compose down --volumes --remove-orphans ;;
  *)
    echo "usage: $0 up|check|down" >&2
    exit 2
    ;;
esac
