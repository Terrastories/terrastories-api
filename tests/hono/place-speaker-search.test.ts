/**
 * `?search=` on GET /v2/places and GET /v2/speakers: story-search
 * normalisation, literal wildcards, pagination totals and per-role visibility,
 * on SQLite and on PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator';
import { createPostgresClient, type Database } from '../../src/db/index.js';
import { tablesFor } from '../../src/db/dialect.js';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { deriveUserIdentityColumns } from '../../src/shared/utils/derived-columns.js';
import { resolvePostgresQaTarget } from '../../scripts/qa/qa-database.js';
import {
  argon2Seed,
  makeDerivedKey,
  makeServerSecret,
} from './auth-test-utils.js';

const API_ORIGIN = 'https://api.example.test';
const T0 = new Date('2026-06-01T12:00:00.000Z');
const DERIVED_KEY = makeDerivedKey();
const ROLES = ['viewer', 'member', 'editor', 'admin'] as const;
type Role = (typeof ROLES)[number];

// Stored decomposed, queried composed (and the reverse for the tree).
const RIVER_NFD = 'Río São'.normalize('NFD');
const TREE_NFC = 'Árvore'.normalize('NFC');

const BULK = Array.from({ length: 1050 }, (_, i) => `Bulk ${1000 + i}`);

const pgDecision = resolvePostgresQaTarget(
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);

/** Rows each SQLite statement returned (the S21 counting-client idea). */
type Statement = { sql: string; rows: number };

function countingClient(
  sqlite: Sqlite.Database,
  records: Statement[]
): Sqlite.Database {
  const wrap = <T extends object>(target: T, source?: string): T =>
    new Proxy(target, {
      get(object, property) {
        const value = Reflect.get(object, property);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const result = value.apply(object, args);
          if (property === 'prepare') return wrap(result, args[0] as string);
          if (property === 'raw') return wrap(result, source);
          if (source && (property === 'all' || property === 'get')) {
            const rows = Array.isArray(result) ? result.length : result ? 1 : 0;
            records.push({ sql: source, rows });
          }
          return result;
        };
      },
    });
  return wrap(sqlite);
}

function registerSuite(getDb: () => Database, statements?: Statement[]) {
  let app: ReturnType<typeof createHonoApp>;
  const cookies: Record<string, string> = {};

  const search = async (
    kind: 'places' | 'speakers',
    term: string,
    role: Role | 'super' | null = 'admin',
    extra = ''
  ) => {
    const res = await app.request(
      `${API_ORIGIN}/v2/${kind}?search=${encodeURIComponent(term)}${extra}`,
      { headers: role ? { cookie: cookies[role]! } : {} }
    );
    const json = (await res.json()) as any;
    return {
      status: res.status,
      names: (json.data ?? []).map((row: { name: string }) => row.name),
      meta: json.meta,
    };
  };

  beforeAll(async () => {
    const db = getDb() as any;
    const tables = tablesFor(db);
    const seed = await argon2Seed(DERIVED_KEY);
    const insert = async (table: any, values: Record<string, unknown>) => {
      const [row] = await db
        .insert(table)
        .values({ createdAt: T0, updatedAt: T0, ...values })
        .returning({ id: table.id });
      return row.id as number;
    };
    const community = (slug: string) =>
      insert(tables.communities, {
        name: slug,
        slug,
        locale: 'en',
        publicStories: false,
        isActive: true,
      });
    const own = await community('search-own');
    const foreign = await community('search-foreign');

    for (const role of [...ROLES, 'super'] as const) {
      const email = `${role}@search.example.test`;
      await insert(tables.users, {
        email,
        ...deriveUserIdentityColumns({ email }),
        firstName: role,
        lastName: 'Tester',
        ...seed,
        role: role === 'super' ? 'super_admin' : role,
        communityId: role === 'super' ? null : own,
        isActive: true,
      });
    }

    const place = (name: string, extra: Record<string, unknown> = {}) =>
      insert(tables.places, {
        name,
        communityId: own,
        isRestricted: false,
        ...extra,
      });
    const speaker = (name: string, extra: Record<string, unknown> = {}) =>
      insert(tables.speakers, {
        name,
        communityId: own,
        isActive: true,
        ...extra,
      });
    const story = (slug: string, privacyLevel: string, isRestricted = false) =>
      insert(tables.stories, {
        title: slug,
        slug,
        language: 'en',
        privacyLevel,
        isRestricted,
        communityId: own,
      });

    const publicStory = await story('public', 'public');
    const membersStory = await story('members', 'members_only');
    const editorsStory = await story('editors', 'editors');
    const restrictedStory = await story('restricted', 'editors', true);

    const link = async (
      storyId: number,
      placeId: number,
      speakerId: number
    ) => {
      const edge = {
        communityId: own,
        storyId,
        sortOrder: 0,
        createdAt: T0,
        updatedAt: T0,
      };
      await db.insert(tables.storyPlaces).values({ ...edge, placeId });
      await db.insert(tables.storySpeakers).values({ ...edge, speakerId });
    };

    // Visibility matrix: every name carries the "Vis" marker.
    await link(
      publicStory,
      await place('Vis public'),
      await speaker('Vis public')
    );
    await link(
      membersStory,
      await place('Vis members'),
      await speaker('Vis members')
    );
    await link(
      editorsStory,
      await place('Vis editors'),
      await speaker('Vis editors')
    );
    await link(
      restrictedStory,
      await place('Vis restricted-story'),
      await speaker('Vis restricted-story')
    );
    await link(
      publicStory,
      await place('Vis restricted-row', { isRestricted: true }),
      await speaker('Vis withdrawn', { isActive: false })
    );
    await place('Vis storyless');
    await speaker('Vis storyless');
    await place('Vis foreign', { communityId: foreign });
    await speaker('Vis foreign', { communityId: foreign });

    // Text matching.
    await place(RIVER_NFD);
    await place(TREE_NFC);
    await place('ΒΟΣΠΟΡΟΣ');
    await place('100% Falls', {
      description: '<p>quiet <strong>inlet</strong></p>',
      region: 'Highland',
      typeOfPlace: 'Waterfall',
    });
    await place('100X Falls');
    await place('a_b Creek');
    await place('axb Creek');
    await speaker('José'.normalize('NFD'), {
      affiliation: 'Guaíba 100%_Guild',
    });
    await speaker('100X Speaker');
    await place('Geo inside', { latitude: 1, longitude: 1 });
    await place('Geo outside', { latitude: 40, longitude: 40 });
    // The stored plain text differs from the HTML to show which one is read.
    await place('Stored text', {
      description: '<p>otter bank</p>',
      descriptionPlain: 'heron marsh',
    });
    // More than one scan batch and more than one reload chunk.
    const bulk = BULK.map((name) => ({
      name,
      communityId: own,
      createdAt: T0,
      updatedAt: T0,
    }));
    await db
      .insert(tables.places)
      .values(bulk.map((row) => ({ ...row, isRestricted: false })));
    await db
      .insert(tables.speakers)
      .values(bulk.map((row) => ({ ...row, isActive: true })));
    for (let i = 1; i <= 5; i++) {
      await place(`Page ${i}`);
      await speaker(`Page ${i}`);
    }

    app = createHonoApp({
      repository: new HonoFoundationRepository(db),
      secureCookies: false,
      publicOrigin: API_ORIGIN,
      storage: { read: async () => null },
      serverSecret: makeServerSecret(),
    });
    for (const role of [...ROLES, 'super'] as const) {
      const res = await app.request(API_ORIGIN + '/v2/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          identifier: `${role}@search.example.test`,
          derivedKey: DERIVED_KEY,
          ...(role === 'super' ? {} : { communitySlug: 'search-own' }),
        }),
      });
      expect(res.status).toBe(200);
      cookies[role] = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
    }
  }, 300_000);

  it.each(ROLES)(
    'never matches or counts rows hidden from %s',
    async (role) => {
      const curator = role === 'editor' || role === 'admin';
      // Curators see every unrestricted own row, whatever its stories are,
      // withdrawn speakers included (§6.5). Viewers read public stories only.
      const rows = (kind: 'places' | 'speakers') => {
        if (role === 'viewer') return ['Vis public'];
        if (role === 'member') return ['Vis public', 'Vis members'];
        return [
          'Vis public',
          'Vis members',
          'Vis editors',
          'Vis restricted-story',
          ...(kind === 'speakers' ? ['Vis withdrawn'] : []),
          'Vis storyless',
        ];
      };
      for (const kind of ['places', 'speakers'] as const) {
        const expected = rows(kind);
        const res = await search(kind, 'vis', role);
        expect(res.status).toBe(200);
        expect(res.names).toEqual(expected);
        expect(res.meta.total).toBe(expected.length);
        const hidden = ['restricted-row', 'foreign'];
        if (!curator) hidden.push('withdrawn', 'storyless', 'editors');
        for (const marker of hidden) {
          const probe = await search(kind, `Vis ${marker}`, role);
          expect(probe.names).toEqual([]);
          expect(probe.meta.total).toBe(0);
        }
      }
    }
  );

  it('keeps anonymous and super_admin out', async () => {
    for (const kind of ['places', 'speakers'] as const) {
      expect((await search(kind, 'vis', null)).status).toBe(401);
      expect((await search(kind, 'vis', 'super')).status).toBe(403);
    }
  });

  it('matches NFC and NFD forms case-insensitively, accent-sensitively', async () => {
    for (const term of [RIVER_NFD.normalize('NFC'), RIVER_NFD.toUpperCase()]) {
      expect((await search('places', term)).names).toEqual([RIVER_NFD]);
    }
    expect((await search('places', TREE_NFC.normalize('NFD'))).names).toEqual([
      TREE_NFC,
    ]);
    expect((await search('places', 'βοσποροσ')).names).toEqual(['ΒΟΣΠΟΡΟΣ']);
    expect((await search('places', 'rio sao')).names).toEqual([]);
    expect((await search('speakers', 'JOSÉ'.normalize('NFC'))).meta.total).toBe(
      1
    );
    expect((await search('speakers', 'jose')).meta.total).toBe(0);
  });

  it('treats % and _ as literal characters', async () => {
    expect((await search('places', '%')).names).toEqual(['100% Falls']);
    expect((await search('places', '100%')).names).toEqual(['100% Falls']);
    expect((await search('places', '_')).names).toEqual(['a_b Creek']);
    expect((await search('places', 'a_b')).names).toEqual(['a_b Creek']);
    expect((await search('speakers', '100%_')).meta.total).toBe(1);
    expect((await search('speakers', '100_')).meta.total).toBe(0);
  });

  it('searches place text fields and speaker affiliation, not markup', async () => {
    for (const term of ['quiet inlet', 'highland', 'waterfall']) {
      expect((await search('places', term)).names).toEqual(['100% Falls']);
    }
    expect((await search('places', 'strong')).names).toEqual([]);
    expect((await search('speakers', 'guaíba')).meta.total).toBe(1);
  });

  it('reports totals over matches and pages through them', async () => {
    for (const kind of ['places', 'speakers'] as const) {
      const seen: string[] = [];
      for (const offset of [0, 2, 4]) {
        const page = `&limit=2&offset=${offset}`;
        // Story-less rows stay hidden from viewers even when they match.
        const viewer = await search(kind, 'page', 'viewer', page);
        expect(viewer.meta.total).toBe(0);
        const curator = await search(kind, 'page', 'editor', page);
        expect(curator.meta).toMatchObject({
          total: 5,
          limit: 2,
          offset,
          hasNextPage: offset < 4,
        });
        seen.push(...curator.names);
      }
      expect(seen).toEqual([1, 2, 3, 4, 5].map((i) => `Page ${i}`));
    }
  });

  it('pages across scan batches and reload chunks', async () => {
    for (const kind of ['places', 'speakers'] as const) {
      statements?.splice(0);
      const res = await search(kind, 'bulk', 'editor', '&limit=100&offset=960');
      expect(res.meta.total).toBe(BULK.length);
      expect(res.names).toEqual(BULK.slice(960));
      // D1 rejects a statement with more than 100 bound parameters.
      for (const { sql } of statements ?? []) {
        expect(sql.split('?').length - 1).toBeLessThanOrEqual(100);
      }
    }
  });

  it('reads the stored plain text instead of the HTML', async () => {
    expect((await search('places', 'heron marsh')).names).toEqual([
      'Stored text',
    ]);
    expect((await search('places', 'otter')).meta.total).toBe(0);
  });

  it('applies the spatial filters before matching', async () => {
    for (const filter of ['&bbox=0,0,2,2', '&near=1,1,50']) {
      const res = await search('places', 'geo', 'editor', filter);
      expect(res.names).toEqual(['Geo inside']);
      expect(res.meta.total).toBe(1);
    }
  });

  // Statement recording exists for SQLite only; the query code is shared.
  // Registered conditionally: the PostgreSQL gate fails on skipped tests.
  if (statements)
    it('reads full rows for the requested page only', async () => {
      for (const [kind, term] of [
        ['places', 'page'],
        ['speakers', 'page'],
        ['stories', 'e'],
      ] as const) {
        statements!.length = 0;
        const res = await app.request(
          `${API_ORIGIN}/v2/${kind}?search=${term}&limit=1&offset=1`,
          { headers: { cookie: cookies.editor! } }
        );
        const json = (await res.json()) as any;
        expect(json.meta.total).toBeGreaterThan(1);
        const fullRows = statements!
          .filter(({ sql }) => {
            const [columns, from = ''] = sql.split(' from ');
            return (
              from.startsWith(`"${kind}"`) && columns!.includes('created_at')
            );
          })
          .reduce((sum, { rows }) => sum + rows, 0);
        expect(fullRows).toBe(1);
        // Candidate scans read `description` only where no plain text exists.
        for (const { sql } of statements!) {
          const [columns, from = ''] = sql.split(' from ');
          if (
            from.startsWith(`"${kind}"`) &&
            columns!.includes('"description"') &&
            !columns!.includes('created_at')
          ) {
            expect(columns!.toLowerCase()).toContain('case when');
          }
        }
      }
    });

  it('ignores a blank term and rejects repeated or oversized ones', async () => {
    for (const kind of ['places', 'speakers'] as const) {
      const all = await search(kind, '', 'admin', '&limit=100');
      const blank = await search(kind, '   ', 'admin', '&limit=100');
      expect(blank.meta.total).toBe(all.meta.total);
      expect((await search(kind, 'a', 'admin', '&search=b')).status).toBe(400);
      expect((await search(kind, 'x'.repeat(501))).status).toBe(400);
    }
  });
}

describe('place and speaker search (SQLite)', () => {
  const sqlite = new Sqlite(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const statements: Statement[] = [];
  const db = drizzle(countingClient(sqlite, statements)) as unknown as Database;
  beforeAll(() => {
    migrate(db as any, { migrationsFolder: 'src/db/migrations' });
  });
  afterAll(() => sqlite.close());
  registerSuite(() => db, statements);
});

// Not registered without a target: `test:postgres:suites` fails on any skip.
if (pgDecision.status === 'ready') {
  describe('place and speaker search (PostgreSQL)', () => {
    // A private database per run: other PG suites drop the shared schema.
    const dbName = 'search_' + randomBytes(6).toString('hex');
    let admin: ReturnType<typeof createPostgresClient> | null = null;
    let client: ReturnType<typeof createPostgresClient> | null = null;
    let pgDb: Database | null = null;
    beforeAll(async () => {
      admin = createPostgresClient(pgDecision.url!, {
        max: 1,
        onnotice: () => undefined,
      });
      await admin.unsafe('CREATE DATABASE "' + dbName + '"');
      const target = new URL(pgDecision.url!);
      target.pathname = '/' + dbName;
      client = createPostgresClient(target.toString(), {
        max: 5,
        onnotice: () => undefined,
      });
      pgDb = drizzlePostgres(client) as unknown as Database;
      await migratePostgres(pgDb as any, {
        migrationsFolder: 'src/db/migrations/postgres',
      });
    }, 300_000);
    afterAll(async () => {
      await client?.end();
      if (admin) {
        await admin.unsafe('DROP DATABASE IF EXISTS "' + dbName + '"');
        await admin.end();
      }
    });
    registerSuite(() => pgDb!);
  });
}
