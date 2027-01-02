#!/bin/sh
# =============================================================================
# TERRASTORIES FIELD KIT BACKUP SCRIPT
# Lightweight backup for offline field deployment.
# POSIX sh: runs under BusyBox ash in the field-kit container (no bash, no GNU
# cp --parents). Any failed copy fails the whole backup (set -e, no find -exec
# predicates), so an archive is never reported complete when it is not.
# Every run also writes backup-status.json next to the backups (atomic
# temp + rename, on success and on failure): finished_at, exit code,
# backend and the manifest/archive sha256 only. It never carries row
# contents, a URL or a secret; scripts/ops/check-backup-freshness.ts reads it.
# The previous status is removed when a run starts; if the new one cannot be
# published, the run warns and exits non-zero.
# =============================================================================

set -eu
# Archives hold community content and password verifiers: owner-only.
umask 077

# Configuration for field deployment
# The erasure-records volume (ERASURE_RECORDS_ROOT) is deliberately never mounted
# here or backed up (src/services/ERASURE-OPERATIONS.md).
# Paths default to the field-kit container mounts; the restore drills
# (tests/drills) override them to run the real procedure against a temp tree.
BACKUP_DIR="${BACKUP_DIR:-/backups}"
# Run status written next to the backups on every run (see write_backup_status).
BACKUP_STATUS_FILE="${BACKUP_STATUS_FILE:-$BACKUP_DIR/backup-status.json}"
# Absolute from here on: the compression step runs after cd "$BACKUP_DIR".
case "$BACKUP_DIR" in /*) ;; *) BACKUP_DIR="$PWD/$BACKUP_DIR" ;; esac
case "$BACKUP_STATUS_FILE" in /*) ;; *) BACKUP_STATUS_FILE="$PWD/$BACKUP_STATUS_FILE" ;; esac
DATA_DIR="${DATA_DIR:-/data}"
UPLOADS_DIR="${UPLOADS_DIR:-/uploads}"
TILES_DIR="${TILES_DIR:-/tiles}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-3}"
COMPRESSION="${BACKUP_COMPRESSION:-true}"
# Online-backup helper (node + better-sqlite3 in the app image); the sqlite3
# CLI is used when the helper is not configured.
SQLITE_BACKUP_HELPER="${SQLITE_BACKUP_HELPER:-}"

BACKUP_DATE=$(date +"%Y%m%d_%H%M%S")
BACKUP_NAME="fieldkit_backup_${BACKUP_DATE}"
BACKUP_PATH="$BACKUP_DIR/$BACKUP_NAME"
# Work in a hidden .partial- directory and rename on success, so a failed or
# killed run never leaves something that looks like a valid backup.
WORK_PATH="$BACKUP_DIR/.partial-$BACKUP_NAME"
LIST_FILE="$BACKUP_DIR/.${BACKUP_NAME}.list"
KEYS_FILE="$BACKUP_DIR/.${BACKUP_NAME}.keys"
PARTIAL_ARCHIVE="$BACKUP_DIR/.partial-${BACKUP_NAME}.tar.gz"

# Status hashes, filled in as the run produces the manifest and archive.
STATUS_MANIFEST_SHA=""
STATUS_ARCHIVE_SHA=""
# The unpacked backup while it is only the input of compression.
UNPACKED_PATH=""

# No pipe: sh has no pipefail, so a failed read must be caught here.
sha256_of() {
    sha256_line=$(sha256sum "$1") || return 1
    printf '%s\n' "${sha256_line%% *}"
}

# A JSON string for a value that may be absent (null).
json_optional_string() {
    if [ -n "$1" ]; then
        printf '"%s"' "$1"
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
    status_exit="$1"
    status_tmp="$BACKUP_STATUS_FILE.tmp.$$"
    # A directory at the status path would make mv "succeed" by moving the
    # file inside it. One printf, so any failed write fails the publication.
    if [ ! -d "$BACKUP_STATUS_FILE" ] &&
        mkdir -p "$(dirname "$BACKUP_STATUS_FILE")" 2>/dev/null &&
        printf '{\n  "schema_version": 1,\n  "backend": "field-kit",\n  "finished_at": "%s",\n  "exit_code": %s,\n  "manifest_sha256": %s,\n  "archive_sha256": %s\n}\n' \
            "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
            "$status_exit" \
            "$(json_optional_string "$STATUS_MANIFEST_SHA")" \
            "$(json_optional_string "$STATUS_ARCHIVE_SHA")" > "$status_tmp" &&
        mv -f "$status_tmp" "$BACKUP_STATUS_FILE"; then
        return 0
    fi
    echo "WARNING: could not publish backup status to $BACKUP_STATUS_FILE" >&2
    rm -f "$status_tmp" 2>/dev/null || true
    invalidate_backup_status || true
    return 1
}

# Cleanup and status on every exit, success or failure (set -e included).
on_exit() {
    status_code=$?
    rm -f "$LIST_FILE" "$KEYS_FILE" "$PARTIAL_ARCHIVE" 2>/dev/null || true
    if [ -d "$WORK_PATH" ]; then rm -rf "$WORK_PATH" || true; fi
    if [ -n "$UNPACKED_PATH" ]; then rm -rf "$UNPACKED_PATH" || true; fi
    # A run whose status cannot be published is not a successful run: exit 1,
    # while a failed run keeps its own exit code.
    if ! write_backup_status "$status_code" && [ "$status_code" -eq 0 ]; then
        status_code=1
    fi
    exit "$status_code"
}
# A run killed by a signal must be recorded as a failure: without these
# traps sh skips or misreports the EXIT status for an interrupted run.
trap 'exit 143' TERM
trap 'exit 130' INT
trap 'exit 129' HUP
trap on_exit EXIT
invalidate_backup_status || true

# Created after the EXIT trap is installed, so even this failure is recorded
# (when BACKUP_STATUS_FILE points somewhere writable).
mkdir -p "$BACKUP_DIR"

echo "Starting field kit backup..."
echo "Data directory: $DATA_DIR"
echo "Uploads directory: $UPLOADS_DIR"
echo "Backup name: $BACKUP_NAME"

mkdir -p "$WORK_PATH"

# Consistent copy of a live SQLite database through the online backup API;
# a raw file copy could capture a torn write, so there is no cp fallback.
sqlite_copy() {
    if [ -n "$SQLITE_BACKUP_HELPER" ] && command -v node >/dev/null 2>&1; then
        node "$SQLITE_BACKUP_HELPER" "$1" "$2"
    elif command -v sqlite3 >/dev/null 2>&1; then
        sqlite3 "$1" ".backup '$2'"
    else
        echo "ERROR: no online SQLite backup tool (node helper or sqlite3)" >&2
        return 1
    fi
}

# Active storage keys a backed-up database references (empty without a files table).
storage_keys() {
    if [ -n "$SQLITE_BACKUP_HELPER" ] && command -v node >/dev/null 2>&1; then
        node "$SQLITE_BACKUP_HELPER" --storage-keys "$1"
    elif command -v sqlite3 >/dev/null 2>&1; then
        # Query errors fail the backup (no hiding); only a missing files table is empty.
        has_files=$(sqlite3 "$1" "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'") || return 1
        if [ -n "$has_files" ]; then
            sqlite3 "$1" "SELECT storage_key FROM files WHERE storage_key IS NOT NULL AND is_active = 1" || return 1
        fi
    else
        echo "ERROR: no SQLite tool to verify storage keys" >&2
        return 1
    fi
}

# Backup the data directory: databases through the online backup API, every
# other file (except journal/WAL sidecars, which the backup API folds in) as-is.
if [ -d "$DATA_DIR" ]; then
    echo "Backing up sqlite databases..."
    mkdir -p "$WORK_PATH/data"
    find "$DATA_DIR" -type f > "$LIST_FILE"
    while IFS= read -r f; do
        rel="${f#"$DATA_DIR"/}"
        mkdir -p "$WORK_PATH/data/$(dirname "$rel")"
        case "$f" in
            *-wal|*-shm|*-journal) ;;
            *.db|*.sqlite|*.sqlite3) sqlite_copy "$f" "$WORK_PATH/data/$rel" ;;
            *) cp -p "$f" "$WORK_PATH/data/$rel" ;;
        esac
    done < "$LIST_FILE"
fi

# Backup every uploaded file, whatever its age, keeping the absolute path
# under the archive root (restore layout: <archive>/<UPLOADS_DIR>/...).
if [ -d "$UPLOADS_DIR" ]; then
    echo "Backing up uploaded files..."
    find "$UPLOADS_DIR" -type f > "$LIST_FILE"
    while IFS= read -r f; do
        mkdir -p "$WORK_PATH$(dirname "$f")"
        cp -p "$f" "$WORK_PATH$f"
    done < "$LIST_FILE"
    cp "$LIST_FILE" "$WORK_PATH/uploads_manifest.txt"
    STATUS_MANIFEST_SHA=$(sha256_of "$WORK_PATH/uploads_manifest.txt")
    # Every manifest entry must exist in the backup.
    while IFS= read -r f; do
        [ -f "$WORK_PATH$f" ] || { echo "ERROR: missing in backup: $f" >&2; exit 1; }
    done < "$WORK_PATH/uploads_manifest.txt"
fi

# Rows never precede their bytes (storage.put before the files row: media-writes.service.ts
# uploadMedia/registerStagedUpload, direct-upload.service.ts adapter.complete, imports.service.ts
# staged put), so no row state is excluded below.
# Coherence check: the uploads were copied after the database snapshot, so a file
# deleted in between would leave a database row without bytes. Every storage
# key a backed-up database references must exist in the archive.
# Runs whenever a database was backed up, even if the uploads directory is
# absent: then every referenced key is missing and the backup fails.
if [ -d "$WORK_PATH/data" ]; then
    find "$WORK_PATH/data" -type f \( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' \) > "$LIST_FILE"
    while IFS= read -r db; do
        storage_keys "$db" > "$KEYS_FILE"
        while IFS= read -r key; do
            [ -f "$WORK_PATH$UPLOADS_DIR/$key" ] || {
                echo "ERROR: database references $key but it is not in the backup" >&2
                exit 1
            }
        done < "$KEYS_FILE"
    done < "$LIST_FILE"
fi

# Maps are left out of the backup (#495): each retained backup would hold a full
# copy of them. Operators keep the originals; tiles_manifest.txt records what to
# copy in again, one "<size in bytes><TAB><path under tiles/>" line per file. A
# link to a file has that file's size; any other link has "link" for a size.
# Anything that would leave the list incomplete fails the backup.
TILES_LIST="$WORK_PATH/tiles_manifest.txt"
: > "$TILES_LIST"
if [ -d "$TILES_DIR" ]; then
    echo "Listing offline maps (the files are not backed up)..."
    (cd "$TILES_DIR" && find . \( -type f -o -type l \)) > "$LIST_FILE" || {
        echo "ERROR: could not list every file in $TILES_DIR" >&2
        exit 1
    }
    # A name with a line break would be listed as two other names.
    if grep -qv '^\./' "$LIST_FILE"; then
        echo "ERROR: a file name in $TILES_DIR has a line break; rename the file" >&2
        exit 1
    fi
    while IFS= read -r f; do
        rel="${f#./}"
        if [ -L "$TILES_DIR/$rel" ] && [ ! -f "$TILES_DIR/$rel" ]; then
            size="link"
        else
            size=$(stat -L -c %s "$TILES_DIR/$rel") || {
                echo "ERROR: could not read the size of $rel in $TILES_DIR" >&2
                exit 1
            }
        fi
        printf '%s\t%s\n' "$size" "$rel"
    done < "$LIST_FILE" > "$TILES_LIST"
fi

# Create backup metadata
cat > "$WORK_PATH/backup_info.json" << EOF
{
  "backup_date": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "backup_type": "field-kit",
  "hostname": "$(hostname)",
  "disk_usage": {
    "data_size": "$(du -sh "$DATA_DIR" 2>/dev/null | cut -f1 || echo 'N/A')",
    "uploads_size": "$(du -sh "$UPLOADS_DIR" 2>/dev/null | cut -f1 || echo 'N/A')",
    "backup_size": "$(du -sh "$WORK_PATH" | cut -f1)"
  }
}
EOF

# Commit: the backup directory only exists under its final name when complete.
mv "$WORK_PATH" "$BACKUP_PATH"

# Compress backup if enabled
if [ "$COMPRESSION" = "true" ]; then
    echo "Compressing backup..."
    UNPACKED_PATH="$BACKUP_PATH"
    cd "$BACKUP_DIR"
    # Hidden .partial name until complete: a full disk or kill never leaves a
    # truncated archive under its final name.
    tar -czf "$PARTIAL_ARCHIVE" "$BACKUP_NAME"
    chmod 600 "$PARTIAL_ARCHIVE"
    mv "$PARTIAL_ARCHIVE" "${BACKUP_NAME}.tar.gz"
    STATUS_ARCHIVE_SHA=$(sha256_of "$BACKUP_DIR/${BACKUP_NAME}.tar.gz")
    rm -rf "$BACKUP_NAME"
    FINAL_SIZE=$(du -h "${BACKUP_NAME}.tar.gz" | cut -f1)
    echo "Compressed backup created: ${BACKUP_NAME}.tar.gz ($FINAL_SIZE)"
else
    chmod 700 "$BACKUP_PATH"
    FINAL_SIZE=$(du -h "$BACKUP_PATH" | cut -f1)
    echo "Uncompressed backup created: $BACKUP_NAME ($FINAL_SIZE)"
fi

# Clean up old backups
# Only top-level entries of BACKUP_DIR: payload files inside a completed
# (uncompressed) backup may legitimately carry any name.
echo "Cleaning up backups older than $RETENTION_DAYS days..."
# (no find -delete: not every BusyBox build has it)
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 \( -name "fieldkit_backup_*" -o -name ".partial-fieldkit_backup_*" -o -name ".fieldkit_backup_*.list" -o -name ".fieldkit_backup_*.keys" \) -type f -mtime +"$RETENTION_DAYS" > "$LIST_FILE"
while IFS= read -r old; do
    rm -f "$old"
done < "$LIST_FILE"
find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 \( -name "fieldkit_backup_*" -o -name ".partial-fieldkit_backup_*" \) -type d -mtime +"$RETENTION_DAYS" -exec rm -rf {} + 2>/dev/null || true

# Show remaining backups
echo "Remaining backups:"
ls -lah "$BACKUP_DIR"/fieldkit_backup_* 2>/dev/null || echo "No backups found"

echo "Field kit backup completed at $(date)"
