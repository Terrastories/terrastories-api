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
# staged uploads are checked against the plain dump's active
# files.storage_key values; a referenced key missing from the archive fails
# the backup (media deleted between snapshot and copy, a wrong/empty uploads
# mount, or a referenced file the secret filter excluded).
#
# Restore: extract the archive, verify it with `--verify <dir>` (manifest
# entries, sizes and sha256, the manifest_sha256/uploads_files recorded in
# backup_info.json, and no duplicate or unlisted files), pg_restore
# database.dump, then point HONO_STORAGE_ROOT at <dir>/uploads (and run the
# post-restore credential purge before serving; OPERATIONS-GOVERNANCE 6.5).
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

# Dump/uploads coherence: every active files.storage_key in the plain dump
# snapshot must have its bytes in the staged uploads tree. Keys are read
# from the dump (not the live database), so media deleted between the dump
# and the copy still fails the backup. Returns non-zero naming the key.
check_dump_uploads_coherence() {
    local keys_file="$1"
    gzip -dc "${BACKUP_PATH}.gz" | awk '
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
    ' > "$keys_file"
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

# Restore-time verification mode: `backup.sh --verify <extracted-dir>`.
if [ "${1:-}" = "--verify" ]; then
    if [ "$#" -ne 2 ]; then
        echo "ERROR: usage: backup.sh --verify <extracted-backup-dir>" >&2
        exit 1
    fi
    VERIFY_DIR="${2:-}"
    if [ -z "$VERIFY_DIR" ] || ! verify_manifest_dir "$VERIFY_DIR"; then
        echo "ERROR: manifest verification failed for ${VERIFY_DIR:-<missing directory>}" >&2
        trap - ERR
        exit 1
    fi
    echo "Manifest verification passed for $VERIFY_DIR"
    exit 0
fi
if [ -n "${1:-}" ]; then
    echo "ERROR: unknown argument: $1 (usage: backup.sh [--verify <extracted-backup-dir>])" >&2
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

# The dump snapshot may reference media that is no longer (or not yet) in
# the uploads tree; fail instead of committing an archive that verifies
# against itself but cannot serve the restored database.
check_dump_uploads_coherence "$KEYS_FILE"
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
