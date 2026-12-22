/**
 * backup.sh --verify / --prepare-restore restore-user and traversal
 * semantics (#136 review blockers B1/B2), without PostgreSQL.
 *
 * B1: the production backup container (stock postgres:13-alpine) has no
 * user for uid/gid 1001, so `stat -c %U/%G` on the uploads volume prints
 * UNKNOWN. Resolution must fall back to the numeric uid/gid — for the
 * group as well as the user — or the documented default restore breaks.
 * A stub `stat` presents an unnamed 1001:1001 owner, so this runs
 * unprivileged in any CI job.
 *
 * B2: the archive's top directory is created under umask 077, so an
 * extraction as root leaves it root-owned 0700 and the app user cannot
 * traverse it (or a private extraction parent) even when every file
 * under uploads/ is readable. --verify must check the extracted dir and
 * its parents, and --prepare-restore must make the extracted dir itself
 * traversable. It must never chmod a parent outside the extracted dir
 * (that could open a private parent of another user): a blocking parent
 * fails preparation, naming the blocker, before anything is changed.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const SCRIPT = path.join(process.cwd(), 'scripts/backup.sh');
const sha256 = (bytes: Buffer) =>
  createHash('sha256').update(bytes).digest('hex');

const currentUser =
  spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim() ||
  String(process.getuid?.() ?? '');
const nobodyExists =
  spawnSync('id', ['nobody'], { encoding: 'utf8' }).status === 0;
const nobodyUid = Number(
  spawnSync('id', ['-u', 'nobody'], { encoding: 'utf8' }).stdout.trim()
);

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    // A root-run prepare may have chmodded the extracted dir; restore
    // owner modes that recursive removal needs when not running as root.
    try {
      chmodSync(root, 0o755);
    } catch {
      // best effort: the OS removes the temp tree anyway
    }
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A synthetic extracted backup: <root>/<label>/terrastories_backup_x/
 * holding database.dump, one uploads file, manifest.tsv and
 * backup_info.json that verify against each other. Every directory is
 * world-traversable and the file world-readable by default, so a test
 * blames exactly the directory it chmods. Returns the extracted dir.
 */
function makeExtracted(label: string) {
  const root = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-script-'));
  roots.push(root);
  chmodSync(root, 0o755);
  const parent = path.join(root, label);
  const extracted = path.join(parent, 'terrastories_backup_20260101_000000');
  const uploads = path.join(extracted, 'uploads', 'communities', 'community-a');
  mkdirSync(uploads, { recursive: true });
  const dump = Buffer.from('synthetic pg_dump bytes');
  const media = Buffer.from('synthetic media bytes');
  writeFileSync(path.join(extracted, 'database.dump'), dump);
  writeFileSync(path.join(uploads, 'file.bin'), media);
  const manifest =
    `${sha256(dump)}\t${dump.byteLength}\tdatabase.dump\n` +
    `${sha256(media)}\t${media.byteLength}\tuploads/communities/community-a/file.bin\n`;
  writeFileSync(path.join(extracted, 'manifest.tsv'), manifest);
  writeFileSync(
    path.join(extracted, 'backup_info.json'),
    JSON.stringify({
      manifest_sha256: sha256(Buffer.from(manifest)),
      uploads_files: 1,
    })
  );
  for (const dir of [
    parent,
    extracted,
    path.join(extracted, 'uploads'),
    uploads,
  ])
    chmodSync(dir, 0o755);
  for (const file of [
    path.join(extracted, 'database.dump'),
    path.join(extracted, 'manifest.tsv'),
    path.join(extracted, 'backup_info.json'),
    path.join(uploads, 'file.bin'),
  ])
    chmodSync(file, 0o644);
  return { root, parent, extracted, uploads };
}

function runScript(
  args: string[],
  env: Record<string, string | undefined> = {}
) {
  const merged: NodeJS.ProcessEnv = {
    ...process.env,
    UPLOADS_DIR: path.join(tmpdir(), 'tsapi-backup-script-no-live-uploads'),
    ...env,
  };
  for (const [key, value] of Object.entries(env))
    if (value === undefined) delete merged[key];
  return spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: merged,
  });
}

/**
 * A `stat` shim that reports UPLOADS_DIR as owned by an unnamed
 * 1001:1001 (the production volume inside postgres:13-alpine) and
 * delegates every other path to the real stat.
 */
function statStubFor(fakeUploads: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-stat-'));
  roots.push(dir);
  const realStat = spawnSync('sh', ['-c', 'command -v stat'], {
    encoding: 'utf8',
  }).stdout.trim();
  writeFileSync(
    path.join(dir, 'stat'),
    [
      '#!/bin/sh',
      'fmt="$2"',
      'target="$3"',
      `if [ "$target" = "${fakeUploads}" ]; then`,
      '  case "$fmt" in',
      "    %U|%G) printf 'UNKNOWN\\n' ;;",
      "    %u|%g) printf '1001\\n' ;;",
      "    *) printf '1001 1001 755\\n' ;;",
      '  esac',
      '  exit 0',
      'fi',
      `exec "${realStat}" "$@"`,
      '',
    ].join('\n')
  );
  chmodSync(path.join(dir, 'stat'), 0o755);
  return dir;
}

/**
 * Stub pg_dump/pg_restore so a full backup.sh run (including its
 * retention pass) can run without PostgreSQL: pg_dump writes synthetic
 * bytes to its --file target; pg_restore prints an empty but valid
 * public.files COPY block, which the coherence check accepts (no active
 * storage keys to require).
 */
function pgStubDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-pgstub-'));
  roots.push(dir);
  writeFileSync(
    path.join(dir, 'pg_dump'),
    [
      '#!/bin/sh',
      'file=',
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    --file=*) file=${arg#--file=} ;;',
      '  esac',
      'done',
      '[ -n "$file" ] || exit 1',
      'printf "synthetic dump\\n" > "$file"',
      '',
    ].join('\n')
  );
  writeFileSync(
    path.join(dir, 'pg_restore'),
    [
      '#!/bin/sh',
      "printf '%s\\n' 'COPY public.files (id, storage_key, is_active) FROM stdin;'",
      "printf '%s\\n' '\\.'",
      '',
    ].join('\n')
  );
  chmodSync(path.join(dir, 'pg_dump'), 0o755);
  chmodSync(path.join(dir, 'pg_restore'), 0o755);
  return dir;
}

/**
 * Like pgStubDir, but pg_dump records its environment and every argument
 * (one ARG= line per argv element) so a test can prove what the dump used.
 */
function recordingPgStubDir(recordFile: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-pgrecord-'));
  roots.push(dir);
  writeFileSync(
    path.join(dir, 'pg_dump'),
    [
      '#!/bin/sh',
      `{
  printf 'PGSSLMODE=%s\\n' "\${PGSSLMODE-}"
  printf 'PGPASSWORD=%s\\n' "\${PGPASSWORD-<unset>}"
  printf 'BACKUP_DATABASE_URL_SET=%s\\n' "\${BACKUP_DATABASE_URL:+yes}"
  for arg in "$@"; do printf 'ARG=%s\\n' "$arg"; done
} >> "${recordFile}"`,
      'file=',
      'for arg in "$@"; do',
      '  case "$arg" in',
      '    --file=*) file=${arg#--file=} ;;',
      '  esac',
      'done',
      '[ -n "$file" ] || exit 1',
      'printf "synthetic dump\\n" > "$file"',
      '',
    ].join('\n')
  );
  writeFileSync(
    path.join(dir, 'pg_restore'),
    [
      '#!/bin/sh',
      "printf '%s\\n' 'COPY public.files (id, storage_key, is_active) FROM stdin;'",
      "printf '%s\\n' '\\.'",
      '',
    ].join('\n')
  );
  chmodSync(path.join(dir, 'pg_dump'), 0o755);
  chmodSync(path.join(dir, 'pg_restore'), 0o755);
  return dir;
}

/** Split a recording stub's output into argv and the env values it saw. */
function readPgRecord(recordFile: string) {
  const lines = readFileSync(recordFile, 'utf8')
    .split('\n')
    .filter((line) => line !== '');
  const args = lines
    .filter((line) => line.startsWith('ARG='))
    .map((line) => line.slice('ARG='.length));
  const envValue = (name: string) => {
    const line = lines.find((entry) => entry.startsWith(`${name}=`));
    return line?.slice(name.length + 1);
  };
  return {
    args,
    argv: args.join(' '),
    lines,
    pgpassword: envValue('PGPASSWORD'),
    pgsslmode: envValue('PGSSLMODE'),
    backupDatabaseUrlSet: envValue('BACKUP_DATABASE_URL_SET') === 'yes',
  };
}

function unnamedOwnerEnv(root: string) {
  const fakeUploads = path.join(root, 'fake-uploads');
  mkdirSync(fakeUploads, { recursive: true });
  const stubDir = statStubFor(fakeUploads);
  return {
    UPLOADS_DIR: fakeUploads,
    PATH: `${stubDir}:${process.env.PATH ?? ''}`,
  };
}

describe('backup.sh app-user resolution with an unnamed owner (#136 B1)', () => {
  it('dry-run falls back to numeric uid/gid when the uploads owner is unnamed', () => {
    const { root, extracted } = makeExtracted('unnamed');
    const run = runScript(['--prepare-restore', extracted], {
      ...unnamedOwnerEnv(root),
      BACKUP_APP_USER: undefined,
      BACKUP_APP_GROUP: undefined,
      BACKUP_RESTORE_DRY_RUN: '1',
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toContain(
      `DRY-RUN: chown -R 1001:1001 ${extracted}/uploads`
    );
    expect(run.stdout).not.toContain('UNKNOWN');
  });

  it('setting only BACKUP_APP_USER=1001 still resolves a numeric group', () => {
    const { root, extracted } = makeExtracted('unnamed-group');
    const run = runScript(['--prepare-restore', extracted], {
      ...unnamedOwnerEnv(root),
      BACKUP_APP_USER: '1001',
      BACKUP_APP_GROUP: undefined,
      BACKUP_RESTORE_DRY_RUN: '1',
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toContain(
      `DRY-RUN: chown -R 1001:1001 ${extracted}/uploads`
    );
    expect(run.stdout).not.toContain('UNKNOWN');
  });

  it('verify resolves the unnamed owner instead of failing on UNKNOWN', () => {
    const { root, extracted } = makeExtracted('unnamed-verify');
    const run = runScript(['--verify', extracted], {
      ...unnamedOwnerEnv(root),
      BACKUP_APP_USER: undefined,
      BACKUP_APP_GROUP: undefined,
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toContain('Manifest verification passed');
  });
});

describe('backup.sh restore traversal boundary (#136 B2)', () => {
  it.skipIf(!nobodyExists)(
    'verify passes for another user when every ancestor is traversable',
    () => {
      const { extracted } = makeExtracted('traversable');
      const run = runScript(['--verify', extracted], {
        BACKUP_APP_USER: 'nobody',
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
    }
  );

  it.skipIf(!nobodyExists)(
    'verify rejects when only the extracted top directory blocks the app user',
    () => {
      const { extracted } = makeExtracted('blocked-top');
      // uploads/ stays world-readable; only <dir> itself is private,
      // the root-extracted 0700 shape the archive staging creates.
      chmodSync(extracted, 0o700);
      const run = runScript(['--verify', extracted], {
        BACKUP_APP_USER: 'nobody',
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('cannot traverse');
      expect(run.stderr).toContain(realpathSync(extracted));
      expect(run.stderr).toContain('--prepare-restore');
    }
  );

  it.skipIf(!nobodyExists)(
    'verify rejects when only an extraction parent blocks the app user',
    () => {
      const { parent, extracted } = makeExtracted('blocked-parent');
      chmodSync(parent, 0o700);
      const run = runScript(['--verify', extracted], {
        BACKUP_APP_USER: 'nobody',
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('cannot traverse');
      expect(run.stderr).toContain(realpathSync(parent));
    }
  );

  it.skipIf(!nobodyExists)(
    'prepare dry-run refuses a blocking parent and never proposes chmodding it',
    () => {
      const { parent, extracted } = makeExtracted('dry-traverse');
      chmodSync(parent, 0o700);
      chmodSync(extracted, 0o700);
      const run = runScript(['--prepare-restore', extracted], {
        BACKUP_APP_USER: 'nobody',
        BACKUP_RESTORE_DRY_RUN: '1',
      });
      // The extracted dir itself would be made traversable, but a parent
      // outside it is never modified: the dry run fails naming it.
      expect(run.status).not.toBe(0);
      expect(run.stdout).toContain(
        `DRY-RUN: chown -R nobody ${extracted}/uploads`
      );
      expect(run.stdout).toContain(
        `DRY-RUN: chmod o+x ${realpathSync(extracted)}`
      );
      // Exact-line check: the extracted path starts with the parent path,
      // so a substring assertion would false-positive on the dir's own fix.
      expect(run.stdout.split('\n')).not.toContain(
        `DRY-RUN: chmod o+x ${realpathSync(parent)}`
      );
      expect(run.stderr).toContain(realpathSync(parent));
      expect(run.stderr).toContain('refusing to modify directories outside');
      // Dry run changes nothing.
      expect(statSync(parent).mode & 0o777).toBe(0o700);
      expect(statSync(extracted).mode & 0o777).toBe(0o700);
    }
  );

  it('real prepare hands uploads to the app user and verify then passes', () => {
    const { extracted, uploads } = makeExtracted('same-user');
    chmodSync(extracted, 0o700);
    const prepare = runScript(['--prepare-restore', extracted], {
      BACKUP_APP_USER: currentUser,
      BACKUP_APP_GROUP: undefined,
    });
    expect(prepare.status, prepare.stdout + prepare.stderr).toBe(0);
    expect(prepare.stdout).toContain(`chown -R ${currentUser} `);
    expect(statSync(path.join(uploads, 'file.bin')).uid).toBe(
      process.getuid?.()
    );
    expect(statSync(path.join(uploads, 'file.bin')).mode & 0o777).toBe(0o600);
    expect(statSync(uploads).mode & 0o777).toBe(0o700);
    const verify = runScript(['--verify', extracted], {
      BACKUP_APP_USER: currentUser,
    });
    expect(verify.status, verify.stdout + verify.stderr).toBe(0);
  });

  it.skipIf(process.getuid?.() !== 0 || !nobodyExists)(
    'real prepare as root refuses to chmod a blocking parent outside the extracted dir',
    () => {
      const { parent, extracted, uploads } = makeExtracted('root-prepare');
      chmodSync(parent, 0o700);
      chmodSync(extracted, 0o700);
      const prepare = runScript(['--prepare-restore', extracted], {
        BACKUP_APP_USER: 'nobody',
        BACKUP_APP_GROUP: undefined,
      });
      // Fails naming the blocker, before changing anything: the parent
      // keeps its private mode and uploads are not handed over.
      expect(prepare.status).not.toBe(0);
      expect(prepare.stderr).toContain(realpathSync(parent));
      expect(prepare.stderr).toContain(
        'refusing to modify directories outside'
      );
      expect(prepare.stdout.split('\n')).not.toContain(
        `+ chmod o+x ${realpathSync(parent)}`
      );
      expect(prepare.stdout).not.toContain('+ chown');
      expect(statSync(parent).mode & 0o777).toBe(0o700);
      expect(statSync(extracted).mode & 0o777).toBe(0o700);
      expect(statSync(path.join(uploads, 'file.bin')).uid).toBe(
        process.getuid?.()
      );
    }
  );

  it.skipIf(process.getuid?.() !== 0 || !nobodyExists)(
    'real prepare as root makes a different app user able to traverse when parents are traversable',
    () => {
      const { extracted, uploads } = makeExtracted('root-prepare-top');
      chmodSync(extracted, 0o700);
      const prepare = runScript(['--prepare-restore', extracted], {
        BACKUP_APP_USER: 'nobody',
        BACKUP_APP_GROUP: undefined,
      });
      expect(prepare.status, prepare.stdout + prepare.stderr).toBe(0);
      // Only the extracted dir itself gets the traverse fix.
      expect(prepare.stdout).toContain(`chmod o+x ${realpathSync(extracted)}`);
      expect(statSync(extracted).mode & 0o001).toBe(0o001);
      expect(statSync(path.join(uploads, 'file.bin')).uid).toBe(nobodyUid);
      const verify = runScript(['--verify', extracted], {
        BACKUP_APP_USER: 'nobody',
      });
      expect(verify.status, verify.stdout + verify.stderr).toBe(0);
    }
  );
});

describe('backup.sh connection-string target (external DATABASE_URL_PROD)', () => {
  // Built at runtime (password assigned separately, in fragments) so this
  // file never contains a credential-shaped URL literal for the secret
  // scan to flag. The value is synthetic and only ever reaches the
  // recording pg_dump stub.
  const SENTINEL_PASSWORD = ['s3cr3t', 's3ntinel'].join('-');

  function sentinelUrl(base: string): string {
    const url = new URL(base);
    url.username = 'terrastories';
    url.password = SENTINEL_PASSWORD;
    return url.toString();
  }

  const SENTINEL_KEYWORD_URL = [
    'host=external.example',
    'port=5432',
    'user=terrastories',
    `password=${SENTINEL_PASSWORD}`,
    'dbname=extdb',
  ].join(' ');

  function urlModeRun(
    env: Record<string, string | undefined>,
    databaseUrl: string = sentinelUrl(
      'postgresql://external.example:5432/extdb'
    )
  ) {
    const root = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-urlmode-'));
    roots.push(root);
    const backups = path.join(root, 'backups');
    const uploads = path.join(root, 'uploads');
    mkdirSync(backups, { recursive: true });
    mkdirSync(uploads, { recursive: true });
    writeFileSync(path.join(uploads, 'media.bin'), 'media');
    const recordFile = path.join(root, 'pg-dump.record');
    const stubDir = recordingPgStubDir(recordFile);
    const run = runScript([], {
      BACKUP_DIR: backups,
      UPLOADS_DIR: uploads,
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      POSTGRES_PASSWORD: 'synthetic',
      POSTGRES_DB: 'terrastories',
      BACKUP_DATABASE_URL: databaseUrl,
      ...env,
    });
    return { run, backups, recordFile };
  }

  function readArchivedBackupInfo(backups: string): string {
    const archive = readdirSync(backups).find((f) =>
      /^terrastories_backup_\d{8}_\d{6}\.tar\.gz$/.test(f)
    );
    expect(archive, 'a backup archive was published').toBeTruthy();
    const extractDir = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-info-'));
    roots.push(extractDir);
    const tarRun = spawnSync(
      'tar',
      ['-xzf', path.join(backups, archive as string), '-C', extractDir],
      { encoding: 'utf8' }
    );
    expect(tarRun.status, tarRun.stderr).toBe(0);
    const [top] = readdirSync(extractDir);
    return readFileSync(path.join(extractDir, top, 'backup_info.json'), 'utf8');
  }

  it('dumps via the password-stripped connection string with DATABASE_SSL as PGSSLMODE and never logs the secret', () => {
    const url = sentinelUrl('postgresql://external.example:5432/extdb');
    const { run, backups, recordFile } = urlModeRun(
      {
        DATABASE_SSL: 'require',
      },
      url
    );
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const record = readPgRecord(recordFile);
    // The operator's connection string reaches pg_dump untouched except
    // for the removed password: libpq parses host/port/user/db itself.
    expect(record.args).toContain(
      '--dbname=postgresql://terrastories@external.example:5432/extdb'
    );
    expect(record.pgsslmode).toBe('require');
    expect(record.pgpassword).toBe(SENTINEL_PASSWORD);
    // The password-bearing form of the connection string must never be
    // a process argument (readable by every local user via ps): only
    // the password-stripped string is ...
    expect(record.argv).not.toContain(url);
    expect(record.argv).not.toContain(SENTINEL_PASSWORD);
    // The secret appears only as PGPASSWORD in the recorded environment,
    // and the raw URL variable is not exported to the child process.
    expect(record.backupDatabaseUrlSet).toBe(false);
    expect(
      record.lines
        .filter((line) => line.includes(SENTINEL_PASSWORD))
        .every((line) => line === `PGPASSWORD=${SENTINEL_PASSWORD}`)
    ).toBe(true);
    // ... and never reach the logs either.
    expect(run.stdout + run.stderr).not.toContain(SENTINEL_PASSWORD);
    expect(run.stdout).toContain('Database: extdb');
    expect(
      readdirSync(backups).some((f) =>
        /^terrastories_backup_\d{8}_\d{6}\.tar\.gz$/.test(f)
      )
    ).toBe(true);
    const info = readArchivedBackupInfo(backups);
    expect(info).not.toContain(SENTINEL_PASSWORD);
    expect(JSON.parse(info).database).toBe('extdb');
  });

  it('never leaks the password for a no-path connection URL into logs or backup_info.json', () => {
    // A valid URL with no database path: libpq defaults the dbname to the
    // user, so the display name must fall back to POSTGRES_DB instead of
    // echoing the authority (user:password@host:port).
    for (const base of [
      'postgresql://external.example:5432',
      'postgresql://external.example:5432/',
      'postgresql://external.example:5432?sslmode=require',
    ]) {
      const url = sentinelUrl(base);
      const { run, backups, recordFile } = urlModeRun(
        {
          DATABASE_SSL: 'require',
        },
        url
      );
      expect(run.status, run.stdout + run.stderr).toBe(0);
      const record = readPgRecord(recordFile);
      // No path needed: the whole password-stripped string is handed to
      // libpq, which defaults the dbname to the user name.
      const cleaned = url.replace(`:${SENTINEL_PASSWORD}@`, '@');
      expect(record.args).toContain(`--dbname=${cleaned}`);
      expect(record.pgpassword).toBe(SENTINEL_PASSWORD);
      expect(record.argv).not.toContain(SENTINEL_PASSWORD);
      expect(record.argv).not.toContain(url);
      expect(run.stdout + run.stderr).not.toContain(SENTINEL_PASSWORD);
      expect(run.stdout + run.stderr).not.toContain('@external.example');
      expect(run.stdout).toContain('Database: terrastories');
      const info = readArchivedBackupInfo(backups);
      expect(info).not.toContain(SENTINEL_PASSWORD);
      expect(info).not.toContain('@external.example');
      expect(JSON.parse(info).database).toBe('terrastories');
    }
  });

  it('never leaks the password for a keyword-form connection string into logs or backup_info.json', () => {
    const { run, backups, recordFile } = urlModeRun(
      {
        DATABASE_SSL: 'require',
      },
      SENTINEL_KEYWORD_URL
    );
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const record = readPgRecord(recordFile);
    expect(record.args).toContain(
      '--dbname=host=external.example port=5432 user=terrastories dbname=extdb'
    );
    expect(record.pgpassword).toBe(SENTINEL_PASSWORD);
    expect(record.argv).not.toContain(SENTINEL_PASSWORD);
    expect(record.argv).not.toContain('password=');
    expect(run.stdout + run.stderr).not.toContain(SENTINEL_PASSWORD);
    expect(run.stdout + run.stderr).not.toContain('@external.example');
    expect(run.stdout).toContain('Database: terrastories');
    const info = readArchivedBackupInfo(backups);
    expect(info).not.toContain(SENTINEL_PASSWORD);
    expect(info).not.toContain('external.example');
    expect(JSON.parse(info).database).toBe('terrastories');
  });

  it('keeps a URL-encoded password out of argv and decodes it into PGPASSWORD', () => {
    const rawPassword = ['p@ss', 'w:rd/'].join('');
    const url = new URL('postgresql://external.example:5432/extdb');
    url.username = 'terrastories';
    url.password = rawPassword;
    const encoded = encodeURIComponent(rawPassword);
    expect(encoded).not.toBe(rawPassword);
    const { run, recordFile } = urlModeRun(
      {
        DATABASE_SSL: 'require',
      },
      url.toString()
    );
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const record = readPgRecord(recordFile);
    expect(record.args).toContain(
      '--dbname=postgresql://terrastories@external.example:5432/extdb'
    );
    // Neither the encoded form nor the decoded secret is an argument;
    // pg_dump receives the decoded password only through PGPASSWORD.
    expect(record.argv).not.toContain(encoded);
    expect(record.argv).not.toContain(rawPassword);
    expect(record.pgpassword).toBe(rawPassword);
    expect(run.stdout + run.stderr).not.toContain(rawPassword);
    expect(run.stdout + run.stderr).not.toContain(encoded);
  });

  it('preserves a multi-host URI exactly, minus only the password', () => {
    // Node's URL parser rejects multi-host authorities, so widen the
    // single-host sentinel URL's host part by string replacement.
    const url = sentinelUrl(
      'postgresql://db1.example:5432/terrastories'
    ).replace('db1.example:5432', 'db1.example:5432,db2.example:5433');
    const { run, recordFile } = urlModeRun(
      {
        DATABASE_SSL: 'require',
      },
      url
    );
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const record = readPgRecord(recordFile);
    expect(record.args).toContain(
      '--dbname=postgresql://terrastories@db1.example:5432,db2.example:5433/terrastories'
    );
    expect(record.pgpassword).toBe(SENTINEL_PASSWORD);
    expect(record.argv).not.toContain(url);
    expect(record.argv).not.toContain(SENTINEL_PASSWORD);
    expect(run.stdout + run.stderr).not.toContain(SENTINEL_PASSWORD);
  });

  it('preserves a keyword conninfo host list and target_session_attrs exactly, minus only the password', () => {
    const keywordUrl = [
      'host=db1.example,db2.example',
      'port=5432,5433',
      'user=terrastories',
      `password=${SENTINEL_PASSWORD}`,
      'dbname=extdb',
      'target_session_attrs=read-write',
    ].join(' ');
    const { run, recordFile } = urlModeRun(
      {
        DATABASE_SSL: 'require',
      },
      keywordUrl
    );
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const record = readPgRecord(recordFile);
    expect(record.args).toContain(
      '--dbname=host=db1.example,db2.example port=5432,5433 user=terrastories dbname=extdb target_session_attrs=read-write'
    );
    expect(record.pgpassword).toBe(SENTINEL_PASSWORD);
    expect(record.argv).not.toContain(SENTINEL_PASSWORD);
    expect(record.argv).not.toContain('password=');
    expect(record.argv).not.toContain('PGTARGET_SESSION_ATTRS');
    expect(run.stdout + run.stderr).not.toContain(SENTINEL_PASSWORD);
  });

  it('refuses a connection-string sslmode that conflicts with DATABASE_SSL, naming only the modes', () => {
    const keywordUrl = [
      'host=external.example',
      'user=terrastories',
      `password=${SENTINEL_PASSWORD}`,
      'dbname=extdb',
      'sslmode=disable',
    ].join(' ');
    for (const conn of [
      sentinelUrl('postgresql://external.example:5432/extdb?sslmode=disable'),
      keywordUrl,
    ]) {
      const { run, backups, recordFile } = urlModeRun(
        {
          DATABASE_SSL: 'verify-full',
        },
        conn
      );
      expect(run.status).not.toBe(0);
      // Both modes are named so the operator can align them ...
      expect(run.stderr).toContain('disable');
      expect(run.stderr).toContain('verify-full');
      expect(run.stderr).toContain('DATABASE_SSL');
      // ... but never the connection string or its password, and
      // pg_dump is never called (no plaintext-TLS backup, no archive).
      expect(run.stdout + run.stderr).not.toContain(SENTINEL_PASSWORD);
      expect(run.stdout + run.stderr).not.toContain(conn);
      expect(existsSync(recordFile)).toBe(false);
      // No backup artifact: only the run status, which records the failure.
      expect(readdirSync(backups)).toEqual(['backup-status.json']);
    }
  });

  it('sets PGSSLMODE from DATABASE_SSL when the connection string has no sslmode', () => {
    const { run, recordFile } = urlModeRun({
      DATABASE_SSL: 'verify-full',
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const record = readPgRecord(recordFile);
    expect(record.pgsslmode).toBe('verify-full');
    expect(record.args).toContain(
      '--dbname=postgresql://terrastories@external.example:5432/extdb'
    );
    expect(record.args.some((arg) => arg.includes('sslmode='))).toBe(false);
  });

  it('fails closed before dumping when DATABASE_SSL is missing or invalid', () => {
    for (const ssl of [undefined, 'prefer'] as const) {
      const { run, backups, recordFile } = urlModeRun({
        DATABASE_SSL: ssl,
      });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('DATABASE_SSL');
      expect(run.stdout + run.stderr).not.toContain(SENTINEL_PASSWORD);
      // pg_dump was never called and no archive was published.
      expect(existsSync(recordFile)).toBe(false);
      // No backup artifact: only the run status, which records the failure.
      expect(readdirSync(backups)).toEqual(['backup-status.json']);
    }
  });
});

describe('backup.sh retention never deletes an extracted restore tree (#136 cold review)', () => {
  it('old extracted terrastories_backup_* directory survives; old archives and .partial leftovers are removed', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-retention-'));
    roots.push(root);
    const backups = path.join(root, 'backups');
    const uploads = path.join(root, 'uploads');
    mkdirSync(backups, { recursive: true });
    mkdirSync(uploads, { recursive: true });
    writeFileSync(path.join(uploads, 'media.bin'), 'media');

    // 30 days old: past BACKUP_RETENTION_DAYS=7 below.
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    const age = (p: string) => utimesSync(p, old, old);

    // An extracted restore being served (HONO_STORAGE_ROOT pointed at its
    // uploads/): tar restores the top directory's backup-date mtime and
    // later uploads only touch directories below it, so it ages from the
    // backup date. Retention must never remove it.
    const extracted = path.join(backups, 'terrastories_backup_20000101_000000');
    mkdirSync(path.join(extracted, 'uploads'), { recursive: true });
    writeFileSync(
      path.join(extracted, 'uploads', 'file.bin'),
      'restored media'
    );
    age(path.join(extracted, 'uploads', 'file.bin'));
    age(path.join(extracted, 'uploads'));
    age(extracted);

    const oldArchive = path.join(
      backups,
      'terrastories_backup_20000101_000000.tar.gz'
    );
    writeFileSync(oldArchive, 'old archive');
    age(oldArchive);
    const oldPartialFile = path.join(
      backups,
      '.partial-terrastories_backup_20000101_000000.tar.gz'
    );
    writeFileSync(oldPartialFile, 'partial archive');
    age(oldPartialFile);
    const oldPartialDir = path.join(
      backups,
      '.partial-terrastories_backup_20000101_000001'
    );
    mkdirSync(path.join(oldPartialDir, 'uploads'), { recursive: true });
    writeFileSync(path.join(oldPartialDir, 'uploads', 'x.bin'), 'x');
    age(path.join(oldPartialDir, 'uploads', 'x.bin'));
    age(path.join(oldPartialDir, 'uploads'));
    age(oldPartialDir);
    const oldList = path.join(
      backups,
      '.terrastories_backup_20000101_000000.list'
    );
    writeFileSync(oldList, 'x');
    age(oldList);

    const stubDir = pgStubDir();
    const run = runScript([], {
      BACKUP_DIR: backups,
      UPLOADS_DIR: uploads,
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      POSTGRES_PASSWORD: 'synthetic',
      BACKUP_RETENTION_DAYS: '7',
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);

    // The extracted tree in use survives retention, contents intact.
    expect(existsSync(extracted)).toBe(true);
    expect(
      readFileSync(path.join(extracted, 'uploads', 'file.bin'), 'utf8')
    ).toBe('restored media');

    // Genuinely stale backup artifacts are still removed.
    expect(existsSync(oldArchive)).toBe(false);
    expect(existsSync(oldPartialFile)).toBe(false);
    expect(existsSync(oldPartialDir)).toBe(false);
    expect(existsSync(oldList)).toBe(false);

    // And the fresh backup was still produced.
    expect(
      readdirSync(backups).some(
        (f) =>
          /^terrastories_backup_\d{8}_\d{6}\.tar\.gz$/.test(f) &&
          f !== path.basename(oldArchive)
      )
    ).toBe(true);
  });
});

describe('backup.sh status file (#143 S19)', () => {
  function backupTree() {
    const root = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-status-'));
    roots.push(root);
    const backups = path.join(root, 'backups');
    const uploads = path.join(root, 'uploads');
    mkdirSync(backups, { recursive: true });
    mkdirSync(uploads, { recursive: true });
    writeFileSync(path.join(uploads, 'media.bin'), 'synthetic media');
    return { root, backups, uploads };
  }

  const statusPath = (backups: string) =>
    path.join(backups, 'backup-status.json');
  const readStatus = (backups: string) =>
    JSON.parse(readFileSync(statusPath(backups), 'utf8'));

  /** The archive's manifest.tsv text and backup_info.json, from the tar. */
  function archivedFiles(backups: string) {
    const archive = readdirSync(backups).find((f) =>
      /^terrastories_backup_\d{8}_\d{6}\.tar\.gz$/.test(f)
    );
    expect(archive, 'a backup archive was published').toBeTruthy();
    const extract = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-status-x-'));
    roots.push(extract);
    const tar = spawnSync(
      'tar',
      ['-xzf', path.join(backups, archive as string), '-C', extract],
      { encoding: 'utf8' }
    );
    expect(tar.status, tar.stderr).toBe(0);
    const [top] = readdirSync(extract);
    return {
      manifest: readFileSync(path.join(extract, top, 'manifest.tsv')),
      info: JSON.parse(
        readFileSync(path.join(extract, top, 'backup_info.json'), 'utf8')
      ) as { manifest_sha256: string },
    };
  }

  it('writes an atomic, content-free status on success', () => {
    const { backups, uploads } = backupTree();
    const stubDir = pgStubDir();
    const run = runScript([], {
      BACKUP_DIR: backups,
      UPLOADS_DIR: uploads,
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      POSTGRES_PASSWORD: 'synthetic-sentinel-password',
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);

    const text = readFileSync(statusPath(backups), 'utf8');
    const status = JSON.parse(text);
    // Exactly the documented fields: nothing about rows, paths, hosts or
    // the connection.
    expect(Object.keys(status).sort()).toEqual([
      'archive_sha256',
      'backend',
      'exit_code',
      'finished_at',
      'manifest_sha256',
      'schema_version',
    ]);
    expect(status.backend).toBe('postgresql');
    expect(status.exit_code).toBe(0);
    expect(Number.isFinite(Date.parse(status.finished_at))).toBe(true);
    const archive = readdirSync(backups).find((f) =>
      /^terrastories_backup_\d{8}_\d{6}\.tar\.gz$/.test(f)
    ) as string;
    expect(status.archive_sha256).toBe(
      sha256(readFileSync(path.join(backups, archive)))
    );
    const archived = archivedFiles(backups);
    expect(status.manifest_sha256).toBe(sha256(archived.manifest));
    expect(status.manifest_sha256).toBe(archived.info.manifest_sha256);

    expect(text).not.toContain('synthetic-sentinel-password');
    expect(text).not.toContain('media.bin');
    expect(text).not.toContain('synthetic media');
    expect(text).not.toContain('postgresql://');
    expect(readdirSync(backups).filter((f) => f.includes('.tmp.'))).toEqual([]);
  });

  it('records a failed dump and publishes no archive', () => {
    const { backups, uploads } = backupTree();
    const stubDir = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-pgfail-'));
    roots.push(stubDir);
    writeFileSync(path.join(stubDir, 'pg_dump'), '#!/bin/sh\nexit 1\n');
    chmodSync(path.join(stubDir, 'pg_dump'), 0o755);
    const run = runScript([], {
      BACKUP_DIR: backups,
      UPLOADS_DIR: uploads,
      PATH: `${stubDir}:${process.env.PATH ?? ''}`,
      POSTGRES_PASSWORD: 'synthetic',
    });
    expect(run.status).not.toBe(0);
    const status = readStatus(backups);
    expect(status.exit_code).not.toBe(0);
    expect(status.backend).toBe('postgresql');
    expect(status.manifest_sha256).toBeNull();
    expect(status.archive_sha256).toBeNull();
    expect(Number.isFinite(Date.parse(status.finished_at))).toBe(true);
    expect(readdirSync(backups).filter((f) => f.endsWith('.tar.gz'))).toEqual(
      []
    );
  });

  /** Resolve once `predicate` holds; reject after `timeoutMs` instead. */
  async function waitFor(predicate: () => boolean, timeoutMs: number) {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs)
        throw new Error(`condition not met within ${timeoutMs}ms`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  it('records a run killed mid-dump as a failure, replacing an earlier success', async () => {
    const { backups, uploads } = backupTree();
    const success = runScript([], {
      BACKUP_DIR: backups,
      UPLOADS_DIR: uploads,
      PATH: `${pgStubDir()}:${process.env.PATH ?? ''}`,
      POSTGRES_PASSWORD: 'synthetic',
    });
    expect(success.status, success.stdout + success.stderr).toBe(0);
    expect(readStatus(backups).exit_code).toBe(0);

    // Backup names have one-second resolution: keep the killed run from
    // colliding with the successful one above.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);

    // A pg_dump that blocks until killed, like Ctrl-C, `kill` or a job
    // timeout in the middle of the dump.
    const slowDir = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-pgslow-'));
    roots.push(slowDir);
    const started = path.join(slowDir, 'pg-dump-started');
    writeFileSync(
      path.join(slowDir, 'pg_dump'),
      `#!/bin/sh\ntouch "${started}"\nexec sleep 60\n`
    );
    chmodSync(path.join(slowDir, 'pg_dump'), 0o755);

    const child = spawn('bash', [SCRIPT], {
      env: {
        ...process.env,
        BACKUP_DIR: backups,
        UPLOADS_DIR: uploads,
        PATH: `${slowDir}:${process.env.PATH ?? ''}`,
        POSTGRES_PASSWORD: 'synthetic',
      },
      // Own process group, so the signal reaches the blocked pg_dump
      // too, exactly like a terminal Ctrl-C.
      detached: true,
      stdio: 'ignore',
    });
    try {
      await waitFor(() => existsSync(started), 10_000);
      process.kill(-child.pid!, 'SIGTERM');
      const exit = await new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve) =>
        child.on('exit', (code, signal) => resolve({ code, signal }))
      );
      // The shell records the interrupted status (128+15), not the
      // blocked dump's eventual 0.
      expect(exit).toEqual({ code: 143, signal: null });
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }

    const status = readStatus(backups);
    expect(status.exit_code).toBe(143);
    expect(status.manifest_sha256).toBeNull();
    expect(status.archive_sha256).toBeNull();
  }, 30_000);

  /**
   * A PATH directory whose `mv` (and optionally `rm`) fail when they target
   * the status file, like a full or read-only volume. It works as root too.
   */
  function brokenVolume(commands: Array<'mv' | 'rm'>) {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-broken-'));
    roots.push(dir);
    for (const command of commands) {
      const real = spawnSync('sh', ['-c', `command -v ${command}`], {
        encoding: 'utf8',
      }).stdout.trim();
      writeFileSync(
        path.join(dir, command),
        `#!/bin/sh\nfor a; do case "$a" in */backup-status.json) exit 1 ;; esac; done\nexec ${real} "$@"\n`
      );
      chmodSync(path.join(dir, command), 0o755);
    }
    return dir;
  }

  function runBackup(
    tree: ReturnType<typeof backupTree>,
    env: Record<string, string> = {},
    pathPrefix: string[] = []
  ) {
    return runScript([], {
      BACKUP_DIR: tree.backups,
      UPLOADS_DIR: tree.uploads,
      POSTGRES_PASSWORD: 'synthetic',
      PATH: [...pathPrefix, pgStubDir(), process.env.PATH ?? ''].join(':'),
      ...env,
    });
  }

  /** A successful run, then a pause past the one-second backup name. */
  function treeWithEarlierSuccess() {
    const tree = backupTree();
    const run = runBackup(tree);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    return tree;
  }

  function hook(root: string, body: string) {
    const file = path.join(root, 'after-dump-hook.sh');
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  }

  it('removes the previous success before the run does any work', () => {
    const tree = treeWithEarlierSuccess();
    const run = runBackup(tree, {
      BACKUP_AFTER_DUMP_HOOK: hook(
        tree.root,
        `[ ! -e "${statusPath(tree.backups)}" ] && echo NO-STATUS-MID-RUN`
      ),
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout).toContain('NO-STATUS-MID-RUN');
    expect(readStatus(tree.backups).exit_code).toBe(0);
  });

  it('exits non-zero and drops the old success when publication fails', () => {
    const tree = treeWithEarlierSuccess();
    const run = runBackup(tree, {}, [brokenVolume(['mv'])]);
    expect(run.status, run.stdout + run.stderr).toBe(1);
    expect(run.stderr).toContain('WARNING: could not publish backup status');
    expect(existsSync(statusPath(tree.backups))).toBe(false);
    expect(
      readdirSync(tree.backups).filter((f) => f.includes('.tmp.'))
    ).toEqual([]);
  });

  it('warns that an unremovable old status is not to be trusted', () => {
    const tree = treeWithEarlierSuccess();
    const run = runBackup(tree, {}, [brokenVolume(['mv', 'rm'])]);
    expect(run.status, run.stdout + run.stderr).toBe(1);
    expect(run.stderr).toContain('could not publish backup status');
    expect(run.stderr).toContain('could not remove the previous backup status');
  });

  it('keeps the backup failure code when publication also fails', () => {
    const tree = treeWithEarlierSuccess();
    const run = runBackup(
      tree,
      { BACKUP_AFTER_DUMP_HOOK: hook(tree.root, 'kill -TERM "$PPID"') },
      [brokenVolume(['mv'])]
    );
    expect(run.status, run.stdout + run.stderr).toBe(143);
    expect(run.stderr).toContain('could not publish backup status');
    expect(existsSync(statusPath(tree.backups))).toBe(false);
  });

  it('treats a directory at the status path as a failed publication', () => {
    const tree = backupTree();
    mkdirSync(statusPath(tree.backups));
    const run = runBackup(tree);
    expect(run.status, run.stdout + run.stderr).toBe(1);
    expect(run.stderr).toContain('could not publish backup status');
    expect(readdirSync(statusPath(tree.backups))).toEqual([]);
  });

  // Later verification also rejects a missing hash, so a failed run alone
  // proves nothing: the run must stop at the failed hash itself.
  it.each(['database.dump', 'media.bin', 'manifest.tsv'])(
    'stops and records no success when sha256sum fails on %s',
    (target) => {
      const tree = backupTree();
      const stubs = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-sha-'));
      roots.push(stubs);
      const calls = path.join(stubs, 'calls');
      const real = spawnSync('sh', ['-c', 'command -v sha256sum'], {
        encoding: 'utf8',
      }).stdout.trim();
      writeFileSync(
        path.join(stubs, 'sha256sum'),
        `#!/bin/sh\necho "$1" >> "${calls}"\ncase "$1" in */${target}) exit 1 ;; esac\nexec ${real} "$@"\n`
      );
      chmodSync(path.join(stubs, 'sha256sum'), 0o755);
      const run = runBackup(tree, {}, [stubs]);
      expect(run.status, run.stdout + run.stderr).not.toBe(0);
      const hashed = readFileSync(calls, 'utf8').trim().split('\n');
      expect(path.basename(hashed.at(-1)!)).toBe(target);
      expect(run.stderr).not.toContain('lacks manifest_sha256');
      expect(readStatus(tree.backups).exit_code).toBe(run.status);
      expect(
        readdirSync(tree.backups).filter((f) => f.endsWith('.tar.gz'))
      ).toEqual([]);
    }
  );
});
