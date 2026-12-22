/**
 * check-backup-freshness.ts (#143 S19).
 *
 * The verdict on the status file the backup scripts write: fresh is 0,
 * stale/failed/missing/corrupt is non-zero with one reason line, and the
 * tool never prints the file's contents.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  checkBackupFreshness,
  evaluateStatusFile,
  MAX_CLOCK_SKEW_MS,
  parseMaxAgeMs,
  runCli,
} from '../../scripts/ops/check-backup-freshness.js';

const NOW = Date.parse('2026-12-17T12:00:00Z');
const HOUR = 3_600_000;
const MAX_AGE = 26 * HOUR;

const status = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    schema_version: 1,
    backend: 'postgresql',
    finished_at: new Date(NOW - HOUR).toISOString(),
    exit_code: 0,
    manifest_sha256: 'a'.repeat(64),
    archive_sha256: 'b'.repeat(64),
    ...overrides,
  });

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function statusFile(text?: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-freshness-'));
  roots.push(dir);
  const file = path.join(dir, 'backup-status.json');
  if (text !== undefined) writeFileSync(file, text);
  return file;
}

describe('check-backup-freshness (#143 S19)', () => {
  it('accepts a fresh successful backup', () => {
    expect(
      checkBackupFreshness(status(), { now: NOW, maxAgeMs: MAX_AGE })
    ).toEqual({ ok: true });
  });

  it('rejects a stale backup with one reason line', () => {
    const result = checkBackupFreshness(
      status({ finished_at: new Date(NOW - 27 * HOUR).toISOString() }),
      { now: NOW, maxAgeMs: MAX_AGE }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toContain('stale');
      expect(result.reason).toContain('26.0h');
      expect(result.reason).not.toContain('\n');
    }
  });

  it('accepts exactly the max age and rejects a minute more', () => {
    const at = (ageMs: number) =>
      checkBackupFreshness(
        status({ finished_at: new Date(NOW - ageMs).toISOString() }),
        { now: NOW, maxAgeMs: MAX_AGE }
      ).ok;
    expect(at(MAX_AGE)).toBe(true);
    expect(at(MAX_AGE + 60_000)).toBe(false);
  });

  it('rejects a finished_at in the future beyond clock skew', () => {
    const at = (offsetMs: number) =>
      checkBackupFreshness(
        status({ finished_at: new Date(NOW + offsetMs).toISOString() }),
        { now: NOW, maxAgeMs: MAX_AGE }
      );
    // A little skew between the backup host and the checker is tolerated ...
    expect(at(60_000)).toEqual({ ok: true });
    expect(at(MAX_CLOCK_SKEW_MS)).toEqual({ ok: true });
    // ... but a future timestamp must never look fresh forever.
    for (const offset of [MAX_CLOCK_SKEW_MS + 1, 10 * 60_000, 48 * HOUR]) {
      const result = at(offset);
      expect(result.ok, String(offset)).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain('future');
        expect(result.reason).not.toContain('\n');
      }
    }
  });

  it('rejects a recent failed backup', () => {
    expect(
      checkBackupFreshness(status({ exit_code: 1 }), {
        now: NOW,
        maxAgeMs: MAX_AGE,
      })
    ).toEqual({ ok: false, reason: 'last backup failed with exit code 1' });
  });

  it('rejects missing, corrupt, non-object and timestamp-less status', () => {
    const cases: Array<[string | undefined, string]> = [
      [undefined, 'missing'],
      ['not json', 'not valid JSON'],
      ['[]', 'not a JSON object'],
      ['{"exit_code":0}', 'finished_at'],
      ['{"exit_code":0,"finished_at":"yesterday"}', 'finished_at'],
    ];
    for (const [text, reason] of cases) {
      const result = checkBackupFreshness(text, {
        now: NOW,
        maxAgeMs: MAX_AGE,
      });
      expect(result.ok, String(text)).toBe(false);
      if (!result.ok) expect(result.reason).toContain(reason);
    }
  });

  it('reads a status file: fresh passes, missing or unreadable fails', () => {
    const file = statusFile(status());
    expect(evaluateStatusFile(file, { now: NOW, maxAgeMs: MAX_AGE })).toEqual({
      ok: true,
    });
    const missing = evaluateStatusFile(path.join(path.dirname(file), 'x'), {
      now: NOW,
      maxAgeMs: MAX_AGE,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reason).toContain('not found');
    // A directory cannot be read as a status file.
    const unreadable = evaluateStatusFile(path.dirname(file), {
      now: NOW,
      maxAgeMs: MAX_AGE,
    });
    expect(unreadable.ok).toBe(false);
    if (!unreadable.ok) expect(unreadable.reason).toContain('unreadable');
  });

  it('parses max ages and refuses nonsense', () => {
    expect(parseMaxAgeMs('26h')).toBe(26 * HOUR);
    expect(parseMaxAgeMs('90m')).toBe(90 * 60_000);
    expect(parseMaxAgeMs('2d')).toBe(2 * 24 * HOUR);
    expect(parseMaxAgeMs('30s')).toBe(30_000);
    expect(parseMaxAgeMs('26')).toBe(26 * HOUR);
    expect(() => parseMaxAgeMs('soon')).toThrow(/invalid max age/);
    expect(() => parseMaxAgeMs('0h')).toThrow(/greater than zero/);
  });

  it('CLI exits 0 fresh, 1 stale or missing, 2 bad usage', () => {
    const fresh = statusFile(status());
    expect(runCli(['--status-file', fresh], {}, NOW)).toBe(0);
    const stale = statusFile(
      status({ finished_at: new Date(NOW - 48 * HOUR).toISOString() })
    );
    expect(runCli([`--status-file=${stale}`], {}, NOW)).toBe(1);
    const future = statusFile(
      status({ finished_at: new Date(NOW + HOUR).toISOString() })
    );
    expect(runCli(['--status-file', future], {}, NOW)).toBe(1);
    expect(
      runCli(['--status-file', path.join(path.dirname(fresh), 'x')], {}, NOW)
    ).toBe(1);
    expect(runCli(['--status-file', fresh, '--max-age', 'soon'], {}, NOW)).toBe(
      2
    );
    expect(runCli(['--bogus'], {}, NOW)).toBe(2);
  });

  it('CLI treats an empty $BACKUP_DIR as /backups, like the scripts', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(runCli([], { BACKUP_DIR: '' }, NOW)).toBe(1);
      expect(error.mock.calls.join('\n')).toContain(
        '/backups/backup-status.json'
      );
    } finally {
      error.mockRestore();
    }
  });

  it('CLI defaults to $BACKUP_DIR/backup-status.json, then $BACKUP_STATUS_FILE', () => {
    const file = statusFile(status());
    expect(runCli([], { BACKUP_DIR: path.dirname(file) }, NOW)).toBe(0);
    expect(runCli([], { BACKUP_STATUS_FILE: file }, NOW)).toBe(0);
    // An empty variable means unset, exactly like ${VAR:-} in the scripts.
    expect(
      runCli(
        [],
        { BACKUP_STATUS_FILE: '', BACKUP_DIR: path.dirname(file) },
        NOW
      )
    ).toBe(0);
    const empty = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-freshness-'));
    roots.push(empty);
    mkdirSync(path.join(empty, 'sub'));
    expect(runCli([], { BACKUP_DIR: path.join(empty, 'sub') }, NOW)).toBe(1);
  });
});
