#!/usr/bin/env bash
# Load a Stage-2 transform output into STAGING D1 + R2. Dry run by default.
#
#   scripts/staging/load-community.sh --transform-output DIR [--sql-out DIR]
#       [--apply] [--wipe-and-retry] [--allow-over-budget] [--skip-r2]
#       [--r2-via-wrangler]
#       [--refresh YYYYMMDD --community barbara --captured-at TIME]
#
# --refresh loads the new database and bucket of one weekly refresh, made by
# 'provision.sh --refresh', and not the ones in use. YYYYMMDD is the UTC day of
# --captured-at, such as 2027-01-15T03:02:11Z. It uploads nothing unless the SQL
# dump holds that community only (scripts/shadow/REFRESH-CLOUDFLARE.md).
#
# Flow (each step resumable; rerun the same command after a failure):
#   1. migrate:rails:load --target d1 --dry-run   (row budget check)
#   2. [apply] migrate:rails:load --target d1 --sql-out DIR (new dir; reused on rerun)
#   3. [apply] wrangler d1 export (backup) + time-travel info (bookmark)
#      (to restore d1-backup-*.sql into an empty database, reorder it first:
#       npx tsx scripts/ops/d1-export-reorder.ts <export.sql> <output.sql>;
#       as written the export fails with "foreign key mismatch")
#   4. [apply] wrangler d1 migrations apply --remote
#   5. [apply] execute SQL files in d1-import.json order, skipping files already
#      in the _rails_migration_load ledger
#   6. [apply] migrate:rails:load --target r2 (dry run, then real); or, with
#      --r2-via-wrangler (no R2_* S3 credentials), 'wrangler r2 object put
#      --remote --content-type' per r2-upload-manifest.json entry, each object
#      verified afterwards by 'wrangler r2 object get' (size and sha256). Reruns
#      skip objects already present and matching. An object is uploaded ONLY
#      when wrangler confirms the key is absent ("The specified key does not
#      exist."); any other read error, or an existing object whose size/sha256
#      does not match the manifest, aborts the load without overwriting. If
#      any object is over 300 MiB (wrangler limit) the whole path is refused
#      once the D1 dump is written and before anything is written to
#      Cloudflare (a dry run refuses too when that dump is there): the S3
#      loader needs x-amz-meta-sha256 on existing objects, which wrangler
#      cannot set, so do not mix the two paths in one bucket.
#   7. [apply] verify.sql
# Prints counts and step status only. Wrangler output goes to a mode-600 log
# under the --sql-out directory, never to the terminal.
# A file that fails midway is NOT retried automatically. After reading the log,
# rerun with --wipe-and-retry to run wipe-and-retry.sql (staging only) first.
# Resume safety: the SQL dump directory records the SHA-256 of the transform
# output's manifest.json (.transform-manifest.sha256); a directory made from a
# different transform output is refused, never reused.
# With --refresh --apply the day is written in the transform output
# (DIR/refresh-day): a folder used for another day is refused, also when that
# load never finished, and the same day continues. A folder with the marker of
# an earlier version of this script, DIR.refresh-day, is refused. The same content as an
# earlier refresh is said, not refused: right only when nothing changed in V1.
# Env: CLOUDFLARE_ACCOUNT_ID (resource names are fixed); for r2 (S3 path):
#   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY (environment only).
#   A CLOUDFLARE_API_TOKEN exported for another account breaks wrangler: run
#   with 'env -u CLOUDFLARE_API_TOKEN' (the account guard checks whoami).
set -euo pipefail
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

TRANSFORM="" SQL_OUT="" WIPE=0 OVER="" SKIP_R2=0 R2_WRANGLER=0 COMMUNITY="" CAPTURED_AT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --transform-output) TRANSFORM="${2:?}"; shift ;;
    --sql-out) SQL_OUT="${2:?}"; shift ;;
    --wipe-and-retry) WIPE=1 ;;
    --allow-over-budget) OVER="--allow-over-budget" ;;
    --skip-r2) SKIP_R2=1 ;;
    --r2-via-wrangler) R2_WRANGLER=1 ;;
    --refresh) use_refresh "${2:?}"; shift ;;
    --community) COMMUNITY="${2:?}"; shift ;;
    --captured-at) CAPTURED_AT="${2:?}"; shift ;;
    # Print the whole comment header (line 2 up to the first non-comment line),
    # so growing the header never truncates --help.
    -h|--help) awk 'NR>1 {if (!/^#/) exit; print}' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done
[ -n "$TRANSFORM" ] && [ -d "$TRANSFORM" ] || die "--transform-output DIR is required and must exist"
TRANSFORM="$(cd "$TRANSFORM" && pwd)"
SQL_OUT="${SQL_OUT:-$TRANSFORM.d1-sql}"

# The hash of the manifest identifies the transform output: the SQL dump
# keeps it, and so does the .verified file of a copy.
manifest_sha() {
  [ -f "$TRANSFORM/manifest.json" ] || die "$TRANSFORM/manifest.json missing: not a Stage-2 output"
  MANIFEST_SHA="$(sha256sum "$TRANSFORM/manifest.json" | cut -d' ' -f1)"
}

# Owner decision, #427: only this community goes to the free staging.
REFRESH_COMMUNITY="barbara"
if [ -n "$REFRESH" ]; then
  [ "$COMMUNITY" = "$REFRESH_COMMUNITY" ] || die "--refresh is only for $REFRESH_COMMUNITY: pass --community $REFRESH_COMMUNITY"
  [[ "$CAPTURED_AT" =~ ^[0-9]{4}(-[0-9]{2}){2}T[0-9]{2}(:[0-9]{2}){2}(Z|[+-][0-9]{2}:[0-9]{2})$ ]] \
    && day="$(date -u -d "$CAPTURED_AT" +%Y%m%d 2>/dev/null)" \
    || die "--refresh needs --captured-at with the time of the capture, such as 2027-01-15T03:02:11Z"
  [ "$day" = "$REFRESH" ] || die "--captured-at is on $day in UTC, not on $REFRESH: name a refresh after the day of its capture"
  [ "$SKIP_R2" = 0 ] || die "--refresh loads rows and media together: --skip-r2 is not possible"
  [ -f "$WRANGLER_CONFIG" ] || die "$WRANGLER_CONFIG missing: run provision.sh --refresh $REFRESH --apply first"
  # It may be in use already, and --wipe-and-retry would empty it.
  [ ! -e "$VERIFIED" ] || die "refresh $REFRESH is loaded and verified: a verified copy is never loaded again"
  manifest_sha
  # The folder belongs to the first refresh that loaded it, also when that load
  # never finished: the capture of an old week must not go in as a new one.
  # It lies in the folder, so it moves and is deleted with it. The loader reads
  # only the files that it names, and transform refuses a folder with files.
  [ ! -e "$TRANSFORM.refresh-day" ] || die "$TRANSFORM.refresh-day is the marker of an earlier version of this script: transform into a new folder"
  DAY_FILE="$TRANSFORM/refresh-day"
  if [ -e "$DAY_FILE" ]; then
    used="$(cat "$DAY_FILE" 2>/dev/null)" || used=""
    [[ "$used" =~ ^20[0-9]{6}$ ]] || die "$DAY_FILE is not one refresh day (YYYYMMDD): check the --transform-output path"
    [ "$used" = "$REFRESH" ] || die "this folder was used for refresh $used: check the --transform-output path"
  fi
  # Captures and transforms are deterministic, so a new capture can be the same
  # as an earlier one. That is right only when nothing changed in V1 since.
  for stamp in "$REPO_ROOT"/wrangler.refresh-*.jsonc.verified; do
    [ -e "$stamp" ] || continue
    [ "$(cat "$stamp")" = "$MANIFEST_SHA" ] || continue
    loaded="${stamp##*wrangler.refresh-}"
    info "same content as refresh ${loaded%.jsonc.verified}, which is right only when nothing changed in V1 since then"
  done
elif [ -n "$COMMUNITY$CAPTURED_AT" ]; then
  die "--community and --captured-at are only for --refresh"
fi
# The S3 way names its account itself, so wrangler's account check misses it.
if [ "$APPLY" = 1 ] && [ "$SKIP_R2" = 0 ] && [ "$R2_WRANGLER" = 0 ]; then
  if [ -z "${R2_ACCESS_KEY_ID:-}" ] || [ -z "${R2_SECRET_ACCESS_KEY:-}" ] || [ -z "${R2_ACCOUNT_ID:-}" ]; then
    die "R2_* S3 credentials are not set: export them, or rerun with --r2-via-wrangler"
  fi
  [ "$R2_ACCOUNT_ID" = "${CLOUDFLARE_ACCOUNT_ID:-}" ] || die "R2_ACCOUNT_ID is not CLOUDFLARE_ACCOUNT_ID"
fi

# Names are fixed and match env.staging of the Wrangler config (see provision.sh).
D1_NAME="terrastories-staging-db$REFRESH_SUFFIX"
BUCKET="terrastories-staging-media$REFRESH_SUFFIX"
guard name "$D1_NAME" "$BUCKET"
guard config "$WRANGLER_CONFIG" free ${REFRESH:+"$REFRESH"}
check_account
info "mode: $([ "$APPLY" = 1 ] && echo APPLY || echo DRY-RUN)"
cd "$REPO_ROOT"
# Wrangler writes to the id in the config, whatever the name says. A dry run
# without --refresh may still have the placeholder id.
if [ -n "$REFRESH" ] || [ "$APPLY" = 1 ]; then
  d1_list="$(npx wrangler d1 list --json --env staging --config "$WRANGLER_CONFIG" 2>/dev/null)" || die "wrangler d1 list failed"
  printf '%s' "$d1_list" | guard d1-id "$WRANGLER_CONFIG" ${REFRESH:+"$REFRESH"}
fi

load() { npm run --silent migrate:rails:load -- --transform-output "$TRANSFORM" "$@"; }

info "step 1: D1 budget dry run"
load --target d1 --dry-run ${OVER:+"$OVER"}

# Wrangler cannot set the x-amz-meta-sha256 the S3 loader requires on existing
# objects, so the two paths must not be mixed: refuse before anything is
# written to the copy. The upload list exists once the D1 dump is written; its
# sizes are checked against the files on disk, never trusted.
r2_via_wrangler_size() {
  local manifest="$SQL_OUT/r2-upload-manifest.json" listing key size src real n=0
  [ -f "$manifest" ] || die "$manifest missing: run the D1 dump step first"
  # A broken or unreadable list is said as that, never as an oversized object.
  listing="$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!m||!Array.isArray(m.objects)) process.exit(2); for (const o of m.objects) { if(!o||typeof o.key!=="string") process.exit(2); console.log(o.key+"\x1f"+o.size); }' "$manifest" 2>/dev/null)" \
    || die "$manifest cannot be read: run the D1 dump step again"
  while IFS=$'\x1f' read -r key size; do
    [ -n "$key" ] || continue
    n=$((n+1))
    src="$TRANSFORM/v2-media/$key"
    [ -f "$src" ] || die "r2 object $n: source file missing: $manifest does not describe $TRANSFORM"
    real="$(stat -L -c %s "$src")"
    [ "$real" = "$size" ] || die "r2 object $n: the size of the source file is not the size in the upload list"
    [ "$real" -le 314572800 ] || die "an object is over 300 MiB: --r2-via-wrangler cannot upload it, and objects it uploads lack the checksum metadata the S3 loader needs; use the S3 path for the whole load"
  done <<< "$listing"
}

# A dry run writes no dump. An upload list left by an earlier run counts only
# when it was made from this transform output (the same stamp the resume
# checks); otherwise the sizes are checked at apply time.
r2_via_wrangler_size_dry() {
  local stamp="$SQL_OUT/.transform-manifest.sha256" sha
  [ -f "$SQL_OUT/r2-upload-manifest.json" ] || return 0
  if [ -f "$TRANSFORM/manifest.json" ] && [ -f "$stamp" ]; then
    sha="$(sha256sum "$TRANSFORM/manifest.json" | cut -d' ' -f1)"
    if [ "$(cat "$stamp" 2>/dev/null)" = "$sha" ]; then
      r2_via_wrangler_size
      return
    fi
  fi
  info "--r2-via-wrangler: the size of each object is checked at apply time (the upload list is not from this transform output)"
}

# wrangler-based R2 upload: get first, put only a confirmed-absent key, then
# verify size and sha256. Any other outcome aborts without overwriting.
r2_via_wrangler() {
  local manifest="$SQL_OUT/r2-upload-manifest.json" listing key size ct src tmp got log_start n=0 up=0 present=0 total
  [ -f "$manifest" ] || die "$manifest missing: run the D1 dump step first"
  # \x1f (unit separator) is not IFS whitespace, so empty fields (e.g. an empty
  # contentType) keep their position instead of collapsing into the next field.
  listing="$(node -e 'for (const o of JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).objects) console.log([o.key,o.size,o.contentType,o.sha256].join("\x1f"))' "$manifest")"
  total="$(printf '%s\n' "$listing" | grep -c . || true)"
  tmp="$(mktemp)"; chmod 600 "$tmp"
  while IFS=$'\x1f' read -r key size ct sha; do
    [ -n "$key" ] || continue
    n=$((n+1))
    src="$TRANSFORM/v2-media/$key"
    [ -f "$src" ] || { rm -f "$tmp"; die "r2 object $n/$total: source file missing"; }
    # Read before writing: an existing object may carry S3 checksum metadata
    # this path cannot reproduce, so it must never be overwritten blindly.
    log_start="$(stat -c %s "$LOG")"
    if wr r2 object get "$BUCKET/$key" --remote --file "$tmp" --env staging --config "$WRANGLER_CONFIG"; then
      got="$(stat -c %s "$tmp")"
      if [ "$got" = "$size" ] && [ "$(sha256sum "$tmp" | cut -d' ' -f1)" = "$sha" ]; then
        present=$((present+1)); continue
      fi
      rm -f "$tmp"
      die "r2 object $n/$total already exists but does not match the manifest (expected size $size, got $got, or sha256 differs): refusing to overwrite; see $LOG"
    fi
    # Upload ONLY on a confirmed not-found. wrangler answers a missing key with
    # the exact UserError "The specified key does not exist." (404 from the R2
    # API); permission, network and other API errors print different messages.
    # If that distinction is ever unavailable, fail closed: never PUT over an
    # object whose absence was not confirmed.
    if ! tail -c +"$((log_start + 1))" "$LOG" | grep -F 'The specified key does not exist.' >/dev/null; then
      rm -f "$tmp"
      die "r2 get $n/$total failed without confirming the key is absent: refusing to upload (an existing object could be overwritten); read $LOG, fix the cause, rerun"
    fi
    wr r2 object put "$BUCKET/$key" --remote --file "$src" --content-type "$ct" --env staging --config "$WRANGLER_CONFIG" || { rm -f "$tmp"; die "r2 put $n/$total failed; see $LOG"; }
    : > "$tmp"
    wr r2 object get "$BUCKET/$key" --remote --file "$tmp" --env staging --config "$WRANGLER_CONFIG" || { rm -f "$tmp"; die "r2 verify get $n/$total failed; see $LOG"; }
    got="$(stat -c %s "$tmp")"
    [ "$got" = "$size" ] || { rm -f "$tmp"; die "r2 verify $n/$total: size mismatch (expected $size, got $got)"; }
    [ "$(sha256sum "$tmp" | cut -d' ' -f1)" = "$sha" ] || { rm -f "$tmp"; die "r2 verify $n/$total: sha256 mismatch"; }
    up=$((up+1))
  done <<< "$listing"
  rm -f "$tmp"
  info "r2 via wrangler: objects=$total uploaded=$up already_present=$present (all size-verified)"
}

if [ "$APPLY" != 1 ]; then
  info "dry run only. Planned: d1 sql dump -> backup+bookmark -> migrations -> SQL files -> r2 upload -> verify.sql"
  # A dry run writes no dump; the size is checked when a current list is there.
  [ "$R2_WRANGLER" = 0 ] || [ "$SKIP_R2" = 1 ] || r2_via_wrangler_size_dry
  [ "$SKIP_R2" = 1 ] || { info "r2 dry run"; if [ "$R2_WRANGLER" = 1 ]; then info "--r2-via-wrangler: objects are put and size-verified with wrangler at apply time"; elif [ -n "${R2_ACCESS_KEY_ID:-}" ]; then load --target r2 --bucket "$BUCKET" --dry-run; else info "R2_* not set: skipping r2 dry run"; fi; }
  exit 0
fi

# With --refresh the hash was taken before any call (see above).
[ -n "$REFRESH" ] || manifest_sha
STAMP_FILE="$SQL_OUT/.transform-manifest.sha256"
if [ -e "$SQL_OUT" ]; then
  [ -f "$STAMP_FILE" ] || die "$SQL_OUT exists without a transform stamp: refusing to reuse it; pass a new --sql-out"
  [ "$(cat "$STAMP_FILE")" = "$MANIFEST_SHA" ] || die "$SQL_OUT was built from a different transform output: refusing to resume; pass a new --sql-out"
  [ -f "$SQL_OUT/d1-import.json" ] || die "$SQL_OUT is incomplete (no d1-import.json): pass a new --sql-out"
  info "step 2: reusing existing SQL dump (resume; manifest sha matches)"
else
  info "step 2: writing D1 SQL dump"
  load --target d1 --sql-out "$SQL_OUT" ${OVER:+"$OVER"}
  printf '%s' "$MANIFEST_SHA" > "$STAMP_FILE"
fi
# From here on the load writes to the copy, so this comes first.
[ "$R2_WRANGLER" = 0 ] || [ "$SKIP_R2" = 1 ] || r2_via_wrangler_size
if [ -n "$REFRESH" ]; then
  info "check: the dump holds $COMMUNITY only"
  checked="$(npx --no-install tsx scripts/staging/one-community.ts "$SQL_OUT" "$COMMUNITY")" || die "nothing was uploaded"
  info "${checked%%$'\n'*}"
  DUMP_SHA="${checked##*dump }"
  # Nothing was uploaded before this point; from here the folder is for that day.
  [ -e "$DAY_FILE" ] || printf '%s\n' "$REFRESH" > "$DAY_FILE"
fi
LOG="$SQL_OUT/wrangler.log"; : >> "$LOG"; chmod 600 "$LOG"
wr() { npx wrangler "$@" >>"$LOG" 2>&1; }

# An earlier run may have loaded a part of another transform. The files have the
# same names, so skipping those already applied would mix the two.
if [ -n "$REFRESH" ]; then
  log_start="$(stat -c %s "$LOG")"
  if ledger="$(npx wrangler d1 execute "$D1_NAME" --remote --env staging --config "$WRANGLER_CONFIG" --json \
    --command "SELECT sha256 FROM _rails_migration_load ORDER BY file LIMIT 1" 2>>"$LOG")"; then
    held="$(printf '%s' "$ledger" | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8"))[0].results; console.log(r.length ? r[0].sha256 : "")' 2>/dev/null)" \
      || { printf '%s\n' "$ledger" >>"$LOG"; die "the record of applied files in $D1_NAME cannot be read; see $LOG"; }
    [ -z "$held" ] || [ "$held" = "$DUMP_SHA" ] || die "$D1_NAME holds a part of another transform: use a new day, or the transform output of the first run"
  else
    printf '%s\n' "$ledger" >>"$LOG"
    # The table comes with the first file.
    grep -q 'no such table: _rails_migration_load' < <(tail -c +"$((log_start + 1))" "$LOG") || die "the record of applied files in $D1_NAME cannot be read; see $LOG"
  fi
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
if [ ! -f "$SQL_OUT/.backup-done" ]; then
  info "step 3: pre-load backup and Time Travel bookmark (see log)"
  wr d1 export "$D1_NAME" --remote --env staging --config "$WRANGLER_CONFIG" --output "$SQL_OUT/d1-backup-$STAMP.sql" || die "d1 export failed; see $LOG"
  chmod 600 "$SQL_OUT"/d1-backup-*.sql
  wr d1 time-travel info "$D1_NAME" --env staging --config "$WRANGLER_CONFIG" || die "time-travel info failed; see $LOG"
  : > "$SQL_OUT/.backup-done"
fi

info "step 4: apply V2 migrations to remote D1"
wr d1 migrations apply "$D1_NAME" --remote --env staging --config "$WRANGLER_CONFIG" || die "migrations failed; see $LOG"

if [ "$WIPE" = 1 ]; then
  info "wipe-and-retry requested: running wipe-and-retry.sql on STAGING"
  wr d1 execute "$D1_NAME" --remote --env staging --config "$WRANGLER_CONFIG" --yes --file "$SQL_OUT/wipe-and-retry.sql" || die "wipe failed; see $LOG"
fi

applied_files() {
  npx wrangler d1 execute "$D1_NAME" --remote --env staging --config "$WRANGLER_CONFIG" --json \
    --command "SELECT file FROM _rails_migration_load ORDER BY file" 2>>"$LOG" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const r=JSON.parse(s);for(const x of r[0].results)console.log(x.file)}catch{}})'
}
DONE_LIST="$(applied_files || true)"
mapfile -t FILES < <(node -e 'for (const f of JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).files) console.log(f)' "$SQL_OUT/d1-import.json")
total="${#FILES[@]}"; n=0; skipped=0
info "step 5: $total SQL files"
for f in "${FILES[@]}"; do
  n=$((n+1))
  if grep -qxF "$f" >/dev/null <<<"$DONE_LIST"; then skipped=$((skipped+1)); continue; fi
  if wr d1 execute "$D1_NAME" --remote --env staging --config "$WRANGLER_CONFIG" --yes --file "$SQL_OUT/$f"; then
    echo "applied $n/$total"
  else
    die "file $n/$total failed (see $LOG). It may be partially applied: do not rerun it; rerun this script with --wipe-and-retry"
  fi
done
info "step 5 done: files=$total already_applied=$skipped"

if [ "$SKIP_R2" = 1 ]; then
  info "step 6 skipped (--skip-r2)"
elif [ "$R2_WRANGLER" = 1 ]; then
  info "step 6: R2 upload via wrangler (reruns skip size-verified objects)"
  r2_via_wrangler
else
  info "step 6: R2 upload (reruns skip verified objects)"
  load --target r2 --bucket "$BUCKET" --dry-run
  load --target r2 --bucket "$BUCKET"
fi

info "step 7: verify.sql (fails on any count, sequence or ledger mismatch)"
wr d1 execute "$D1_NAME" --remote --env staging --config "$WRANGLER_CONFIG" --yes --file "$SQL_OUT/verify.sql" || die "verify.sql FAILED; see $LOG"
[ -z "$REFRESH" ] || printf '%s\n' "$MANIFEST_SHA" > "$VERIFIED"
info "load complete and verified"
