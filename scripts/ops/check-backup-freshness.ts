/**
 * Backup freshness checker (#143 S19).
 *
 * Reads the status file scripts/backup.sh and scripts/field-kit-backup.sh
 * write next to their backups (atomic temp + rename, on success and on
 * failure) and exits 0 only when the last backup finished successfully and
 * within the maximum age. A missing, unreadable, corrupt or failed status is
 * a failure too, with one line saying which.
 *
 * The status file carries finished_at, exit_code, backend and the
 * manifest/archive sha256 only. This tool never prints its contents (there is
 * nothing sensitive in it, but an operator only needs the verdict), and it
 * never reads a backup archive, a database or a URL.
 *
 * Usage:
 *   npx tsx scripts/ops/check-backup-freshness.ts \
 *     [--status-file <path>] [--max-age <duration>]
 *
 * --status-file defaults to $BACKUP_STATUS_FILE, else
 * $BACKUP_DIR/backup-status.json (BACKUP_DIR defaults to /backups).
 * --max-age defaults to 26h; durations accept s, m, h or d (bare number = h).
 * Exit codes: 0 fresh, 1 stale/failed/missing/unreadable, 2 bad usage.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MAX_AGE = '26h';

/** The status file backup.sh / field-kit-backup.sh write. */
export interface BackupStatus {
  schema_version?: number;
  backend?: string;
  finished_at?: string;
  exit_code?: number;
  manifest_sha256?: string | null;
  archive_sha256?: string | null;
}

export type FreshnessResult = { ok: true } | { ok: false; reason: string };

const UNIT_MS: Record<string, number> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** A duration ('26h', '90m', '2d', '30s'; a bare number means hours) in ms. */
export function parseMaxAgeMs(value: string): number {
  const match = /^(\d+)([smhd]?)$/.exec(value.trim().toLowerCase());
  if (!match) {
    throw new Error(
      `invalid max age '${value}' (use a duration like 90m, 26h or 2d)`
    );
  }
  const amount = Number(match[1]);
  if (amount <= 0) throw new Error('max age must be greater than zero');
  return amount * UNIT_MS[match[2] || 'h'];
}

const formatAge = (ms: number) =>
  ms < 3_600_000
    ? `${Math.round(ms / 60_000)}m`
    : `${(ms / 3_600_000).toFixed(1)}h`;

/**
 * Tolerated clock skew for a finished_at slightly ahead of this checker's
 * clock (the backup runs in another container or on another host). Beyond
 * this the timestamp is treated as invalid: a wildly future finished_at
 * would otherwise look fresh forever while no new backup runs.
 */
export const MAX_CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Judge one status file body. `statusText` undefined means the file is
 * missing. The reason is one line and names no content.
 */
export function checkBackupFreshness(
  statusText: string | undefined,
  options: { now: number; maxAgeMs: number }
): FreshnessResult {
  if (statusText === undefined)
    return { ok: false, reason: 'status file missing' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(statusText);
  } catch {
    return { ok: false, reason: 'status file is not valid JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, reason: 'status file is not a JSON object' };
  }
  const status = parsed as BackupStatus;
  if (status.exit_code !== 0) {
    const code =
      typeof status.exit_code === 'number'
        ? String(status.exit_code)
        : 'unknown';
    return {
      ok: false,
      reason: `last backup failed with exit code ${code}`,
    };
  }
  const finishedAt =
    typeof status.finished_at === 'string'
      ? Date.parse(status.finished_at)
      : Number.NaN;
  if (!Number.isFinite(finishedAt)) {
    return {
      ok: false,
      reason: 'status file has no valid finished_at timestamp',
    };
  }
  const ageMs = options.now - finishedAt;
  if (ageMs < -MAX_CLOCK_SKEW_MS) {
    return {
      ok: false,
      reason: `status file has a finished_at in the future: ${new Date(finishedAt).toISOString()} (check the clock)`,
    };
  }
  if (ageMs > options.maxAgeMs) {
    return {
      ok: false,
      reason: `last successful backup is stale: finished at ${new Date(finishedAt).toISOString()}, ${formatAge(ageMs)} old, max age ${formatAge(options.maxAgeMs)}`,
    };
  }
  return { ok: true };
}

/** Read one status file and judge it; an I/O error is a failure, not a throw. */
export function evaluateStatusFile(
  statusFile: string,
  options: { now: number; maxAgeMs: number }
): FreshnessResult {
  let statusText: string;
  try {
    statusText = readFileSync(statusFile, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return {
      ok: false,
      reason:
        code === 'ENOENT'
          ? `status file not found: ${statusFile}`
          : `status file unreadable: ${statusFile}`,
    };
  }
  const result = checkBackupFreshness(statusText, options);
  return result.ok
    ? result
    : { ok: false, reason: `${result.reason} (${statusFile})` };
}

const USAGE =
  'usage: check-backup-freshness.ts [--status-file <path>] [--max-age <duration>]';

/**
 * The command-line entry: prints one line (never the file's contents) and
 * returns the exit code. Exported so tests run it without a subprocess.
 */
export function runCli(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now()
): number {
  let statusFile =
    env.BACKUP_STATUS_FILE ||
    path.join(env.BACKUP_DIR ?? '/backups', 'backup-status.json');
  let maxAge = DEFAULT_MAX_AGE;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--status-file' || arg === '--max-age') {
      const value = argv[++i];
      if (value === undefined) {
        console.error(`check-backup-freshness: ${arg} needs a value`);
        console.error(USAGE);
        return 2;
      }
      if (arg === '--status-file') statusFile = value;
      else maxAge = value;
    } else if (arg.startsWith('--status-file=')) {
      statusFile = arg.slice('--status-file='.length);
    } else if (arg.startsWith('--max-age=')) {
      maxAge = arg.slice('--max-age='.length);
    } else if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      return 0;
    } else {
      console.error(`check-backup-freshness: unknown argument '${arg}'`);
      console.error(USAGE);
      return 2;
    }
  }
  let maxAgeMs: number;
  try {
    maxAgeMs = parseMaxAgeMs(maxAge);
  } catch (error) {
    console.error(`check-backup-freshness: ${(error as Error).message}`);
    return 2;
  }
  const result = evaluateStatusFile(statusFile, { now, maxAgeMs });
  if (result.ok) {
    console.log(`backup freshness: ok (${statusFile})`);
    return 0;
  }
  console.error(`check-backup-freshness: ${result.reason}`);
  return 1;
}

const entrypoint = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : undefined;
if (entrypoint !== undefined && import.meta.url === entrypoint) {
  process.exitCode = runCli(process.argv.slice(2));
}
