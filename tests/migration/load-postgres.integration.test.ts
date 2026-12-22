/**
 * Stage-3 PostgreSQL load: transformed fixture into a freshly migrated
 * PostgreSQL 13 database, then the real Hono app on top of it.
 */
import { randomBytes } from 'node:crypto';
import { mkdtemp, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash } from 'bcrypt';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type { Pool } from 'pg';
import postgres from 'postgres';
import { beforeAll, describe, expect, it } from 'vitest';
import { createHonoApp } from '../../src/hono-app.js';
import { createLocalStorage } from '../../src/node-storage.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { captureRailsToBundle } from '../../src/migration/rails/capture.js';
import { transformRailsBundle } from '../../src/migration/v2/transform.js';
import { loadTransformOutput } from '../../src/migration/v2/load.js';
import { communitiesPg } from '../../src/db/schema/communities.js';
import { usersPg } from '../../src/db/schema/users.js';
import {
  ARGON2ID_ALGORITHM,
  ARGON2ID_PARAMS,
  RAILS_BCRYPT_ALGORITHM,
} from '../../src/shared/auth-policy.js';
import { sha256Hex } from '../../src/shared/auth-crypto.js';
import { makeDerivedKey, makeVerifierSalt } from '../hono/auth-test-utils.js';
import { parseArgs } from '../../scripts/migrate-rails-load.js';
import {
  fixtureDir,
  loadFixtureSql,
  withIsolatedRailsDatabase,
} from './pg-test-helper.js';

const sourceUrl = process.env.RAILS_MIGRATION_TEST_DATABASE_URL;
const describeWithPostgres = sourceUrl ? describe : describe.skip;
const migrationsFolder = fileURLToPath(
  new URL('../../src/db/migrations/postgres', import.meta.url)
);

describe('migrate:rails:load --target postgres (no server)', () => {
  it('takes the URL from the environment only', async () => {
    const args = ['--transform-output', 'o', '--target', 'postgres'];
    expect(parseArgs([...args, '--storage-root', 's'])).toMatchObject({
      target: 'postgres',
      storageRoot: 's',
    });
    expect(() => parseArgs([...args, '--database-url', 'x'])).toThrow(
      /Unknown argument/
    );
  });
});

describeWithPostgres('Rails -> PostgreSQL load (stage 3)', () => {
  let workDir: string;
  let outDir: string;
  let counter = 0;
  const next = (name: string): string => join(workDir, name + '-' + counter++);

  /** A new database, migrated as an operator would before loading. */
  async function withTarget(
    fn: (url: string, pool: Pool) => Promise<void>
  ): Promise<void> {
    await withIsolatedRailsDatabase(sourceUrl!, async (url, pool) => {
      const sql = postgres(url, { max: 1, onnotice: () => undefined });
      try {
        await migrate(drizzle(sql), { migrationsFolder });
      } finally {
        await sql.end();
      }
      await fn(url, pool);
    });
  }

  const load = (url: string, storageRoot: string, dryRun = false) =>
    loadTransformOutput({
      transformDir: outDir,
      target: 'postgres',
      storageRoot,
      dryRun,
      env: { DATABASE_URL: url },
    });

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'rails-load-pg-'));
    const bundleDir = join(workDir, 'bundle');
    await withIsolatedRailsDatabase(sourceUrl!, async (dbUrl, pool) => {
      await loadFixtureSql(pool, '2024');
      await captureRailsToBundle({
        sourceUrl: dbUrl,
        outputDir: bundleDir,
        blobRoot: join(fixtureDir, 'blobs'),
      });
    });
    outDir = join(workDir, 'transform-out');
    await transformRailsBundle({
      bundleDir,
      outputDir: outDir,
      allowManual: true,
    });
  }, 120_000);

  it('loads, and the real app serves, authenticates and writes', async () => {
    await withTarget(async (url, pool) => {
      const storage = next('storage');
      const dry = await load(url, storage, true);
      expect(dry).toMatchObject({ dryRun: true, objects: 14 });
      await expect(stat(storage)).rejects.toThrow();

      const report = await load(url, storage);
      expect(report).toMatchObject({ target: 'postgres', objects: 14 });
      expect(report.rows).toBeGreaterThan(20);

      const sql = postgres(url, { max: 2 });
      try {
        const db = drizzle(sql);
        const app = createHonoApp({
          repository: new HonoFoundationRepository(db as never),
          secureCookies: false,
          serverSecret: makeDerivedKey(),
          trustProxy: true,
          storage: await createLocalStorage(storage),
        });

        // public reads; the private community stays hidden
        const open = await app.request(
          'http://test/v2/public/communities/rio_verde/stories'
        );
        expect(open.status).toBe(200);
        const body = (await open.json()) as {
          data: { stories: Array<{ id: number }> };
        };
        expect(body.data.stories.map((s) => s.id)).toEqual([30]);
        const hidden = await app.request(
          'http://test/v2/public/communities/sierra_alta/stories'
        );
        expect(hidden.status).toBe(404);

        // media read
        const file = await pool.query<{ id: string }>(
          'SELECT f.id FROM files f JOIN attachments a ON a.file_id = f.id WHERE a.id = 101'
        );
        const media = await app.request(
          'http://test/v2/public/communities/rio_verde/media/' +
            file.rows[0]!.id
        );
        expect(media.status).toBe(200);
        expect((await media.text()).startsWith('<svg')).toBe(true);

        // wrapped bcrypt login, upgraded to Argon2id
        const [user] = await db
          .select()
          .from(usersPg)
          .where(eq(usersPg.username, 'admin_rio'));
        expect(user!.passwordAlgorithm).toBe(RAILS_BCRYPT_ALGORITHM);
        const cost = String(JSON.parse(user!.passwordParams!).cost).padStart(
          2,
          '0'
        );
        const derivedKey = await hash(
          'fixture-pass-admin-2026',
          '$2b$' + cost + '$' + user!.passwordSalt
        );
        const upgradedKey = makeDerivedKey();
        const login = await app.request('http://test/v2/auth/login', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-for': '10.0.0.1',
          },
          body: JSON.stringify({
            identifier: 'admin_rio',
            derivedKey,
            upgrade: {
              algorithm: ARGON2ID_ALGORITHM,
              salt: makeVerifierSalt(),
              params: { ...ARGON2ID_PARAMS },
              derivedKey: upgradedKey,
            },
          }),
        });
        expect(login.status).toBe(200);
        const [after] = await db
          .select()
          .from(usersPg)
          .where(eq(usersPg.username, 'admin_rio'));
        expect(after!.passwordAlgorithm).toBe(ARGON2ID_ALGORITHM);
        expect(after!.passwordVerifier).toBe(await sha256Hex(upgradedKey));

        // an insert after migration gets a new id above every loaded one
        const top = await pool.query<{ top: number }>(
          'SELECT max(id) AS top FROM communities'
        );
        const [created] = await db
          .insert(communitiesPg)
          .values({
            name: 'After migration',
            slug: 'after-' + randomBytes(4).toString('hex'),
          })
          .returning({ id: communitiesPg.id });
        expect(created!.id).toBeGreaterThan(top.rows[0]!.top);
      } finally {
        await sql.end();
      }

      // sequence floor: the source's sqlite_sequence is honoured
      const ids = await pool.query<{ next: string; top: number }>(
        "SELECT nextval('attachments_id_seq') AS next, (SELECT max(id) FROM attachments) AS top"
      );
      expect(Number(ids.rows[0]!.next)).toBeGreaterThan(ids.rows[0]!.top);

      // a second load refuses and copies nothing
      const other = next('storage');
      await expect(load(url, other)).rejects.toThrow(/is not empty/);
      await expect(stat(other)).rejects.toThrow();
    });
  }, 180_000);

  it('refuses a database holding any row, and an unmigrated one', async () => {
    await withTarget(async (url, pool) => {
      await pool.query(
        "INSERT INTO communities (name, slug) VALUES ('Existing', 'existing')"
      );
      const storage = next('storage');
      await expect(load(url, storage)).rejects.toThrow(
        /communities is not empty/
      );
      await expect(stat(storage)).rejects.toThrow();
    });
    await withIsolatedRailsDatabase(sourceUrl!, async (url) => {
      await expect(load(url, next('storage'))).rejects.toThrow(/not migrated/);
    });
  }, 120_000);

  it('rolls the whole load back when a row is rejected', async () => {
    await withTarget(async (url, pool) => {
      // a constraint the fixture violates, late in foreign-key order
      await pool.query(
        'ALTER TABLE attachments ADD CONSTRAINT reject_all CHECK (false)'
      );
      await expect(load(url, next('storage'))).rejects.toThrow(
        /SQLSTATE 23514, table attachments, constraint reject_all/
      );
      const rows = await pool.query<{ n: string }>(
        'SELECT count(*) AS n FROM communities'
      );
      expect(rows.rows[0]!.n).toBe('0');
    });
  }, 120_000);
});
