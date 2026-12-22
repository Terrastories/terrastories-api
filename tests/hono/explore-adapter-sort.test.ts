/**
 * Accent- and case-insensitive order of the Explore title sort and filter
 * option lists: the same expectations on SQLite, PostgreSQL and real D1.
 */
import { randomBytes } from 'node:crypto';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolvePostgresQaTarget } from '../../scripts/qa/qa-database.js';
import { createPostgresClient, type Database } from '../../src/db/index.js';
import { tablesFor } from '../../src/db/dialect.js';
import { ExploreAdapterRepository } from '../../src/repositories/explore-adapter.repository.js';
import {
  applyD1Migrations,
  startWorkerRuntime,
} from '../helpers/worker-runtime.js';

const AGUA_NFD = 'Água'.normalize('NFD');
const ENYE_NFD = 'ñ'.normalize('NFD');
// Insertion (= id) order differs from the expected order.
const TITLES = [
  'Zulu',
  'água',
  'Água',
  'Ñ',
  AGUA_NFD,
  'ã',
  'agua',
  ENYE_NFD,
  'Água',
];
// Folded text, then original text by code point, then id.
const SORTED = [
  'ã',
  AGUA_NFD,
  'agua',
  'Água',
  'Água',
  'água',
  ENYE_NFD,
  'Ñ',
  'Zulu',
];
const DISTINCT_SORTED = [...new Set(SORTED)];
// Enough later titles for a full page of 100, past D1's parameter limit.
const FILLERS = Array.from({ length: 100 }, (_, i) => `zz ${100 + i}`);
const ALL_SORTED = [...SORTED, ...FILLERS];

function registerSuite(getDb: () => Database) {
  let repository: ExploreAdapterRepository;
  let communityId: number;
  const storyIds: number[] = [];
  const placeIds: number[] = [];
  const speakerIds: number[] = [];

  beforeAll(async () => {
    const db = getDb() as any;
    const t = tablesFor(db);
    const when = new Date('2026-01-01T00:00:00Z');
    const stamps = { createdAt: when, updatedAt: when };
    const insert = async (table: unknown, values: object) =>
      (
        await db
          .insert(table)
          .values({ ...values, ...stamps })
          .returning()
      )[0].id as number;
    communityId = await insert(t.communities, {
      name: 'Sort',
      slug: 'sort',
      publicStories: true,
      isActive: true,
    });
    const link = async (title: string, placeId: number, speakerId: number) => {
      const storyId = await insert(t.stories, {
        title,
        slug: `story-${storyIds.length}`,
        communityId,
        privacyLevel: 'public',
        isRestricted: false,
        language: title,
        topic: title,
      });
      storyIds.push(storyId);
      const edge = { communityId, storyId, sortOrder: 0 };
      await insert(t.storyPlaces, { ...edge, placeId });
      await insert(t.storySpeakers, { ...edge, speakerId });
    };
    let placeId = 0;
    let speakerId = 0;
    for (const title of TITLES) {
      placeId = await insert(t.places, {
        name: title,
        region: title,
        typeOfPlace: title,
        communityId,
        latitude: 1,
        longitude: 1,
      });
      speakerId = await insert(t.speakers, {
        name: title,
        affiliation: title,
        communityId,
      });
      placeIds.push(placeId);
      speakerIds.push(speakerId);
      await link(title, placeId, speakerId);
    }
    for (const title of FILLERS) await link(title, placeId, speakerId);
    // Never listed, though its title and place match the title sort below.
    const hidden = await insert(t.stories, {
      title: 'Água',
      slug: 'hidden',
      communityId,
      privacyLevel: 'public',
      isRestricted: true,
      language: 'hidden',
    });
    const edge = { communityId, storyId: hidden, sortOrder: 0 };
    await insert(t.storyPlaces, { ...edge, placeId: placeIds[2]! });
    await insert(t.storySpeakers, { ...edge, speakerId: speakerIds[2]! });
    repository = new ExploreAdapterRepository(db);
  }, 300_000);

  const page = (sortDir: 'asc' | 'desc', limit: number, offset: number) =>
    repository.publicStoryPage(communityId, {
      sortBy: 'title',
      sortDir,
      limit,
      offset,
    });

  it('sorts titles the same way on every page, in both directions', async () => {
    const ascending = [
      ...(await page('asc', 100, 0)).rows,
      ...(await page('asc', 100, 100)).rows,
    ];
    expect(ascending.map((row) => row.title)).toEqual(ALL_SORTED);
    // The two identical titles keep their id order.
    expect([ascending[3]!.id, ascending[4]!.id]).toEqual([
      storyIds[2],
      storyIds[8],
    ]);
    const paged: number[] = [];
    for (let offset = 0; offset < 12; offset += 4) {
      const { rows, total } = await page('desc', 4, offset);
      expect(total).toBe(ALL_SORTED.length);
      paged.push(...rows.map((row) => row.id));
    }
    expect(paged).toEqual(
      ascending
        .map((row) => row.id)
        .reverse()
        .slice(0, 12)
    );
    const descending = [
      ...(await page('desc', 100, 0)).rows,
      ...(await page('desc', 100, 100)).rows,
    ];
    expect(descending.map((row) => row.id)).toEqual(
      ascending.map((row) => row.id).reverse()
    );
    expect(await page('asc', 10, 500)).toEqual({
      rows: [],
      total: ALL_SORTED.length,
    });
  });

  it('applies filters and visibility to the title sort', async () => {
    // The places of Zulu, Água (and the restricted story) and the NFD Água.
    const { rows, total } = await repository.publicStoryPage(communityId, {
      sortBy: 'title',
      sortDir: 'asc',
      limit: 10,
      offset: 0,
      placeIds: [placeIds[0]!, placeIds[2]!, placeIds[4]!],
    });
    expect(total).toBe(3);
    expect(rows.map((row) => row.id)).toEqual([
      storyIds[4],
      storyIds[2],
      storyIds[0],
    ]);
  });

  it('sorts every filter option list the same way', async () => {
    for (const [rows, ids] of [
      [await repository.filterPlaces(communityId), placeIds],
      [await repository.filterSpeakers(communityId), speakerIds],
    ] as const) {
      expect(rows.map((row) => row.name)).toEqual(SORTED);
      // The two identical names keep their id order.
      expect([rows[3]!.id, rows[4]!.id]).toEqual([ids[2], ids[8]]);
    }
    for (const values of [
      repository.filterRegions(communityId),
      repository.filterTypesOfPlace(communityId),
      repository.filterSpeakerCommunities(communityId),
    ])
      expect(await values).toEqual(DISTINCT_SORTED);
    const withFillers = [...DISTINCT_SORTED, ...FILLERS];
    expect(await repository.filterTopics(communityId)).toEqual(withFillers);
    expect(await repository.filterLanguages(communityId)).toEqual(withFillers);
  });
}

describe('Explore accent order (SQLite)', () => {
  const sqlite = new Sqlite(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite) as unknown as Database;
  beforeAll(() => {
    migrate(db as any, { migrationsFolder: 'src/db/migrations' });
  });
  afterAll(() => sqlite.close());
  registerSuite(() => db);
});

describe('Explore accent order (D1)', () => {
  const mf = startWorkerRuntime(
    "export default { fetch() { return new Response('ok'); } };"
  );
  let db: Database;
  beforeAll(async () => {
    const d1 = await mf.getD1Database('DB');
    await applyD1Migrations(d1);
    db = drizzleD1(d1) as unknown as Database;
  }, 300_000);
  afterAll(() => mf.dispose());
  registerSuite(() => db);
});

const pgDecision = resolvePostgresQaTarget(
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);

// Not registered without a target: `test:postgres:suites` fails on any skip.
if (pgDecision.status === 'ready') {
  describe('Explore accent order (PostgreSQL)', () => {
    // A private database per run: other PG suites drop the shared schema.
    const dbName = 'accent_' + randomBytes(6).toString('hex');
    let admin: ReturnType<typeof createPostgresClient> | null = null;
    let client: ReturnType<typeof createPostgresClient> | null = null;
    let db: Database;
    const quiet = { onnotice: () => undefined };
    beforeAll(async () => {
      admin = createPostgresClient(pgDecision.url!, { max: 1, ...quiet });
      await admin.unsafe('CREATE DATABASE "' + dbName + '"');
      const target = new URL(pgDecision.url!);
      target.pathname = '/' + dbName;
      client = createPostgresClient(target.toString(), { max: 5, ...quiet });
      db = drizzlePostgres(client) as unknown as Database;
      await migratePostgres(db as any, {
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
    registerSuite(() => db);
  });
}
