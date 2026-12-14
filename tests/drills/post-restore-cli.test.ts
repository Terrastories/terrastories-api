/**
 * scripts/ops/post-restore.ts command line (#136, #325): the SQLite form runs
 * the purge and the account replay; the PostgreSQL form runs the same replay,
 * and takes the restored URL only from DATABASE_URL and the frozen one only
 * from POST_RESTORE_FROZEN_DATABASE_URL, never from argv. These run with no
 * PostgreSQL server: every case here is refused, or needs no connection.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import { timestampTextToEpochMs } from '../../scripts/ops/post-restore.js';

const CLI = path.join(process.cwd(), 'scripts/ops/post-restore.ts');
const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync('npx', ['tsx', CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });

/**
 * Environment of a replay that nothing listens on: were the command to open a
 * connection before it refused, it would fail with a driver error instead of
 * the refusal these tests look for, and could change nothing.
 */
const REPLAY_ENV = {
  DATABASE_URL: 'postgresql://u:db-secret@127.0.0.1:1/db',
  POST_RESTORE_FROZEN_DATABASE_URL:
    'postgresql://u:db-secret@127.0.0.1:1/frozen',
};

function makeDb(file: string, active: number) {
  const db = new Sqlite(file);
  db.exec(`
    CREATE TABLE sessions (id TEXT);
    CREATE TABLE login_codes (used_at INTEGER, superseded_at INTEGER);
    CREATE TABLE claim_tokens (id INTEGER PRIMARY KEY, community_id INTEGER, token_hash TEXT, issued_by INTEGER, created_at INTEGER, expires_at INTEGER, consumed_at INTEGER, consumed_by INTEGER, superseded_at INTEGER);
    CREATE TABLE export_tokens (id INTEGER);
    CREATE TABLE audit_entries (id INTEGER PRIMARY KEY, community_id INTEGER, action TEXT, actor_id INTEGER, resource_type TEXT, resource_ids TEXT, outcome TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY, reset_password_token TEXT, reset_password_sent_at INTEGER, remember_created_at INTEGER, created_at INTEGER, is_active INTEGER, role TEXT, community_id INTEGER, password_hash TEXT, password_algorithm TEXT, password_salt TEXT, password_params TEXT, password_verifier TEXT, email TEXT, email_normalized TEXT, username TEXT, username_normalized TEXT, display_name TEXT, first_name TEXT, last_name TEXT);
    CREATE TABLE communities (id INTEGER PRIMARY KEY, slug TEXT, created_at INTEGER, is_active INTEGER, deprovisioned_at INTEGER, public_stories INTEGER, beta INTEGER);
    INSERT INTO communities (id, slug, created_at) VALUES (1, 'a', 1);
    INSERT INTO audit_entries (id, action, resource_ids, outcome) VALUES (1, 'auth.login', '[]', 'success');
    INSERT INTO sessions VALUES ('s');
    INSERT INTO users (id, is_active, role) VALUES (1, ${active}, 'viewer');
  `);
  return db;
}

describe('post-restore CLI', () => {
  it('sqlite: purges and replays account changes from the frozen database', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-drill-pr-'));
    const restored = makeDb(path.join(dir, 'restored.db'), 1);
    const frozen = makeDb(path.join(dir, 'frozen.db'), 0);
    frozen.exec(
      "INSERT INTO audit_entries (id, action, actor_id, resource_type, resource_ids, outcome) VALUES (5, 'user.update', 9, 'user', '[1]', 'success')"
    );
    frozen.close();
    restored.close();
    const r = run([
      'sqlite',
      path.join(dir, 'restored.db'),
      '--replay-from',
      path.join(dir, 'frozen.db'),
      '--after-audit-id',
      '0',
    ]);
    expect(r.status, r.stderr).toBe(0);
    const check = new Sqlite(path.join(dir, 'restored.db'));
    expect(
      check.prepare('SELECT is_active FROM users WHERE id = 1').get()
    ).toEqual({
      is_active: 0,
    });
    expect(check.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({
      n: 0,
    });
    check.close();
  });

  it('sqlite: a rerun after re-creating a post-backup claimant restores the nulled actor instead of refusing the lineage', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-drill-pr-'));
    const restoredFile = path.join(dir, 'restored.db');
    const frozenFile = path.join(dir, 'frozen.db');
    const restored = makeDb(restoredFile, 1);
    const frozen = makeDb(frozenFile, 0);
    // Community 1, present in the backup, was claimed after the backup by an
    // account the backup has no row for.
    frozen.exec(`
      INSERT INTO users (id, is_active, role) VALUES (9, 1, 'admin');
      INSERT INTO audit_entries (id, community_id, action, actor_id, resource_type, resource_ids, outcome) VALUES (5, 1, 'claim_token.consume', 9, 'claim_token', '[5,9]', 'success');
    `);
    frozen.close();
    restored.close();
    const args = [
      'sqlite',
      restoredFile,
      '--replay-from',
      frozenFile,
      '--after-audit-id',
      '1',
    ];
    const first = run(args);
    expect(first.status, first.stderr).toBe(0);
    const between = new Sqlite(restoredFile);
    expect(
      between.prepare('SELECT actor_id FROM audit_entries WHERE id = 5').get()
    ).toEqual({ actor_id: null });
    // The operator re-creates the account, then reruns the same command.
    between
      .prepare("INSERT INTO users (id, is_active, role) VALUES (9, 1, 'admin')")
      .run();
    between.close();
    const second = run(args);
    expect(second.status, second.stderr).toBe(0);
    const after = new Sqlite(restoredFile);
    expect(
      after.prepare('SELECT id, actor_id FROM audit_entries ORDER BY id').all()
    ).toEqual([
      { id: 1, actor_id: null },
      { id: 5, actor_id: 9 },
    ]);
    after.close();
  });

  it('sqlite: a rerun without --allow-unrelated-lineage is refused when only the claim entries an override run copied are left', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-drill-pr-'));
    const restoredFile = path.join(dir, 'restored.db');
    const frozenFile = path.join(dir, 'frozen.db');
    const restored = makeDb(restoredFile, 1);
    // An audit-empty backup: a documented reason for the override.
    restored.exec('DELETE FROM audit_entries');
    restored.close();
    const frozen = makeDb(frozenFile, 0);
    frozen.exec(`
      INSERT INTO users (id, is_active, role) VALUES (9, 1, 'admin');
      INSERT INTO audit_entries (id, community_id, action, actor_id, resource_type, resource_ids, outcome) VALUES (5, 1, 'claim_token.consume', 9, 'claim_token', '[5,9]', 'success');
    `);
    frozen.close();
    const args = [
      'sqlite',
      restoredFile,
      '--replay-from',
      frozenFile,
      '--after-audit-id',
      '0',
    ];
    const override = run([...args, '--allow-unrelated-lineage']);
    expect(override.status, override.stderr).toBe(0);
    const between = new Sqlite(restoredFile);
    // The claim of an account the backup has no row for: copied, actor nulled.
    expect(
      between.prepare('SELECT id, actor_id FROM audit_entries').all()
    ).toEqual([{ id: 5, actor_id: null }]);
    between.close();
    const rerun = run(args);
    expect(rerun.status).toBe(2);
    expect(rerun.stderr).toContain(
      'no audit entries besides successful claim entries'
    );
    expect(rerun.stderr).toContain('No account rows were changed');
    // Nothing mismatched: the override is the documented way through.
    expect(rerun.stderr).toContain('--allow-unrelated-lineage');
    expect(rerun.stderr).not.toContain('lineage/audit mismatch');
  });

  it('sqlite: a backup with no audit entries is refused naming --allow-unrelated-lineage, which an audit mismatch is never', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-drill-pr-'));
    const emptyFile = path.join(dir, 'empty.db');
    const mismatchFile = path.join(dir, 'mismatch.db');
    const empty = makeDb(emptyFile, 1);
    empty.exec('DELETE FROM audit_entries');
    empty.close();
    // The backup's newest audit entry is not the frozen database's.
    const divergent = makeDb(mismatchFile, 1);
    divergent.exec("UPDATE audit_entries SET outcome = 'failure' WHERE id = 1");
    divergent.close();
    makeDb(path.join(dir, 'frozen.db'), 0).close();
    const replay = (file: string) =>
      run([
        'sqlite',
        file,
        '--replay-from',
        path.join(dir, 'frozen.db'),
        '--after-audit-id',
        '0',
      ]);
    const unanchored = replay(emptyFile);
    expect(unanchored.status).toBe(2);
    expect(unanchored.stderr).toContain(
      'restored database has no audit entries'
    );
    expect(unanchored.stderr).toContain('--allow-unrelated-lineage');
    expect(unanchored.stderr).not.toContain('lineage/audit mismatch');
    const mismatch = replay(mismatchFile);
    expect(mismatch.status).toBe(2);
    expect(mismatch.stderr).toContain('is absent or different');
    expect(mismatch.stderr).toContain(
      'lineage/audit mismatch: it must not be bypassed'
    );
    expect(mismatch.stderr).not.toContain('--allow-unrelated-lineage');
  });

  it('sqlite: replays a community whose id is beyond 2^53 onto its own row and reports the id exactly', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-drill-pr-'));
    const restoredFile = path.join(dir, 'restored.db');
    const frozenFile = path.join(dir, 'frozen.db');
    const restored = makeDb(restoredFile, 1);
    const frozen = makeDb(frozenFile, 0);
    const A = 9007199254740992n; // 2^53
    const B = 9007199254740993n; // Number(B) === Number(A)
    for (const [db, aActive] of [
      [restored, 1],
      [frozen, 0],
    ] as const) {
      // B is withdrawn in both: the restored copy already holds the flags A
      // is withdrawn with in the frozen one.
      db.prepare(
        'INSERT INTO communities (id, slug, created_at, is_active) VALUES (?, ?, 1, ?)'
      ).run(A, 'int64-a', aActive);
      db.prepare(
        'INSERT INTO communities (id, slug, created_at, is_active) VALUES (?, ?, 1, 0)'
      ).run(B, 'int64-b');
    }
    restored.close();
    frozen.close();
    const r = run([
      'sqlite',
      restoredFile,
      '--replay-from',
      frozenFile,
      '--after-audit-id',
      '0',
    ]);
    expect(r.status, r.stderr).toBe(0);
    // A JSON number cannot hold the id exactly: it is printed as decimal text.
    const report = JSON.parse(r.stdout) as {
      replay: { communitiesUpdated: unknown[] };
    };
    expect(report.replay.communitiesUpdated).toEqual(['9007199254740992']);
    const check = new Sqlite(restoredFile);
    expect(
      check
        .prepare(
          'SELECT id, is_active FROM communities WHERE id >= ? ORDER BY id'
        )
        .safeIntegers(true)
        .all(A)
    ).toEqual([
      { id: A, is_active: 0n },
      { id: B, is_active: 0n },
    ]);
    check.close();
  });

  it('sqlite: a refused replay still purges credentials and changes no account rows', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-drill-pr-'));
    const restored = makeDb(path.join(dir, 'restored.db'), 1);
    restored.exec(
      'DELETE FROM audit_entries; INSERT INTO login_codes VALUES (NULL, NULL); INSERT INTO claim_tokens (id) VALUES (1);'
    );
    restored.close();
    makeDb(path.join(dir, 'frozen.db'), 0).close();
    const r = run([
      'sqlite',
      path.join(dir, 'restored.db'),
      '--replay-from',
      path.join(dir, 'frozen.db'),
      '--after-audit-id',
      '0',
    ]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('no audit entries');
    expect(r.stderr).toContain('No account rows were changed');
    expect(r.stderr).toContain(
      'Sessions, login codes and claim tokens were purged'
    );
    // An audit-empty backup can only be verified by hand: the refusal says so.
    expect(r.stderr).toContain('--allow-unrelated-lineage');
    const check = new Sqlite(path.join(dir, 'restored.db'));
    const n = (sql: string) => (check.prepare(sql).get() as { n: number }).n;
    expect(n('SELECT count(*) AS n FROM sessions')).toBe(0);
    expect(
      n('SELECT count(*) AS n FROM login_codes WHERE superseded_at IS NULL')
    ).toBe(0);
    expect(
      n('SELECT count(*) AS n FROM claim_tokens WHERE superseded_at IS NULL')
    ).toBe(0);
    // Account rows are exactly as restored (the frozen DB had is_active = 0).
    expect(
      check.prepare('SELECT is_active FROM users WHERE id = 1').get()
    ).toEqual({
      is_active: 1,
    });
    check.close();
  });

  it.each(['abc', '-1', '1.5', '', '9'.repeat(309), '9007199254740992'])(
    'sqlite: rejects --after-audit-id %j instead of replaying nothing',
    (value) => {
      const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-drill-pr-'));
      makeDb(path.join(dir, 'restored.db'), 1).close();
      makeDb(path.join(dir, 'frozen.db'), 0).close();
      const r = run([
        'sqlite',
        path.join(dir, 'restored.db'),
        '--replay-from',
        path.join(dir, 'frozen.db'),
        '--after-audit-id',
        value,
      ]);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('non-negative integer');
    }
  );

  it('sqlite: refuses --replay-from without a value instead of purging only', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-drill-pr-'));
    const file = path.join(dir, 'restored.db');
    makeDb(file, 1).close();
    // It used to purge and exit 0: an operator who asked for a replay got none.
    const r = run(['sqlite', file, '--replay-from']);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('--replay-from requires a value');
    // An incomplete command is refused before it changes anything.
    const check = new Sqlite(file);
    expect(check.prepare('SELECT count(*) AS n FROM sessions').get()).toEqual({
      n: 1,
    });
    check.close();
  });

  it('postgres: refuses a value after --replay-from without echoing it', () => {
    const r = run(
      [
        'postgres',
        '--replay-from',
        'postgresql://u:secret@localhost/frozen',
        '--after-audit-id',
        '0',
      ],
      {
        DATABASE_URL: 'postgresql://u:secret@127.0.0.1:1/db',
        POST_RESTORE_FROZEN_DATABASE_URL:
          'postgresql://u:secret@127.0.0.1:1/frozen',
      }
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('POST_RESTORE_FROZEN_DATABASE_URL');
    expect(r.stderr).not.toContain('secret');
  });

  it('postgres: --replay-from and --after-audit-id go together, and --allow-unrelated-lineage needs --replay-from', () => {
    const refusals: Array<[string[], string]> = [
      [['--replay-from'], '--replay-from and --after-audit-id go together'],
      [
        ['--after-audit-id', '0'],
        '--replay-from and --after-audit-id go together',
      ],
      [
        ['--allow-unrelated-lineage'],
        '--allow-unrelated-lineage only applies to a replay (--replay-from)',
      ],
    ];
    for (const [flags, message] of refusals) {
      const r = run(['postgres', ...flags], REPLAY_ENV);
      expect(r.status, `${flags.join(' ')}: ${r.stderr}`).toBe(2);
      expect(r.stderr).toContain(message);
    }
  });

  it.each([
    'abc',
    '-1',
    '1.5',
    '',
    '9223372036854775808', // 2^63: one past what a 64-bit id can be
    '9'.repeat(309),
  ])('postgres: rejects --after-audit-id %j before any connection', (value) => {
    const r = run(
      ['postgres', '--replay-from', '--after-audit-id', value],
      REPLAY_ENV
    );
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('non-negative integer that fits 64 bits');
  });

  it('postgres: --replay-from without POST_RESTORE_FROZEN_DATABASE_URL is refused before any connection', () => {
    const args = ['postgres', '--replay-from', '--after-audit-id', '0'];
    const unset = run(args, {
      ...REPLAY_ENV,
      POST_RESTORE_FROZEN_DATABASE_URL: '',
    });
    expect(unset.status).toBe(2);
    expect(unset.stderr).toContain('POST_RESTORE_FROZEN_DATABASE_URL');
    expect(unset.stderr).not.toContain('db-secret');
    const notAUrl = run(args, {
      ...REPLAY_ENV,
      POST_RESTORE_FROZEN_DATABASE_URL: 'sqlite:/tmp/frozen.db',
    });
    expect(notAUrl.status).toBe(2);
    expect(notAUrl.stderr).toContain('POST_RESTORE_FROZEN_DATABASE_URL');
    expect(notAUrl.stderr).not.toContain('/tmp/frozen.db');
    expect(notAUrl.stderr).not.toContain('db-secret');
  });

  it('reads a PostgreSQL timestamp text as UTC epoch milliseconds whatever the process time zone, and refuses any other text', () => {
    const saved = process.env.TZ;
    // A host three hours off UTC: a Date would read the text as local time.
    process.env.TZ = 'America/Sao_Paulo';
    try {
      expect(timestampTextToEpochMs('2026-12-13 12:00:00.000')).toBe(
        1797163200000n
      );
      expect(timestampTextToEpochMs('2026-01-01 03:00:00.001')).toBe(
        1767236400001n
      );
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
    // The same instants, read again on this host's own time zone.
    expect(timestampTextToEpochMs('2026-12-13 12:00:00.000')).toBe(
      1797163200000n
    );
    for (const text of [
      '2026-12-13T12:00:00.000Z',
      '2026-12-13 12:00:00',
      '2026-12-13 12:00:00.0000',
      '2026-12-13 12:00:00.000 BC',
      ' 2026-12-13 12:00:00.000',
      '2026-12-13 12:00:00.000\n',
      '',
      null,
      1797163200000,
    ])
      expect(() => timestampTextToEpochMs(text)).toThrow(
        /no account rows were changed/
      );
  });

  it('postgres: refuses a URL on the command line and requires DATABASE_URL', () => {
    const viaArgv = run(['postgres', 'postgresql://u:p@localhost/db']);
    expect(viaArgv.status).toBe(2);
    expect(viaArgv.stderr).toContain('DATABASE_URL');
    expect(viaArgv.stderr).not.toContain(':p@');
    const noEnv = run(['postgres'], { DATABASE_URL: '' });
    expect(noEnv.status).toBe(2);
  });
});
