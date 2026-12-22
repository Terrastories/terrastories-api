#!/bin/bash
# =============================================================================
# TERRASTORIES DATABASE BACKUP SCRIPT
# PostgreSQL profile backup: database dumps plus the local uploads tree.
#
# Media on the Node/PostgreSQL profile lives on the local filesystem, so a
# pg_dump alone is not a restorable backup. This script also copies the
# uploads directory into a single archive
# (terrastories_backup_<date>.tar.gz, mode 0600) holding:
#   <name>/database.dump      pg_dump custom format (pg_restore input)
#   <name>/uploads/...        every uploads file, byte for byte
#   <name>/manifest.tsv       sha256 <TAB> size <TAB> archive-relative path
#   <name>/backup_info.json   backup metadata (no secrets)
# The archive is staged under a hidden .partial- name and renamed into
# place only after the staged files verify against the manifest. The loose
# .sql.custom and .sql.gz dumps in BACKUP_DIR are kept for compatibility.
#
# Every run also writes backup-status.json next to the backups (atomic
# temp + rename, on success and on failure): finished_at, exit code,
# backend and the manifest/archive sha256 only. It never carries row
# contents, a connection string, a URL or a secret; scripts/ops/
# check-backup-freshness.ts reads it to alert on a stale or failed backup.
# The previous status is removed when a run starts; if the new one cannot be
# published, the run warns and exits non-zero.
#
# Database target: POSTGRES_HOST/DB/USER (+ PGPASSWORD) by default. When
# BACKUP_DATABASE_URL is set (the production Compose backup service sets
# it from the same DATABASE_URL_PROD selection the API uses, defaulting
# to the bundled db), pg_dump targets that connection string instead,
# with DATABASE_SSL (disable|require|verify-full, required then) mapped
# to PGSSLMODE — so an external-database deployment backs up the
# database the API actually serves, never a stale bundled one. Only the
# password is stripped from the string (everything else reaches libpq
# untouched, so multi-host lists, ports and options such as
# target_session_attrs keep working); the connection string is never
# logged, and its password is handed to pg_dump only in the PGPASSWORD
# environment, never as a process argument (where every local user could
# read it from ps).
#
# Secret/env files are never copied: uploads files whose name matches
# (case-insensitively) .env, .env.*, *.env, *.env.*, .envrc, .netrc, *.pem,
# *.key, *.p12, *.pfx, *.crt, *.cer, *secret*, *credential* or *password*
# are excluded (logged by path only). The erasure-records
# volume is a separate mount and is never read here.
#
# Coherence: pg_dump snapshots the database before the uploads copy, so the
# staged uploads are checked against the active files.storage_key values in
# the archived custom-format dump itself (read back with pg_restore): a
# referenced key missing from the archive fails the backup (media deleted
# between snapshot and copy, a wrong/empty uploads mount, or a referenced
# file the secret filter excluded). Checking the archived dump — not the
# loose plain dump, which is a different pg_dump snapshot — means the check
# always describes the database that will actually be restored.
#
# Restore: extract the archive, prepare it with `--prepare-restore <dir>`
# (manifest verification, then chown the restored uploads to the app user,
# set private modes, and add execute permission for the app user's class
# on <dir> itself when that is what blocks traversal), verify it with
# `--verify <dir>` (manifest entries, sizes and sha256, the
# manifest_sha256/uploads_files recorded in backup_info.json, no duplicate
# or unlisted files, and the app user can traverse <dir> and its parents
# and read the restored uploads), pg_restore database.dump, then point
# HONO_STORAGE_ROOT at <dir>/uploads (and run the post-restore credential
# purge before serving; OPERATIONS-GOVERNANCE 6.5). The app user is
# BACKUP_APP_USER if set, else the existing UPLOADS_DIR owner if there is
# one, else terrastories; BACKUP_APP_GROUP optionally pins the group.
# --prepare-restore never modifies directories outside <dir>: a parent
# that blocks traversal (e.g. a private home directory) fails the
# preparation naming that parent, and the archive must be extracted to a
# location the app user can already traverse to its parent.
# When the uploads owner/group has no name in this container (the stock
# postgres backup image has no uid 1001 user, so stat prints UNKNOWN),
# the numeric uid/gid are used instead, for the user and the group alike.
# BACKUP_RESTORE_DRY_RUN=1 makes --prepare-restore print the chown/chmod
# commands it would run without changing anything (for unprivileged checks).
# =============================================================================

# Enable strict error handling
set -euo pipefail

# Archives hold community content and password verifiers: owner-only.
umask 077

# Configuration (overridable for the restore drills)
BACKUP_DIR="${BACKUP_DIR:-/backups}"
# Run status written next to the backups on every run (see write_backup_status).
BACKUP_STATUS_FILE="${BACKUP_STATUS_FILE:-$BACKUP_DIR/backup-status.json}"
DB_HOST="${POSTGRES_HOST:-db}"
DB_PORT="${POSTGRES_PORT:-5432}"
DB_NAME="${POSTGRES_DB:-terrastories}"
DB_USER="${POSTGRES_USER:-terrastories}"
# Optional full connection string (used by the production Compose backup
# service so an external DATABASE_URL_PROD is dumped, not the bundled db):
# when set, pg_dump connects via it instead of POSTGRES_HOST/DB/USER, and
# DATABASE_SSL (disable|require|verify-full, the same policy the API
# uses) is required and mapped to PGSSLMODE. The string itself is never
# logged; only its password is removed (to PGPASSWORD) and the remainder
# is handed to pg_dump untouched for libpq to parse (see
# prepare_backup_conn_string).
BACKUP_DATABASE_URL="${BACKUP_DATABASE_URL:-}"
# Keep the password-bearing connection string in this shell only: child
# processes (pg_dump itself, pg_restore, awk, ...) must not inherit it; the
# database password reaches pg_dump only as PGPASSWORD.
export -n BACKUP_DATABASE_URL
DB_NAME_DISPLAY="$DB_NAME"
PG_SSL_MODE=""
# Prepared BACKUP_DATABASE_URL state (see prepare_backup_conn_string):
# CONN_STR is the operator's connection string with only the password
# removed; the password itself is exported as PGPASSWORD only for the
# pg_dump command itself, and CONN_SSLMODE records any sslmode the
# string carries for the DATABASE_SSL conflict check.
CONN_STR=""
CONN_PASSWORD=""
CONN_HAS_PASSWORD=0
CONN_SSLMODE=""
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-7}"
UPLOADS_DIR="${UPLOADS_DIR:-${HONO_STORAGE_ROOT:-/app/uploads}}"
UPLOADS_DIR="${UPLOADS_DIR%/}"
# Restored-uploads owner for --verify/--prepare-restore: BACKUP_APP_USER /
# BACKUP_APP_GROUP when set (see resolve_app_user / resolve_app_group).

BACKUP_DATE=$(date +"%Y%m%d_%H%M%S")
BACKUP_NAME="terrastories_backup_${BACKUP_DATE}"
BACKUP_FILE="${BACKUP_NAME}.sql"
BACKUP_PATH="$BACKUP_DIR/$BACKUP_FILE"
WORK_PATH="$BACKUP_DIR/.partial-$BACKUP_NAME"
FINAL_DIR="$BACKUP_DIR/$BACKUP_NAME"
PARTIAL_ARCHIVE="$BACKUP_DIR/.partial-${BACKUP_NAME}.tar.gz"
LIST_FILE="$BACKUP_DIR/.${BACKUP_NAME}.list"
KEYS_FILE="$BACKUP_DIR/.${BACKUP_NAME}.keys"

# Cleanup function for error handling: remove anything that could be
# mistaken for a complete backup. Only set paths are touched.
cleanup_on_error() {
    echo "Cleaning up partial backup files..." >&2
    [ -n "$WORK_PATH" ] && rm -rf "$WORK_PATH"
    [ -n "$FINAL_DIR" ] && rm -rf "$FINAL_DIR"
    [ -n "$PARTIAL_ARCHIVE" ] && rm -f "$PARTIAL_ARCHIVE"
    [ -n "$LIST_FILE" ] && rm -f "$LIST_FILE"
    [ -n "$KEYS_FILE" ] && rm -f "$KEYS_FILE"
    [ -f "${BACKUP_PATH}.custom" ] && rm -f "${BACKUP_PATH}.custom"
    [ -f "${BACKUP_PATH}" ] && rm -f "${BACKUP_PATH}"
    [ -f "${BACKUP_PATH}.gz" ] && rm -f "${BACKUP_PATH}.gz"
    return 0
}

# Trap to handle errors and provide cleanup
trap 'echo "ERROR: Backup failed at $(date)" >&2; cleanup_on_error; exit 1' ERR

sha256_of() {
    sha256sum "$1" | cut -d ' ' -f 1
}

size_of() {
    wc -c < "$1" | tr -d '[:space:]'
}

# True for uploads files that must never enter a backup: env files and
# credential material by name, matched case-insensitively (storage keys end
# in a file id, so real media never matches; the coherence check below fails
# the backup if a referenced key is ever excluded anyway).
is_excluded_file() {
    local base
    base=$(basename "$1" | tr '[:upper:]' '[:lower:]')
    case "$base" in
        .env|.env.*|*.env|*.env.*|.envrc|.netrc|*.pem|*.key|*.p12|*.pfx|*.crt|*.cer|*secret*|*credential*|*password*|id_rsa*|id_ed25519*)
            return 0
            ;;
    esac
    return 1
}

# Escape a string for interpolation into backup_info.json.
json_escape() {
    printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/\t/\\t/g'
}

# A JSON string for a value that may be absent (null).
json_optional_string() {
    if [ -n "$1" ]; then
        printf '"%s"' "$(json_escape "$1")"
    else
        printf 'null'
    fi
}

# Remove the previous run's status, so it can never stand as the verdict for
# this run: not if this run is killed, and not if publishing its own result
# fails (full or read-only volume). Unlinking needs no free space.
invalidate_backup_status() {
    if ! rm -f "$BACKUP_STATUS_FILE" 2>/dev/null; then
        echo "WARNING: could not remove the previous backup status at $BACKUP_STATUS_FILE; do not trust it" >&2
        return 1
    fi
}

# Write this run's status next to the backups: finished_at, exit code,
# backend and the manifest/archive hashes only. Never row contents, a
# connection string, a URL or a secret. The file is written under a
# temporary name in the same directory and renamed, so a reader never sees
# a half-written file; the EXIT trap calls this on success and on failure.
# Returns non-zero, after removing any older status, if it cannot publish.
write_backup_status() {
    local exit_code="$1"
    local tmp="$BACKUP_STATUS_FILE.tmp.$$"
    # A directory at the status path would make mv "succeed" by moving the
    # file inside it. One printf, so any failed write fails the publication.
    if [ ! -d "$BACKUP_STATUS_FILE" ] &&
        mkdir -p "$(dirname "$BACKUP_STATUS_FILE")" 2>/dev/null &&
        printf '{\n  "schema_version": 1,\n  "backend": "postgresql",\n  "finished_at": "%s",\n  "exit_code": %s,\n  "manifest_sha256": %s,\n  "archive_sha256": %s\n}\n' \
            "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
            "$exit_code" \
            "$(json_optional_string "${STATUS_MANIFEST_SHA:-}")" \
            "$(json_optional_string "${STATUS_ARCHIVE_SHA:-}")" > "$tmp" &&
        mv -f "$tmp" "$BACKUP_STATUS_FILE"; then
        return 0
    fi
    echo "WARNING: could not publish backup status to $BACKUP_STATUS_FILE" >&2
    rm -f "$tmp" 2>/dev/null || true
    invalidate_backup_status || true
    return 1
}

# Verify every manifest entry in a backup directory (extracted or staged)
# against the files on disk: existence, size and sha256, plus path safety,
# the manifest_sha256/uploads_files recorded in backup_info.json, and no
# duplicate or unlisted files. A final manifest line without a trailing
# newline is still read. Returns non-zero naming the offending path and
# changes nothing.
verify_manifest_dir() {
    local dir="${1%/}"
    local manifest="$dir/manifest.tsv"
    local info="$dir/backup_info.json"
    if [ ! -f "$manifest" ]; then
        echo "ERROR: no manifest.tsv in $dir" >&2
        return 1
    fi
    if [ ! -f "$info" ]; then
        echo "ERROR: no backup_info.json in $dir" >&2
        return 1
    fi
    local recorded_hash recorded_uploads actual_manifest_hash
    recorded_hash=$(sed -n 's/.*"manifest_sha256"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]*\)".*/\1/p' "$info" | head -n 1)
    recorded_uploads=$(sed -n 's/.*"uploads_files"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' "$info" | head -n 1)
    if [ -z "$recorded_hash" ] || [ -z "$recorded_uploads" ]; then
        echo "ERROR: backup_info.json in $dir lacks manifest_sha256/uploads_files" >&2
        return 1
    fi
    actual_manifest_hash=$(sha256_of "$manifest")
    if [ "$actual_manifest_hash" != "$recorded_hash" ]; then
        echo "ERROR: manifest_sha256 mismatch for $dir/manifest.tsv (backup_info.json $recorded_hash, disk $actual_manifest_hash)" >&2
        return 1
    fi
    local entries=0
    local uploads_entries=0
    local has_dump=0
    local expected_hash expected_size path file actual_hash actual_size
    while IFS=$(printf '\t') read -r expected_hash expected_size path || [ -n "$expected_hash" ]; do
        [ -n "$path" ] || continue
        entries=$((entries + 1))
        case "$path" in
            uploads/*) uploads_entries=$((uploads_entries + 1)) ;;
        esac
        case "$path" in
            /*|../*|*/../*|*/..)
                echo "ERROR: unsafe path in manifest: $path" >&2
                return 1
                ;;
        esac
        file="$dir/$path"
        if [ ! -f "$file" ]; then
            echo "ERROR: manifest entry missing on disk: $path" >&2
            return 1
        fi
        actual_size=$(size_of "$file")
        if [ "$actual_size" != "$expected_size" ]; then
            echo "ERROR: size mismatch for $path (manifest $expected_size, disk $actual_size)" >&2
            return 1
        fi
        actual_hash=$(sha256_of "$file")
        if [ "$actual_hash" != "$expected_hash" ]; then
            echo "ERROR: sha256 mismatch for $path" >&2
            return 1
        fi
        [ "$path" = "database.dump" ] && has_dump=1
    done < "$manifest"
    if [ "$entries" -eq 0 ]; then
        echo "ERROR: manifest in $dir has no entries" >&2
        return 1
    fi
    if [ "$has_dump" -ne 1 ]; then
        echo "ERROR: manifest in $dir has no database.dump entry" >&2
        return 1
    fi
    if [ "$uploads_entries" -ne "$recorded_uploads" ]; then
        echo "ERROR: uploads_files mismatch for $dir (backup_info.json $recorded_uploads, manifest $uploads_entries)" >&2
        return 1
    fi
    local duplicates
    duplicates=$(awk -F '\t' 'NF >= 3 && $3 != "" { print $3 }' "$manifest" | LC_ALL=C sort | uniq -d)
    if [ -n "$duplicates" ]; then
        echo "ERROR: duplicate manifest entries in $dir: $duplicates" >&2
        return 1
    fi
    local unlisted
    unlisted=$(comm -23 \
        <(cd "$dir" && find . -type f ! -path './manifest.tsv' ! -path './backup_info.json' | sed 's|^\./||' | LC_ALL=C sort) \
        <(awk -F '\t' 'NF >= 3 && $3 != "" { print $3 }' "$manifest" | LC_ALL=C sort))
    if [ -n "$unlisted" ]; then
        echo "ERROR: files on disk not listed in manifest in $dir: $(printf '%s\n' "$unlisted" | head -n 1)" >&2
        return 1
    fi
    return 0
}

# App user for restored uploads (--verify / --prepare-restore only; the
# backup flow itself never touches ownership): BACKUP_APP_USER when set,
# else the owner of the existing uploads root (a live volume is owned by
# the app user; root ownership means a fresh root-created tree, so fall
# through), else the production default terrastories. A numeric value is
# accepted as a uid. An owner with no name in this container (stat prints
# UNKNOWN, or ? on some implementations: the uploads volume is owned by
# uid 1001, which the stock postgres backup image has no user for) falls
# back to the numeric uid, exactly like a root-owned tree falls through.
resolve_app_user() {
    if [ -n "${BACKUP_APP_USER:-}" ]; then
        printf '%s\n' "$BACKUP_APP_USER"
        return 0
    fi
    if [ -d "$UPLOADS_DIR" ]; then
        local owner owner_uid
        owner=$(stat -c %U "$UPLOADS_DIR" 2>/dev/null || true)
        case "$owner" in
            ""|"?"|"UNKNOWN"|"root") ;;
            *)
                printf '%s\n' "$owner"
                return 0
                ;;
        esac
        owner_uid=$(stat -c %u "$UPLOADS_DIR" 2>/dev/null || true)
        if [ -n "$owner_uid" ] && [ "$owner_uid" != "0" ]; then
            printf '%s\n' "$owner_uid"
            return 0
        fi
    fi
    printf '%s\n' "terrastories"
}

# App group for the chown in --prepare-restore: BACKUP_APP_GROUP when set,
# else the existing uploads root's group (root groups are skipped, leaving
# a user-only chown), else empty (user-only chown). An unnamed group
# (UNKNOWN/?, as for the user above) falls back to the numeric gid, so
# setting only BACKUP_APP_USER=1001 does not produce a bogus
# 1001:UNKNOWN owner spec.
resolve_app_group() {
    if [ -n "${BACKUP_APP_GROUP:-}" ]; then
        printf '%s\n' "$BACKUP_APP_GROUP"
        return 0
    fi
    if [ -d "$UPLOADS_DIR" ]; then
        local group group_gid
        group=$(stat -c %G "$UPLOADS_DIR" 2>/dev/null || true)
        case "$group" in
            ""|"?"|"UNKNOWN"|"root") ;;
            *)
                printf '%s\n' "$group"
                return 0
                ;;
        esac
        group_gid=$(stat -c %g "$UPLOADS_DIR" 2>/dev/null || true)
        if [ -n "$group_gid" ] && [ "$group_gid" != "0" ]; then
            printf '%s\n' "$group_gid"
            return 0
        fi
    fi
    printf '\n'
}

# True when the app user (uid + group ids) has permission bit $2 (4=read,
# 1=execute) on path $1, by owner/group/other class. Logically evaluated
# from stat so it proves the user boundary whoever runs the check (root
# can read anything itself, which would hide a root-owned 0700 restore).
app_user_permission_ok() {
    local path="$1" bit="$2" app_uid="$3" app_gids="$4"
    local fuid fgid fmode
    read -r fuid fgid fmode <<< "$(stat -c '%u %g %a' "$path" 2>/dev/null)" || return 1
    while [ "${#fmode}" -lt 3 ]; do fmode="0$fmode"; done
    local owner_digit="${fmode: -3:1}" group_digit="${fmode: -2:1}" other_digit="${fmode: -1:1}" digit gid
    local -a gid_list=()
    read -r -a gid_list <<< "$app_gids"
    if [ "$fuid" = "$app_uid" ]; then
        digit="$owner_digit"
    else
        digit="$other_digit"
        for gid in "${gid_list[@]}"; do
            if [ "$fgid" = "$gid" ]; then
                digit="$group_digit"
                break
            fi
        done
    fi
    [ $((digit & bit)) -ne 0 ]
}

# Resolve a named or numeric app user to "<uid> <gid>..."; returns
# non-zero when a named user does not exist in this container. A numeric
# user's only known group is its uid (named users get every group id).
app_ids_for_user() {
    local app_user="$1" app_uid app_gids
    case "$app_user" in
        *[!0-9]*)
            app_uid=$(id -u "$app_user" 2>/dev/null) || return 1
            app_gids=$(id -G "$app_user" 2>/dev/null || id -g "$app_user" 2>/dev/null || printf '%s' "$app_uid")
            printf '%s %s\n' "$app_uid" "$app_gids"
            ;;
        *)
            printf '%s %s\n' "$app_user" "$app_user"
            ;;
    esac
}

# Print the canonical (symlink-resolved) form of a directory.
canonical_dir() {
    local dir="${1%/}"
    [ -n "$dir" ] || dir="/"
    (cd -- "$dir" 2>/dev/null && pwd -P)
}

# Print a directory and every parent up to /, root first, one per line.
# Reaching <dir>/uploads traverses all of these, so a root-owned 0700
# <dir> (the archive's top directory, created under umask 077) or a
# private extraction parent blocks the app user even when every file
# under uploads/ is readable.
restore_path_chain() {
    local canon p parent i
    canon=$(canonical_dir "$1") || return 1
    local -a rev=()
    p="$canon"
    while :; do
        rev+=("$p")
        [ "$p" = "/" ] && break
        parent=$(dirname "$p")
        [ "$parent" = "$p" ] && break
        p="$parent"
    done
    for (( i=${#rev[@]} - 1; i >= 0; i-- )); do
        printf '%s\n' "${rev[i]}"
    done
}

# The permission class (u/g/o) that decides the app user's access to a
# path: owner class when the uid matches, else group class when the
# file's group is one of the app user's groups, else other.
permission_class_for() {
    local path="$1" app_uid="$2" app_gids="$3"
    local fuid fgid gid
    read -r fuid fgid _ <<< "$(stat -c '%u %g %a' "$path" 2>/dev/null)"
    if [ "$fuid" = "$app_uid" ]; then
        printf 'u\n'
        return 0
    fi
    local -a gid_list=()
    read -r -a gid_list <<< "$app_gids"
    for gid in "${gid_list[@]}"; do
        if [ "$fgid" = "$gid" ]; then
            printf 'g\n'
            return 0
        fi
    done
    printf 'o\n'
}

# Print the first ancestor of <dir> (excluding <dir> itself) that the app
# user cannot traverse; returns non-zero when every ancestor is fine.
# Ancestors are outside the extracted tree and may be private directories
# of other users (e.g. /root's 0700 home): --prepare-restore must never
# chmod them open, so callers refuse and name the blocker instead.
first_blocking_parent() {
    local dir="${1%/}" app_uid="$2" app_gids="$3" canon path
    canon=$(canonical_dir "$dir") || return 1
    while IFS= read -r path; do
        [ "$path" = "$canon" ] && continue
        if ! app_user_permission_ok "$path" 1 "$app_uid" "$app_gids"; then
            printf '%s\n' "$path"
            return 0
        fi
    done < <(restore_path_chain "$dir")
    return 1
}

# Add execute permission in the app user's class only, and only when the
# app user cannot already traverse the path: traversal needs no read
# permission, so this exposes no listing and preserves every other mode
# bit (including setuid/setgid/sticky bits on already-fine ancestors,
# which are left untouched). Only ever called on the extracted directory
# itself, never on its ancestors (see first_blocking_parent).
make_app_user_traversable() {
    local path="$1" app_uid="$2" app_gids="$3" cls
    if app_user_permission_ok "$path" 1 "$app_uid" "$app_gids"; then
        return 0
    fi
    cls=$(permission_class_for "$path" "$app_uid" "$app_gids")
    printf '+ chmod %s+x %s\n' "$cls" "$path"
    chmod "${cls}+x" "$path" || true
}

# Verify the app user can traverse <dir> and its parents (up to /),
# every restored uploads directory, and read every restored uploads
# file in an extracted backup directory. Returns non-zero naming the
# offending path and changes nothing.
verify_app_user_can_read() {
    local dir="${1%/}"
    local uploads="$dir/uploads"
    if [ ! -d "$uploads" ]; then
        echo "ERROR: no uploads directory in $dir" >&2
        return 1
    fi
    local app_user app_uid app_gids ids
    app_user=$(resolve_app_user)
    if [ -z "$app_user" ]; then
        echo "ERROR: cannot resolve app user for $dir (set BACKUP_APP_USER)" >&2
        return 1
    fi
    if ! ids=$(app_ids_for_user "$app_user"); then
        echo "ERROR: cannot resolve app user '$app_user' (set BACKUP_APP_USER to the user that runs the app)" >&2
        return 1
    fi
    read -r app_uid app_gids <<< "$ids"
    local path
    while IFS= read -r path; do
        if ! app_user_permission_ok "$path" 1 "$app_uid" "$app_gids"; then
            echo "ERROR: app user $app_user cannot traverse restored directory $path" >&2
            return 1
        fi
    done < <(restore_path_chain "$dir")
    while IFS= read -r -d '' path; do
        if ! app_user_permission_ok "$path" 1 "$app_uid" "$app_gids"; then
            echo "ERROR: app user $app_user cannot traverse restored directory $path" >&2
            return 1
        fi
    done < <(find "$uploads" -type d -print0)
    while IFS= read -r -d '' path; do
        if ! app_user_permission_ok "$path" 4 "$app_uid" "$app_gids"; then
            echo "ERROR: app user $app_user cannot read restored file $path" >&2
            return 1
        fi
    done < <(find "$uploads" -type f -print0)
    return 0
}

# Prepare an extracted backup for serving: verify its manifest, hand the
# uploads tree to the app user with private modes (directories 0700, files
# 0600 — the app user is the owner, so owner bits are all it needs), add
# traverse permission for the app user on <dir> itself when it blocks,
# then prove the app user can reach and read it. Archive trees are
# created by the backup job (root, umask 077), so without this step the
# app user cannot traverse or read restored media even though the
# manifest verifies. An app user that cannot be resolved at all fails
# before anything is changed, and so does an ancestor outside <dir> that
# blocks traversal (refusing to modify it: that could open a private
# parent directory to other local users; extract somewhere traversable
# instead) — checked before anything is changed.
# BACKUP_RESTORE_DRY_RUN=1 prints the commands instead of running them and
# skips the readability proof (the tree is unchanged by design); a blocking
# ancestor is reported the same way and fails the dry run.
prepare_restore_uploads() {
    local dir="${1%/}"
    local uploads="$dir/uploads"
    if ! verify_manifest_dir "$dir"; then
        return 1
    fi
    local app_user app_group owner_spec
    app_user=$(resolve_app_user)
    app_group=$(resolve_app_group)
    if [ -n "$app_group" ]; then
        owner_spec="$app_user:$app_group"
    else
        owner_spec="$app_user"
    fi
    if [ "${BACKUP_RESTORE_DRY_RUN:-}" = "1" ]; then
        printf 'DRY-RUN: chown -R %s %s\n' "$owner_spec" "$uploads"
        printf 'DRY-RUN: find %s -type d -exec chmod 0700 {} +\n' "$uploads"
        printf 'DRY-RUN: find %s -type f -exec chmod 0600 {} +\n' "$uploads"
        local ids app_uid app_gids canon blocking_parent
        if ids=$(app_ids_for_user "$app_user" 2>/dev/null); then
            read -r app_uid app_gids <<< "$ids"
            canon=$(canonical_dir "$dir" || printf '%s' "$dir")
            if ! app_user_permission_ok "$canon" 1 "$app_uid" "$app_gids"; then
                printf 'DRY-RUN: chmod %s+x %s\n' "$(permission_class_for "$canon" "$app_uid" "$app_gids")" "$canon"
            fi
            if blocking_parent=$(first_blocking_parent "$dir" "$app_uid" "$app_gids"); then
                echo "ERROR: parent directory $blocking_parent blocks app user $app_user from traversing to $dir; refusing to modify directories outside the extracted backup — extract it to a location whose parents are traversable by $app_user" >&2
                echo "Dry run only: no ownership or mode changes made; app-user readability check skipped" >&2
                return 1
            fi
        else
            canon=$(canonical_dir "$dir" || printf '%s' "$dir")
            printf 'DRY-RUN: ensure app user %s can traverse %s (its parent directories must already be traversable by %s; they are never modified)\n' "$app_user" "$canon" "$app_user"
        fi
        echo "Dry run only: no ownership or mode changes made; app-user readability check skipped"
        return 0
    fi
    local ids app_uid app_gids canon blocking_parent
    if ! ids=$(app_ids_for_user "$app_user"); then
        echo "ERROR: cannot resolve app user '$app_user' (set BACKUP_APP_USER to the user that runs the app)" >&2
        return 1
    fi
    read -r app_uid app_gids <<< "$ids"
    if blocking_parent=$(first_blocking_parent "$dir" "$app_uid" "$app_gids"); then
        echo "ERROR: parent directory $blocking_parent blocks app user $app_user from traversing to $dir; refusing to modify directories outside the extracted backup — extract it to a location whose parents are traversable by $app_user" >&2
        return 1
    fi
    canon=$(canonical_dir "$dir")
    mkdir -p "$uploads"
    printf '+ chown -R %s %s\n' "$owner_spec" "$uploads"
    chown -R "$owner_spec" "$uploads"
    printf '+ find %s -type d -exec chmod 0700 {} +\n' "$uploads"
    find "$uploads" -type d -exec chmod 0700 {} +
    printf '+ find %s -type f -exec chmod 0600 {} +\n' "$uploads"
    find "$uploads" -type f -exec chmod 0600 {} +
    make_app_user_traversable "$canon" "$app_uid" "$app_gids"
    verify_app_user_can_read "$dir"
}

# Dump/uploads coherence: every active files.storage_key in the archived
# database dump must have its bytes in the staged uploads tree. Keys are
# read back from the archived custom-format dump itself (pg_restore plain
# output, not the live database and not the loose plain dump that was a
# separate snapshot), so media deleted between the pg_dump snapshot and
# the uploads copy still fails the backup. Returns non-zero naming the key.
check_dump_uploads_coherence() {
    local keys_file="$1" dump_file="$2"
    # pg_restore here only reads the archived dump into stdout (--file=-,
    # no database target): it opens no connection, so no credentials apply.
    if ! pg_restore --no-owner --no-privileges --file=- "$dump_file" | awk '
        BEGIN { FS = "\t" }
        /^COPY public\.files \(/ {
            found = 1
            line = $0
            sub(/^COPY public\.files \(/, "", line)
            sub(/\) FROM stdin;$/, "", line)
            n = split(line, cols, /, /)
            for (i = 1; i <= n; i++) {
                if (cols[i] == "storage_key") key_idx = i
                if (cols[i] == "is_active") active_idx = i
            }
            next
        }
        found && /^\\\.$/ { found = 0; done = 1; next }
        found {
            if (key_idx == 0 || active_idx == 0) next
            if ($active_idx != "t") next
            if ($key_idx != "\\N" && $key_idx != "") print $key_idx
        }
        END { if (!done || key_idx == 0 || active_idx == 0) exit 1 }
    ' > "$keys_file"; then
        echo "ERROR: cannot read public.files rows from archived database dump $dump_file" >&2
        return 1
    fi
    local key
    while IFS= read -r key; do
        [ -n "$key" ] || continue
        case "$key" in
            /*|../*|*/../*|*/..)
                echo "ERROR: unsafe storage_key in database dump: $key" >&2
                return 1
                ;;
        esac
        if [ ! -f "$WORK_PATH/uploads/$key" ]; then
            echo "ERROR: database dump references $key but it is not in the backup uploads" >&2
            return 1
        fi
    done < "$keys_file"
}

# Percent-decode a URI component into the variable named by $2. Input is
# never echoed. '+' is kept literally (userinfo/conninfo, not form data).
uri_decode_to() {
    local input="$1" target="$2" out="" hex ch
    while [[ "$input" == *%* ]]; do
        out+="${input%%\%*}"
        input="${input#*\%}"
        if [[ "$input" =~ ^([0-9A-Fa-f]{2}) ]]; then
            hex="${BASH_REMATCH[1]}"
            input="${input:2}"
            printf -v ch '%b' "\\x${hex}"
            out+="$ch"
        else
            out+="%"
        fi
    done
    printf -v "$target" '%s' "${out}${input}"
}

# Strip only the password from a PostgreSQL connection string, keeping
# every other byte for libpq to parse natively (multi-host lists, ports,
# target_session_attrs and any other option a field-by-field reassembling
# parser would reject or mistranslate). The result lands in CONN_STR and
# is handed to pg_dump as --dbname; the extracted password (URL-decoded
# for URIs, unquoted/unescaped for keyword form) lands in CONN_PASSWORD
# for PGPASSWORD only, and any sslmode in CONN_SSLMODE (lowercased) for
# the DATABASE_SSL conflict check in the caller. Nothing here prints the
# connection string or the password, and a malformed/unsupported string
# fails without echoing it.
prepare_backup_conn_string() {
    local raw="$1" scheme rest main query authority path_rest clean_authority
    local userinfo hostpart raw_user_part raw_pass pair key value decoded_key decoded_val lower clean_query="" remainder
    local input len i ch parsed_key parsed_val pair_start pair_end quote_open kept_pair
    local -a kept_pairs=()
    CONN_STR=""
    CONN_PASSWORD=""
    CONN_HAS_PASSWORD=0
    CONN_SSLMODE=""

    case "$raw" in
        postgresql://*|postgres://*)
            scheme="${raw%%://*}"
            rest="${raw#*://}"
            main="$rest"
            query=""
            case "$rest" in
                *\?*)
                    query="${rest#*\?}"
                    main="${rest%%\?*}"
                    ;;
            esac
            authority="$main"
            path_rest=""
            case "$main" in
                */*)
                    authority="${main%%/*}"
                    path_rest="/${main#*/}"
                    ;;
            esac
            clean_authority="$authority"
            if [[ "$authority" == *@* ]]; then
                userinfo="${authority%@*}"
                hostpart="${authority##*@}"
                case "$userinfo" in
                    *:*)
                        raw_user_part="${userinfo%%:*}"
                        raw_pass="${userinfo#*:}"
                        uri_decode_to "$raw_pass" raw_pass
                        CONN_PASSWORD="$raw_pass"
                        CONN_HAS_PASSWORD=1
                        clean_authority="${raw_user_part}@${hostpart}"
                        ;;
                esac
            fi
            remainder="$query"
            while [ -n "$remainder" ]; do
                pair="${remainder%%&*}"
                if [ "$pair" = "$remainder" ]; then
                    remainder=""
                else
                    remainder="${remainder#*&}"
                fi
                [ -n "$pair" ] || continue
                key="${pair%%=*}"
                value=""
                if [ "$key" != "$pair" ]; then
                    value="${pair#*=}"
                fi
                uri_decode_to "$key" decoded_key
                lower=$(printf '%s' "$decoded_key" | tr '[:upper:]' '[:lower:]')
                case "$lower" in
                    password)
                        uri_decode_to "$value" decoded_val
                        CONN_PASSWORD="$decoded_val"
                        CONN_HAS_PASSWORD=1
                        ;;
                    *)
                        if [ "$lower" = "sslmode" ]; then
                            uri_decode_to "$value" decoded_val
                            CONN_SSLMODE=$(printf '%s' "$decoded_val" | tr '[:upper:]' '[:lower:]')
                        fi
                        if [ -n "$clean_query" ]; then
                            clean_query+="&"
                        fi
                        clean_query+="$pair"
                        ;;
                esac
            done
            CONN_STR="${scheme}://${clean_authority}${path_rest}"
            if [ -n "$clean_query" ]; then
                CONN_STR+="?${clean_query}"
            fi
            return 0
            ;;
        *://*) return 1 ;;
        *=*)
            # Keyword=value conninfo: copy each pair's raw text verbatim
            # except password pairs, which are dropped after extracting
            # the (unquoted/unescaped) value. Single-quoted values and
            # backslash escapes are honoured so a quoted password (which
            # may contain spaces or '=') is removed whole, and a quoted
            # host list / target_session_attrs survives untouched.
            input="$raw"
            len="${#raw}"
            i=0
            while [ "$i" -lt "$len" ]; do
                while [ "$i" -lt "$len" ]; do
                    ch="${input:i:1}"
                    case "$ch" in
                        [[:space:]]) i=$((i + 1)) ;;
                        *) break ;;
                    esac
                done
                [ "$i" -lt "$len" ] || break
                pair_start=$i
                parsed_key=""
                while [ "$i" -lt "$len" ]; do
                    ch="${input:i:1}"
                    case "$ch" in
                        [[:space:]]|=) break ;;
                        *) parsed_key+="$ch"; i=$((i + 1)) ;;
                    esac
                done
                while [ "$i" -lt "$len" ]; do
                    ch="${input:i:1}"
                    case "$ch" in
                        [[:space:]]) i=$((i + 1)) ;;
                        *) break ;;
                    esac
                done
                if [ "$i" -ge "$len" ] || [ "${input:i:1}" != "=" ]; then
                    return 1
                fi
                i=$((i + 1))
                while [ "$i" -lt "$len" ]; do
                    ch="${input:i:1}"
                    case "$ch" in
                        [[:space:]]) i=$((i + 1)) ;;
                        *) break ;;
                    esac
                done
                [ -n "$parsed_key" ] || return 1
                parsed_val=""
                quote_open=0
                if [ "$i" -lt "$len" ] && [ "${input:i:1}" = "'" ]; then
                    quote_open=1
                    i=$((i + 1))
                fi
                while [ "$i" -lt "$len" ]; do
                    ch="${input:i:1}"
                    if [ "$ch" = "\\" ] && [ $((i + 1)) -lt "$len" ]; then
                        i=$((i + 1))
                        parsed_val+="${input:i:1}"
                        i=$((i + 1))
                    elif [ "$quote_open" -eq 1 ]; then
                        if [ "$ch" = "'" ]; then
                            i=$((i + 1))
                            quote_open=0
                            break
                        fi
                        parsed_val+="$ch"
                        i=$((i + 1))
                    else
                        case "$ch" in
                            [[:space:]]) break ;;
                            *) parsed_val+="$ch"; i=$((i + 1)) ;;
                        esac
                    fi
                done
                [ "$quote_open" -eq 0 ] || return 1
                pair_end=$i
                lower=$(printf '%s' "$parsed_key" | tr '[:upper:]' '[:lower:]')
                case "$lower" in
                    password)
                        CONN_PASSWORD="$parsed_val"
                        CONN_HAS_PASSWORD=1
                        ;;
                    *)
                        if [ "$lower" = "sslmode" ]; then
                            CONN_SSLMODE=$(printf '%s' "$parsed_val" | tr '[:upper:]' '[:lower:]')
                        fi
                        kept_pairs+=("${input:pair_start:$((pair_end - pair_start))}")
                        ;;
                esac
            done
            for kept_pair in ${kept_pairs[@]+"${kept_pairs[@]}"}; do
                if [ -n "$CONN_STR" ]; then
                    CONN_STR+=" "
                fi
                CONN_STR+="$kept_pair"
            done
            [ -n "$CONN_STR" ] || return 1
            return 0
            ;;
        *) return 1 ;;
    esac
}

# Run one pg_dump (custom or plain). With BACKUP_DATABASE_URL set, the
# password-stripped connection string targets that database (handed to
# pg_dump untouched as --dbname for libpq to parse, PGSSLMODE from
# DATABASE_SSL, password only via the PGPASSWORD environment of this one
# command), so the backup dumps the same database the API uses —
# including an external DATABASE_URL_PROD — instead of always the bundled
# db. Without it, the legacy POSTGRES_HOST/DB/USER + PGPASSWORD settings.
run_pg_dump() {
    local format="$1" file="$2"
    if [ -n "$BACKUP_DATABASE_URL" ]; then
        (
            export "PGSSLMODE=$PG_SSL_MODE"
            if [ "$CONN_HAS_PASSWORD" -eq 1 ]; then
                export "PGPASSWORD=$CONN_PASSWORD"
            fi
            exec pg_dump \
                --verbose \
                --clean \
                --no-owner \
                --no-privileges \
                --format="$format" \
                --dbname="$CONN_STR" \
                --file="$file"
        )
    else
        PGPASSWORD="$POSTGRES_PASSWORD" pg_dump \
            --host="$DB_HOST" \
            --port="$DB_PORT" \
            --username="$DB_USER" \
            --dbname="$DB_NAME" \
            --verbose \
            --clean \
            --no-owner \
            --no-privileges \
            --format="$format" \
            --file="$file"
    fi
}

# Restore-time modes: `backup.sh --verify <extracted-dir>` proves the
# manifest and that the app user can read the restored uploads;
# `backup.sh --prepare-restore <extracted-dir>` first verifies the
# manifest, then hands the uploads to the app user (see
# prepare_restore_uploads) before the same readability proof. Neither
# mode may clean up staged backup paths, so the ERR trap is dropped.
if [ "${1:-}" = "--verify" ] || [ "${1:-}" = "--prepare-restore" ]; then
    trap - ERR
    if [ "$#" -ne 2 ]; then
        echo "ERROR: usage: backup.sh [--verify <extracted-backup-dir> | --prepare-restore <extracted-backup-dir>]" >&2
        exit 1
    fi
    VERIFY_DIR="${2:-}"
    if [ -z "$VERIFY_DIR" ]; then
        echo "ERROR: manifest verification failed for <missing directory>" >&2
        exit 1
    fi
    if [ "$1" = "--prepare-restore" ]; then
        if ! prepare_restore_uploads "$VERIFY_DIR"; then
            echo "ERROR: restore preparation failed for $VERIFY_DIR" >&2
            exit 1
        fi
        echo "Restore preparation passed for $VERIFY_DIR"
        exit 0
    fi
    if ! verify_manifest_dir "$VERIFY_DIR"; then
        echo "ERROR: manifest verification failed for $VERIFY_DIR" >&2
        exit 1
    fi
    if ! verify_app_user_can_read "$VERIFY_DIR"; then
        echo "ERROR: app-user readability verification failed for $VERIFY_DIR (run backup.sh --prepare-restore $VERIFY_DIR to hand the restored uploads to the app user)" >&2
        exit 1
    fi
    echo "Manifest verification passed for $VERIFY_DIR"
    exit 0
fi
if [ -n "${1:-}" ]; then
    echo "ERROR: unknown argument: $1 (usage: backup.sh [--verify <extracted-backup-dir> | --prepare-restore <extracted-backup-dir>])" >&2
    exit 1
fi

# Status file (#143): from here on every run records its outcome, including a
# failure, so an operator (or scripts/ops/check-backup-freshness.ts) can tell
# when the last backup ran and whether it succeeded. The restore modes above
# exit before this and write no backup status.
STATUS_MANIFEST_SHA=""
STATUS_ARCHIVE_SHA=""
# A run killed by a signal must be recorded as a failure. Without these
# traps bash leaves the last command's status (usually 0) in $? when it dies,
# so the EXIT trap would publish a fresh, "successful" status for an
# interrupted backup and overwrite an earlier real failure. Clean up the
# partial artifacts first, then exit 128+signal so the EXIT trap records the
# interruption. Disarmed with the ERR trap once the backup is complete.
on_signal() {
    cleanup_on_error
    exit "$1"
}
trap 'on_signal 143' TERM
trap 'on_signal 130' INT
trap 'on_signal 129' HUP
# A run whose status cannot be published is not a successful run: exit 1,
# while a failed run keeps its own exit code.
on_exit() {
    local status_code="$1"
    if ! write_backup_status "$status_code" && [ "$status_code" -eq 0 ]; then
        status_code=1
    fi
    exit "$status_code"
}
trap 'on_exit $?' EXIT
invalidate_backup_status || true

# A missing uploads tree would silently reproduce the old DB-only backup,
# so fail closed before dumping anything.
if [ ! -d "$UPLOADS_DIR" ]; then
    echo "ERROR: uploads directory does not exist: $UPLOADS_DIR (mount the media volume and set UPLOADS_DIR)" >&2
    exit 1
fi

# Connection-string mode mirrors the API's database selection and TLS
# policy (docker-compose.prod.yml): DATABASE_SSL is required and must be
# disable|require|verify-full, mapped to PGSSLMODE for pg_dump. The
# connection string itself (which carries the password) is never logged;
# only the database name is taken from it for display/metadata.
if [ -n "$BACKUP_DATABASE_URL" ]; then
    PG_SSL_MODE=$(printf '%s' "${DATABASE_SSL:-}" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')
    case "$PG_SSL_MODE" in
        disable|require|verify-full) ;;
        "")
            echo "ERROR: BACKUP_DATABASE_URL is set but DATABASE_SSL is not (set DATABASE_SSL to disable|require|verify-full, the same TLS policy the API uses)" >&2
            exit 1
            ;;
        *)
            echo "ERROR: invalid DATABASE_SSL '$DATABASE_SSL' (expected disable, require or verify-full)" >&2
            exit 1
            ;;
    esac
    # Strip only the password from the string, leaving everything else
    # for libpq; nothing from it is printed. A parse failure reports
    # only that the form was unsupported (the string carries a secret).
    if ! prepare_backup_conn_string "$BACKUP_DATABASE_URL"; then
        echo "ERROR: cannot parse BACKUP_DATABASE_URL (expected a postgresql:// URL or key=value connection string)" >&2
        exit 1
    fi
    # Connection-string parameters override PGSSLMODE in libpq, so a
    # conflicting sslmode would silently win over DATABASE_SSL (e.g.
    # sslmode=disable connecting without TLS despite
    # DATABASE_SSL=verify-full). Refuse any mismatch, naming only the
    # two modes; with no sslmode in the string, PGSSLMODE (from
    # DATABASE_SSL) applies as set in run_pg_dump.
    if [ -n "$CONN_SSLMODE" ] && [ "$CONN_SSLMODE" != "$PG_SSL_MODE" ]; then
        echo "ERROR: sslmode '$CONN_SSLMODE' in BACKUP_DATABASE_URL conflicts with DATABASE_SSL '$PG_SSL_MODE' (remove sslmode from BACKUP_DATABASE_URL or set DATABASE_SSL to match)" >&2
        exit 1
    fi
    # Display name only, never the connection string itself: for a
    # postgresql:// URI take the first path segment after the authority
    # (scheme://[user[:password]@]host[:port]/<db>...). A URI with no
    # path is valid (libpq defaults dbname to the user) and any non-URI
    # form (keyword connstring) fall back to $DB_NAME. Deriving the name
    # with "${url##*/}" would echo user:password@host:port for the
    # no-path form — or the whole keyword string — into the log line
    # below and into backup_info.json.
    DB_NAME_DISPLAY="$DB_NAME"
    _db_noquery="${BACKUP_DATABASE_URL%%\?*}"
    case "$_db_noquery" in
        postgresql://*|postgres://*)
            _db_rest="${_db_noquery#*://}"
            case "$_db_rest" in
                */*)
                    _db_segment="${_db_rest#*/}"
                    _db_segment="${_db_segment%%/*}"
                    [ -n "$_db_segment" ] && DB_NAME_DISPLAY="$_db_segment"
                    ;;
            esac
            ;;
    esac
fi

# Create backup directory if it doesn't exist
mkdir -p "$BACKUP_DIR"

echo "Starting database backup..."
echo "Database: $DB_NAME_DISPLAY"
if [ -n "$BACKUP_DATABASE_URL" ]; then
    echo "Connection: BACKUP_DATABASE_URL connection string (sslmode $PG_SSL_MODE)"
else
    echo "Host: $DB_HOST"
fi
echo "Uploads directory: $UPLOADS_DIR"
echo "Backup file: $BACKUP_FILE"

# Create database backup using pg_dump (custom format)
echo "Creating custom format backup..."
if ! run_pg_dump custom "${BACKUP_PATH}.custom"; then
    echo "ERROR: Custom format backup failed" >&2
    cleanup_on_error
    exit 1
fi

# Also create a plain SQL backup for easier inspection
echo "Creating plain SQL backup..."
if ! run_pg_dump plain "$BACKUP_PATH"; then
    echo "ERROR: Plain SQL backup failed" >&2
    cleanup_on_error
    exit 1
fi

# Compress the plain SQL backup
echo "Compressing plain SQL backup..."
if ! gzip "$BACKUP_PATH"; then
    echo "ERROR: Compression failed" >&2
    cleanup_on_error
    exit 1
fi

# Test/drill injection point (unset in production): when
# BACKUP_AFTER_DUMP_HOOK names an executable, it runs after both dumps are
# taken and before any uploads are copied, so drills can remove media in
# exactly the snapshot-to-copy window the coherence check guards.
if [ -n "${BACKUP_AFTER_DUMP_HOOK:-}" ]; then
    echo "Running after-dump hook..."
    "$BACKUP_AFTER_DUMP_HOOK"
fi

# Stage the combined archive: dump copy, uploads tree, manifest, metadata.
echo "Staging backup archive with uploads..."
mkdir -p "$WORK_PATH/uploads"
cp "${BACKUP_PATH}.custom" "$WORK_PATH/database.dump"

UPLOAD_COUNT=0
find "$UPLOADS_DIR" -type f > "$LIST_FILE"
while IFS= read -r f; do
    if is_excluded_file "$f"; then
        echo "Excluding secret/env file from backup: $f"
        continue
    fi
    rel="${f#"$UPLOADS_DIR"/}"
    mkdir -p "$WORK_PATH/uploads/$(dirname "$rel")"
    cp -p "$f" "$WORK_PATH/uploads/$rel"
    UPLOAD_COUNT=$((UPLOAD_COUNT + 1))
done < "$LIST_FILE"
rm -f "$LIST_FILE"

# The archived dump may reference media that is no longer (or not yet) in
# the uploads tree; fail instead of committing an archive that verifies
# against itself but cannot serve the restored database.
check_dump_uploads_coherence "$KEYS_FILE" "$WORK_PATH/database.dump"
rm -f "$KEYS_FILE"

# Manifest: one sha256/size/path line per archived payload file (the
# database dump first, then uploads in path order).
{
    # Assign first: a failed substitution inside printf arguments is ignored.
    hash=$(sha256_of "$WORK_PATH/database.dump")
    size=$(size_of "$WORK_PATH/database.dump")
    printf '%s\t%s\t%s\n' "$hash" "$size" "database.dump"
    find "$WORK_PATH/uploads" -type f | LC_ALL=C sort > "$LIST_FILE"
    while IFS= read -r f; do
        rel="${f#"$WORK_PATH"/}"
        hash=$(sha256_of "$f")
        size=$(size_of "$f")
        printf '%s\t%s\t%s\n' "$hash" "$size" "$rel"
    done < "$LIST_FILE"
} > "$WORK_PATH/manifest.tsv"
rm -f "$LIST_FILE"

# Metadata (not manifest-covered: it describes the manifest itself).
# Hashed before the here-document, where a failed substitution is ignored.
STATUS_MANIFEST_SHA=$(sha256_of "$WORK_PATH/manifest.tsv")
cat > "$WORK_PATH/backup_info.json" << EOF
{
  "backup_date": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "backup_type": "postgresql",
  "database": "$(json_escape "$DB_NAME_DISPLAY")",
  "dump_file": "database.dump",
  "manifest_file": "manifest.tsv",
  "manifest_sha256": "$STATUS_MANIFEST_SHA",
  "uploads_files": $UPLOAD_COUNT,
  "hostname": "$(json_escape "$(hostname)")"
}
EOF

# The staged archive must verify against its own manifest before it is
# committed under a final name.
verify_manifest_dir "$WORK_PATH"

mv "$WORK_PATH" "$FINAL_DIR"
WORK_PATH=""
echo "Compressing backup archive..."
tar -czf "$PARTIAL_ARCHIVE" -C "$BACKUP_DIR" "$BACKUP_NAME"
chmod 600 "$PARTIAL_ARCHIVE"
mv "$PARTIAL_ARCHIVE" "${FINAL_DIR}.tar.gz"
STATUS_ARCHIVE_SHA=$(sha256_of "${FINAL_DIR}.tar.gz")
PARTIAL_ARCHIVE=""
rm -rf "$FINAL_DIR"
FINAL_DIR=""

# Get backup file sizes
CUSTOM_SIZE=$(du -h "${BACKUP_PATH}.custom" | cut -f1)
SQL_SIZE=$(du -h "${BACKUP_PATH}.gz" | cut -f1)
ARCHIVE_SIZE=$(du -h "${BACKUP_PATH%.sql}.tar.gz" | cut -f1)

# Clear error/signal traps since we've successfully completed all critical
# operations (a late signal must not clean up the published backup).
trap - ERR
trap - TERM INT HUP

echo "Backup completed successfully!"
echo "Custom format: ${BACKUP_FILE}.custom (${CUSTOM_SIZE})"
echo "SQL format (compressed): ${BACKUP_FILE}.gz (${SQL_SIZE})"
echo "Archive (dump + uploads + manifest): ${BACKUP_NAME}.tar.gz (${ARCHIVE_SIZE}, ${UPLOAD_COUNT} uploads files)"

# Clean up old backups based on retention policy (top level only: payload
# files inside a completed archive are never touched by name).
# terrastories_backup_* matches files only: a finished backup is never
# kept as a directory, while an extracted terrastories_backup_<date>/
# tree may be the live restored media (HONO_STORAGE_ROOT pointing at its
# uploads/) — tar restores its top directory's backup-date mtime and later
# uploads only touch directories below it, so it ages from the backup date
# while being served and must never be deleted here. Directory removal is
# allowed only for stale .partial-terrastories_backup_* staging leftovers.
# A stale directory under a finished terrastories_backup_* name (e.g. a
# crash between the staging rename and the tar) is kept: safer to keep an
# orphaned copy than to delete a served tree.
echo "Cleaning up backups older than $RETENTION_DAYS days..."
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type f -mtime +"$RETENTION_DAYS" \( -name "terrastories_backup_*" -o -name ".partial-terrastories_backup_*" -o -name ".terrastories_backup_*.list" -o -name ".terrastories_backup_*.keys" \) > "$LIST_FILE"
while IFS= read -r old; do
    [ -n "$old" ] && rm -f "$old"
done < "$LIST_FILE"
rm -f "$LIST_FILE"
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name ".partial-terrastories_backup_*" -mtime +"$RETENTION_DAYS" > "$LIST_FILE"
while IFS= read -r old; do
    [ -n "$old" ] && rm -rf "$old"
done < "$LIST_FILE"
rm -f "$LIST_FILE"

# List remaining backups
echo "Remaining backups:"
ls -lah "$BACKUP_DIR"/terrastories_backup_* 2>/dev/null || echo "No backups found"

echo "Backup process completed at $(date)"
