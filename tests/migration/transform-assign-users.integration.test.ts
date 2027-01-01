/**
 * --assign-users end to end: capture, transform with the owner's list, load
 * into each deployment profile (Node + SQLite, Node + PostgreSQL, local
 * Workers + D1 + R2), then sign in through the real app with the old password.
 */
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { hash } from 'bcrypt';
import Database from 'better-sqlite3';
import { beforeAll, describe, expect, it } from 'vitest';
import { captureRailsToBundle } from '../../src/migration/rails/capture.js';
import { transformRailsBundle } from '../../src/migration/v2/transform.js';
import {
  ARGON2ID_ALGORITHM,
  ARGON2ID_PARAMS,
  RAILS_BCRYPT_ALGORITHM,
} from '../../src/shared/auth-policy.js';
import { makeDerivedKey, makeVerifierSalt } from '../hono/auth-test-utils.js';
import {
  fixtureDir,
  loadFixtureSql,
  withIsolatedRailsDatabase,
} from './pg-test-helper.js';
import { d1Target, postgresTarget, sqliteTarget } from './serving-targets.js';

const sourceUrl = process.env.RAILS_MIGRATION_TEST_DATABASE_URL;
const describeWithPostgres = sourceUrl ? describe : describe.skip;

const OLD_PASSWORD = 'fixture-pass-orphan-2026';
const LIST = 'user_id,community_id\n300,11\n';

describeWithPostgres('transform --assign-users', () => {
  let workDir: string;
  let bundleDir: string;
  let listFile: string;

  beforeAll(async () => {
    workDir = await mkdtemp(join(tmpdir(), 'rails-assign-users-'));
    bundleDir = join(workDir, 'bundle');
    listFile = join(workDir, 'list.csv');
    await writeFile(listFile, LIST);
    const oldHash = (await hash(OLD_PASSWORD, 10)).replace('$2b$', '$2a$');
    await withIsolatedRailsDatabase(sourceUrl!, async (dbUrl, pool) => {
      await loadFixtureSql(pool, '2024');
      // 300 will be assigned; 301 is not on the list. Both have no community.
      await pool.query(
        `INSERT INTO users (id, email, encrypted_password, sign_in_count, created_at, updated_at, role, community_id, super_admin, username, name)
         VALUES (300, 'orphan300@example.org', $1, 0, '2021-01-01', '2021-01-01', 1, NULL, false, 'orphan300', 'Orphan One'),
                (301, 'orphan301@example.org', $1, 0, '2021-01-01', '2021-01-01', 1, NULL, false, 'orphan301', 'Orphan Two')`,
        [oldHash]
      );
      // the photo shares its bytes with user 22 of community 10
      await pool.query(
        "INSERT INTO active_storage_attachments (id, name, record_type, record_id, blob_id, created_at) VALUES (300, 'photo', 'User', 300, 104, '2021-01-01')"
      );
      await captureRailsToBundle({
        sourceUrl: dbUrl,
        outputDir: bundleDir,
        blobRoot: join(fixtureDir, 'blobs'),
      });
    });
  }, 120_000);

  it('fails on a wrong list before it writes anything, also with allowManual', async () => {
    const wrong = join(workDir, 'wrong.csv');
    const outputDir = join(workDir, 'out-wrong');
    for (const [text, code] of [
      ['user_id,community_id\n300;11\n', /line 2 assignment_line_invalid/],
      ['user_id,community_id\n300,999\n', /assignment_unknown_community/],
      ['user_id,community_id\n24,11\n', /assignment_super_admin/],
    ] as const) {
      await writeFile(wrong, text);
      await expect(
        transformRailsBundle({
          bundleDir,
          outputDir,
          allowManual: true,
          assignUsersFile: wrong,
        })
      ).rejects.toThrow(code);
      await expect(stat(outputDir)).rejects.toThrow();
      expect(
        (await readdir(workDir)).filter((name) => name.startsWith('out-wrong'))
      ).toEqual([]);
    }
  });

  it('records the list by ids and digest, and repeats byte for byte', async () => {
    const run = async (name: string, assignUsersFile?: string) => {
      const dir = join(workDir, name);
      await transformRailsBundle({
        bundleDir,
        outputDir: dir,
        allowManual: true,
        ...(assignUsersFile ? { assignUsersFile } : {}),
      });
      return dir;
    };
    const [one, two, without] = [
      await run('repeat-1', listFile),
      await run('repeat-2', listFile),
      await run('no-list'),
    ];
    // every output file: both databases, the reports and all media objects
    const listFiles = async (dir: string): Promise<string[]> =>
      (await readdir(dir, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
        .sort();
    const names = await listFiles(one);
    expect(await listFiles(two)).toEqual(names);
    expect(names).toEqual(
      expect.arrayContaining([
        'legacy-archive.sqlite',
        'manifest.json',
        'manual-review.json',
        'migration-report.json',
        'v2.sqlite',
        'validation-summary.txt',
        expect.stringMatching(/^v2-media\/communities\/11\/media\//),
        expect.stringMatching(/^archive-media\//),
      ])
    );
    for (const name of names) {
      expect(
        (await readFile(join(one, name))).equals(
          await readFile(join(two, name))
        ),
        name
      ).toBe(true);
    }
    const text = await readFile(join(one, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(text) as Record<string, unknown>;
    expect(manifest.userAssignments).toEqual({
      fileSha256: createHash('sha256').update(LIST).digest('hex'),
      count: 1,
      users: [{ userId: '300', communityId: '11', status: 'imported' }],
    });
    expect(text).not.toMatch(/orphan300|Orphan One|list\.csv/);
    expect(await readFile(join(one, 'validation-summary.txt'), 'utf8')).toMatch(
      /assigned to a community by the owner: 1 listed, 1 imported/
    );
    // A user without a community whom the owner does not assign is archived
    // by a rule, for the operator to see; that does not stop the run.
    expect(manifest.manual).not.toContainEqual(
      expect.objectContaining({ table: 'users', id: '301' })
    );
    const report = JSON.parse(
      await readFile(join(one, 'migration-report.json'), 'utf8')
    ) as { operator: { rows: unknown[] } };
    expect(report.operator.rows).toContainEqual({
      table: 'users',
      id: '301',
      code: 'null_community_user',
      action: 'archived',
      field: null,
      counted: true,
    });

    const archive = new Database(join(one, 'legacy-archive.sqlite'), {
      readonly: true,
    });
    const raw = archive
      .prepare(
        "SELECT reason, row_json FROM archived_rows WHERE table_name = 'users' AND source_id = '300'"
      )
      .all() as Array<{ reason: string; row_json: string }>;
    const notAssigned = archive
      .prepare(
        "SELECT reason FROM archived_rows WHERE table_name = 'users' AND source_id = '301'"
      )
      .all();
    archive.close();
    expect(raw.map((r) => r.reason)).toEqual(['community_assigned_by_owner']);
    expect(JSON.parse(raw[0]!.row_json)).toMatchObject({
      id: '300',
      community_id: null,
    });
    expect(notAssigned).toEqual([{ reason: 'null_community_user' }]);

    const plain = await readFile(join(without, 'manifest.json'), 'utf8');
    expect(plain).not.toContain('userAssignments');
  }, 60_000);

  it.each([
    ['Node + SQLite', sqliteTarget],
    ['Node + PostgreSQL', postgresTarget],
    ['Workers + D1 + R2 (workerd)', d1Target],
  ])(
    'loads into %s, and the user signs in with the old password',
    async (name, load) => {
      const work = await mkdtemp(join(workDir, 'load-'));
      const outputDir = join(work, 'out');
      await transformRailsBundle({
        bundleDir,
        outputDir,
        allowManual: true,
        assignUsersFile: listFile,
      });
      const target = await load(outputDir, work);
      try {
        expect(
          await target.query(
            'SELECT id, community_id, role FROM users WHERE id IN (300, 301)'
          ),
          name
        ).toEqual([{ id: 300, community_id: 11, role: 'editor' }]);
        // the same bytes are one file per community
        const photos = await target.query(
          `SELECT a.owner_id, a.role, a.community_id, f.community_id AS file_community, f.id, f.storage_key
           FROM attachments a JOIN files f ON f.id = a.file_id
          WHERE a.owner_type = 'user' AND a.owner_id IN (22, 300) ORDER BY a.owner_id`
        );
        const [other, own] = photos.map((row) => String(row.id));
        expect(photos).toEqual(
          [
            { owner: 22, community: 10, id: other },
            { owner: 300, community: 11, id: own },
          ].map(({ owner, community, id }) => ({
            owner_id: owner,
            role: 'user_photo',
            community_id: community,
            file_community: community,
            id,
            storage_key: 'communities/' + community + '/media/' + id,
          }))
        );

        const post = (path: string, body: unknown) =>
          target.request('/v2/auth/' + path, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
        const prelogin = await post('prelogin', { identifier: 'orphan300' });
        expect(prelogin.status).toBe(200);
        const data = (await prelogin.json()) as {
          algorithm: string;
          salt: string;
          params: { cost: number };
        };
        expect(data.algorithm).toBe(RAILS_BCRYPT_ALGORITHM);
        const derive = (password: string) =>
          hash(password, '$2b$' + data.params.cost + '$' + data.salt);
        const wrong = await post('login', {
          identifier: 'orphan300',
          derivedKey: await derive('not-the-password'),
        });
        expect(wrong.status).toBe(401);
        expect(wrong.headers.get('set-cookie')).toBeNull();
        const login = await post('login', {
          identifier: 'orphan300',
          derivedKey: await derive(OLD_PASSWORD),
          upgrade: {
            algorithm: ARGON2ID_ALGORITHM,
            salt: makeVerifierSalt(),
            params: { ...ARGON2ID_PARAMS },
            derivedKey: makeDerivedKey(),
          },
        });
        expect(login.status).toBe(200);
        const headers = {
          cookie: login.headers.get('set-cookie')!.split(';')[0]!,
        };
        const me = await target.request('/v2/auth/me', { headers });
        expect(me.status).toBe(200);
        expect(await me.json()).toMatchObject({
          user: { id: 300, role: 'editor', communityId: 11 },
        });

        const photo = await target.request('/v2/media/' + own, { headers });
        expect(photo.status).toBe(200);
        expect(
          Buffer.from(await photo.arrayBuffer()).equals(
            await readFile(join(bundleDir, 'blobs', 'userphoto01'))
          )
        ).toBe(true);
        // the copy that belongs to community 10 stays closed
        const foreign = await target.request('/v2/media/' + other, { headers });
        expect(foreign.status).toBe(404);
      } finally {
        await target.close();
      }
    },
    180_000
  );
});
