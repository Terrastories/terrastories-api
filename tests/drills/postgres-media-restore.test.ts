/**
 * Restore drill, Node/PostgreSQL media (#136, slice S13).
 *
 * Runs the real scripts/backup.sh (pg_dump + uploads + manifest archive)
 * against a migrated, seeded PostgreSQL database and uploads tree, wipes
 * the live uploads, pg_restores the dumped database into a fresh database,
 * verifies the manifest and the app-user boundary (--prepare-restore hands
 * the uploads to the app user; --verify proves it can read them), and reads
 * the media back byte-identical through the app. Runs only with
 * DRILL_POSTGRES_URL naming a dedicated *test*
 * database, ALLOW_POSTGRES_TEST_RESET=true and pg_dump/pg_restore on PATH
 * (the restore-drills CI job provides all three); otherwise skipped, or
 * failed when DRILL_REQUIRE_POSTGRES=true.
 *
 * The drill never resets the DRILL_POSTGRES_URL database itself: it derives
 * its own source and restore databases from it, so it can run concurrently
 * with postgres-restore.test.ts, which resets the base database.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { applyPostRestorePostgres } from '../../scripts/ops/post-restore.js';
import { createPostgresClient } from '../../src/db/index.js';
import { createHonoApp } from '../../src/hono-app.js';
import { createLocalStorage } from '../../src/node-storage.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { MediaCleanupCoordinator } from '../../src/services/media-cleanup.service.js';
import { rawUploadRequest } from '../helpers/raw-upload.js';
import { makeServerSecret } from '../hono/auth-test-utils.js';
import {
  DRILL_ACCOUNTS,
  DRILL_KEY,
  FILE_IDS,
  migrationVersion,
  seedDrillDataset,
  writeDrillReport,
  type DrillDb,
  type DrillIds,
} from './drill-helpers.js';

const ORIGIN = 'https://drill.example.test';
const SCRIPT = path.join(process.cwd(), 'scripts/backup.sh');
const PNG_A = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);
const PNG_B = Uint8Array.from([...PNG_A, 1]);
const UPLOAD_BYTES = Uint8Array.from([...PNG_A, 7, 7]);
const SECRET_SENTINEL = 'drill-secret-sentinel-do-not-archive';
const sha256 = (bytes: Uint8Array | Buffer) =>
  createHash('sha256').update(bytes).digest('hex');

/** The user running the drill: the app-user stand-in for verify/prepare. */
const currentUser =
  spawnSync('id', ['-un'], { encoding: 'utf8' }).stdout.trim() ||
  String(process.getuid?.() ?? '');
const nobodyExists =
  spawnSync('id', ['nobody'], { encoding: 'utf8' }).status === 0;

const url = process.env.DRILL_POSTGRES_URL;

function skipReason(): string | undefined {
  if (!url) return 'DRILL_POSTGRES_URL is not set';
  if (process.env.ALLOW_POSTGRES_TEST_RESET !== 'true')
    return 'ALLOW_POSTGRES_TEST_RESET is not true';
  const name = new URL(url).pathname.replace(/^\//, '');
  if (!name.includes('test'))
    return `database "${name}" is not a dedicated test database`;
  for (const tool of ['pg_dump', 'pg_restore'])
    if (spawnSync(tool, ['--version']).status !== 0)
      return `${tool} is not on PATH`;
  return undefined;
}

const reason = skipReason();
if (reason) console.warn(`[restore-drill:postgres-media] skipped: ${reason}`);

describe('PostgreSQL backup production wiring (#136)', () => {
  it('mounts the uploads volume read-only into the backup service', () => {
    const compose = readFileSync(
      path.join(process.cwd(), 'docker-compose.prod.yml'),
      'utf8'
    );
    expect(compose).toContain('uploads_data:/app/uploads:ro');
    expect(compose).toContain('UPLOADS_DIR=/app/uploads');
  });

  it('derives the backup target from the same DATABASE_URL_PROD/TLS selection as the API', () => {
    const compose = readFileSync(
      path.join(process.cwd(), 'docker-compose.prod.yml'),
      'utf8'
    );
    // An external DATABASE_URL_PROD must be dumped (with its TLS policy),
    // never the bundled db beside the live uploads volume.
    expect(compose).toContain(
      'BACKUP_DATABASE_URL=${DATABASE_URL_PROD:-postgresql://terrastories:${POSTGRES_PASSWORD}@db:5432/terrastories}'
    );
    expect(compose).toContain('DATABASE_SSL=${DATABASE_SSL:?');
    expect(compose).not.toContain('POSTGRES_HOST=db');
  });
});

if (reason && process.env.DRILL_REQUIRE_POSTGRES === 'true') {
  describe('PostgreSQL media restore drill prerequisites (required in CI)', () => {
    it('are present', () => {
      throw new Error(`PostgreSQL media restore drill cannot run: ${reason}`);
    });
  });
}

async function buildApp(db: DrillDb, uploadsRoot: string) {
  const storage = await createLocalStorage(uploadsRoot);
  return createHonoApp({
    repository: new HonoFoundationRepository(db),
    serverSecret: makeServerSecret(),
    secureCookies: false,
    publicOrigin: ORIGIN,
    corsOrigins: [],
    storage,
    mediaCleanup: new MediaCleanupCoordinator(db, storage),
  });
}

async function login(
  app: ReturnType<typeof createHonoApp>,
  email: string,
  slug: string
): Promise<string> {
  const res = await app.request(`${ORIGIN}/v2/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      identifier: email,
      derivedKey: DRILL_KEY,
      communitySlug: slug,
    }),
  });
  expect(res.status).toBe(200);
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
}

/** A URL with the password blanked: secrets travel as PGPASSWORD, never argv. */
function bare(u: URL): string {
  const copy = new URL(u.toString());
  copy.password = '';
  return copy.toString();
}

describe.skipIf(Boolean(reason))(
  `PostgreSQL backup/media restore drill (#136)${reason ? ` [skipped: ${reason}]` : ''}`,
  () => {
    const root = mkdtempSync(path.join(tmpdir(), 'tsapi-drill-pg-media-'));
    const liveUploads = path.join(root, 'uploads');
    const backups = path.join(root, 'backups');
    let sourceUrl!: URL;
    let mediaSourceName = '';
    let restoreName = '';
    let toolEnv: NodeJS.ProcessEnv = {};
    /** Connected to the DRILL_POSTGRES_URL database: creates/drops the drill's own databases. */
    let admin!: ReturnType<typeof createPostgresClient>;
    let source!: ReturnType<typeof createPostgresClient>;
    let restored: ReturnType<typeof createPostgresClient> | undefined;
    let ids!: DrillIds;
    let mediaId = '';
    let archiveName = '';
    let backupMs = 0;

    const runScript = (args: string[], env: NodeJS.ProcessEnv = {}) =>
      spawnSync('bash', [SCRIPT, ...args], {
        encoding: 'utf8',
        env: {
          ...process.env,
          BACKUP_APP_USER: currentUser,
          ...env,
        },
      });

    /** Environment for a real backup.sh run against the drill's source database. */
    const backupEnv = (dir: string): NodeJS.ProcessEnv => ({
      ...process.env,
      BACKUP_DIR: dir,
      UPLOADS_DIR: liveUploads,
      POSTGRES_HOST: sourceUrl.hostname,
      POSTGRES_PORT: sourceUrl.port || '5432',
      POSTGRES_USER: decodeURIComponent(sourceUrl.username),
      POSTGRES_DB: mediaSourceName,
      POSTGRES_PASSWORD: decodeURIComponent(sourceUrl.password),
      BACKUP_RETENTION_DAYS: '7',
    });

    /** Extract the archive under root/<label>; returns the backup dir inside. */
    function extractTo(label: string): string {
      const dir = path.join(root, label);
      mkdirSync(dir, { recursive: true });
      const tar = spawnSync(
        'tar',
        ['-xzf', path.join(backups, archiveName), '-C', dir],
        { encoding: 'utf8' }
      );
      expect(tar.status, tar.stderr).toBe(0);
      return path.join(dir, archiveName.replace(/\.tar\.gz$/, ''));
    }

    beforeAll(async () => {
      const baseUrl = new URL(url!);
      const baseName = baseUrl.pathname.replace(/^\//, '');
      mediaSourceName = `${baseName}_media_src`;
      restoreName = `${baseName}_media_drill`;
      expect(mediaSourceName.length).toBeLessThan(64);
      expect(restoreName.length).toBeLessThan(64);
      toolEnv = {
        ...process.env,
        PGPASSWORD: decodeURIComponent(baseUrl.password),
      };
      for (const d of [liveUploads, backups]) mkdirSync(d, { recursive: true });

      // Own source database: resetting the shared DRILL_POSTGRES_URL database
      // races postgres-restore.test.ts, which resets it concurrently.
      admin = createPostgresClient(baseUrl.toString(), { max: 1 });
      await admin.unsafe(`DROP DATABASE IF EXISTS "${mediaSourceName}"`);
      await admin.unsafe(`CREATE DATABASE "${mediaSourceName}"`);
      sourceUrl = new URL(baseUrl.toString());
      sourceUrl.pathname = `/${mediaSourceName}`;

      source = createPostgresClient(sourceUrl.toString(), { max: 2 });
      await source.unsafe('DROP SCHEMA IF EXISTS drizzle CASCADE');
      await source.unsafe('DROP SCHEMA IF EXISTS public CASCADE');
      await source.unsafe('CREATE SCHEMA public');
      const orm = drizzle(source);
      await migrate(orm, { migrationsFolder: 'src/db/migrations/postgres' });
      ids = await seedDrillDataset(orm);

      // Bytes for the seeded files rows, then one app-uploaded media file.
      for (const [communityId, bytes] of [
        [ids.alpha, PNG_A],
        [ids.beta, PNG_B],
      ] as const) {
        const dir = path.join(liveUploads, `communities/${communityId}`);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, 'story.png'), bytes);
      }
      const app = await buildApp(orm, liveUploads);
      const cookie = await login(
        app,
        DRILL_ACCOUNTS.editorAlpha,
        'drill-alpha'
      );
      const raw = rawUploadRequest({
        filename: 'photo.png',
        contentType: 'image/png',
        bytes: UPLOAD_BYTES,
      });
      const upload = await app.request(`${ORIGIN}/v2/media${raw.search}`, {
        method: 'POST',
        headers: { ...raw.headers, cookie },
        body: raw.body,
      });
      expect(upload.status).toBe(201);
      mediaId = ((await upload.json()) as { data: { id: string } }).data.id;

      // Secret/env strays inside the uploads tree: never archived
      // (including forms the old filter missed: prod.env.local, uppercase).
      writeFileSync(path.join(liveUploads, '.env.production'), SECRET_SENTINEL);
      writeFileSync(path.join(liveUploads, '.envrc'), SECRET_SENTINEL);
      writeFileSync(path.join(liveUploads, 'prod.env.local'), SECRET_SENTINEL);
      writeFileSync(
        path.join(liveUploads, `communities/${ids.alpha}/tls.key`),
        SECRET_SENTINEL
      );
      writeFileSync(
        path.join(liveUploads, `communities/${ids.alpha}/TLS.KEY`),
        SECRET_SENTINEL
      );
      writeFileSync(path.join(liveUploads, 'api-secret.txt'), SECRET_SENTINEL);

      // pg_dump/pg_restore must match the server major version.
      const clientMajor = Number(
        /(\d+)/.exec(
          spawnSync('pg_dump', ['--version'], {
            encoding: 'utf8',
            env: toolEnv,
          }).stdout.replace('pg_dump (PostgreSQL) ', '')
        )?.[1]
      );
      const serverMajor = Math.floor(
        Number(
          (await source.unsafe('SHOW server_version_num'))[0]!
            .server_version_num
        ) / 10000
      );
      expect(clientMajor).toBe(serverMajor);

      const started = Date.now();
      const run = spawnSync('bash', [SCRIPT], {
        encoding: 'utf8',
        env: backupEnv(backups),
      });
      backupMs = Date.now() - started;
      expect(run.status, run.stdout + run.stderr).toBe(0);
      archiveName =
        readdirSync(backups).find((f) => f.endsWith('.tar.gz')) ?? '';
      expect(archiveName).toMatch(/^terrastories_backup_\d{8}_\d{6}\.tar\.gz$/);
    }, 180_000);

    afterAll(async () => {
      await restored?.end();
      await source?.end();
      if (admin) {
        await admin.unsafe(`DROP DATABASE IF EXISTS "${restoreName}"`);
        await admin.unsafe(`DROP DATABASE IF EXISTS "${mediaSourceName}"`);
        await admin.end();
      }
      rmSync(root, { recursive: true, force: true });
    }, 120_000);

    it('archive holds dump, uploads and manifest, without secret/env files', () => {
      expect(statSync(path.join(backups, archiveName)).mode & 0o777).toBe(
        0o600
      );
      const base = archiveName.replace(/\.tar\.gz$/, '');
      // Loose dumps kept for compatibility.
      expect(existsSync(path.join(backups, `${base}.sql.custom`))).toBe(true);
      expect(existsSync(path.join(backups, `${base}.sql.gz`))).toBe(true);

      const listing = spawnSync(
        'tar',
        ['-tzf', path.join(backups, archiveName)],
        {
          encoding: 'utf8',
        }
      ).stdout.split('\n');
      const uploadedPath = `uploads/communities/${ids.alpha}/media/${mediaId}`;
      expect(listing.some((l) => l.endsWith('/database.dump'))).toBe(true);
      expect(listing.some((l) => l.endsWith('/manifest.tsv'))).toBe(true);
      expect(listing.some((l) => l.endsWith('/backup_info.json'))).toBe(true);
      expect(listing.some((l) => l.endsWith(`/${uploadedPath}`))).toBe(true);
      expect(
        listing.some((l) =>
          l.endsWith(`uploads/communities/${ids.alpha}/story.png`)
        )
      ).toBe(true);
      const listingLower = listing.join('\n').toLowerCase();
      expect(listingLower).not.toContain('.env');
      expect(listingLower).not.toContain('.envrc');
      expect(listingLower).not.toContain('prod.env.local');
      expect(listingLower).not.toContain('tls.key');
      expect(listingLower).not.toContain('api-secret');

      const extracted = extractTo('verify');
      const verify = runScript(['--verify', extracted]);
      expect(verify.status, verify.stdout + verify.stderr).toBe(0);

      // Independent manifest check: format, coverage, hashes and sizes.
      const manifest = readFileSync(
        path.join(extracted, 'manifest.tsv'),
        'utf8'
      );
      expect(manifest).not.toContain(SECRET_SENTINEL);
      const entries = manifest
        .trim()
        .split('\n')
        .map((line) => {
          const [hash, size, p] = line.split('\t');
          return { hash: hash!, size: Number(size), path: p! };
        });
      for (const entry of entries) {
        expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
        const bytes = readFileSync(path.join(extracted, entry.path));
        expect(bytes.byteLength).toBe(entry.size);
        expect(sha256(bytes)).toBe(entry.hash);
      }
      expect(entries.map((e) => e.path)).toContain('database.dump');
      expect(entries.map((e) => e.path)).toContain(uploadedPath);
      expect(
        entries.some(
          (e) => e.path.includes('secret') || e.path.includes('.env')
        )
      ).toBe(false);
      const info = JSON.parse(
        readFileSync(path.join(extracted, 'backup_info.json'), 'utf8')
      ) as { uploads_files: number; manifest_sha256: string };
      expect(info.uploads_files).toBe(
        entries.filter((e) => e.path.startsWith('uploads/')).length
      );
      expect(info.manifest_sha256).toBe(sha256(Buffer.from(manifest)));
    }, 120_000);

    it('fails the backup when media is deleted between dump and uploads copy', () => {
      const referenced = path.join(
        liveUploads,
        `communities/${ids.alpha}/story.png`
      );
      // Injection point: BACKUP_AFTER_DUMP_HOOK runs after both pg_dumps
      // snapshot the database and before any uploads are copied, exactly
      // the window in which a delete must fail the backup (the archived
      // dump still references the key; the copy no longer has the bytes).
      const hook = path.join(root, 'delete-media-after-dump.sh');
      writeFileSync(hook, `#!/bin/sh\nrm -f "${referenced}"\n`);
      chmodSync(hook, 0o755);
      try {
        const dir = path.join(root, 'coherence-backups');
        mkdirSync(dir, { recursive: true });
        const run = spawnSync('bash', [SCRIPT], {
          encoding: 'utf8',
          env: { ...backupEnv(dir), BACKUP_AFTER_DUMP_HOOK: hook },
        });
        expect(run.status).not.toBe(0);
        expect(run.stdout + run.stderr).toContain('not in the backup uploads');
        // A failed run publishes no backup artifact, only its status file,
        // which records the failure for the freshness checker.
        expect(readdirSync(dir)).toEqual(['backup-status.json']);
        const status = JSON.parse(
          readFileSync(path.join(dir, 'backup-status.json'), 'utf8')
        ) as { exit_code: number; manifest_sha256: string | null };
        expect(status.exit_code).not.toBe(0);
        expect(status.manifest_sha256).toBeNull();
      } finally {
        writeFileSync(referenced, PNG_A);
      }
    }, 120_000);

    it.skipIf(!nobodyExists)(
      'verify rejects uploads the app user cannot read; prepare dry-run prints the ownership fix',
      () => {
        const extracted = extractTo('permcheck');
        // Files are owned by the drill user with no group/other access,
        // so a different app user (nobody) cannot traverse/read them —
        // the root-owned 0700 restore shape, simulated unprivileged.
        const denied = runScript(['--verify', extracted], {
          BACKUP_APP_USER: 'nobody',
        });
        expect(denied.status).not.toBe(0);
        expect(denied.stderr).toMatch(/cannot (traverse|read)/);
        expect(denied.stderr).toContain('--prepare-restore');

        // B2: with uploads/ itself world-readable, verify must still
        // reject when only the extracted top directory (or a parent
        // above it) blocks traversal — the root-owned 0700 archive top
        // directory shape. The older uploads-only check passed here.
        expect(
          spawnSync('chmod', ['-R', 'a+rX', path.join(extracted, 'uploads')])
            .status
        ).toBe(0);
        const deniedTop = runScript(['--verify', extracted], {
          BACKUP_APP_USER: 'nobody',
        });
        expect(deniedTop.status).not.toBe(0);
        expect(deniedTop.stderr).toMatch(/cannot traverse/);

        // Unprivileged runs cannot chown to terrastories (which may not
        // even exist here): dry-run must print the exact chown/chmod
        // commands and modes the real restore would apply.
        const dry = runScript(['--prepare-restore', extracted], {
          BACKUP_APP_USER: 'terrastories',
          BACKUP_RESTORE_DRY_RUN: '1',
          UPLOADS_DIR: path.join(root, 'no-live-uploads'),
        });
        expect(dry.status, dry.stdout + dry.stderr).toBe(0);
        expect(dry.stdout).toContain('DRY-RUN: chown -R terrastories ');
        expect(dry.stdout).toContain('chmod 0700');
        expect(dry.stdout).toContain('chmod 0600');
        expect(dry.stdout).toContain('no ownership or mode changes made');
      },
      120_000
    );

    it('after wiping uploads, restores dump + media byte-identical through the app', async () => {
      const started = Date.now();
      rmSync(liveUploads, { recursive: true, force: true });
      expect(
        existsSync(
          path.join(liveUploads, `communities/${ids.alpha}/media/${mediaId}`)
        )
      ).toBe(false);

      const extracted = extractTo('restore');
      // Hand the restored uploads to the app user (here the drill user,
      // the only owner an unprivileged run can chown to) with private
      // modes, then prove manifest + app-user readability.
      const prepare = runScript(['--prepare-restore', extracted], {
        UPLOADS_DIR: path.join(root, 'no-live-uploads'),
      });
      expect(prepare.status, prepare.stdout + prepare.stderr).toBe(0);
      expect(prepare.stdout).toContain(`chown -R ${currentUser} `);
      const restoredFile = path.join(
        extracted,
        `uploads/communities/${ids.alpha}/story.png`
      );
      expect(statSync(restoredFile).uid).toBe(process.getuid?.());
      expect(statSync(restoredFile).mode & 0o777).toBe(0o600);
      expect(
        statSync(path.join(extracted, `uploads/communities/${ids.alpha}`))
          .mode & 0o777
      ).toBe(0o700);
      const verify = runScript(['--verify', extracted]);
      expect(verify.status, verify.stdout + verify.stderr).toBe(0);

      await admin.unsafe(`DROP DATABASE IF EXISTS "${restoreName}"`);
      await admin.unsafe(`CREATE DATABASE "${restoreName}"`);
      const targetUrl = new URL(sourceUrl.toString());
      targetUrl.pathname = `/${restoreName}`;
      const dumpFile = path.join(extracted, 'database.dump');
      const restore = spawnSync(
        'pg_restore',
        [
          '--no-owner',
          '--no-privileges',
          '--exit-on-error',
          `--dbname=${bare(targetUrl)}`,
          dumpFile,
        ],
        { encoding: 'utf8', env: toolEnv }
      );
      expect(restore.status, restore.stderr).toBe(0);

      restored = createPostgresClient(targetUrl.toString(), { max: 2 });
      await applyPostRestorePostgres(restored);
      const app = await buildApp(
        drizzle(restored),
        path.join(extracted, 'uploads')
      );
      const cookie = await login(
        app,
        DRILL_ACCOUNTS.editorAlpha,
        'drill-alpha'
      );
      const get = (u: string) =>
        app.request(`${ORIGIN}${u}`, { headers: { cookie } });

      const meta = await get(`/v2/media/${mediaId}/metadata`);
      expect(meta.status).toBe(200);
      expect(
        ((await meta.json()) as { data: { checksum: string } }).data.checksum
      ).toBe(sha256(UPLOAD_BYTES));
      const bytes = await get(`/v2/media/${mediaId}`);
      expect(bytes.status).toBe(200);
      expect(
        Buffer.from(await bytes.arrayBuffer()).equals(Buffer.from(UPLOAD_BYTES))
      ).toBe(true);

      // The seeded files rows ride along in dump + manifest (their fixture
      // attachment role is not an app-readable association, so the app-read
      // proof above uses the uploaded file; the manifest check covers them).
      expect(
        readFileSync(
          path.join(extracted, `uploads/communities/${ids.alpha}/story.png`)
        ).equals(Buffer.from(PNG_A))
      ).toBe(true);
      // Sovereignty survives the restore: the other community's media stays hidden.
      expect((await get(`/v2/media/${FILE_IDS.betaStory}`)).status).toBe(404);

      writeDrillReport(
        'postgres-media',
        {
          backup:
            'scripts/backup.sh archive (pg_dump custom + uploads + manifest)',
          schema: migrationVersion('postgresql'),
          archive: archiveName,
          timingsMs: { backup: backupMs, restore: Date.now() - started },
        },
        [decodeURIComponent(sourceUrl.password)]
      );
    }, 180_000);

    it('verification rejects a tampered uploads file', () => {
      const extracted = extractTo('tamper');
      const tampered = path.join(
        extracted,
        `uploads/communities/${ids.alpha}/media/${mediaId}`
      );
      const mutated = Uint8Array.from(UPLOAD_BYTES);
      mutated[10] = 0xff;
      writeFileSync(tampered, mutated);
      const verify = runScript(['--verify', extracted]);
      expect(verify.status).not.toBe(0);
      expect(verify.stderr).toContain('sha256 mismatch');
    }, 120_000);

    it('verification rejects a truncated manifest, a missing file and an unlisted file', () => {
      const truncated = extractTo('truncated');
      const manifestPath = path.join(truncated, 'manifest.tsv');
      const [firstLine] = readFileSync(manifestPath, 'utf8').trim().split('\n');
      writeFileSync(manifestPath, `${firstLine}\n`);
      const truncatedVerify = runScript(['--verify', truncated]);
      expect(truncatedVerify.status).not.toBe(0);
      expect(truncatedVerify.stderr).toContain('manifest_sha256 mismatch');

      const missing = extractTo('missingfile');
      rmSync(
        path.join(missing, `uploads/communities/${ids.alpha}/media/${mediaId}`)
      );
      const missingVerify = runScript(['--verify', missing]);
      expect(missingVerify.status).not.toBe(0);
      expect(missingVerify.stderr).toContain('missing on disk');

      const unlisted = extractTo('unlisted');
      writeFileSync(path.join(unlisted, 'uploads', 'extra.txt'), 'extra');
      const unlistedVerify = runScript(['--verify', unlisted]);
      expect(unlistedVerify.status).not.toBe(0);
      expect(unlistedVerify.stderr).toContain('not listed in manifest');
    }, 120_000);
  }
);
