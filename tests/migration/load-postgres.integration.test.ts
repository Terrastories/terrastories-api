/**
 * Stage-3 PostgreSQL load: transformed fixture into a freshly migrated
 * PostgreSQL 13 database, then the real Hono app on top of it.
 */
import { randomBytes } from 'node:crypto';
import { cp, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash } from 'bcrypt';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type { Pool } from 'pg';
import { createPostgresClient } from '../../src/db/index.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHonoApp } from '../../src/hono-app.js';
import { createLocalStorage } from '../../src/node-storage.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { captureRailsToBundle } from '../../src/migration/rails/capture.js';
import { transformRailsBundle } from '../../src/migration/v2/transform.js';
import { loadTransformOutput } from '../../src/migration/v2/load.js';
import {
  canonical,
  convert,
  postgresConnection,
  withClient,
} from '../../src/migration/v2/load-postgres.js';
import { canonicalJsonStringify } from '../../src/shared/utils/canonical-json.js';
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

  // pg's end() never settles for a socket that was not opened: the CLI then
  // exited 0 without loading or saying anything.
  it('fails, rather than hanging, when the connection cannot be opened', async () => {
    await expect(
      withClient(
        { connectionString: 'postgresql://u@127.0.0.1/db?port=s3cret' },
        async () => 'unreachable'
      )
    ).rejects.toThrow(/^PostgreSQL load failed \(/);
  }, 20_000);

  it('converts numeric like double precision', () => {
    const sent = convert(-48.4902, 'numeric', 't.c');
    expect(sent).toBe('-48.4902');
    // PostgreSQL pads a numeric to its scale
    expect(canonical('-48.490200', 'numeric')).toBe(canonical(sent, 'numeric'));
    expect(() => convert('north', 'numeric', 't.c')).toThrow(/t\.c/);
  });

  it('follows the server TLS policy and refuses URL overrides', () => {
    const url = 'postgresql://u@db.example/app';
    const connect = (env: Record<string, string>, query = '') =>
      postgresConnection({ DATABASE_URL: url + query, ...env });
    // production is the default NODE_ENV and requires TLS
    expect(connect({}).ssl).toEqual({ rejectUnauthorized: false });
    expect(connect({ NODE_ENV: 'development' }).ssl).toBe(false);
    expect(connect({ DATABASE_SSL: ' Verify-Full ' }).ssl).toBe(true);
    expect(connect({ DATABASE_SSL: 'disable' }).ssl).toBe(false);
    expect(
      connect({ DATABASE_SSL: 'require' }, '?sslmode=require&a=1')
    ).toMatchObject({ connectionString: url + '?a=1' });
    for (const query of [
      '?sslmode=disable',
      '?sslmode=require&sslmode=disable',
      '?ssl=false',
      '?sslrootcert=/x',
      '?uselibpqcompat=true',
    ]) {
      expect(() => connect({}, query)).toThrow(/DATABASE_SSL/);
    }
    expect(() => connect({ DATABASE_SSL: 'on' })).toThrow(/DATABASE_SSL/);
  });
});

describeWithPostgres('Rails -> PostgreSQL load (stage 3)', () => {
  let workDir: string;
  let outDir: string;
  let counter = 0;
  const zone = process.env.TZ;
  const next = (name: string): string => join(workDir, name + '-' + counter++);

  /** A new database, migrated as an operator would before loading. */
  async function withTarget(
    fn: (url: string, pool: Pool) => Promise<void>
  ): Promise<void> {
    await withIsolatedRailsDatabase(sourceUrl!, async (url, pool) => {
      // neither side runs in UTC: a zone-dependent conversion shows up
      const name = new URL(url).pathname.slice(1);
      await pool.query(
        `ALTER DATABASE "${name}" SET timezone = 'America/Sao_Paulo'`
      );
      const sql = createPostgresClient(url, {
        max: 1,
        onnotice: () => undefined,
      });
      try {
        await migrate(drizzle(sql), { migrationsFolder });
      } finally {
        await sql.end();
      }
      await fn(url, pool);
    });
  }

  const load = (
    url: string,
    storageRoot: string,
    { dryRun = false, ssl = 'disable', transformDir = outDir } = {}
  ) =>
    loadTransformOutput({
      transformDir,
      target: 'postgres',
      storageRoot,
      dryRun,
      env: { DATABASE_URL: url, DATABASE_SSL: ssl },
    });

  const openSource = (dir: string) =>
    new Database(join(dir, 'v2.sqlite'), { readonly: true });

  /**
   * Compare every source table and column with PostgreSQL, independently of
   * the loader's own table and column lists and conversions.
   */
  async function expectSameData(pool: Pool, dir: string): Promise<void> {
    const source = openSource(dir);
    try {
      const tables = (
        source
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%drizzle%'"
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      for (const table of tables) {
        const types = new Map(
          (
            await pool.query<{ column_name: string; data_type: string }>(
              'SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1',
              [table]
            )
          ).rows.map((row) => [row.column_name, row.data_type])
        );
        const rows = source
          .prepare('SELECT * FROM "' + table + '"')
          .all() as Array<Record<string, unknown>>;
        const loaded = await pool.query<{ row: Record<string, unknown> }>(
          'SELECT to_jsonb(t) AS row FROM "' + table + '" t'
        );
        const columns = (
          source.prepare('PRAGMA table_info("' + table + '")').all() as Array<{
            name: string;
          }>
        ).map((column) => column.name);
        const form = (
          row: Record<string, unknown>,
          convert: (value: unknown, type: string) => unknown
        ): string =>
          JSON.stringify(
            columns.map((column) =>
              row[column] === null || row[column] === undefined
                ? row[column]
                : convert(row[column], types.get(column)!)
            )
          );
        const expected = rows.map((row) =>
          form(row, (value, type) =>
            type === 'jsonb'
              ? canonicalJsonStringify(JSON.parse(value as string))
              : value
          )
        );
        const actual = loaded.rows.map(({ row }) =>
          form(row, (value, type) => {
            if (type === 'boolean') return Number(value);
            if (type === 'jsonb') return canonicalJsonStringify(value);
            if (type.startsWith('timestamp')) {
              return Date.parse((value as string) + 'Z');
            }
            return value;
          })
        );
        expect(actual.sort(), table).toEqual(expected.sort());
      }
      // the transform's own ledger, not the source database read above
      const manifest = JSON.parse(
        await readFile(join(dir, 'manifest.json'), 'utf8')
      ) as { canonicalCounts: Record<string, number> };
      for (const [table, count] of Object.entries(manifest.canonicalCounts)) {
        const result = await pool.query<{ n: string }>(
          'SELECT count(*) AS n FROM "' + table + '"'
        );
        expect(Number(result.rows[0]!.n), table).toBe(count);
      }
    } finally {
      source.close();
    }
  }

  /** Every sequence restarts above the source floor and the loaded ids. */
  async function expectSequenceFloors(
    pool: Pool,
    dir: string
  ): Promise<Map<string, number>> {
    const source = openSource(dir);
    const floors = source
      .prepare('SELECT name, seq FROM sqlite_sequence')
      .all() as Array<{ name: string; seq: number }>;
    source.close();
    const restarts = new Map<string, number>();
    for (const { name, seq } of floors) {
      const info = await pool.query<{ sequence: string; top: number | null }>(
        `SELECT pg_get_serial_sequence($1, 'id') AS sequence, (SELECT max(id) FROM "${name}") AS top`,
        [name]
      );
      const state = await pool.query<{
        last_value: string;
        is_called: boolean;
      }>('SELECT last_value, is_called FROM ' + info.rows[0]!.sequence);
      const next = Math.max(seq, info.rows[0]!.top ?? 0) + 1;
      expect(state.rows[0], name).toEqual({
        last_value: String(next),
        is_called: false,
      });
      restarts.set(name, next);
    }
    return restarts;
  }

  afterAll(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  beforeAll(async () => {
    process.env.TZ = 'Asia/Kathmandu';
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
      // a floor for a table whose rows were all excluded (a REAL, as bound
      // JavaScript numbers are stored)
      const transformDir = next('out-floor');
      await cp(outDir, transformDir, { recursive: true });
      const edit = new Database(join(transformDir, 'v2.sqlite'));
      edit
        .prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)')
        .run('login_codes', 500);
      edit.close();

      await expect(load(url, storage, { ssl: 'require' })).rejects.toThrow(
        /SSL/
      );
      const dry = await load(url, storage, { dryRun: true, transformDir });
      expect(dry).toMatchObject({ dryRun: true, objects: 14 });
      await expect(stat(storage)).rejects.toThrow();

      const report = await load(url, storage, { transformDir });
      expect(report).toMatchObject({ target: 'postgres', objects: 14 });
      expect(report.rows).toBeGreaterThan(20);
      await expectSameData(pool, transformDir);
      const restarts = await expectSequenceFloors(pool, transformDir);
      // archived attachment 116 is above the highest imported id, 115
      expect(restarts.get('attachments')).toBe(117);
      expect(restarts.get('login_codes')).toBe(501);
      // literal values: timestamp, boolean, JSON and coordinates
      const literal = await pool.query(
        `SELECT c.id, to_char(c.created_at, 'YYYY-MM-DD HH24:MI:SS') AS created,
                c.beta, p.latitude, p.longitude, jsonb_typeof(p.media_urls) AS json
           FROM communities c LEFT JOIN places p ON p.id = 50 AND p.community_id = c.id
          WHERE c.id IN (10, 11) ORDER BY c.id`
      );
      expect(literal.rows).toEqual([
        {
          id: 10,
          created: '2020-01-01 00:00:00',
          beta: false,
          latitude: -1.4558,
          longitude: -48.4902,
          json: 'array',
        },
        {
          id: 11,
          created: '2020-01-02 00:00:00',
          beta: true,
          latitude: null,
          longitude: null,
          json: null,
        },
      ]);

      const sql = createPostgresClient(url, { max: 2 });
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
        const [created] = await db
          .insert(communitiesPg)
          .values({
            name: 'After migration',
            slug: 'after-' + randomBytes(4).toString('hex'),
          })
          .returning({ id: communitiesPg.id });
        expect(created!.id).toBe(restarts.get('communities'));
      } finally {
        await sql.end();
      }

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
    // same number of migrations, different content
    await withTarget(async (url, pool) => {
      await pool.query(
        "UPDATE drizzle.__drizzle_migrations SET hash = 'other' WHERE id = 1"
      );
      await expect(load(url, next('storage'))).rejects.toThrow(/not migrated/);
    });
  }, 180_000);

  it('ignores extension-owned tables, but no other table', async () => {
    await withTarget(async (url, pool) => {
      // what CREATE EXTENSION postgis leaves in public (spatial_ref_sys)
      await pool.query(
        'CREATE TABLE extension_ref (id serial PRIMARY KEY); INSERT INTO extension_ref DEFAULT VALUES'
      );
      await expect(load(url, next('storage'))).rejects.toThrow(
        /extension_ref is not empty/
      );
      await pool.query('ALTER EXTENSION plpgsql ADD TABLE extension_ref');
      await load(url, next('storage'));
      const kept = await pool.query(
        "SELECT count(*)::int AS n, nextval('extension_ref_id_seq')::int AS next FROM extension_ref"
      );
      expect(kept.rows).toEqual([{ n: 1, next: 2 }]);
    });
  }, 120_000);

  it('refuses a damaged transform output before copying media', async () => {
    await withTarget(async (url) => {
      const damaged = async (statement: string): Promise<string> => {
        const transformDir = next('out-damaged');
        await cp(outDir, transformDir, { recursive: true });
        const db = new Database(join(transformDir, 'v2.sqlite'));
        db.exec(statement);
        db.close();
        return transformDir;
      };
      for (const [statement, message] of [
        ['DELETE FROM story_speakers', /manifest for table story_speakers/],
        [
          // a table the manifest does not count
          "INSERT INTO auth_throttle (key, kind) VALUES ('k', 'ip')",
          /manifest for table auth_throttle/,
        ],
        [
          'UPDATE places SET created_at = 9000000000000000',
          /cannot be converted for places\.created_at/,
        ],
        ['DELETE FROM __drizzle_migrations', /not built by this release/],
        [
          // a JSON-escaped NUL: valid for SQLite and D1, not for jsonb
          'UPDATE files SET metadata = \'{"a":"\' || char(92) || \'u0000"}\'',
          /NUL or unpaired surrogate character in files\.metadata/,
        ],
        [
          "UPDATE files SET storage_key = 'communities/10/../../x'",
          /invalid storage key/,
        ],
      ] as const) {
        const storage = next('storage');
        await expect(
          load(url, storage, { transformDir: await damaged(statement) })
        ).rejects.toThrow(message);
        await expect(stat(storage)).rejects.toThrow();
      }
      // library messages can quote parts of the URL: they are not repeated
      await expect(load(url + '?port=s3cret', next('storage'))).rejects.toThrow(
        /^PostgreSQL load failed \((?!.*s3cret)/
      );
    });
  }, 240_000);

  it('rolls the whole load back when a row is rejected', async () => {
    await withTarget(async (url, pool) => {
      // a constraint the fixture violates, late in foreign-key order
      await pool.query(
        'ALTER TABLE attachments ADD CONSTRAINT reject_all CHECK (false)'
      );
      const blocked = next('blocked');
      await writeFile(blocked, 'a file where the storage root should be');
      await expect(load(url, blocked)).rejects.toThrow(
        /^Media copy to the storage root failed/
      );
      const storage = next('storage');
      await expect(load(url, storage)).rejects.toThrow(
        /SQLSTATE 23514, table attachments, constraint reject_all/
      );
      const rows = await pool.query<{ n: string }>(
        'SELECT count(*) AS n FROM communities'
      );
      expect(rows.rows[0]!.n).toBe('0');
      // the rerun reuses the media already copied
      await pool.query('ALTER TABLE attachments DROP CONSTRAINT reject_all');
      expect(await load(url, storage)).toMatchObject({ alreadyPresent: 14 });
    });
  }, 120_000);
});
