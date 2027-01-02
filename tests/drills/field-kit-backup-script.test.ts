/**
 * field-kit-backup.sh portability and failure semantics (#136).
 *
 * The deployed backup container is Alpine (BusyBox ash, BusyBox cp/find), so
 * the script must be POSIX sh. These tests lint it as sh, run it under dash
 * and (when present) BusyBox ash, and prove a failed copy fails the backup.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';

const SCRIPT = path.join(process.cwd(), 'scripts/field-kit-backup.sh');
const HELPER = path.join(process.cwd(), 'scripts/ops/sqlite-backup.mjs');
const has = (tool: string) =>
  spawnSync(tool, ['--version']).error === undefined ||
  spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0;

function tree() {
  const root = mkdtempSync(path.join(tmpdir(), 'tsapi-drill-script-'));
  const dirs = {
    root,
    data: path.join(root, 'data'),
    uploads: path.join(root, 'uploads'),
    backups: path.join(root, 'backups'),
  };
  for (const d of [dirs.data, dirs.uploads, dirs.backups])
    mkdirSync(d, { recursive: true });
  const db = new Sqlite(path.join(dirs.data, 'field-kit.db'));
  db.exec(
    "CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1); CREATE TABLE files (storage_key TEXT, is_active INTEGER); INSERT INTO files VALUES ('a.bin', 1);"
  );
  db.close();
  writeFileSync(path.join(dirs.uploads, 'a.bin'), 'bytes');
  return dirs;
}

function run(shell: string[], dirs: ReturnType<typeof tree>, extra = {}) {
  return spawnSync(shell[0]!, [...shell.slice(1), SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      BACKUP_DIR: dirs.backups,
      DATA_DIR: dirs.data,
      UPLOADS_DIR: dirs.uploads,
      TILES_DIR: path.join(dirs.root, 'no-tiles'),
      SQLITE_BACKUP_HELPER: HELPER,
      ...extra,
    },
  });
}

const leftovers = (dirs: ReturnType<typeof tree>) =>
  readdirSync(dirs.backups).filter(
    (f) => f.startsWith('fieldkit_backup_') || f.startsWith('.partial')
  );

const archives = (dirs: ReturnType<typeof tree>) =>
  readdirSync(dirs.backups).filter((f) => f.endsWith('.tar.gz'));

describe('field-kit-backup.sh is POSIX sh (#136)', () => {
  it('has a sh shebang and no bash-only constructs', () => {
    const text = execFileSync('cat', [SCRIPT], { encoding: 'utf8' });
    expect(text.split('\n')[0]).toBe('#!/bin/sh');
    const code = text
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    expect(code).not.toMatch(
      /cp --parents|\[\[|<<<|\bfunction\b|\$\{[^}]*\/\/|&>/
    );
  });

  it('parses under dash', () => {
    expect(spawnSync('dash', ['-n', SCRIPT]).status).toBe(0);
  });

  it.skipIf(!has('shellcheck'))('passes shellcheck -s sh', () => {
    const r = spawnSync('shellcheck', ['-s', 'sh', SCRIPT], {
      encoding: 'utf8',
    });
    expect({ status: r.status, out: r.stdout }).toEqual({ status: 0, out: '' });
  });

  it('runs end to end under dash', () => {
    const dirs = tree();
    const r = run(['dash'], dirs);
    expect(r.status, r.stderr).toBe(0);
    expect(archives(dirs)).toHaveLength(1);
  });

  it.skipIf(!has('busybox'))('runs end to end under BusyBox ash', () => {
    const dirs = tree();
    const r = run(['busybox', 'sh'], dirs);
    expect(r.status, r.stderr).toBe(0);
    expect(archives(dirs)).toHaveLength(1);
  });

  it('fails, and writes no archive, when the database copy fails', () => {
    const dirs = tree();
    const r = run(['sh'], dirs, {
      SQLITE_BACKUP_HELPER: path.join(dirs.root, 'missing-helper.mjs'),
    });
    expect(r.status).not.toBe(0);
    expect(archives(dirs)).toHaveLength(0);
    expect(leftovers(dirs)).toEqual([]);
  });

  it('removes the unpacked backup when compression fails', () => {
    const dirs = tree();
    const stubs = path.join(dirs.root, 'stubs');
    mkdirSync(stubs);
    writeFileSync(path.join(stubs, 'tar'), '#!/bin/sh\nexit 1\n');
    chmodSync(path.join(stubs, 'tar'), 0o755);
    const r = run(['sh'], dirs, { PATH: `${stubs}:${process.env.PATH}` });
    expect(r.status).not.toBe(0);
    expect(r.stdout).toContain('Compressing backup...');
    expect(leftovers(dirs)).toEqual([]);
  });

  it('fails when a database row references a storage key that is not in the backup', () => {
    const dirs = tree();
    const db = new Sqlite(path.join(dirs.data, 'field-kit.db'));
    db.exec("INSERT INTO files VALUES ('deleted-after-snapshot.bin', 1)");
    db.close();
    const r = run(['sh'], dirs);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('deleted-after-snapshot.bin');
    expect(archives(dirs)).toHaveLength(0);
    expect(leftovers(dirs)).toEqual([]);
  });

  it('fails when the uploads directory is absent but the database references media', () => {
    const dirs = tree();
    const r = run(['sh'], dirs, {
      UPLOADS_DIR: path.join(dirs.root, 'no-such-uploads'),
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('a.bin');
  });

  it('retention never touches payload files inside a completed backup', () => {
    const dirs = tree();
    const payload = path.join(
      dirs.uploads,
      '.partial-fieldkit_backup_payload.bin'
    );
    writeFileSync(payload, 'payload');
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    utimesSync(payload, old, old);
    const keep = { BACKUP_COMPRESSION: 'false' };
    expect(run(['sh'], dirs, keep).status).toBe(0);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1100);
    expect(run(['sh'], dirs, keep).status).toBe(0);
    const backups = readdirSync(dirs.backups).filter((f) =>
      f.startsWith('fieldkit_backup_')
    );
    expect(backups).toHaveLength(2);
    for (const b of backups)
      expect(
        existsSync(
          path.join(
            dirs.backups,
            b,
            dirs.uploads,
            '.partial-fieldkit_backup_payload.bin'
          )
        )
      ).toBe(true);
  });

  it('removes stale hidden temp files at the top level', () => {
    const dirs = tree();
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    for (const name of [
      '.fieldkit_backup_old.list',
      '.fieldkit_backup_old.keys',
    ]) {
      const f = path.join(dirs.backups, name);
      writeFileSync(f, 'x');
      utimesSync(f, old, old);
    }
    expect(run(['sh'], dirs).status).toBe(0);
    expect(
      readdirSync(dirs.backups).filter(
        (f) => f.endsWith('.list') || f.endsWith('.keys')
      )
    ).toEqual([]);
  });

  it('removes stale hidden .partial- leftovers on the retention pass', () => {
    const dirs = tree();
    const stale = path.join(
      dirs.backups,
      '.partial-fieldkit_backup_old.tar.gz'
    );
    writeFileSync(stale, 'x');
    const old = new Date(Date.now() - 30 * 24 * 3600 * 1000);
    utimesSync(stale, old, old);
    const r = run(['sh'], dirs);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(stale)).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)(
    'fails, and writes no archive, when an upload cannot be copied',
    () => {
      const dirs = tree();
      const locked = path.join(dirs.uploads, 'locked.bin');
      writeFileSync(locked, 'secret');
      chmodSync(locked, 0o000);
      try {
        const r = run(['sh'], dirs);
        expect(r.status).not.toBe(0);
        expect(archives(dirs)).toHaveLength(0);
        expect(leftovers(dirs)).toEqual([]);
        expect(existsSync(path.join(dirs.backups))).toBe(true);
      } finally {
        chmodSync(locked, 0o600);
      }
    }
  );
});

describe('field-kit-backup.sh status file (#143 S19)', () => {
  const readStatus = (dirs: ReturnType<typeof tree>) =>
    JSON.parse(
      readFileSync(path.join(dirs.backups, 'backup-status.json'), 'utf8')
    );

  it('writes an atomic, content-free status on success', () => {
    const dirs = tree();
    const r = run(['sh'], dirs);
    expect(r.status, r.stderr).toBe(0);
    const text = readFileSync(
      path.join(dirs.backups, 'backup-status.json'),
      'utf8'
    );
    const status = JSON.parse(text);
    expect(Object.keys(status).sort()).toEqual([
      'archive_sha256',
      'backend',
      'exit_code',
      'finished_at',
      'manifest_sha256',
      'schema_version',
    ]);
    expect(status.backend).toBe('field-kit');
    expect(status.exit_code).toBe(0);
    expect(Number.isFinite(Date.parse(status.finished_at))).toBe(true);
    const archive = archives(dirs)[0] as string;
    expect(status.archive_sha256).toBe(
      createHash('sha256')
        .update(readFileSync(path.join(dirs.backups, archive)))
        .digest('hex')
    );
    expect(status.manifest_sha256).toMatch(/^[0-9a-f]{64}$/);
    // No storage key, upload path or content reaches the status.
    expect(text).not.toContain('a.bin');
    expect(text).not.toContain(dirs.uploads);
    expect(
      readdirSync(dirs.backups).filter((f) => f.includes('.tmp.'))
    ).toEqual([]);
  });

  it('records a failed run with the failing exit code', () => {
    const dirs = tree();
    const r = run(['sh'], dirs, {
      SQLITE_BACKUP_HELPER: path.join(dirs.root, 'missing-helper.mjs'),
    });
    expect(r.status).not.toBe(0);
    const status = readStatus(dirs);
    expect(status.exit_code).toBe(r.status);
    expect(status.backend).toBe('field-kit');
    expect(status.manifest_sha256).toBeNull();
    expect(status.archive_sha256).toBeNull();
    expect(archives(dirs)).toHaveLength(0);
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

  it('records a run killed by a signal as a failure, not a success', async () => {
    const dirs = tree();
    const marker = path.join(dirs.root, 'helper-started');
    const helper = path.join(dirs.root, 'slow-helper.mjs');
    writeFileSync(
      helper,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, '');\nsetTimeout(() => {}, 60_000);\n`
    );
    const child = spawn('sh', [SCRIPT], {
      env: {
        ...process.env,
        BACKUP_DIR: dirs.backups,
        DATA_DIR: dirs.data,
        UPLOADS_DIR: dirs.uploads,
        TILES_DIR: path.join(dirs.root, 'no-tiles'),
        SQLITE_BACKUP_HELPER: helper,
      },
      // Own process group, so the signal reaches the blocked helper too.
      detached: true,
      stdio: 'ignore',
    });
    try {
      await waitFor(() => existsSync(marker), 10_000);
      process.kill(-child.pid!, 'SIGTERM');
      const exit = await new Promise<{
        code: number | null;
        signal: string | null;
      }>((resolve) =>
        child.on('exit', (code, signal) => resolve({ code, signal }))
      );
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
    expect(readStatus(dirs).exit_code).toBe(143);
    expect(archives(dirs)).toHaveLength(0);
  }, 30_000);

  /**
   * A PATH directory whose `mv` (and optionally `rm`) fail when they target
   * the status file, like a full or read-only volume. It works as root too.
   */
  function brokenVolume(commands: Array<'mv' | 'rm'>) {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-broken-'));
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

  const withPath = (stubs: string) => ({
    PATH: `${stubs}:${process.env.PATH ?? ''}`,
  });

  /** A tree holding a successful status from an earlier run. */
  function treeWithEarlierSuccess() {
    const dirs = tree();
    mkdirSync(dirs.backups, { recursive: true });
    writeFileSync(
      path.join(dirs.backups, 'backup-status.json'),
      JSON.stringify({ exit_code: 0, finished_at: new Date().toISOString() })
    );
    return dirs;
  }
  const hasStatus = (dirs: ReturnType<typeof tree>) =>
    existsSync(path.join(dirs.backups, 'backup-status.json'));

  it('exits non-zero and drops the old success when publication fails', () => {
    const dirs = treeWithEarlierSuccess();
    const r = run(['sh'], dirs, withPath(brokenVolume(['mv'])));
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain('WARNING: could not publish backup status');
    expect(hasStatus(dirs)).toBe(false);
    expect(
      readdirSync(dirs.backups).filter((f) => f.includes('.tmp.'))
    ).toEqual([]);
  });

  it('warns that an unremovable old status is not to be trusted', () => {
    const dirs = treeWithEarlierSuccess();
    const r = run(['sh'], dirs, withPath(brokenVolume(['mv', 'rm'])));
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain('could not publish backup status');
    expect(r.stderr).toContain('could not remove the previous backup status');
  });

  it('keeps the backup failure code when publication also fails', () => {
    const dirs = treeWithEarlierSuccess();
    const helper = path.join(dirs.root, 'failing-helper.mjs');
    writeFileSync(helper, 'process.exit(7);\n');
    const r = run(['sh'], dirs, {
      ...withPath(brokenVolume(['mv'])),
      SQLITE_BACKUP_HELPER: helper,
    });
    expect(r.status, r.stderr).toBe(7);
    expect(r.stderr).toContain('could not publish backup status');
    expect(hasStatus(dirs)).toBe(false);
  });

  it('treats a directory at the status path as a failed publication', () => {
    const dirs = tree();
    const statusDir = path.join(dirs.backups, 'backup-status.json');
    mkdirSync(statusDir, { recursive: true });
    const r = run(['sh'], dirs);
    expect(r.status, r.stderr).toBe(1);
    expect(r.stderr).toContain('could not publish backup status');
    expect(readdirSync(statusDir)).toEqual([]);
  });

  it('removes the previous success before the run does any work', () => {
    const dirs = treeWithEarlierSuccess();
    const statusFile = path.join(dirs.backups, 'backup-status.json');
    const marker = path.join(dirs.root, 'no-status-mid-run');
    const helper = path.join(dirs.root, 'probing-helper.mjs');
    writeFileSync(
      helper,
      [
        "import { spawnSync } from 'node:child_process';",
        "import { existsSync, writeFileSync } from 'node:fs';",
        `if (!existsSync(${JSON.stringify(statusFile)}))`,
        `  writeFileSync(${JSON.stringify(marker)}, '');`,
        `const args = [${JSON.stringify(HELPER)}, ...process.argv.slice(2)];`,
        "const r = spawnSync(process.execPath, args, { stdio: 'inherit' });",
        'process.exit(r.status ?? 1);',
      ].join('\n')
    );
    const r = run(['sh'], dirs, { SQLITE_BACKUP_HELPER: helper });
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(marker)).toBe(true);
    expect(hasStatus(dirs)).toBe(true);
  });

  it('resolves relative backup and status paths from the start directory', () => {
    const dirs = treeWithEarlierSuccess();
    const statusFile = path.join(dirs.root, 'status.json');
    writeFileSync(statusFile, '{"exit_code":0}');
    const r = spawnSync('sh', [SCRIPT], {
      cwd: dirs.root,
      encoding: 'utf8',
      env: {
        ...process.env,
        BACKUP_DIR: path.relative(dirs.root, dirs.backups),
        BACKUP_STATUS_FILE: 'status.json',
        DATA_DIR: dirs.data,
        UPLOADS_DIR: dirs.uploads,
        TILES_DIR: path.join(dirs.root, 'no-tiles'),
        SQLITE_BACKUP_HELPER: HELPER,
      },
    });
    expect(r.status, r.stderr).toBe(0);
    const status = JSON.parse(readFileSync(statusFile, 'utf8'));
    expect(status.archive_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(existsSync(path.join(dirs.backups, 'status.json'))).toBe(false);
  });

  it('records no success when sha256sum fails on the archive', () => {
    const dirs = treeWithEarlierSuccess();
    const stubs = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-sha-'));
    const real = spawnSync('sh', ['-c', 'command -v sha256sum'], {
      encoding: 'utf8',
    }).stdout.trim();
    writeFileSync(
      path.join(stubs, 'sha256sum'),
      `#!/bin/sh\ncase "$1" in *.tar.gz) exit 1 ;; esac\nexec ${real} "$@"\n`
    );
    chmodSync(path.join(stubs, 'sha256sum'), 0o755);
    const r = run(['sh'], dirs, {
      PATH: `${stubs}:${process.env.PATH ?? ''}`,
    });
    expect(r.status, r.stderr).not.toBe(0);
    const status = JSON.parse(
      readFileSync(path.join(dirs.backups, 'backup-status.json'), 'utf8')
    );
    expect(status.exit_code).toBe(r.status);
  });
});

describe('field-kit-backup.sh lists maps and leaves them out (#495)', () => {
  const MAP_BYTES = 'map-bytes-sentinel';

  /** Map files as an operator could copy them in: path to content. */
  const MAPS: Record<string, string> = {
    'mbtiles/region.mbtiles': MAP_BYTES.repeat(5000),
    'mbtiles/with space and ünïcode.mbtiles': MAP_BYTES,
    'mbtiles/ leading, back\\slash and\ttab.mbtiles': MAP_BYTES,
    'mbtiles/half.mbtiles.part': `${MAP_BYTES}-half`,
    'styles/plain/style.json': `{"name":"${MAP_BYTES}"}`,
    'fonts/Noto Sans/0-255.pbf': '',
    '-dash.txt': MAP_BYTES,
    '.hidden': MAP_BYTES,
  };

  function treeWithMaps(maps = MAPS) {
    const dirs = tree();
    const tiles = path.join(dirs.root, 'tiles');
    mkdirSync(tiles);
    for (const [rel, content] of Object.entries(maps)) {
      mkdirSync(path.dirname(path.join(tiles, rel)), { recursive: true });
      writeFileSync(path.join(tiles, rel), content);
    }
    return { ...dirs, tiles };
  }

  const listOf = (maps: Record<string, string>) =>
    Object.entries(maps)
      .map(([rel, content]) => `${Buffer.byteLength(content)}\t${rel}`)
      .sort();

  /** The one finished backup, unpacked when it is an archive. */
  function openBackup(dirs: ReturnType<typeof tree>) {
    const [name, ...others] = leftovers(dirs);
    expect(others).toEqual([]);
    if (!name!.endsWith('.tar.gz')) return path.join(dirs.backups, name!);
    const out = mkdtempSync(path.join(dirs.root, 'unpacked-'));
    execFileSync('tar', ['-xzf', path.join(dirs.backups, name!), '-C', out]);
    return path.join(out, name!.replace(/\.tar\.gz$/, ''));
  }

  const readList = (backup: string) =>
    readFileSync(path.join(backup, 'tiles_manifest.txt'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .sort();

  // Uploads keep their absolute path under the archive root.
  const uploadsRoot = tmpdir().split(path.sep)[1]!;

  /** Neither a tiles entry nor the bytes of a map, wherever they are. */
  function expectNoMaps(backup: string) {
    expect(readdirSync(backup).sort()).toEqual(
      [
        'backup_info.json',
        'data',
        'tiles_manifest.txt',
        uploadsRoot,
        'uploads_manifest.txt',
      ].sort()
    );
    expect(spawnSync('grep', ['-rlF', MAP_BYTES, backup]).status).toBe(1);
  }

  /** A PATH directory with one stub per command, run as `sh`. */
  function stubbed(stubs: Record<string, string>) {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-tiles-'));
    for (const [command, body] of Object.entries(stubs)) {
      const real = spawnSync('sh', ['-c', `command -v ${command}`], {
        encoding: 'utf8',
      }).stdout.trim();
      writeFileSync(
        path.join(dir, command),
        `#!/bin/sh\nREAL=${real}\n${body}\n`
      );
      chmodSync(path.join(dir, command), 0o755);
    }
    return { PATH: `${dir}:${process.env.PATH ?? ''}` };
  }

  function expectFailedRun(
    r: ReturnType<typeof run>,
    dirs: ReturnType<typeof tree>
  ) {
    expect(r.status).not.toBe(0);
    expect(leftovers(dirs)).toEqual([]);
    const status = JSON.parse(
      readFileSync(path.join(dirs.backups, 'backup-status.json'), 'utf8')
    );
    expect(status.exit_code).toBe(r.status);
    expect(status.archive_sha256).toBeNull();
  }

  it.each(['true', 'false'])(
    'holds the complete list and no map (compression %s)',
    (compression) => {
      const dirs = treeWithMaps();
      const r = run(['sh'], dirs, {
        TILES_DIR: dirs.tiles,
        BACKUP_COMPRESSION: compression,
      });
      expect(r.status, r.stderr).toBe(0);
      const backup = openBackup(dirs);
      expectNoMaps(backup);
      expect(readList(backup)).toEqual(listOf(MAPS));
    }
  );

  it.skipIf(!has('busybox'))('does the same with the BusyBox tools', () => {
    const dirs = treeWithMaps();
    const tools = mkdtempSync(path.join(tmpdir(), 'tsapi-backup-busybox-'));
    const busybox = spawnSync('sh', ['-c', 'command -v busybox'], {
      encoding: 'utf8',
    }).stdout.trim();
    for (const tool of [
      'find',
      'grep',
      'stat',
      'cp',
      'mv',
      'tar',
      'du',
      'dirname',
    ])
      symlinkSync(busybox, path.join(tools, tool));
    const r = run([busybox, 'sh'], dirs, {
      TILES_DIR: dirs.tiles,
      PATH: `${tools}:${process.env.PATH ?? ''}`,
    });
    expect(r.status, r.stderr).toBe(0);
    const backup = openBackup(dirs);
    expectNoMaps(backup);
    expect(readList(backup)).toEqual(listOf(MAPS));
  });

  it('lists a link to a file with its size, and marks any other link', () => {
    const dirs = treeWithMaps({ 'mbtiles/a.mbtiles': MAP_BYTES });
    symlinkSync('a.mbtiles', path.join(dirs.tiles, 'mbtiles/b.mbtiles'));
    symlinkSync('/nonexistent/c', path.join(dirs.tiles, 'mbtiles/c.mbtiles'));
    symlinkSync('mbtiles', path.join(dirs.tiles, 'folder'));
    const r = run(['sh'], dirs, { TILES_DIR: dirs.tiles });
    expect(r.status, r.stderr).toBe(0);
    const backup = openBackup(dirs);
    expectNoMaps(backup);
    expect(readList(backup)).toEqual(
      [
        `${MAP_BYTES.length}\tmbtiles/a.mbtiles`,
        `${MAP_BYTES.length}\tmbtiles/b.mbtiles`,
        'link\tmbtiles/c.mbtiles',
        'link\tfolder',
      ].sort()
    );
  });

  it('succeeds with an empty list when tiles is empty or missing', () => {
    const empty = treeWithMaps({});
    const missing = tree();
    for (const [dirs, tiles] of [
      [empty, empty.tiles],
      [missing, path.join(missing.root, 'no-tiles')],
    ] as const) {
      const r = run(['sh'], dirs, { TILES_DIR: tiles });
      expect(r.status, r.stderr).toBe(0);
      const backup = openBackup(dirs);
      expectNoMaps(backup);
      expect(readList(backup)).toEqual([]);
    }
  });

  it('fails when the search of tiles stops part way', () => {
    const dirs = treeWithMaps();
    const r = run(['sh'], dirs, {
      TILES_DIR: dirs.tiles,
      ...stubbed({
        find: `"$REAL" "$@"\ncode=$?\n[ "$PWD" != '${dirs.tiles}' ] || exit 1\nexit $code`,
      }),
    });
    expectFailedRun(r, dirs);
    expect(r.stderr).toContain('ERROR: could not list every file');
  });

  it('fails when the size of a map cannot be read', () => {
    const dirs = treeWithMaps();
    const r = run(['sh'], dirs, {
      TILES_DIR: dirs.tiles,
      ...stubbed({
        stat: 'for a; do case "$a" in *region.mbtiles) exit 1 ;; esac; done\nexec "$REAL" "$@"',
      }),
    });
    expectFailedRun(r, dirs);
    expect(r.stderr).toContain('mbtiles/region.mbtiles');
  });

  it('fails on a name the list cannot hold on one line', () => {
    const dirs = treeWithMaps({
      'mbtiles/two\nlines.mbtiles': MAP_BYTES,
      // Both halves exist as files of their own: no size lookup fails.
      'mbtiles/two': MAP_BYTES,
      'lines.mbtiles': MAP_BYTES,
    });
    const r = run(['sh'], dirs, { TILES_DIR: dirs.tiles });
    expectFailedRun(r, dirs);
    expect(r.stderr).toContain('line break');
  });

  it.skipIf(process.getuid?.() === 0)(
    'fails when a folder in tiles cannot be read',
    () => {
      const dirs = treeWithMaps();
      const locked = path.join(dirs.tiles, 'styles');
      chmodSync(locked, 0o000);
      try {
        const r = run(['sh'], dirs, { TILES_DIR: dirs.tiles });
        expectFailedRun(r, dirs);
      } finally {
        chmodSync(locked, 0o700);
      }
    }
  );
});
