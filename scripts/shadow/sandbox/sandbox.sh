#!/usr/bin/env bash
# Start, check and stop the V1/V2 sandbox. See README.md.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"

export SANDBOX_WAIT_SECONDS="${SANDBOX_WAIT_SECONDS:-600}"
# One Compose project per worktree, so that "down" never removes another one.
# -p wins over an exported COMPOSE_PROJECT_NAME.
project="shadow-sandbox-$(pwd -P | cksum | cut -d ' ' -f 1)"

compose() { docker compose -p "$project" -f compose.yml "$@"; }

# Where "compare" and "prove" write their records.
out="${SANDBOX_OUT:-${TMPDIR:-/tmp}/$project}"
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

# Every command here starts, changes or removes containers, so it must not reach
# the Docker of another machine.
require_local_docker() {
  local host
  host="$(docker context inspect --format '{{.Endpoints.docker.Host}}')" || host=
  if [[ $host != unix://* || ${DOCKER_HOST:-unix://} != unix://* ]]; then
    echo 'sandbox: refused: DOCKER_HOST or the Docker context is not a local unix socket' >&2
    exit 1
  fi
}

# "compose build" would use the builder of BUILDX_BUILDER or "buildx use", which
# can be on another machine. The builder named like the context, with the driver
# "docker", is the checked Docker Engine itself.
build_images() {
  local builder
  builder="$(docker context show)" || builder=
  # Not "grep -q": it can end the pipe early, which pipefail takes as an error.
  if [[ -z $builder ]] ||
    ! docker buildx inspect "$builder" | grep -E '^Driver: +docker$' >/dev/null; then
    echo 'sandbox: refused: the builder is not the local Docker Engine' >&2
    exit 1
  fi
  compose build --builder "$builder"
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

# Signs in on both sides with the fixture accounts. Runs in the V2 container,
# which has the packages that derive the keys, and goes through the proxy.
check_sign_in() {
  compose exec -T v2 node_modules/.bin/tsx scripts/shadow/sandbox/sign-in.ts \
    http://proxy:3000 http://proxy:3001 || fail 'a sign-in failed'
}

check() {
  published_ports
  check_egress
  check_host
  print_left_out
  check_routes
  check_sign_in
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

# What a viewer, member, editor and admin of rio_verde see on both sides. $1 is
# the records file. "check" must have run: V2 refuses an admin who has no
# recovery codes, and sign-in.ts creates them.
run_signed_in() {
  [[ -x ../../../node_modules/.bin/tsx ]] || fail 'the comparison needs the Node packages: npm ci'
  local accounts status=0
  # mktemp creates it with mode 600. The accounts are synthetic: see
  # tests/fixtures/rails/README.md. Viewer 20 is not in V2; 27 is on both sides.
  accounts="$(mktemp)"
  cat >"$accounts" <<'JSON'
[
  { "role": "viewer", "login": "nullemail_user", "password": "fixture-pass-nullemail-2026" },
  { "role": "member", "login": "member_rio", "password": "fixture-pass-member-2026" },
  { "role": "editor", "login": "editor_rio", "password": "fixture-pass-editor-2026" },
  { "role": "admin", "login": "admin_rio", "password": "fixture-pass-admin-2026" }
]
JSON
  (cd ../../.. && npm run --silent shadow:signed-in -- \
    --v1 "$v1" --v2 "$v2" --accounts-file "$accounts" --out "$1") || status=$?
  rm -f "$accounts"
  return "$status"
}

# Story 1206 is for members. This changes who sees it, in the V2 database only.
set_story_audience() {
  compose exec -T v2 node -e '
    const { changes } = require("better-sqlite3")("/tmp/data/v2.sqlite")
      .prepare("UPDATE stories SET privacy_level = ? WHERE id = 1206")
      .run(process.argv[1]);
    if (changes !== 1) throw new Error("story 1206 is not in V2");
  ' "$1"
}

# With story 1206 for editors only, V2 hides it from exactly one role: member.
# Every record the fault adds must name that role and that story, one of them in
# the story list, and no other record may change. Lengths are left out: they
# count rows, so the fault moves them in records that were there before.
prove_signed_in() {
  local status=0
  [[ -f $out/signed-in.jsonl ]] || fail "no records of a normal run in $out; run: $0 signed-in"
  trap 'set_story_audience members_only' EXIT
  set_story_audience editors
  run_signed_in "$out/signed-in-fault.jsonl" >/dev/null || status=$?
  set_story_audience members_only
  trap - EXIT
  [[ $status == 1 ]] || fail "the signed-in comparison ended with $status, not 1"
  node -e '
    const { readFileSync } = require("node:fs");
    const [before, after] = process.argv.slice(1).map((file) =>
      readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => {
        const r = JSON.parse(line);
        return JSON.stringify([r.role, r.route, r.request.id ?? null, r.path,
          r.kind, r.direction ?? null, r.ids]);
      }));
    const added = after.filter((r) => !before.includes(r)).map((r) => JSON.parse(r));
    const gone = before.filter((r) => !after.includes(r));
    for (const r of added) console.log("added by the fault:", ...r.flat());
    for (const r of gone) console.log("gone with the fault:", r);
    const exact = added.every(([role, , , , , , ids]) =>
      role === "member" && ids.length === 1 && ids[0] === 1206);
    const listed = added.some(([, route, , , , direction]) =>
      route === "stories" && direction === "missing");
    if (!exact || !listed || gone.length > 0) process.exit(1);
  ' "$out/signed-in.jsonl" "$out/signed-in-fault.jsonl" || {
    echo 'sandbox: the hidden story was not reported as expected' >&2
    return 1
  }
  echo 'proved: a story missing for one role is reported for that role only'
}

# Copies one side of the sandbox to $writes/$1-$2, as a V2 database. V1 goes
# through the same three migration stages as at the start.
writes=/tmp/writes
# Each step has its own "|| fail": bash ignores "set -e" in a function that is
# called in a condition.
snapshot() {
  local dir="$writes/$1-$2"
  local lost="cannot copy $1 $2 the writes"
  if [[ $1 == v1 ]]; then
    compose exec -T v1 tar -C /media -cf - . |
      compose exec -T v2 sh -ec "mkdir -p '$dir/blobs'; tar -C '$dir/blobs' -xf -" ||
      fail "$lost: files"
    compose exec -T v2 sh -ec "
      cd '$dir'
      app() { (cd /app && node_modules/.bin/tsx \"\$@\") >>'$dir/log' 2>&1; }
      app scripts/migrate-rails.ts --source postgresql://postgres@db:5432/terrastories \\
        --output '$dir/bundle' --blob-root '$dir/blobs'
      app scripts/migrate-rails-transform.ts --bundle '$dir/bundle' --output '$dir/out' \\
        --allow-manual --include-system-users
      app scripts/migrate-rails-load.ts --transform-output '$dir/out' --target node-sqlite \\
        --data-dir '$dir' --storage-root '$dir/uploads'
      cp out/manifest.json manifest.json" || fail "$lost: migration"
  else
    compose exec -T v2 sh -ec "
      mkdir -p '$dir'
      cp -r /tmp/data/uploads '$dir/uploads'" || fail "$lost: files"
    compose exec -T v2 node -e '
      require("better-sqlite3")("/tmp/data/v2.sqlite").backup(process.argv[1])
        .catch(() => process.exit(1));
    ' "$dir/v2.sqlite" || fail "$lost: database"
  fi
}

# Compares the four copies. $1 is the V2 copy to use as "after".
compare_writes() {
  local status=0
  compose exec -T v2 node_modules/.bin/tsx scripts/shadow/writes.ts "$writes" "$1" || status=$?
  if [[ $status != 2 ]]; then
    compose exec -T v2 cat "$writes/$1.jsonl" >"$out/$1.jsonl" ||
      fail 'cannot read the records'
    echo "records: $out/$1.jsonl"
  fi
  return "$status"
}

# Both servers finish their work on files after they answer.
settle() { sleep 10; }

run_writes() {
  snapshot v1 before
  snapshot v2 before
  compose exec -T v2 node_modules/.bin/tsx scripts/shadow/sandbox/writes.ts \
    run "$writes/plan.json" || fail 'the writes did not finish'
  settle
  snapshot v1 after
  snapshot v2 after
  compare_writes v2-after
}

# Puts V2 back as the writes left it, plants one fault ($1) and compares again.
# The new records must be exactly the lines of $2, sorted; "" means none.
prove_fault() {
  local status=0 added gone
  compose exec -T v2 rm -rf "$writes/v2-fault" || fail 'cannot remove the old copy'
  compose exec -T v2 node_modules/.bin/tsx scripts/shadow/sandbox/writes.ts \
    fault "$writes/plan.json" "$1" || fail "the fault \"$1\" was not planted"
  settle
  snapshot v2 fault
  compare_writes v2-fault >/dev/null || status=$?
  [[ $status == 1 ]] || fail "the comparison ended with $status, not 1"
  added="$(comm -13 <(sort "$out/v2-after.jsonl") <(sort "$out/v2-fault.jsonl"))"
  gone="$(comm -23 <(sort "$out/v2-after.jsonl") <(sort "$out/v2-fault.jsonl"))"
  echo "fault \"$1\" adds: ${added:-nothing}"
  if [[ -n $gone || $added != "$2" ]]; then
    echo "sandbox: not as expected (gone: ${gone:-nothing})" >&2
    return 1
  fi
}

# Without a fault nothing may change; that also shows that the start is right.
prove_writes() {
  [[ -s $out/v2-after.jsonl ]] || fail "no records of a normal run in $out; run: $0 writes"
  prove_fault none ''
  prove_fault field \
    '{"kind":"value","key":"places new:place-a","column":"region","v1":"text of 5","v2":"text of 13"}'
  # The link is gone, and with it a part of what "create story" had to leave.
  prove_fault link '{"kind":"no-effect","key":"create story story-a","side":"v2"}
{"kind":"only-v1","key":"story_places (stories new:story-a, places new:place-a)"}'
  prove_fault file '{"kind":"bytes","key":"files new:photo-of-place-a","side":"v2"}'
  prove_fault none ''
  echo 'proved: a wrong field, a lost link and a changed file are reported, and only that'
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

# Start from empty, so that V1 and V2 hold the same data.
up() {
  # First, so that a refused builder changes nothing. The images do not depend on
  # the running containers.
  # SANDBOX_NO_BUILD=1 keeps the images of an earlier "up", which is only right
  # when nothing but scripts/shadow has changed since. For hosts short of disk.
  [[ ${SANDBOX_NO_BUILD:-} == 1 ]] || build_images
  compose down --volumes --remove-orphans
  compose up --no-build --detach --wait --wait-timeout "$SANDBOX_WAIT_SECONDS" || fail 'a service did not become ready'
  check
}

# The tests load the functions without running a command.
[[ ${BASH_SOURCE[0]} == "$0" ]] || return 0

case "${1:-}" in
  up | check | compare | prove | signed-in | prove-signed-in | writes | prove-writes | down)
    require_local_docker
    ;;
esac

case "${1:-}" in
  up)
    up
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
  signed-in)
    published_ports
    mkdir -p "$out"
    rm -f "$out/signed-in.jsonl"
    status=0
    run_signed_in "$out/signed-in.jsonl" || status=$?
    echo "records: $out/signed-in.jsonl"
    exit "$status"
    ;;
  prove-signed-in)
    published_ports
    prove_signed_in
    ;;
  writes)
    mkdir -p "$out"
    rm -f "$out"/v2-after.jsonl "$out"/v2-fault.jsonl
    # Always a fresh stack: the writes cannot be done twice.
    up
    run_writes
    ;;
  prove-writes) prove_writes ;;
  down) compose down --volumes --remove-orphans ;;
  *)
    echo "usage: $0 up|check|compare|prove|signed-in|prove-signed-in|writes|prove-writes|down" >&2
    exit 2
    ;;
esac
