#!/usr/bin/env bash
# Start, check and stop the V1/V2 sandbox. See README.md.
set -euo pipefail
started_in=$PWD
cd "$(dirname "${BASH_SOURCE[0]}")"

export SANDBOX_WAIT_SECONDS="${SANDBOX_WAIT_SECONDS:-600}"
# One Compose project per worktree, so that "down" never removes another one.
# -p wins over an exported COMPOSE_PROJECT_NAME.
project="shadow-sandbox-$(pwd -P | cksum | cut -d ' ' -f 1)"

compose() { docker compose -p "$project" -f compose.yml "$@"; }

# The revision of this checkout: HEAD, plus "-dirty-DIGEST" when any file that
# the V2 build could copy differs from HEAD: tracked changes and untracked files
# that are not ignored. The image holds the files copied at "up", so "up" stamps
# this into the container and "compare"/"prove" read it back from the running
# one.
source_revision() {
  local root revision changes
  root="$(git rev-parse --show-toplevel)" || return 1
  revision="$(git rev-parse HEAD)" || return 1
  if [[ -n "$(git -C "$root" status --porcelain -- . ':!node_modules')" ]]; then
    changes="$(cd "$root" && {
      git diff HEAD --binary &&
        git ls-files -z --others --exclude-standard --exclude=node_modules |
        LC_ALL=C sort -z | xargs -0 -r sha256sum
    } | sha256sum | cut -c1-12)" || return 1
    revision+="-dirty-$changes"
  fi
  printf '%s' "$revision"
}

# Where "compare" and "prove" write their records.
out="${SANDBOX_OUT:-${TMPDIR:-/tmp}/$project}"
# A relative path means: from where the command was started.
[[ $out == /* ]] || out="$started_in/$out"
# Files in the checkout are part of the source stamp below.
case "$(realpath -m "$out")/" in
  "$(realpath "$(git rev-parse --show-toplevel)")"/*)
    echo 'sandbox: SANDBOX_OUT must be a folder outside the checkout' >&2
    exit 2
    ;;
esac
# The one difference that the planted fault must add: route "place", field
# data.typeOfPlace, a changed string.
fault_fingerprint=1300436c242f
fault_route=/explore/communities/rio_verde/places/50
# The request the added record names: place 50 of rio_verde, the first
# community passed to the comparison (run_compare), as crawl.ts writes it.
fault_request='"request":{"route":"place","community":1,"id":50}'

fail() {
  echo "sandbox: $1" >&2
  compose ps -a >&2 || true
  compose logs --tail 100 >&2 || true
  exit 1
}

# The endpoint of the Docker on this machine, a local unix socket. Every command
# here starts, changes or removes containers, so it must not reach the Docker of
# another machine.
local_docker_endpoint() {
  local host
  host="$(docker context inspect --format '{{.Endpoints.docker.Host}}')" || host=
  if [[ $host != unix://* || ${DOCKER_HOST:-unix://} != unix://* ]]; then
    echo 'sandbox: refused: DOCKER_HOST or the Docker context is not a local unix socket' >&2
    return 1
  fi
  printf '%s' "$host"
}

require_local_docker() {
  local_docker_endpoint >/dev/null
}

# "compose build" would use the builder of BUILDX_BUILDER or "buildx use", which
# can be on another machine. Addressed by its socket, Docker has one builder,
# "default": the checked Docker Engine itself. DOCKER_CONTEXT is cleared so that
# it cannot choose another one.
build_images() {
  local host
  host="$(local_docker_endpoint)" || exit 1
  # Not "grep -q": it can end the pipe early, which pipefail takes as an error.
  if ! DOCKER_HOST="$host" DOCKER_CONTEXT='' docker buildx inspect default |
    grep -E '^Driver: +docker$' >/dev/null; then
    echo 'sandbox: refused: the builder is not the local Docker Engine' >&2
    exit 1
  fi
  DOCKER_HOST="$host" DOCKER_CONTEXT='' compose build --builder default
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
  address="$(compose port proxy "$1")" ||
    fail "the proxy of this worktree does not publish port $1; run: $0 up"
  [[ $address == 127.0.0.1:* ]] ||
    fail "the proxy of this worktree does not publish port $1; run: $0 up"
  echo "http://$address"
}

# Rows of edge-cases.sql (id >= 1000, as table/id) that the transform is
# expected to leave out of V2. None are expected today: every such row must
# reach V2, hidden rows included. Name a row here, with its reason, before
# accepting it as left out; any other left-out id >= 1000 fails "check".
expected_left_out=()

# The rows that the transform did not put into V2.
print_left_out() {
  local rows row table id code entry found
  rows="$(compose exec -T v2 node -e '
    for (const row of require("/tmp/out/manifest.json").manual)
      console.log("left out of V2:", row.table, row.id, row.code);
  ')" || fail 'cannot read the list of left-out rows'
  if [[ -n $rows ]]; then printf '%s\n' "$rows"; fi
  while IFS= read -r row; do
    [[ -n $row ]] || continue
    read -r _ _ _ _ table id code <<<"$row"
    [[ $id =~ ^[0-9]+$ ]] || continue
    ((id >= 1000)) || continue
    found=0
    for entry in "${expected_left_out[@]}"; do
      [[ $entry == "$table/$id" ]] && found=1
    done
    [[ $found == 1 ]] ||
      fail "left out of V2: $table $id $code is an edge-cases.sql row and is not named as expected in $0"
  done <<<"$rows"
}

# The answer must be 200 and hold the given text. No retries: an error that
# goes away on the second request is still a difference.
check_route() {
  local url=$1 expected=$2 answer status
  answer="$(curl --noproxy '*' --silent --show-error --max-time 60 --write-out '\n%{http_code}' "$url")" ||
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

# The answer must be 200 and must not hold the given text.
check_route_absent() {
  local url=$1 unexpected=$2 answer status
  answer="$(curl --noproxy '*' --silent --show-error --max-time 60 --write-out '\n%{http_code}' "$url")" ||
    fail "no answer from $url"
  status="${answer##*$'\n'}"
  if [[ $status != 200 ]]; then
    echo "not ok: $url answered $status" >&2
    failed=1
  elif grep -qF -- "$unexpected" <<<"$answer"; then
    echo "not ok: $url holds $unexpected" >&2
    failed=1
  else
    echo "ok: $url does not hold $unexpected"
  fi
}

# Rows of edge-cases.sql that are not public. The comparison cannot see a leak
# that both sides share, so each side is checked on its own.
check_hidden() {
  local url=$1 answer status
  answer="$(curl --noproxy '*' --silent --show-error --max-time 60 --write-out '\n%{http_code}' "$url")" ||
    fail "no answer from $url"
  status="${answer##*$'\n'}"
  if [[ $status != 404 ]]; then
    echo "not ok: $url answered $status, not 404" >&2
    failed=1
  elif grep -qF RESTRICTED-MARKER <<<"$answer"; then
    echo "not ok: $url answered 404 but holds a restricted row" >&2
    failed=1
  else
    echo "ok: $url is hidden"
  fi
}

check_no_marker() {
  local url=$1 answer
  answer="$(curl --noproxy '*' --silent --show-error --fail --max-time 60 "$url")" || fail "no answer from $url"
  if grep -qF RESTRICTED-MARKER <<<"$answer"; then
    echo "not ok: $url holds a restricted row" >&2
    failed=1
  else
    echo "ok: $url holds no restricted row"
  fi
}

# Pagination community muitas_vozes, from edge-cases.sql: 123 public
# stories (ids 1000-1119 from generate_series(0,119), plus 1200, 1201 and
# 1202), so storiesCount is 123. A story list joins a mapped place and a
# speaker, so 1200 (no place), 1201 (no speaker) and 1202 (only place 1006,
# without coordinates) are in no list: the list total is 120 and the ids
# across pages of 50 are exactly 1000-1119. Asserted on each side alone.
check_pagination() {
  local base=$1 answer url total ids='' page_ids='' offset=0 pages=0 count expected actual
  answer="$(curl --noproxy '*' --silent --show-error --fail --max-time 60 "$base/communities/muitas_vozes")" ||
    fail "no answer from $base/communities/muitas_vozes"
  if grep -qF '"storiesCount":123' <<<"$answer"; then
    echo "ok: $base muitas_vozes counts 123 public stories"
  else
    echo "not ok: $base muitas_vozes does not count 123 public stories" >&2
    failed=1
  fi
  while :; do
    pages=$((pages + 1))
    [[ $pages -le 10 ]] || fail "too many pages of $base/communities/muitas_vozes/stories"
    url="$base/communities/muitas_vozes/stories?limit=50&offset=$offset"
    answer="$(curl --noproxy '*' --silent --show-error --fail --max-time 60 "$url")" ||
      fail "no answer from $url"
    total="$(grep -om1 '"total":[0-9]*' <<<"$answer" | cut -d: -f2)" ||
      fail "no total in $url"
    if [[ $total != 120 ]]; then
      echo "not ok: $url total $total, not 120" >&2
      failed=1
    fi
    page_ids="$(grep -oE '"id":[0-9]+,"title":' <<<"$answer" | grep -oE '[0-9]+' || true)"
    ids+="$page_ids"$'\n'
    if grep -qF '"hasNextPage":true' <<<"$answer"; then
      offset=$((offset + 50))
    else
      break
    fi
  done
  count="$(printf '%s' "$ids" | grep -c . || true)"
  expected="$(seq 1000 1119)"
  actual="$(printf '%s' "$ids" | sort -n -u)"
  if [[ $count == 120 && $actual == "$expected" ]]; then
    echo "ok: $base muitas_vozes pages hold ids 1000-1119"
  else
    echo "not ok: $base muitas_vozes pages hold $count story ids, not exactly 1000-1119" >&2
    failed=1
  fi
}

# The filter options of muitas_vozes, asserted on each side alone from
# filters.expected: every option edge-cases.sql gives is listed there, so a
# missing or extra one fails. Values only: Rails returns rows in database
# order, V2 sorts by text.
check_filters() {
  local base=$1 side=$2 answer options line_side category value
  local expected count total bad=0
  answer="$(curl --noproxy '*' --silent --show-error --fail --max-time 60 "$base/communities/muitas_vozes")" ||
    fail "no answer from $base/communities/muitas_vozes"
  # One filter option per line. The newlines of the answer are formatting
  # only (a JSON string holds "\n", not a newline), so they go first. Rails
  # escapes <, > and & in JSON, V2 does not.
  options="$(tr -d '\r\n' <<<"$answer" |
    sed -E 's/},[[:space:]]*\{/}\n{/g' |
    sed -e 's/\\u0026/\&/g' -e 's/\\u003c/</g' -e 's/\\u003e/>/g')"
  while IFS=$'\t' read -r line_side category value; do
    [[ -z $line_side || $line_side == '#'* || $line_side != "$side" ]] && continue
    if grep -F -- "\"category\":\"$category\"" <<<"$options" |
      grep -qF -- "\"value\":$value,"; then
      continue
    fi
    echo "not ok: $base has no $category option $value" >&2
    bad=1
  done <filters.expected
  for category in places region type_of_place topic language speakers speaker_community; do
    expected="$(grep -c "^$side"$'\t'"$category"$'\t' filters.expected || true)"
    count="$(grep -cF -- "\"category\":\"$category\"" <<<"$options" || true)"
    if [[ $count != "$expected" ]]; then
      echo "not ok: $base has $count $category options, not $expected" >&2
      bad=1
    fi
  done
  total="$(grep -c "^$side"$'\t' filters.expected || true)"
  count="$(grep -cF -- '"category":' <<<"$options" || true)"
  if [[ $count != "$total" ]]; then
    echo "not ok: $base has $count filter options, not $total" >&2
    bad=1
  fi
  if [[ $bad == 0 ]]; then
    echo "ok: $base filter options of muitas_vozes"
  else
    failed=1
  fi
}

# Stories 1200, 1201 and 1202 are public but in no list: no place, no speaker,
# or only a place without coordinates. Each side's source serves their detail:
# V1 api/stories_controller.rb:10-13 finds the anonymous story of the
# community, V2 storyShow serves any public story and then filters places and
# speakers. Both answer 200 with the story's own id at the start of "data"
# (V1 api/stories/show.json.jbuilder, V2 storyShow), and both leave place 1006
# (no coordinates) out of story 1202: V1 scopes Story#places
# with_valid_coordinates (rails/app/models/story.rb:9), V2 needs a coordinate
# pair.
check_story_details() {
  local base=$1 id
  for id in 1200 1201 1202; do
    check_route "$base/communities/muitas_vozes/stories/$id" "\"data\":{\"id\":$id"
  done
  check_route_absent "$base/communities/muitas_vozes/stories/1202" '"id":1006'
}

# The public read routes on both sides, with ids from the fixtures: community
# rio_verde, story 30 and place 50.
check_routes() {
  local base side
  failed=0
  for side in v1 v2; do
    if [[ $side == v1 ]]; then base="$v1/api"; else base="$v2/explore"; fi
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
    check_pagination "$base"
    check_filters "$base" "$side"
    check_story_details "$base"
  done
  # Place 1009 has only the restricted stories 1203 and 1204, so V2 must
  # answer 404 for it, like the other restricted rows above.
  check_hidden "$v2/explore/communities/muitas_vozes/places/1009"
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

# Every public community of the database, on both sides. $1 is the records
# file and $2 the summary file ("prove" reads the counts back from it).
run_compare() {
  [[ -x ../../../node_modules/.bin/tsx ]] || fail 'the comparison needs the Node packages: npm ci'
  # --captured-at: "changed" excuses rows that are newer than the copy. Both
  # sides hold the same rows, so a time after every row excuses nothing.
  # --mapbox-hidden: no community has a public (pk.*) token to expose.
  # No --v1-default-style: this V1 has none configured.
  # --filter-samples 20 covers every filter value of the fixtures: the
  # largest category is topic in muitas_vozes, with 13 values in the
  # edge-cases.sql array, and every other category and community has fewer.
  # --story opens stories 1200, 1201 and 1202, which no list returns, so their
  # details are compared too and the coverage gap no longer counts them.
  (cd ../../.. && npm run --silent shadow:compare -- \
    --v1 "$v1" --v2 "$v2" \
    --community rio_verde --community lago_azul \
    --community muitas_vozes --community sem_nada \
    --mapbox-hidden rio_verde --mapbox-hidden lago_azul \
    --mapbox-hidden muitas_vozes --mapbox-hidden sem_nada \
    --captured-at 9999-01-01T00:00:00Z \
    --filter-samples 20 \
    --story muitas_vozes:1200 --story muitas_vozes:1201 \
    --story muitas_vozes:1202 \
    --out "$1" --summary "$2")
}

# What a viewer, member, editor and admin of rio_verde see on both sides. $1 is
# the records file and $2 the summary file (its counts are read back).
# "check" must have run: V2 refuses an admin who has no recovery codes, and
# sign-in.ts creates them.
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
    --v1 "$v1" --v2 "$v2" --accounts-file "$accounts" \
    --out "$1" --summary "$2") || status=$?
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
# the story list, and no other record may change. Records are compared with
# their multiplicity: the same record twice is one more than once. Lengths are
# left out: they count rows, so the fault moves them in records that were there
# before. Neither run may have a failed request, and the baseline must belong to
# the running sandbox and this code.
prove_signed_in() {
  local status=0 baseline_failures fault_failures baseline_identity identity_now
  [[ -f $out/signed-in.jsonl ]] || fail "no records of a normal run in $out; run: $0 signed-in"
  baseline_failures="$(summary_value "$out/signed-in-summary.json" failures)" ||
    fail "no baseline summary in $out; run: $0 signed-in again"
  if [[ $baseline_failures != 0 ]]; then
    echo "sandbox: the baseline run had $baseline_failures request failures; run: $0 signed-in again" >&2
    return 1
  fi
  [[ -s $out/signed-in-meta.txt ]] ||
    fail "no baseline identity in $out; run: $0 signed-in again"
  baseline_identity="$(cat "$out/signed-in-meta.txt")"
  identity_now="$(current_identity)" ||
    fail "cannot read the running sandbox identity; run: $0 signed-in again"
  if [[ $baseline_identity != "$identity_now" ]]; then
    echo "sandbox: the baseline was made by another sandbox or code (container ids, git revision or source stamp differ); run: $0 signed-in again" >&2
    return 1
  fi
  # Before the fault run: the running container must still be this checkout.
  check_source || return 1
  trap 'set_story_audience members_only' EXIT
  set_story_audience editors
  # Truncate first: a fault run that does not finish must leave no old records
  # or counts behind for the comparison below to pass on.
  : >"$out/signed-in-fault.jsonl"
  : >"$out/signed-in-fault-summary.json"
  run_signed_in "$out/signed-in-fault.jsonl" "$out/signed-in-fault-summary.json" >/dev/null ||
    status=$?
  set_story_audience members_only
  trap - EXIT
  # After the fault run: code that changed meanwhile would explain a record.
  check_source || return 1
  if [[ $status == 2 || ! -s $out/signed-in-fault-summary.json ]]; then
    echo "sandbox: the fault run did not finish (exit $status); run: $0 prove-signed-in again" >&2
    return 1
  fi
  fault_failures="$(summary_value "$out/signed-in-fault-summary.json" failures)" ||
    { echo "sandbox: the fault run left no readable summary; run: $0 prove-signed-in again" >&2; return 1; }
  if [[ $fault_failures != 0 ]]; then
    echo "sandbox: the fault run had $fault_failures request failures; run: $0 prove-signed-in again" >&2
    return 1
  fi
  [[ $status == 1 ]] || fail "the signed-in comparison ended with $status, not 1"
  node -e '
    const { readFileSync } = require("node:fs");
    const [before, after] = process.argv.slice(1).map((file) =>
      readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => {
        const r = JSON.parse(line);
        return JSON.stringify([r.role, r.route, r.request.id ?? null, r.path,
          r.kind, r.direction ?? null, r.ids]);
      }));
    const counts = (lines) => {
      const held = new Map();
      for (const line of lines) held.set(line, (held.get(line) ?? 0) + 1);
      return held;
    };
    const [was, is] = [counts(before), counts(after)];
    const added = [];
    for (const [line, count] of is)
      for (let n = was.get(line) ?? 0; n < count; n++) added.push(JSON.parse(line));
    const gone = [];
    for (const [line, count] of was)
      for (let n = is.get(line) ?? 0; n < count; n++) gone.push(line);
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
  # 0 and 1 both wrote the records; 2 (and anything unexpected) did not.
  if [[ $status == 0 || $status == 1 ]]; then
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
  # An equal comparison writes no record and ends with 0. "none" plants nothing,
  # so it may end that way; every planted fault must still end with 1.
  if [[ $1 == none && $status == 0 && ! -s $out/v2-fault.jsonl ]]; then
    :
  else
    [[ $status == 1 ]] || fail "the comparison ended with $status, not 1"
  fi
  added="$(comm -13 <(sort "$out/v2-after.jsonl") <(sort "$out/v2-fault.jsonl"))"
  gone="$(comm -23 <(sort "$out/v2-after.jsonl") <(sort "$out/v2-fault.jsonl"))"
  echo "fault \"$1\" adds: ${added:-nothing}"
  if [[ -n $gone || $added != "$2" ]]; then
    echo "sandbox: not as expected (gone: ${gone:-nothing})" >&2
    return 1
  fi
}

# Puts V2 back as the writes left it. One line when that fails: the error of the
# run itself stays the first one.
put_writes_back() {
  compose exec -T v2 node_modules/.bin/tsx scripts/shadow/sandbox/writes.ts \
    fault "$writes/plan.json" none ||
    echo 'sandbox: V2 was not put back as the writes left it; run: up' >&2
}

# Without a fault nothing may change; that also shows that the start is right.
prove_writes() {
  # "writes" removes it first and only a finished comparison writes it, so an
  # empty file is a run without differences, not a missing run.
  [[ -f $out/v2-after.jsonl ]] || fail "no records of a normal run in $out; run: $0 writes"
  # The baseline must be of this sandbox and this code.
  local identity
  check_source || return 1
  identity="$(current_identity)" || fail 'cannot read the running sandbox identity'
  if [[ ! -s $out/writes-meta.txt || $(cat "$out/writes-meta.txt") != "$identity" ]]; then
    echo "sandbox: the records were made by another sandbox or code; run: $0 writes again" >&2
    return 1
  fi
  # A planted fault stays in V2 when a step fails or the run is interrupted.
  # The EXIT trap puts it back; bash keeps the status of the run.
  trap 'put_writes_back' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  prove_fault none ''
  prove_fault field \
    '{"kind":"value","key":"places new:place-a","column":"region","v1":"text of 5","v2":"text of 13"}'
  # The link is gone, and with it a part of what "create story" had to leave.
  prove_fault link '{"kind":"no-effect","key":"create story story-a","side":"v2"}
{"kind":"only-v1","key":"story_places (stories new:story-a, places new:place-a)"}'
  prove_fault file '{"kind":"bytes","key":"files new:photo-of-place-a","side":"v2"}'
  prove_fault none ''
  trap - EXIT INT TERM
  check_source || return 1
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

# One count from a --summary JSON file: failures, skipped or unexplained.
# Prints nothing and returns 1 when the file holds no such count.
summary_value() {
  local value
  value="$(grep -o -m1 "\"$2\":[0-9]*" "$1" | cut -d: -f2)"
  [[ $value =~ ^[0-9]+$ ]] || return 1
  printf '%s' "$value"
}

# The revision stamped in the running V2 container at "up".
running_stamp() {
  compose exec -T v2 printenv SANDBOX_SOURCE_REVISION 2>/dev/null
}

# Refuse when the running V2 container was not built from this checkout: its
# stamp is the revision at "up", this is the revision now.
check_source() {
  local stamp revision
  stamp="$(running_stamp)" || {
    echo "sandbox: cannot read the source stamp of the V2 container; run: $0 up" >&2
    return 1
  }
  revision="$(source_revision)" || {
    echo "sandbox: cannot read the revision of this checkout" >&2
    return 1
  }
  if [[ $stamp != "$revision" ]]; then
    echo "sandbox: the V2 container holds $stamp, this checkout is $revision; run: $0 up" >&2
    return 1
  fi
}

# The running sandbox and the code it was built from: the V1 and V2
# container ids, this checkout's revision and the revision stamped in the V2
# container at "up", as "compare" stored them beside the baseline records. A
# baseline from another sandbox or code is refused.
current_identity() {
  local v1_id v2_id revision stamp
  v1_id="$(compose ps -q v1)"
  v2_id="$(compose ps -q v2)"
  revision="$(source_revision)" || return 1
  stamp="$(running_stamp)" || return 1
  [[ -n $v1_id && -n $v2_id && -n $revision && -n $stamp ]] || return 1
  printf 'v1=%s\nv2=%s\ngit=%s\nstamp=%s\n' "$v1_id" "$v2_id" "$revision" "$stamp"
}

# A second run against the faulty V2 must fail, and differ from the run of
# "compare" by exactly one record with the expected fingerprint. Neither
# run may have failed requests or skipped communities, the fault run must
# have finished, and the baseline must belong to the running sandbox and
# this code.
prove() {
  local status=0 added gone baseline_failures baseline_skipped visible
  local fault_failures fault_skipped baseline_identity identity_now
  [[ -f $out/records.jsonl ]] || fail "no records of a normal run in $out; run: $0 compare"
  baseline_failures="$(summary_value "$out/summary.json" failures)" ||
    fail "no baseline summary in $out; run: $0 compare again"
  baseline_skipped="$(summary_value "$out/summary.json" skipped)" ||
    fail "no baseline summary in $out; run: $0 compare again"
  if [[ $baseline_failures != 0 || $baseline_skipped != 0 ]]; then
    echo "sandbox: the baseline run had $baseline_failures request failures and $baseline_skipped skipped communities; run: $0 compare again" >&2
    return 1
  fi
  [[ -s $out/baseline-meta.txt ]] ||
    fail "no baseline identity in $out; run: $0 compare again"
  baseline_identity="$(cat "$out/baseline-meta.txt")"
  identity_now="$(current_identity)" ||
    fail "cannot read the running sandbox identity; run: $0 compare again"
  if [[ $baseline_identity != "$identity_now" ]]; then
    echo "sandbox: the baseline was made by another sandbox or code (container ids, git revision or source stamp differ); run: $0 compare again" >&2
    return 1
  fi
  # Before the fault run: the running container must still be this checkout.
  check_source || return 1
  trap 'remove_fault' EXIT
  plant_fault
  # The reload is asynchronous. Stop when the planted value never shows: a
  # run that cannot see it would prove nothing.
  visible=0
  for _ in $(seq 30); do
    if curl --noproxy '*' --silent --max-time 10 "$v2$fault_route" |
      grep -qF planted-fault; then
      visible=1
      break
    fi
    sleep 1
  done
  if [[ $visible != 1 ]]; then
    echo "sandbox: the planted fault never showed on $v2$fault_route" >&2
    return 1
  fi
  # Truncate first: a fault run that does not finish must leave no old
  # records or counts behind for the comparison below to pass on.
  : >"$out/records-fault.jsonl"
  : >"$out/summary-fault.json"
  run_compare "$out/records-fault.jsonl" "$out/summary-fault.json" || status=$?
  remove_fault
  trap - EXIT
  # After the fault run: code that changed meanwhile would explain a record.
  check_source || return 1
  if [[ $status == 2 || ! -s $out/summary-fault.json ]]; then
    echo "sandbox: the fault run did not finish (exit $status); run: $0 prove again" >&2
    return 1
  fi
  fault_failures="$(summary_value "$out/summary-fault.json" failures)" ||
    { echo "sandbox: the fault run left no readable summary; run: $0 prove again" >&2; return 1; }
  fault_skipped="$(summary_value "$out/summary-fault.json" skipped)" ||
    { echo "sandbox: the fault run left no readable summary; run: $0 prove again" >&2; return 1; }
  if [[ $fault_failures != 0 || $fault_skipped != 0 ]]; then
    echo "sandbox: the fault run had $fault_failures request failures and $fault_skipped skipped communities; run: $0 prove again" >&2
    return 1
  fi
  added="$(comm -13 <(sort "$out/records.jsonl") <(sort "$out/records-fault.jsonl"))"
  gone="$(comm -23 <(sort "$out/records.jsonl") <(sort "$out/records-fault.jsonl"))"
  echo "added by the fault: ${added:-nothing}"
  if [[ $status == 1 && -z $gone && $added != *$'\n'* &&
    $added == *"\"fingerprint\":\"$fault_fingerprint\""* &&
    $added == *"$fault_request"* &&
    $added == *'"verdict":"unexplained"'* ]]; then
    echo "proved: the planted fault is reported as $fault_fingerprint"
  else
    echo "sandbox: the planted fault was not reported as expected (exit $status, gone: ${gone:-nothing})" >&2
    return 1
  fi
}

# Start from empty, so that V1 and V2 hold the same data.
up() {
  # An exported stamp of an earlier build must not stamp an image that this run
  # does not build: without a build the container stays unstamped, and
  # "compare", "prove", "signed-in" and "prove-signed-in" refuse it.
  # Set, not unset: Compose would then read it from an .env file.
  export SANDBOX_SOURCE_REVISION=unstamped
  # First, so that a refused builder changes nothing. The images do not depend on
  # the running containers.
  # SANDBOX_NO_BUILD=1 keeps the images of an earlier "up", which is only right
  # when nothing but scripts/shadow has changed since. For hosts short of disk.
  # Those images may hold older code, so the container then stays unstamped and
  # "compare" and "prove" refuse it.
  if [[ ${SANDBOX_NO_BUILD:-} != 1 ]]; then
    # The revision this build holds; "compare" and "prove" read it back from
    # the running V2 container.
    SANDBOX_SOURCE_REVISION="$(source_revision)" ||
      fail 'cannot read the revision of this checkout'
    export SANDBOX_SOURCE_REVISION
    build_images
  fi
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
    # First of all: a run that is refused or does not finish must not leave old
    # records, counts or identity behind for "prove" to pass on.
    mkdir -p "$out"
    : >"$out/records.jsonl"
    : >"$out/summary.json"
    : >"$out/baseline-meta.txt"
    published_ports
    # The V2 container must hold this checkout before and after the run: the
    # baseline records the code its answers came from.
    check_source || exit 1
    status=0
    run_compare "$out/records.jsonl" "$out/summary.json" || status=$?
    check_source || exit 1
    # Only a finished run (its summary was written) becomes the baseline
    # that "prove" checks the running sandbox and code against.
    if [[ $status != 2 && -s $out/summary.json ]]; then
      current_identity >"$out/baseline-meta.txt" ||
        fail 'cannot read the running sandbox identity'
    fi
    echo "records: $out/records.jsonl"
    exit "$status"
    ;;
  prove)
    published_ports
    prove
    ;;
  signed-in)
    # First of all: a run that is refused or does not finish must not leave old
    # records, counts or identity behind for "prove-signed-in" to pass on.
    mkdir -p "$out"
    : >"$out/signed-in.jsonl"
    : >"$out/signed-in-summary.json"
    : >"$out/signed-in-meta.txt"
    published_ports
    # The V2 container must hold this checkout before and after the run: the
    # baseline records the code its answers came from.
    check_source || exit 1
    status=0
    run_signed_in "$out/signed-in.jsonl" "$out/signed-in-summary.json" || status=$?
    check_source || exit 1
    # Only a finished run (its summary was written) becomes the baseline that
    # "prove-signed-in" checks the running sandbox and code against.
    if [[ $status != 2 && -s $out/signed-in-summary.json ]]; then
      current_identity >"$out/signed-in-meta.txt" ||
        fail 'cannot read the running sandbox identity'
    fi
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
    : >"$out/writes-meta.txt"
    # Always a fresh stack: the writes cannot be done twice.
    up
    check_source || exit 1
    status=0
    run_writes || status=$?
    check_source || exit 1
    # Only a finished comparison leaves records.
    if [[ -f $out/v2-after.jsonl ]]; then
      current_identity >"$out/writes-meta.txt" ||
        fail 'cannot read the running sandbox identity'
    fi
    exit "$status"
    ;;
  prove-writes) prove_writes ;;
  down) compose down --volumes --remove-orphans ;;
  *)
    echo "usage: $0 up|check|compare|prove|signed-in|prove-signed-in|writes|prove-writes|down" >&2
    exit 2
    ;;
esac
