/**
 * What may leave the closed machine (scripts/shadow/REFRESH-CLOUDFLARE.md): a
 * capture holds every community, the dump and the media of a scoped transform
 * hold one. Then a Worker goes to the new copy and back, in Miniflare.
 */
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkOneCommunity } from '../../scripts/staging/one-community.js';
import { captureRailsToBundle } from '../../src/migration/rails/capture.js';
import { loadTransformOutput } from '../../src/migration/v2/load.js';
import { transformRailsBundle } from '../../src/migration/v2/transform.js';
import {
  applyD1Migrations,
  bundleWorkerModule,
  startWorkerRuntime,
} from '../helpers/worker-runtime.js';
import {
  fixtureDir,
  loadFixtureSql,
  withIsolatedRailsDatabase,
} from './pg-test-helper.js';

const sourceUrl = process.env.RAILS_MIGRATION_TEST_DATABASE_URL;
const describeWithPostgres = sourceUrl ? describe : describe.skip;

const HOME = 'rio_verde';
const MARK = 'ZZOTHER';
/** Marks every text of the other communities, and of users of no community. */
const MARK_OTHERS = `
  UPDATE communities SET name = '${MARK} ' || name, description = '${MARK}' WHERE id <> 10;
  UPDATE places SET name = '${MARK} ' || name, description = '${MARK}', region = '${MARK}' WHERE community_id <> 10;
  UPDATE speakers SET name = '${MARK} ' || name, speaker_community = '${MARK}' WHERE community_id <> 10;
  UPDATE stories SET title = '${MARK} ' || title, "desc" = '${MARK}', topic = '${MARK}' WHERE community_id <> 10;
  INSERT INTO users(id, email, encrypted_password, sign_in_count, created_at, updated_at, role, community_id, super_admin, username, name)
    VALUES (300, 'nobody@example.org', '', 0, '2021-01-01', '2021-01-01', 1, NULL, false, 'nobody', 'Nobody');
  UPDATE users SET name = '${MARK}', email = 'zzother' || id || '@example.org' WHERE community_id IS DISTINCT FROM 10;
  UPDATE active_storage_blobs SET filename = '${MARK}-' || id || '.png' WHERE id NOT IN (
    SELECT a.blob_id FROM active_storage_attachments a
      LEFT JOIN media m ON a.record_type = 'Media' AND m.id = a.record_id
    WHERE (a.record_type = 'Community' AND a.record_id = 10)
      OR (a.record_type = 'Place' AND a.record_id IN (SELECT id FROM places WHERE community_id = 10))
      OR (a.record_type = 'Speaker' AND a.record_id IN (SELECT id FROM speakers WHERE community_id = 10))
      OR (a.record_type = 'User' AND a.record_id IN (SELECT id FROM users WHERE community_id = 10))
      OR (a.record_type = 'Theme' AND a.record_id IN (SELECT id FROM themes WHERE community_id = 10))
      OR m.story_id IN (SELECT id FROM stories WHERE community_id = 10));
`;

describeWithPostgres('the part of a capture that goes to Cloudflare', () => {
  let work: string;
  let transform: string;
  let sql: string;

  const make = async (
    name: string,
    options: Partial<Parameters<typeof transformRailsBundle>[0]>
  ) => {
    const outputDir = join(work, name);
    await transformRailsBundle({
      bundleDir: join(work, 'bundle'),
      outputDir,
      allowManual: true,
      ...options,
    });
    await loadTransformOutput({
      transformDir: outputDir,
      target: 'd1',
      sqlOut: outputDir + '.d1-sql',
    });
    return outputDir;
  };
  const uploaded = async () =>
    [
      ...JSON.parse(await readFile(join(sql, 'd1-import.json'), 'utf8')).files,
      'verify.sql',
      'wipe-and-retry.sql',
    ] as string[];

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), 'refresh-cloudflare-'));
    await withIsolatedRailsDatabase(sourceUrl!, async (dbUrl, pool) => {
      await loadFixtureSql(pool, '2025');
      await pool.query(MARK_OTHERS);
      await captureRailsToBundle({
        sourceUrl: dbUrl,
        outputDir: join(work, 'bundle'),
        blobRoot: join(fixtureDir, 'blobs'),
      });
    });
    transform = await make('one', { communities: [HOME] });
    sql = transform + '.d1-sql';
  }, 120_000);
  afterAll(() => undefined);

  it('holds nothing of another community, in rows, names or files', async () => {
    const capture = await readFile(
      join(work, 'bundle/legacy.sqlite'),
      'latin1'
    );
    expect(capture).toContain(MARK);
    const files = await uploaded();
    expect(files.length).toBeGreaterThan(8);
    for (const file of [...files, 'r2-upload-manifest.json'])
      expect(
        (await readFile(join(sql, file), 'utf8'))
          .toLowerCase()
          .includes('zzother'),
        file
      ).toBe(false);

    const { rows, objects } = checkOneCommunity(sql, HOME);
    expect(rows).toBeGreaterThan(20);
    expect(objects).toBeGreaterThan(3);
    const media = (
      await readdir(join(transform, 'v2-media'), {
        recursive: true,
        withFileTypes: true,
      })
    ).filter((entry) => entry.isFile());
    expect(media).toHaveLength(objects);
    expect(await readdir(join(transform, 'v2-media/communities'))).toEqual([
      '10',
    ]);
  });

  it('leaves files behind that do tell of the others', async () => {
    // The private archive of a transform with one community, too.
    const archive = join(transform, 'legacy-archive.sqlite');
    expect(await readFile(archive, 'latin1')).toContain(MARK);
    const manifest = JSON.parse(
      await readFile(join(transform, 'manifest.json'), 'utf8')
    );
    expect(manifest.sourceCounts.communities).toBeGreaterThan(1);
    expect(manifest.dispositions.communities.not_selected).toBeGreaterThan(0);
  });

  it('is refused with two communities, a system user or another name', async () => {
    const two = await make('two', { communities: [HOME, 'sierra_alta'] });
    expect(() => checkOneCommunity(two + '.d1-sql', HOME)).toThrow(
      /refused: the dump holds 2 communities/
    );
    const system = await make('system', {
      communities: [HOME],
      includeSystemUsers: true,
    });
    expect(() => checkOneCommunity(system + '.d1-sql', HOME)).toThrow(
      /refused: \d+ rows of users/
    );
    expect(() => checkOneCommunity(sql, 'sierra_alta')).toThrow(/refused/);
  }, 60_000);

  it('archives a user outside the community by a rule only with --include-system-users, and imports no such user', async () => {
    const run = async (name: string, includeSystemUsers: boolean) => {
      const outputDir = join(work, name);
      const manifest = await transformRailsBundle({
        bundleDir: join(work, 'bundle'),
        outputDir,
        communities: [HOME],
        includeSystemUsers,
        allowManual: true,
      });
      const db = new Database(join(outputDir, 'v2.sqlite'), { readonly: true });
      const ids = (
        db.prepare('SELECT id FROM users').all() as Array<{ id: number }>
      ).map((row) => row.id);
      db.close();
      return {
        manifest,
        ids,
        report: JSON.parse(
          await readFile(join(outputDir, 'migration-report.json'), 'utf8')
        ) as { operator: { rows: unknown[] } },
      };
    };
    // With the option the account is archived by a rule, for the operator:
    // that no longer stops the run.
    const withSystem = await run('rule-a', true);
    expect(withSystem.ids).not.toContain(300);
    expect(withSystem.report.operator.rows).toContainEqual({
      table: 'users',
      id: '300',
      code: 'role_requires_community',
      action: 'archived',
      field: null,
      counted: true,
    });
    // Without it the account is not selected: neither imported nor reported.
    const without = await run('rule-b', false);
    expect(without.ids).not.toContain(300);
    expect(without.report.operator.rows).not.toContainEqual(
      expect.objectContaining({ table: 'users', id: '300' })
    );
    for (const { manifest } of [withSystem, without]) {
      expect(manifest.manual).not.toContainEqual(
        expect.objectContaining({ table: 'users', id: '300' })
      );
    }
  }, 60_000);

  it('is refused when the upload list is not the files of the rows', async () => {
    const path = join(sql, 'r2-upload-manifest.json');
    const good = await readFile(path, 'utf8');
    const list = JSON.parse(good);
    try {
      for (const objects of [
        list.objects.slice(1),
        [...list.objects, { ...list.objects[0], key: 'communities/11/x' }],
      ]) {
        await writeFile(path, JSON.stringify({ ...list, objects }));
        expect(() => checkOneCommunity(sql, HOME)).toThrow(
          /refused: the media/
        );
      }
    } finally {
      await writeFile(path, good);
    }
  });

  it('a Worker goes to the new copy and back, and D1 refuses a second load', async () => {
    const script = await bundleWorkerModule(
      "export { default } from './src/worker.js';"
    );
    const files = (await uploaded()).filter((file) => !file.startsWith('wipe'));
    const start = async () => {
      const runtime = startWorkerRuntime(script);
      const db = await runtime.getD1Database('DB');
      await applyD1Migrations(db);
      const apply = async (file: string) => {
        // One statement per line end; the loader writes no other ";\n".
        const text = await readFile(join(sql, file), 'utf8');
        const statements = text
          .split(';\n')
          .map((part) => part.replace(/^--.*\n/, '').trim())
          .filter(Boolean);
        await db.batch(statements.map((part) => db.prepare(part)));
      };
      for (const file of files) await apply(file);
      const { objects } = JSON.parse(
        await readFile(join(sql, 'r2-upload-manifest.json'), 'utf8')
      );
      const bucket = await runtime.getR2Bucket('MEDIA');
      for (const { key } of objects)
        await bucket.put(key, await readFile(join(transform, 'v2-media', key)));
      return { runtime, db, apply };
    };
    const title = async ({ runtime }: Awaited<ReturnType<typeof start>>) => {
      const ready = await runtime.dispatchFetch('http://localhost/ready');
      expect([ready.status, await ready.json()]).toEqual([
        200,
        { status: 'ready', plainHttp: false },
      ]);
      const page = await runtime.dispatchFetch(
        `http://localhost/v2/public/communities/${HOME}`
      );
      expect(page.status).toBe(200);
      return JSON.stringify(await page.json());
    };
    const old = await start();
    const fresh = await start();
    try {
      // The two copies are apart: a write on one is not on the other.
      await old.db.prepare("UPDATE communities SET name = 'Old copy'").run();
      expect(await title(old)).toContain('Old copy');
      expect(await title(fresh)).not.toContain('Old copy');
      expect(await title(old)).toContain('Old copy');
      await expect(fresh.apply(files[0]!)).rejects.toThrow(/CHECK|constraint/i);
    } finally {
      await old.runtime.dispose();
      await fresh.runtime.dispose();
    }
  }, 120_000);
});
