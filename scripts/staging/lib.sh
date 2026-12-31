# Shared helpers for scripts/staging/*.sh. Source, do not execute.
# shellcheck shell=bash

STAGING_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$STAGING_DIR/../.." && pwd)"
APPLY=0
# Wrangler reads it when a command has no --env: a value from the caller's shell
# would select another env block (e.g. env.production.account_id). Wrangler also
# loads it from .env itself, so every call names --env staging as well.
unset CLOUDFLARE_ENV

die() { echo "ERROR: $*" >&2; exit 1; }
info() { echo "-- $*"; }

# guard_ok <subcommand> <args...>: run the TypeScript guard and return its
# verdict (0 ok, non-zero refused) instead of dying, so a script can branch on
# it — the idempotent "already there?" checks in provision.sh.
guard_ok() {
  (cd "$REPO_ROOT" && npx --no-install tsx scripts/staging/guards.ts "$@")
}

# guard <subcommand> <args...>: run the TypeScript guard, die with its message.
guard() {
  guard_ok "$@" || die "guard '$1' refused"
}

# has_name <name>: stdin is a wrangler list; exact-name match (exit 0 = present).
has_name() {
  (cd "$REPO_ROOT" && npx --no-install tsx scripts/staging/guards.ts has-name "$1")
}

# run <cmd...>: print the command; execute only with --apply.
run() {
  echo "+ $*"
  if [ "$APPLY" = 1 ]; then "$@"; fi
}

# use_refresh <YYYYMMDD>: work on the database, bucket and Wrangler config of one
# refresh (scripts/shadow/REFRESH-CLOUDFLARE.md) instead of the fixed ones.
WRANGLER_CONFIG="$REPO_ROOT/wrangler.jsonc"
REFRESH=""
REFRESH_SUFFIX=""
VERIFIED=""
use_refresh() {
  [[ "$1" =~ ^20[0-9]{6}$ ]] || die "a refresh is named YYYYMMDD (got: '$1')"
  REFRESH="$1"
  REFRESH_SUFFIX="-$1"
  WRANGLER_CONFIG="$REPO_ROOT/wrangler.refresh-$1.jsonc"
  # Written by load-community.sh when the copy is complete.
  VERIFIED="$WRANGLER_CONFIG.verified"
}

need_env() {
  local n
  for n in "$@"; do
    [ -n "${!n:-}" ] || die "environment variable $n is required"
  done
}

# Resolve WORKERS_PLAN (free|paid, default free when unset; empty or anything else dies).
WORKERS_PLAN_RESOLVED="free"
resolve_workers_plan() {
  local raw="${WORKERS_PLAN-free}"
  case "$raw" in
    free|paid) WORKERS_PLAN_RESOLVED="$raw" ;;
    *) die "WORKERS_PLAN must be 'free' or 'paid' (got: '$raw')" ;;
  esac
}

# Free-tier / account precheck shared by every script that touches Cloudflare.
# Wrangler prefers a config's account_id over CLOUDFLARE_ACCOUNT_ID, so every
# config these scripts can use (the root wrangler.jsonc, WRANGLER_CONFIG and
# BASE_CONFIG when they exist) must name no other account before any call.
check_account() {
  need_env CLOUDFLARE_ACCOUNT_ID
  # Set but not exported, wrangler would not see it and could use another one.
  export CLOUDFLARE_ACCOUNT_ID
  local f g who dup configs=()
  for f in "$REPO_ROOT/wrangler.jsonc" ${WRANGLER_CONFIG:+"$WRANGLER_CONFIG"} ${BASE_CONFIG:+"$BASE_CONFIG"}; do
    [ -e "$f" ] || continue
    dup=0
    if [ "${#configs[@]}" -gt 0 ]; then
      for g in "${configs[@]}"; do
        if [ "$g" = "$f" ]; then dup=1; fi
      done
    fi
    if [ "$dup" = 0 ]; then configs+=("$f"); fi
  done
  if [ "${#configs[@]}" -gt 0 ]; then
    guard account-config "$CLOUDFLARE_ACCOUNT_ID" "${configs[@]}"
  fi
  # Never without --config: Wrangler would pick a stray wrangler.json itself.
  local who_config="$WRANGLER_CONFIG"
  [ -e "$who_config" ] || who_config="$REPO_ROOT/wrangler.jsonc"
  who="$(cd "$REPO_ROOT" && npx wrangler whoami --env staging --config "$who_config" 2>&1)" || die "wrangler whoami failed"
  printf '%s' "$who" | guard account "$CLOUDFLARE_ACCOUNT_ID"
  info "account check passed (id not printed)"
}
