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
# (manifest verification, then chown the restored uploads to the app user
# and set private modes), verify it with `--verify <dir>` (manifest entries,
# sizes and sha256, the manifest_sha256/uploads_files recorded in
# backup_info.json, no duplicate or unlisted files, and the app user can
# read the restored uploads), pg_restore database.dump, then point
# HONO_STORAGE_ROOT at <dir>/uploads (and run the post-restore credential
# purge before serving; OPERATIONS-GOVERNANCE 6.5). The app user is
# BACKUP_APP_USER if set, else the existing UPLOADS_DIR owner if there is
# one, else terrastories; BACKUP_APP_GROUP optionally pins the group.
# BACKUP_RESTORE_DRY_RUN=1 makes --prepare-restore print the chown/chmod
# commands it would run without changing anything (for unprivileged checks).
# =============================================================================

# Enable strict error handling
set -euo pipefail

# Archives hold community content and password verifiers: owner-only.
umask 077

# Configuration (overridable for the restore drills)
BACKUP_DIR="${BACKUP_DIR:-/backups}"
DB_HOST="${POSTGRES_HOST:-db}"
DB_PORT="${POSTGRES_PORT:-5432}"
DB_NAME="${POSTGRES_DB:-terrastories}"
DB_USER="${POSTGRES_USER:-terrastories}"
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
# accepted as a uid.
resolve_app_user() {
    if [ -n "${BACKUP_APP_USER:-}" ]; then
        printf '%s\n' "$BACKUP_APP_USER"
        return 0
    fi
    if [ -d "$UPLOADS_DIR" ]; then
        local owner owner_uid
        owner=$(stat -c %U "$UPLOADS_DIR" 2>/dev/null || true)
        if [ -n "$owner" ] && [ "$owner" != "?" ] && [ "$owner" != "root" ]; then
            printf '%s\n' "$owner"
            return 0
        fi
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
# a user-only chown), else empty (user-only chown).
resolve_app_group() {
    if [ -n "${BACKUP_APP_GROUP:-}" ]; then
        printf '%s\n' "$BACKUP_APP_GROUP"
        return 0
    fi
    if [ -d "$UPLOADS_DIR" ]; then
        local group
        group=$(stat -c %G "$UPLOADS_DIR" 2>/dev/null || true)
        if [ -n "$group" ] && [ "$group" != "?" ] && [ "$group" != "root" ]; then
            printf '%s\n' "$group"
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

# Verify the app user can traverse every restored uploads directory and
# read every restored uploads file in an extracted backup directory.
# Returns non-zero naming the offending path and changes nothing.
verify_app_user_can_read() {
    local dir="${1%/}"
    local uploads="$dir/uploads"
    if [ ! -d "$uploads" ]; then
        echo "ERROR: no uploads directory in $dir" >&2
        return 1
    fi
    local app_user app_uid app_gids
    app_user=$(resolve_app_user)
    if [ -z "$app_user" ]; then
        echo "ERROR: cannot resolve app user for $dir (set BACKUP_APP_USER)" >&2
        return 1
    fi
    case "$app_user" in
        *[!0-9]*)
            if ! app_uid=$(id -u "$app_user" 2>/dev/null); then
                echo "ERROR: cannot resolve app user '$app_user' (set BACKUP_APP_USER to the user that runs the app)" >&2
                return 1
            fi
            app_gids=$(id -G "$app_user" 2>/dev/null || id -g "$app_user" 2>/dev/null || printf '%s' "$app_uid")
            ;;
        *)
            app_uid="$app_user"
            app_gids="$app_uid"
            ;;
    esac
    local path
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
# 0600 — the app user is the owner, so owner bits are all it needs), then
# prove the app user can read it. Archive trees are created by the backup
# job (root, umask 077), so without this step the app user cannot traverse
# or read restored media even though the manifest verifies.
# BACKUP_RESTORE_DRY_RUN=1 prints the commands instead of running them and
# skips the readability proof (the tree is unchanged by design).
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
        echo "Dry run only: no ownership or mode changes made; app-user readability check skipped"
        return 0
    fi
    mkdir -p "$uploads"
    printf '+ chown -R %s %s\n' "$owner_spec" "$uploads"
    chown -R "$owner_spec" "$uploads"
    printf '+ find %s -type d -exec chmod 0700 {} +\n' "$uploads"
    find "$uploads" -type d -exec chmod 0700 {} +
    printf '+ find %s -type f -exec chmod 0600 {} +\n' "$uploads"
    find "$uploads" -type f -exec chmod 0600 {} +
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

# A missing uploads tree would silently reproduce the old DB-only backup,
# so fail closed before dumping anything.
if [ ! -d "$UPLOADS_DIR" ]; then
    echo "ERROR: uploads directory does not exist: $UPLOADS_DIR (mount the media volume and set UPLOADS_DIR)" >&2
    exit 1
fi

# Create backup directory if it doesn't exist
mkdir -p "$BACKUP_DIR"

echo "Starting database backup..."
echo "Database: $DB_NAME"
echo "Host: $DB_HOST"
echo "Uploads directory: $UPLOADS_DIR"
echo "Backup file: $BACKUP_FILE"

# Create database backup using pg_dump (custom format)
echo "Creating custom format backup..."
if ! PGPASSWORD="$POSTGRES_PASSWORD" pg_dump \
    --host="$DB_HOST" \
    --port="$DB_PORT" \
    --username="$DB_USER" \
    --dbname="$DB_NAME" \
    --verbose \
    --clean \
    --no-owner \
    --no-privileges \
    --format=custom \
    --file="${BACKUP_PATH}.custom"; then
    echo "ERROR: Custom format backup failed" >&2
    cleanup_on_error
    exit 1
fi

# Also create a plain SQL backup for easier inspection
echo "Creating plain SQL backup..."
if ! PGPASSWORD="$POSTGRES_PASSWORD" pg_dump \
    --host="$DB_HOST" \
    --port="$DB_PORT" \
    --username="$DB_USER" \
    --dbname="$DB_NAME" \
    --clean \
    --no-owner \
    --no-privileges \
    --format=plain \
    --file="$BACKUP_PATH"; then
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
    printf '%s\t%s\t%s\n' "$(sha256_of "$WORK_PATH/database.dump")" "$(size_of "$WORK_PATH/database.dump")" "database.dump"
    find "$WORK_PATH/uploads" -type f | LC_ALL=C sort > "$LIST_FILE"
    while IFS= read -r f; do
        rel="${f#"$WORK_PATH"/}"
        printf '%s\t%s\t%s\n' "$(sha256_of "$f")" "$(size_of "$f")" "$rel"
    done < "$LIST_FILE"
} > "$WORK_PATH/manifest.tsv"
rm -f "$LIST_FILE"

# Metadata (not manifest-covered: it describes the manifest itself).
cat > "$WORK_PATH/backup_info.json" << EOF
{
  "backup_date": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "backup_type": "postgresql",
  "database": "$(json_escape "$DB_NAME")",
  "dump_file": "database.dump",
  "manifest_file": "manifest.tsv",
  "manifest_sha256": "$(sha256_of "$WORK_PATH/manifest.tsv")",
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
PARTIAL_ARCHIVE=""
rm -rf "$FINAL_DIR"
FINAL_DIR=""

# Get backup file sizes
CUSTOM_SIZE=$(du -h "${BACKUP_PATH}.custom" | cut -f1)
SQL_SIZE=$(du -h "${BACKUP_PATH}.gz" | cut -f1)
ARCHIVE_SIZE=$(du -h "${BACKUP_PATH%.sql}.tar.gz" | cut -f1)

# Clear error trap since we've successfully completed all critical operations
trap - ERR

echo "Backup completed successfully!"
echo "Custom format: ${BACKUP_FILE}.custom (${CUSTOM_SIZE})"
echo "SQL format (compressed): ${BACKUP_FILE}.gz (${SQL_SIZE})"
echo "Archive (dump + uploads + manifest): ${BACKUP_NAME}.tar.gz (${ARCHIVE_SIZE}, ${UPLOAD_COUNT} uploads files)"

# Clean up old backups based on retention policy (top level only: payload
# files inside a completed archive are never touched by name).
echo "Cleaning up backups older than $RETENTION_DAYS days..."
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 \( -name "terrastories_backup_*" -o -name ".partial-terrastories_backup_*" -o -name ".terrastories_backup_*.list" -o -name ".terrastories_backup_*.keys" \) -mtime +"$RETENTION_DAYS" > "$LIST_FILE"
while IFS= read -r old; do
    [ -n "$old" ] && rm -rf "$old"
done < "$LIST_FILE"
rm -f "$LIST_FILE"

# List remaining backups
echo "Remaining backups:"
ls -lah "$BACKUP_DIR"/terrastories_backup_* 2>/dev/null || echo "No backups found"

echo "Backup process completed at $(date)"
