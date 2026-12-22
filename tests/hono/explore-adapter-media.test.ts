/**
 * Explore adapter media and biography fields (#198): the full payload for
 * public rows, and negative sovereignty cases proving that restricted,
 * withdrawn, private and inactive rows leave no field behind and that their
 * media answers 404. Runs on SQLite and, when QA_POSTGRES_URL is set with
 * ALLOW_POSTGRES_TEST_RESET, on PostgreSQL.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { migrate as migrateSqlite } from 'drizzle-orm/better-sqlite3/migrator';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator';
import { eq } from 'drizzle-orm';
import { resolvePostgresQaTarget } from '../../scripts/qa/qa-database.js';
import { createPostgresClient } from '../../src/db/index.js';
import { tablesFor } from '../../src/db/dialect.js';
import { deriveTopicNormalized } from '../../src/shared/utils/derived-columns.js';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';

const pg = resolvePostgresQaTarget(
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);

/** Strings that belong only to rows an anonymous caller may not see. */
const HIDDEN = [
  'Restricted Tale',
  'Community Tale',
  'Sacred Cave',
  'Quiet House',
  'Withdrawn Wim',
  'Unheard Una',
  'hidden-topic',
  'hidden-type',
  'hidden-affiliation',
  '1901-01-01',
];

function suite(backend: 'sqlite' | 'postgresql') {
  let db: any;
  let close: () => Promise<void>;
  let app: ReturnType<typeof createHonoApp>;
  const ids: Record<string, number> = {};
  const files: Record<string, string> = {};
  let queries = 0;
  const logger = { logQuery: () => void queries++ };
  const visibleFiles = [
    'display',
    'sponsor',
    'staticMap',
    'storyImage',
    'storyAudio',
    'storyPdf',
    'placePhoto',
    'placeAudio',
    'speakerPhoto',
  ];

  beforeAll(async () => {
    if (backend === 'sqlite') {
      const sqlite = new Sqlite(':memory:');
      sqlite.pragma('foreign_keys=ON');
      db = drizzleSqlite(sqlite, { logger });
      migrateSqlite(db, { migrationsFolder: 'src/db/migrations' });
      close = async () => void sqlite.close();
    } else {
      // A private database per run: other PostgreSQL suites drop and
      // recreate the shared schema.
      const name = `explore_media_${randomBytes(6).toString('hex')}`;
      const admin = createPostgresClient(pg.url!, {
        max: 1,
        onnotice: () => undefined,
      });
      await admin.unsafe(`CREATE DATABASE "${name}"`);
      const url = new URL(pg.url!);
      url.pathname = `/${name}`;
      const client = createPostgresClient(url.toString(), {
        max: 5,
        onnotice: () => undefined,
      });
      close = async () => {
        await client.end();
        await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
        await admin.end();
      };
      db = drizzlePostgres(client, { logger });
      await migratePostgres(db, {
        migrationsFolder: 'src/db/migrations/postgres',
      });
    }
    await seed();
    app = createHonoApp({
      repository: new HonoFoundationRepository(db),
      secureCookies: false,
      storage: {
        read: async (_key: string, range?: { start: number; end: number }) => {
          const bytes = new Uint8Array([1, 2, 3]);
          return {
            body: range ? bytes.slice(range.start, range.end + 1) : bytes,
            size: bytes.byteLength,
          };
        },
      },
    });
  }, 300000);

  afterAll(async () => {
    await close();
  });

  async function seed() {
    const tables = tablesFor(db);
    const insert = async (
      table: unknown,
      values: Record<string, unknown>
    ): Promise<number> => {
      const [row] = await db
        .insert(table as never)
        .values(values as never)
        .returning();
      return (row as { id: number }).id;
    };
    ids.community = await insert(tables.communities, {
      name: 'Public Alpha',
      slug: 'alpha',
      publicStories: true,
      isActive: true,
    });
    const user = await insert(tables.users, {
      email: 'seed@example.test',
      passwordHash: 'irrelevant',
      firstName: 'Seed',
      lastName: 'User',
      role: 'viewer',
      communityId: ids.community,
    });
    const file = async (name: string, mimeType: string, extra = {}) => {
      const id = crypto.randomUUID();
      await db.insert(tables.files).values({
        id,
        communityId: ids.community,
        filename: name,
        originalName: name,
        path: `communities/${ids.community}/${name}`,
        url: 'https://ignored.invalid/legacy',
        mimeType,
        size: 3,
        uploadedBy: user,
        isActive: true,
        // no database default on PostgreSQL
        createdAt: new Date(),
        updatedAt: new Date(),
        ...extra,
      });
      files[name] = id;
    };
    const attach = (
      ownerType: string,
      ownerId: number,
      role: string,
      name: string,
      ordinal = 0
    ) =>
      db.insert(tables.attachments).values({
        communityId: ids.community,
        fileId: files[name],
        ownerType,
        ownerId,
        role,
        ordinal,
      });

    const place = (key: string, values: Record<string, unknown>) =>
      insert(tables.places, {
        communityId: ids.community,
        latitude: 1,
        longitude: 2,
        ...values,
      }).then((id) => void (ids[key] = id));
    await place('place', { name: 'River Bend', typeOfPlace: 'river' });
    await place('restrictedPlace', {
      name: 'Sacred Cave',
      typeOfPlace: 'hidden-type',
      isRestricted: true,
    });
    // Reachable only from a community story.
    await place('privatePlace', {
      name: 'Quiet House',
      typeOfPlace: 'hidden-type',
    });

    const speaker = (key: string, values: Record<string, unknown>) =>
      insert(tables.speakers, {
        communityId: ids.community,
        ...values,
      }).then((id) => void (ids[key] = id));
    await speaker('speaker', {
      name: 'Elder Ana',
      affiliation: 'River People',
      birthDate: '1950-06-15',
      birthplaceId: ids.place,
    });
    await speaker('secretive', {
      name: 'Born Away',
      birthplaceId: ids.privatePlace,
    });
    await speaker('withdrawn', {
      name: 'Withdrawn Wim',
      affiliation: 'hidden-affiliation',
      birthDate: '1901-01-01',
      isActive: false,
    });
    await speaker('unheard', {
      name: 'Unheard Una',
      affiliation: 'hidden-affiliation',
    });

    const story = (key: string, values: Record<string, unknown>) =>
      insert(tables.stories, {
        communityId: ids.community,
        slug: key,
        createdBy: user,
        privacyLevel: 'public',
        isRestricted: false,
        language: 'en',
        ...values,
      }).then((id) => void (ids[key] = id));
    await story('story', {
      title: 'River Song',
      topic: 'water',
      topicNormalized: 'water',
    });
    await story('restricted', {
      title: 'Restricted Tale',
      topic: 'hidden-topic',
      topicNormalized: 'hidden-topic',
      isRestricted: true,
    });
    await story('members', {
      title: 'Community Tale',
      topic: 'hidden-topic',
      topicNormalized: 'hidden-topic',
      privacyLevel: 'members_only',
    });

    const edge = async (
      storyKey: string,
      placeKeys: string[],
      speakerKeys: string[]
    ) => {
      for (const key of placeKeys)
        await db.insert(tables.storyPlaces).values({
          communityId: ids.community,
          storyId: ids[storyKey],
          placeId: ids[key],
        });
      for (const key of speakerKeys)
        await db.insert(tables.storySpeakers).values({
          communityId: ids.community,
          storyId: ids[storyKey],
          speakerId: ids[key],
        });
    };
    await edge(
      'story',
      ['place', 'restrictedPlace'],
      ['speaker', 'secretive', 'withdrawn']
    );
    await edge('restricted', ['place'], ['unheard']);
    await edge('members', ['privatePlace'], ['unheard']);

    for (const [name, mime] of [
      ['display', 'image/png'],
      ['sponsor', 'image/png'],
      ['staticMap', 'image/png'],
      ['storyImage', 'image/jpeg'],
      ['storyAudio', 'audio/mpeg'],
      ['storyPdf', 'application/pdf'],
      ['placePhoto', 'image/png'],
      ['placeAudio', 'audio/mpeg'],
      ['speakerPhoto', 'image/png'],
      ['restrictedStoryMedia', 'audio/mpeg'],
      ['memberStoryMedia', 'audio/mpeg'],
      ['restrictedPlacePhoto', 'image/png'],
      ['privatePlaceAudio', 'audio/mpeg'],
      ['withdrawnPhoto', 'image/png'],
      ['unheardPhoto', 'image/png'],
    ] as const)
      await file(name, mime);
    await file('inactiveMedia', 'video/mp4', { isActive: false });
    await file('culturalMedia', 'video/mp4', { culturalRestrictions: {} });

    const c = ids.community!;
    await attach('community', c, 'community_display_image', 'display');
    await attach('community', c, 'sponsor_logo', 'sponsor');
    await db.insert(tables.communityMapConfigs).values({
      communityId: c,
      staticMapFileId: files.staticMap,
      protomapsBasemapStyle: 'dark',
    });
    const media = [
      'storyImage',
      'storyAudio',
      'storyPdf',
      'inactiveMedia',
      'culturalMedia',
    ];
    for (const [ordinal, name] of media.entries())
      await attach('story', ids.story!, 'story_media', name, ordinal);
    await attach(
      'story',
      ids.restricted!,
      'story_media',
      'restrictedStoryMedia'
    );
    await attach('story', ids.members!, 'story_media', 'memberStoryMedia');
    await attach('place', ids.place!, 'place_photo', 'placePhoto');
    await attach('place', ids.place!, 'place_name_audio', 'placeAudio');
    await attach(
      'place',
      ids.restrictedPlace!,
      'place_photo',
      'restrictedPlacePhoto'
    );
    await attach(
      'place',
      ids.privatePlace!,
      'place_name_audio',
      'privatePlaceAudio'
    );
    await attach('speaker', ids.speaker!, 'speaker_photo', 'speakerPhoto');
    await attach('speaker', ids.withdrawn!, 'speaker_photo', 'withdrawnPhoto');
    await attach('speaker', ids.unheard!, 'speaker_photo', 'unheardPhoto');
  }

  const url = (name: string) =>
    `http://localhost/v2/public/communities/alpha/media/${files[name]}`;

  const get = async (path: string) => {
    const response = await app.request('http://localhost' + path);
    const text = await response.text();
    return { status: response.status, text, json: JSON.parse(text) };
  };

  const paths = () => [
    '/explore/communities',
    '/explore/communities/alpha',
    '/explore/communities/alpha/stories',
    `/explore/communities/alpha/stories/${ids.story}`,
    `/explore/communities/alpha/places/${ids.place}`,
  ];

  it('serves branding, sponsor logos, static map and every filter category', async () => {
    const card = (await get('/explore/communities')).json.data[0];
    expect(card).toMatchObject({
      displayImage: url('display'),
      staticMapUrl: url('staticMap'),
      mapConfig: { pmBasemapStyle: 'dark' },
    });
    const { data } = (await get('/explore/communities/alpha')).json;
    expect(data.details.sponsorLogos).toEqual([
      { url: url('sponsor'), blobId: files.sponsor },
    ]);
    expect(data.filters).toEqual([
      { label: 'River Bend', value: ids.place, category: 'places' },
      { label: 'river', value: 'river', category: 'type_of_place' },
      { label: 'water', value: 'water', category: 'topic' },
      { label: 'en', value: 'en', category: 'language' },
      { value: ids.secretive, label: 'Born Away', category: 'speakers' },
      { value: ids.speaker, label: 'Elder Ana', category: 'speakers' },
      {
        label: 'River People',
        value: 'River People',
        category: 'speaker_community',
      },
    ]);
  });

  it('serves media, topic, place and speaker fields for public rows', async () => {
    const list = (await get('/explore/communities/alpha/stories')).json.data;
    expect(list.stories).toEqual([
      expect.objectContaining({
        topic: 'water',
        mediaContentTypes: ['image', 'audio', 'pdf'],
        mediaPreviewUrl: url('storyImage'),
      }),
    ]);
    const { data } = (await get(paths()[3]!)).json;
    expect(data.media).toEqual([
      {
        contentType: 'image/jpeg',
        blob: files.storyImage,
        url: url('storyImage'),
      },
      {
        contentType: 'audio/mpeg',
        blob: files.storyAudio,
        url: url('storyAudio'),
      },
      {
        contentType: 'application/pdf',
        blob: files.storyPdf,
        url: url('storyPdf'),
      },
    ]);
    expect(data.speakers).toEqual([
      {
        id: ids.speaker,
        name: 'Elder Ana',
        speakerCommunity: 'River People',
        birthdate: '1950-06-15',
        photoUrl: url('speakerPhoto'),
        birthplace: { name: 'River Bend' },
      },
      // the birthplace is not publicly readable, so it is absent
      {
        id: ids.secretive,
        name: 'Born Away',
        speakerCommunity: null,
        birthdate: null,
      },
    ]);
    expect(data.places).toEqual([
      expect.objectContaining({
        typeOfPlace: 'river',
        photoUrl: url('placePhoto'),
        placenameAudio: url('placeAudio'),
      }),
    ]);
    expect(data.points[0].properties).toMatchObject({
      photo: url('placePhoto'),
      thumbnail: url('placePhoto'),
      placenameAudio: url('placeAudio'),
      typeOfPlace: 'river',
    });
  });

  it('serves every embedded media URL inline-safe, with byte ranges', async () => {
    for (const name of visibleFiles) {
      const response = await app.request(url(name));
      expect(response.status, name).toBe(200);
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
      expect(response.headers.get('content-security-policy')).toContain(
        'sandbox'
      );
      expect(response.headers.get('cross-origin-resource-policy')).toBe(
        'cross-origin'
      );
    }
    const range = await app.request(url('storyAudio'), {
      headers: { Range: 'bytes=1-' },
    });
    expect(range.status).toBe(206);
  });

  it('leaves no trace of hidden rows or files, and their media is 404', async () => {
    const hiddenFiles = Object.keys(files).filter(
      (name) => !visibleFiles.includes(name)
    );
    for (const path of paths()) {
      const { status, text } = await get(path);
      expect(status, path).toBe(200);
      for (const value of HIDDEN)
        expect(text, `${path} ${value}`).not.toContain(value);
      for (const name of hiddenFiles)
        expect(text, `${path} ${name}`).not.toContain(files[name]);
    }
    for (const name of hiddenFiles)
      expect((await app.request(url(name))).status, name).toBe(404);
  });

  it('matches nothing when filtering by values of hidden rows', async () => {
    for (const query of [
      'topic[]=hidden-topic',
      'type_of_place[]=hidden-type',
      'speaker_community[]=hidden-affiliation',
    ]) {
      const { json } = await get(`/explore/communities/alpha/stories?${query}`);
      expect(json.meta.total, query).toBe(0);
      expect(json.data, query).toEqual({ points: [], stories: [] });
    }
  });

  it('filters topics on the normalized column, across case and Unicode forms', async () => {
    const { stories } = tablesFor(db);
    const setTopic = (topic: string) =>
      db
        .update(stories)
        .set({ topic, topicNormalized: deriveTopicNormalized(topic) })
        .where(eq(stories.id, ids.story!));
    const total = async (topic: string) => {
      const query = `topic[]=${encodeURIComponent(topic)}`;
      const { json } = await get(`/explore/communities/alpha/stories?${query}`);
      return json.meta.total;
    };
    await setTopic('Água Viva');
    for (const variant of [
      'Água Viva',
      'água viva',
      'ÁGUA VIVA',
      '  água viva ',
      'A\u{301}gua Viva',
    ])
      expect(await total(variant), variant).toBe(1);
    for (const other of ['agua viva', 'água', '   '])
      expect(await total(other), other).toBe(0);
    await setTopic('water');
  });

  it('orders text filter options ignoring accents and case on every backend', async () => {
    const tables = tablesFor(db);
    const insert = async (table: unknown, values: Record<string, unknown>) => {
      const [row] = await db
        .insert(table as never)
        .values(values as never)
        .returning();
      return (row as { id: number }).id;
    };
    const communityId = ids.community!;
    // Byte order would give Zebra, apple, Árvore. Whitespace-only values are
    // never options.
    for (const value of ['apple', 'Árvore', 'Zebra', '  \t']) {
      const placeId = await insert(tables.places, {
        name: `Order ${value}`,
        typeOfPlace: value,
        region: value.trim() === '' ? value : undefined,
        communityId,
        latitude: 1,
        longitude: 2,
      });
      const speakerId = await insert(tables.speakers, {
        name: `Order ${value}`,
        affiliation: value,
        communityId,
      });
      const [user] = await db.select().from(tables.users).limit(1);
      const storyId = await insert(tables.stories, {
        title: `Order ${value}`,
        slug: `order-${placeId}`,
        topic: value,
        topicNormalized: deriveTopicNormalized(value),
        communityId,
        createdBy: user.id,
        privacyLevel: 'public',
        isRestricted: false,
        language: value.trim() === '' ? value : 'en',
      });
      await db
        .insert(tables.storyPlaces)
        .values({ communityId, storyId, placeId });
      await db
        .insert(tables.storySpeakers)
        .values({ communityId, storyId, speakerId });
    }

    const { filters } = (await get('/explore/communities/alpha')).json.data;
    const values = (category: string) =>
      (filters as { category: string; value: string }[])
        .filter((option) => option.category === category)
        .map((option) => option.value);
    expect(values('topic')).toEqual(['apple', 'Árvore', 'water', 'Zebra']);
    for (const category of ['region', 'language'])
      expect(values(category).filter((value) => value.trim() === '')).toEqual(
        []
      );
    expect(values('type_of_place')).toEqual([
      'apple',
      'Árvore',
      'river',
      'Zebra',
    ]);
    expect(values('speaker_community')).toEqual([
      'apple',
      'Árvore',
      'River People',
      'Zebra',
    ]);
  });

  it('accepts every sort and pages it stably, as the Explore client asks', async () => {
    const tables = tablesFor(db);
    const insert = async (table: unknown, values: Record<string, unknown>) => {
      const [row] = await db
        .insert(table as never)
        .values(values as never)
        .returning();
      return (row as { id: number }).id;
    };
    const communityId = ids.community!;
    const placeId = await insert(tables.places, {
      name: 'Sort Bend',
      region: 'Upper River',
      communityId,
      latitude: 1,
      longitude: 2,
    });
    const speakerId = await insert(tables.speakers, {
      name: 'Sort Speaker',
      communityId,
    });
    const [user] = await db.select().from(tables.users).limit(1);
    const day = (n: number) => new Date(Date.UTC(2020, 0, n));
    const story = async (title: string, created: number, updated: number) => {
      const storyId = await insert(tables.stories, {
        title,
        slug: `sort-${title}-${created}-${updated}-${Math.random()}`,
        communityId,
        createdBy: user.id,
        privacyLevel: 'public',
        isRestricted: false,
        language: 'en',
        createdAt: day(created),
        updatedAt: day(updated),
      });
      await db
        .insert(tables.storyPlaces)
        .values({ communityId, storyId, placeId });
      await db
        .insert(tables.storySpeakers)
        .values({ communityId, storyId, speakerId });
      return storyId;
    };
    // b and c tie on every key, so only the id orders them.
    const a = await story('beta', 1, 2);
    const b = await story('alpha', 2, 3);
    const c = await story('alpha', 2, 3);
    const d = await story('Gamma', 3, 1);

    /** Follow meta.nextPageMeta one story at a time, like the client. */
    const walk = async (sort: Record<string, string>) => {
      const seen: number[] = [];
      let params: Record<string, unknown> = {
        ...sort,
        places: [placeId],
        limit: 1,
      };
      for (let page = 0; page < 6; page++) {
        const query = new URLSearchParams();
        for (const [key, value] of Object.entries(params)) {
          if (Array.isArray(value))
            for (const item of value) query.append(`${key}[]`, String(item));
          else if (value !== null) query.set(key, String(value));
        }
        const { status, json } = await get(
          `/explore/communities/alpha/stories?${query}`
        );
        expect(status, String(query)).toBe(200);
        seen.push(...json.data.stories.map((row: { id: number }) => row.id));
        if (!json.meta.hasNextPage) return seen;
        params = json.meta.nextPageMeta;
      }
      return seen;
    };
    const sort = (sort_by: string, sort_dir: string) =>
      walk({ sort_by, sort_dir });
    expect(await walk({})).toEqual([d, c, b, a]);
    expect(await sort('created_at', 'desc')).toEqual([d, c, b, a]);
    expect(await sort('created_at', 'asc')).toEqual([a, b, c, d]);
    expect(await sort('title', 'asc')).toEqual([b, c, a, d]);
    expect(await sort('title', 'desc')).toEqual([d, a, c, b]);
    expect(await sort('updated_at', 'desc')).toEqual([c, b, a, d]);
    expect(await sort('updated_at', 'asc')).toEqual([d, a, b, c]);
  });

  it('accepts every filter category and option the detail offers', async () => {
    const { data } = (await get('/explore/communities/alpha')).json;
    const offered = data.filters as { category: string; value: unknown }[];
    expect([...new Set(offered.map((o) => o.category))].sort()).toEqual(
      [...(data.categories as string[])].sort()
    );
    for (const { category, value } of offered) {
      const query = new URLSearchParams([[`${category}[]`, String(value)]]);
      const { status, json } = await get(
        `/explore/communities/alpha/stories?${query}`
      );
      expect(status, String(query)).toBe(200);
      expect(json.meta.total, String(query)).toBeGreaterThan(0);
    }
    expect((await get('/explore/communities?search=alp')).status).toBe(200);
    expect((await get('/explore/communities?search=')).status).toBe(200);
  });

  it('withdraws every media URL once the community turns private', async () => {
    const { communities } = tablesFor(db);
    await db
      .update(communities)
      .set({ publicStories: false })
      .where(eq(communities.id, ids.community!));
    expect((await get('/explore/communities')).json.data).toEqual([]);
    for (const path of paths().slice(1))
      expect((await get(path)).status, path).toBe(404);
    for (const name of visibleFiles)
      expect((await app.request(url(name))).status, name).toBe(404);
  });

  // Runs last: it adds communities the earlier exact lists do not expect.
  it('lists communities with a query count that does not grow', async () => {
    const tables = tablesFor(db);
    const add = async (index: number) => {
      const [community] = await db
        .insert(tables.communities)
        .values({
          name: `Counted ${index}`,
          slug: `counted-${index}`,
          publicStories: true,
          isActive: true,
        })
        .returning();
      await db.insert(tables.communityMapConfigs).values({
        communityId: community.id,
        protomapsBasemapStyle: 'light',
      });
    };
    const count = async (expected: number) => {
      queries = 0;
      const { json } = await get('/explore/communities');
      expect(json.data).toHaveLength(expected);
      return queries;
    };
    await add(0);
    const one = await count(1);
    for (let index = 1; index <= 30; index++) await add(index);
    expect(await count(31)).toBe(one);
    // Well under the 50 queries D1 Free allows per request.
    expect(one).toBeLessThanOrEqual(10);
  });
}

describe('Explore adapter media (SQLite)', () => suite('sqlite'));

describe.skipIf(pg.status !== 'ready')(
  'Explore adapter media (PostgreSQL)',
  () => suite('postgresql')
);
