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
 * its parents, and --prepare-restore must make them traversable.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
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
    // A root-run prepare may have chmodded ancestors; restore owner
    // modes that recursive removal needs when not running as root.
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
    'prepare dry-run prints the traverse fix for the top directory and its parent',
    () => {
      const { parent, extracted } = makeExtracted('dry-traverse');
      chmodSync(parent, 0o700);
      chmodSync(extracted, 0o700);
      const run = runScript(['--prepare-restore', extracted], {
        BACKUP_APP_USER: 'nobody',
        BACKUP_RESTORE_DRY_RUN: '1',
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      expect(run.stdout).toContain(
        `DRY-RUN: chown -R nobody ${extracted}/uploads`
      );
      expect(run.stdout).toContain(
        `DRY-RUN: chmod o+x ${realpathSync(parent)}`
      );
      expect(run.stdout).toContain(
        `DRY-RUN: chmod o+x ${realpathSync(extracted)}`
      );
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
    'real prepare as root makes a different app user able to traverse',
    () => {
      const { parent, extracted, uploads } = makeExtracted('root-prepare');
      chmodSync(parent, 0o700);
      chmodSync(extracted, 0o700);
      const prepare = runScript(['--prepare-restore', extracted], {
        BACKUP_APP_USER: 'nobody',
        BACKUP_APP_GROUP: undefined,
      });
      expect(prepare.status, prepare.stdout + prepare.stderr).toBe(0);
      expect(prepare.stdout).toContain(`chmod o+x ${realpathSync(parent)}`);
      expect(prepare.stdout).toContain(`chmod o+x ${realpathSync(extracted)}`);
      expect(statSync(parent).mode & 0o001).toBe(0o001);
      expect(statSync(extracted).mode & 0o001).toBe(0o001);
      expect(statSync(path.join(uploads, 'file.bin')).uid).toBe(nobodyUid);
      const verify = runScript(['--verify', extracted], {
        BACKUP_APP_USER: 'nobody',
      });
      expect(verify.status, verify.stdout + verify.stderr).toBe(0);
    }
  );
});
