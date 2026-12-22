/**
 * Legacy contract evidence (docs/CONTRACTS.md): data migrated from a Rails
 * database serves the Explore client as the Rails Jbuilder views did, and the
 * migrated users can work afterwards, on SQLite, PostgreSQL and Workers/D1.
 *
 * Expected payloads are written by hand from rails/app/views/api/**\/*.jbuilder
 * and the fixture rows (tests/fixtures/rails). Where V2 deliberately differs,
 * the value is declared with `differs(<entry of ALLOWED>, rails, v2)`; any
 * undeclared difference fails. Synthetic data only.
 */
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash } from 'bcrypt';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPostgresClient } from '../../src/db/index.js';
import { createHonoApp } from '../../src/hono-app.js';
import { createLocalStorage } from '../../src/node-storage.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { captureRailsToBundle } from '../../src/migration/rails/capture.js';
import { loadTransformOutput } from '../../src/migration/v2/load.js';
import { transformRailsBundle } from '../../src/migration/v2/transform.js';
import {
  ARGON2ID_ALGORITHM,
  ARGON2ID_PARAMS,
} from '../../src/shared/auth-policy.js';
import { makeDerivedKey, makeVerifierSalt } from '../hono/auth-test-utils.js';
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
// CI sets the flag: there the suite fails instead of skipping.
const required = process.env.QA_REQUIRE_LEGACY_GOLDEN === 'true';
const describeGolden = sourceUrl || required ? describe : describe.skip;
const ORIGIN = 'http://localhost';

// ---- backends ---------------------------------------------------------------

interface Target {
  request(path: string, init?: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

async function nodeTarget(
  database: unknown,
  storageRoot: string,
  close: () => Promise<void>
): Promise<Target> {
  const app = createHonoApp({
    repository: new HonoFoundationRepository(database as never),
    secureCookies: false,
    serverSecret: makeDerivedKey(),
    requireRecoveryCodes: true,
    storage: await createLocalStorage(storageRoot),
  });
  return {
    request: async (path, init) => app.request(ORIGIN + path, init),
    close,
  };
}

async function sqliteTarget(outDir: string, work: string): Promise<Target> {
  const dataDir = join(work, 'sqlite-data');
  const storageRoot = join(work, 'sqlite-media');
  await loadTransformOutput({
    transformDir: outDir,
    target: 'node-sqlite',
    dataDir,
    storageRoot,
  });
  const sqlite = new Database(join(dataDir, 'v2.sqlite'));
  sqlite.pragma('foreign_keys = ON');
  return nodeTarget(drizzleSqlite(sqlite), storageRoot, async () => {
    sqlite.close();
  });
}

async function postgresTarget(outDir: string, work: string): Promise<Target> {
  const storageRoot = join(work, 'postgres-media');
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let ready!: (url: string) => void;
  const url = new Promise<string>((resolve) => (ready = resolve));
  // The database lives until close() lets the helper drop it.
  const database = withIsolatedRailsDatabase(sourceUrl!, async (dbUrl) => {
    ready(dbUrl);
    await held;
  });
  const dbUrl = await Promise.race([url, database.then(() => url)]);
  let sql: ReturnType<typeof createPostgresClient> | undefined;
  const close = async () => {
    try {
      await sql?.end();
    } finally {
      release();
      await database;
    }
  };
  // afterAll has no target to close when setup throws: clean up here.
  try {
    sql = createPostgresClient(dbUrl, {
      max: 2,
      onnotice: () => undefined,
    });
    await migrate(drizzlePostgres(sql), {
      migrationsFolder: fileURLToPath(
        new URL('../../src/db/migrations/postgres', import.meta.url)
      ),
    });
    await loadTransformOutput({
      transformDir: outDir,
      target: 'postgres',
      storageRoot,
      env: { DATABASE_URL: dbUrl, DATABASE_SSL: 'disable' },
    });
    return await nodeTarget(drizzlePostgres(sql), storageRoot, close);
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

async function d1Target(outDir: string, work: string): Promise<Target> {
  const sqlOut = join(work, 'd1-sql');
  await loadTransformOutput({ transformDir: outDir, target: 'd1', sqlOut });
  const worker = startWorkerRuntime(
    await bundleWorkerModule("export { default } from './src/worker.js';"),
    { ENVIRONMENT: 'test', AUTH_SERVER_SECRET: makeDerivedKey() }
  );
  try {
    const db = await worker.getD1Database('DB');
    await applyD1Migrations(db);
    const readJson = async (name: string) =>
      JSON.parse(await readFile(join(sqlOut, name), 'utf8'));
    for (const name of (await readJson('d1-import.json')).files as string[]) {
      const statements = (await readFile(join(sqlOut, name), 'utf8'))
        .split(';\n')
        .map((statement) => statement.trim())
        .filter(Boolean);
      await db.batch(statements.map((statement) => db.prepare(statement)));
    }
    const bucket = await worker.getR2Bucket('MEDIA');
    const { objects } = await readJson('r2-upload-manifest.json');
    for (const object of objects as Array<{ key: string }>)
      await bucket.put(
        object.key,
        await readFile(join(outDir, 'v2-media', object.key))
      );
    return {
      request: async (path, init) =>
        (await worker.dispatchFetch(
          ORIGIN + path,
          init as never
        )) as unknown as Response,
      close: () => worker.dispose(),
    };
  } catch (error) {
    await worker.dispose().catch(() => undefined);
    throw error;
  }
}

// ---- deliberate differences from Rails --------------------------------------

/** The one allowlist: every difference from the Jbuilder output, with why. */
const ALLOWED = {
  mediaUrl:
    'media is served by the V2 public media route, which re-authorizes each read; no ActiveStorage URLs or derived variants (thumbnail is the photo)',
  fileId: 'ActiveStorage blob ids became V2 File ids',
  decimal:
    'Rails encodes decimal columns as JSON strings; V2 serves JSON numbers',
  birthDate: 'the birth timestamp migrates to a calendar date',
  withheldStyle:
    'mapbox:// styles without an exposable pk.* token, and the Rails server default style, are not served (SPEC 6.6)',
  protomaps:
    'V2 adds the Protomaps key, basemap style and the pmBasemapStyle name the client reads',
  nullProperties:
    'story place center is a feature with properties null (docs/EXPLORE-ADAPTER.md)',
  duplicateEdge:
    'a duplicated places_stories row lists its place once (Rails listed it twice)',
  typedEcho: 'id filters are echoed in nextPageMeta as the parsed integers',
  unreadPlace:
    'a place with no publicly readable story answers 404; Rails served any place of a public community (docs/EXPLORE-ADAPTER.md)',
} as const;

const ABSENT = Symbol('absent');
const used = new Set<keyof typeof ALLOWED>();

class Difference {
  constructor(
    readonly reason: keyof typeof ALLOWED,
    readonly rails: unknown,
    readonly v2: unknown
  ) {}
}
const differs = (
  reason: keyof typeof ALLOWED,
  rails: unknown,
  v2: unknown
): Difference => new Difference(reason, rails, v2);

/** Apply the declared differences to a Rails payload. */
function toV2(value: unknown): unknown {
  if (value instanceof Difference) {
    expect(value.v2, value.reason).not.toStrictEqual(value.rails);
    used.add(value.reason);
    return toV2(value.v2);
  }
  if (Array.isArray(value))
    return value.map(toV2).filter((item) => item !== ABSENT);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .map(([key, item]) => [key, toV2(item)] as const)
        .filter(([, item]) => item !== ABSENT)
    );
  return value;
}

// ---- expected payloads ------------------------------------------------------

/** Fixture blob key behind each ActiveStorage attachment id. */
const BLOB_KEYS: Record<number, string> = {
  101: 'storymedia01',
  102: 'placephoto01',
  103: 'placeaudio01',
  104: 'spkrphoto01',
  106: 'commdisp01',
  108: 'sponsorlogo1',
  109: 'sponsorlogo2',
  110: 'sponsorlogo3',
  111: 'staticmap01',
};
const BLOB_IDS: Record<number, number> = {
  101: 100,
  108: 107,
  109: 108,
  110: 109,
};

function expectations(fileIds: Map<number, string>) {
  const issued = new Map<string, number>();
  const media = (attachment: number) => {
    const url =
      ORIGIN +
      '/v2/public/communities/rio_verde/media/' +
      fileIds.get(attachment);
    issued.set(url, attachment);
    return differs('mediaUrl', 'rails:blob/' + attachment, url);
  };
  const blob = (attachment: number) =>
    differs('fileId', BLOB_IDS[attachment], fileIds.get(attachment));
  const decimal = (rails: string) => differs('decimal', rails, Number(rails));

  const aldeia = {
    type: 'Feature',
    id: 50,
    geometry: { type: 'Point', coordinates: [-48.4902, -1.4558] },
    properties: {
      name: 'Aldeia Rio Verde',
      description: 'Mapped place description',
      placenameAudio: media(103),
      photo: media(102),
      thumbnail: media(102),
      region: 'Pará',
      typeOfPlace: 'village',
    },
  };
  const cachoeira = {
    type: 'Feature',
    id: 54,
    geometry: { type: 'Point', coordinates: [-50.25, -3.5] },
    properties: {
      name: 'Cachoeira Baixa',
      description: null,
      placenameAudio: null,
      photo: null,
      thumbnail: null,
      region: 'Baixo Rio',
      typeOfPlace: 'waterfall',
    },
  };

  const protomaps = (key: string | null, style: string | null) => ({
    protomapsApiKey: differs('protomaps', ABSENT, key),
    protomapsBasemapStyle: differs('protomaps', ABSENT, style),
    ...(style ? { pmBasemapStyle: differs('protomaps', ABSENT, style) } : {}),
  });
  // Rails Theme#mapbox_style: the theme URL, else the server default style.
  const rioMap = {
    mapboxAccessToken: differs('withheldStyle', 'legacy-map-token', null),
    mapboxStyle: differs('withheldStyle', 'mapbox://styles/example', null),
    mapbox3dEnabled: true,
    mapProjection: 'globe',
    center: [decimal('-48.4902'), decimal('-1.4558')],
    zoom: decimal('8.5'),
    pitch: decimal('15.0'),
    bearing: decimal('30.0'),
    ...protomaps('legacy-protomaps-key', '{"theme":"light"}'),
  };
  const lagoMap = {
    mapboxAccessToken: null,
    mapboxStyle: differs('withheldStyle', 'rails:default-style', null),
    mapbox3dEnabled: false,
    mapProjection: 'mercator',
    center: [decimal('20.0'), decimal('10.0')],
    zoom: decimal('2.0'),
    pitch: decimal('0.0'),
    bearing: decimal('0.0'),
    ...protomaps(null, null),
  };

  const rioCard = {
    name: 'Comunidade Rio Verde — Amazônia',
    description: '<p>Histórias da Amazônia e do Rio Verde.</p>',
    slug: 'rio_verde',
    createdAt: '2020-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    displayImage: media(106),
    staticMapUrl: media(111),
    mapConfig: rioMap,
  };
  const lagoCard = {
    name: 'Lago Azul',
    description: '<p>Second public community.</p>',
    slug: 'lago_azul',
    createdAt: '2020-01-04T00:00:00.000Z',
    updatedAt: '2024-06-01T00:00:00.000Z',
    mapConfig: lagoMap,
  };

  const option = (label: string, value: string | number, category: string) => ({
    label,
    value,
    category,
  });
  const text = (value: string, category: string) =>
    option(value, value, category);

  const rioShow = {
    data: {
      name: rioCard.name,
      slug: 'rio_verde',
      description: rioCard.description,
      details: {
        name: rioCard.name,
        description: rioCard.description,
        sponsorLogos: [108, 109, 110].map((id) => ({
          url: media(id),
          blobId: blob(id),
        })),
        displayImage: media(106),
      },
      storiesCount: 3,
      points: [aldeia, cachoeira],
      categories: [
        'places',
        'region',
        'type_of_place',
        'speakers',
        'topic',
        'language',
        'speaker_community',
      ],
      filters: [
        option('Aldeia Rio Verde', 50, 'places'),
        option('Cachoeira Baixa', 54, 'places'),
        text('Baixo Rio', 'region'),
        text('Pará', 'region'),
        text('village', 'type_of_place'),
        text('waterfall', 'type_of_place'),
        text('history', 'topic'),
        text('water', 'topic'),
        text('Portuguese', 'language'),
        text('Tupi', 'language'),
        option('Maria da Silva', 40, 'speakers'),
        option('Ana Lima', 43, 'speakers'),
        text('Comunidade Vizinha', 'speaker_community'),
        text('Gente do Norte', 'speaker_community'),
      ],
      mapConfig: {
        ...rioMap,
        centerLat: decimal('-1.4558'),
        centerLong: decimal('-48.4902'),
        swBoundaryLat: decimal('-2.0'),
        swBoundaryLong: decimal('-49.0'),
        neBoundaryLat: decimal('-1.0'),
        neBoundaryLong: decimal('-48.0'),
        maxBounds: [
          [decimal('-49.0'), decimal('-2.0')],
          [decimal('-48.0'), decimal('-1.0')],
        ],
      },
    },
  };

  const listed = (
    id: number,
    title: string,
    topic: string | null,
    desc: string,
    language: string,
    created: string,
    updated: string,
    preview: number | null = null
  ) => ({
    id,
    title,
    topic,
    desc,
    language,
    mediaContentTypes: preview ? ['image'] : [],
    mediaPreviewUrl: preview ? media(preview) : null,
    createdAt: created + 'T00:00:00.000Z',
    updatedAt: updated + 'T00:00:00.000Z',
  });
  const stories = {
    30: listed(
      30,
      'Public Story',
      'history',
      '<p>Public story description</p>',
      'Portuguese',
      '2020-05-01',
      '2024-05-01',
      101
    ),
    35: listed(
      35,
      'Zulu Story',
      'water',
      '<p>Second public story</p>',
      'Tupi',
      '2020-05-10',
      '2024-04-01'
    ),
    36: listed(
      36,
      'Alpha Story',
      null,
      '<p>Third public story</p>',
      'Portuguese',
      '2020-05-20',
      '2024-05-02'
    ),
  };

  const center = (feature: typeof aldeia | typeof cachoeira) => ({
    type: 'Feature',
    id: feature.id,
    geometry: feature.geometry,
    properties: differs('nullProperties', {}, null),
  });
  const storyPlace = {
    id: 50,
    name: 'Aldeia Rio Verde',
    description: 'Mapped place description',
    region: 'Pará',
    placenameAudio: media(103),
    photoUrl: media(102),
    typeOfPlace: 'village',
    center: center(aldeia),
  };
  const story30 = {
    data: {
      id: 30,
      title: 'Public Story',
      desc: '<p>Public story description</p>',
      topic: 'history',
      language: 'Portuguese',
      media: [{ contentType: 'image/png', blob: blob(101), url: media(101) }],
      interviewer: { name: 'Maria da Silva' },
      interviewLocation: { name: 'Aldeia Rio Verde' },
      speakers: [
        {
          id: 40,
          name: 'Maria da Silva',
          speakerCommunity: 'Comunidade Vizinha',
          birthdate: differs(
            'birthDate',
            '1950-06-15T00:00:00.000Z',
            '1950-06-15'
          ),
          photoUrl: media(104),
          birthplace: { name: 'Aldeia Rio Verde' },
        },
      ],
      places: [storyPlace, differs('duplicateEdge', storyPlace, ABSENT)],
      points: [aldeia, differs('duplicateEdge', aldeia, ABSENT)],
    },
  };
  // A speaker without photo, birthdate or birthplace; no interview or media.
  const story35 = {
    data: {
      id: 35,
      title: 'Zulu Story',
      desc: '<p>Second public story</p>',
      topic: 'water',
      language: 'Tupi',
      media: [],
      speakers: [
        {
          id: 43,
          name: 'Ana Lima',
          speakerCommunity: 'Gente do Norte',
          birthdate: null,
        },
      ],
      places: [
        {
          id: 54,
          name: 'Cachoeira Baixa',
          description: null,
          region: 'Baixo Rio',
          placenameAudio: null,
          photoUrl: null,
          typeOfPlace: 'waterfall',
          center: center(cachoeira),
        },
      ],
      points: [cachoeira],
    },
  };
  const place = (feature: typeof aldeia | typeof cachoeira) => ({
    data: {
      id: feature.id,
      name: feature.properties.name,
      description: feature.properties.description,
      region: feature.properties.region,
      placenameAudio: feature.properties.placenameAudio,
      typeOfPlace: feature.properties.typeOfPlace,
      points: [feature],
    },
  });

  return {
    issued,
    storyFileId: fileIds.get(101)!,
    index: { data: [lagoCard, rioCard] },
    searched: { data: [rioCard] },
    rioShow,
    stories,
    points: { 50: aldeia, 54: cachoeira },
    story30,
    story35,
    place50: place(aldeia),
    place54: place(cachoeira),
  };
}

// ---- suite ------------------------------------------------------------------

describeGolden('Legacy Rails data served to the Explore client', () => {
  let work: string;
  let outDir: string;
  let expected: ReturnType<typeof expectations>;
  const password = {
    admin_rio: 'fixture-pass-admin-2026',
    member_rio: 'fixture-pass-member-2026',
    // the fixture's viewer_rio collides by email and is not imported (MANUAL)
    nullemail_user: 'fixture-pass-nullemail-2026',
    admin_sierra: 'fixture-pass-sierra-admin-2026',
  };

  beforeAll(async () => {
    if (!sourceUrl)
      throw new Error('RAILS_MIGRATION_TEST_DATABASE_URL is required');
    work = await mkdtemp(join(tmpdir(), 'rails-golden-'));
    const bundleDir = join(work, 'bundle');
    // Another community's administrator; hashed here so no hash is committed.
    const sierraHash = await hash(password.admin_sierra, 10);
    await withIsolatedRailsDatabase(sourceUrl, async (dbUrl, pool) => {
      await loadFixtureSql(pool, '2024');
      await pool.query(
        await readFile(join(fixtureDir, 'golden-data.sql'), 'utf8')
      );
      await pool.query(
        `INSERT INTO users (id, email, encrypted_password, sign_in_count, created_at, updated_at, role, community_id, super_admin, username, name)
         VALUES (30, 'admin.sierra@example.org', $1, 0, '2020-04-14', '2024-04-14', 2, 11, false, 'admin_sierra', 'Admin Sierra')`,
        [sierraHash]
      );
      await captureRailsToBundle({
        sourceUrl: dbUrl,
        outputDir: bundleDir,
        blobRoot: join(fixtureDir, 'blobs'),
      });
    });
    outDir = join(work, 'out');
    await transformRailsBundle({
      bundleDir,
      outputDir: outDir,
      allowManual: true,
    });
    const migrated = new Database(join(outDir, 'v2.sqlite'), {
      readonly: true,
    });
    expected = expectations(
      new Map(
        (
          migrated
            .prepare('SELECT id, file_id FROM attachments')
            .all() as Array<{
            id: number;
            file_id: string;
          }>
        ).map((row) => [row.id, row.file_id])
      )
    );
    migrated.close();
  }, 180_000);

  describe.each([
    ['SQLite', sqliteTarget],
    ['PostgreSQL', postgresTarget],
    ['Workers/D1', d1Target],
  ] as const)('on %s', (_name, open) => {
    let target: Target;

    beforeAll(async () => {
      target = await open(outDir, work);
    }, 300_000);

    afterAll(async () => {
      await target?.close();
    });

    const get = async (path: string) => {
      const response = await target.request(path);
      expect(response.status, path).toBe(200);
      return (await response.json()) as any;
    };
    const rio = '/explore/communities/rio_verde';

    /** The stories page exactly as the client's axios serializes it. */
    const list = async (
      params: Record<string, string | number | Array<string | number>> = {}
    ) => {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params))
        if (Array.isArray(value))
          for (const item of value) query.append(key + '[]', String(item));
        else query.append(key, String(value));
      return get(rio + '/stories?' + query.toString());
    };

    const expectFixtureBytes = async (url: string) => {
      const attachment = expected.issued.get(url)!;
      const key = BLOB_KEYS[attachment]!;
      const response = await target.request(url.slice(ORIGIN.length));
      expect(response.status, String(attachment)).toBe(200);
      expect(
        Buffer.from(await response.arrayBuffer()).equals(
          await readFile(
            join(fixtureDir, 'blobs', key.slice(0, 2), key.slice(2, 4), key)
          )
        ),
        key
      ).toBe(true);
    };

    it('matches the Jbuilder views and serves every media URL byte for byte', async () => {
      const bodies = [];
      for (const [path, golden] of [
        ['/explore/communities', expected.index],
        ['/explore/communities?search=rio%20verde', expected.searched],
        [rio, expected.rioShow],
        [rio + '/stories/30', expected.story30],
        [rio + '/stories/35', expected.story35],
        [rio + '/places/50', expected.place50],
        [rio + '/places/54', expected.place54],
      ] as const) {
        const body = await get(path);
        expect(body, path).toStrictEqual(toV2(golden));
        bodies.push(body);
      }
      const { stories, points } = expected;
      const page = await list();
      expect(page).toStrictEqual(
        toV2({
          data: {
            points: [points[50], points[54]],
            stories: [stories[36], stories[35], stories[30]],
          },
          meta: {
            total: 3,
            hasNextPage: false,
            nextPageMeta: {
              sort_by: 'created_at',
              sort_dir: 'desc',
              limit: 10,
              offset: null,
            },
          },
        })
      );
      bodies.push(page);

      const urls = new Set(
        JSON.stringify(bodies).match(/http:\/\/localhost\/[^"\\]+/g)
      );
      expect([...urls].sort()).toEqual([...expected.issued.keys()].sort());
      for (const url of urls) await expectFixtureBytes(url);
    });

    it('filters, orders and pages as the client asks', async () => {
      const ids = (body: any) => body.data.stories.map((s: any) => s.id);
      const pointIds = (body: any) => body.data.points.map((p: any) => p.id);
      // [query, story ids, point ids]; Rails mapped every place of each
      // matching story, not only the places that matched the filter.
      const cases: Array<[Parameters<typeof list>[0], number[], number[]]> = [
        [{ places: [54] }, [36, 35], [50, 54]],
        [{ region: ['Pará'] }, [36, 30], [50, 54]],
        [{ region: ['Pará', 'Baixo Rio'] }, [36, 35, 30], [50, 54]],
        [{ type_of_place: ['waterfall'] }, [36, 35], [50, 54]],
        [{ topic: ['water'] }, [35], [54]],
        [{ language: ['Tupi'] }, [35], [54]],
        [{ speakers: [43] }, [35], [54]],
        [{ speakers: [40] }, [36, 30], [50, 54]],
        [{ speaker_community: ['Gente do Norte'] }, [35], [54]],
        // not a Rails parameter: ignored, never widens the audience
        [{ visibility: 'members_only' }, [36, 35, 30], [50, 54]],
        // the client's four sort options
        [{ sort_by: 'created_at', sort_dir: 'desc' }, [36, 35, 30], [50, 54]],
        [{ sort_by: 'title', sort_dir: 'asc' }, [36, 30, 35], [50, 54]],
        [{ sort_by: 'title', sort_dir: 'desc' }, [35, 30, 36], [50, 54]],
      ];
      for (const [params, stories, points] of cases) {
        const body = await list(params);
        const label = JSON.stringify(params);
        expect(ids(body), label).toEqual(stories);
        expect(pointIds(body), label).toEqual(points);
        expect(body.meta.total, label).toBe(stories.length);
      }

      const first = await list({ speakers: [40], limit: 1 });
      expect(first.meta).toStrictEqual(
        toV2({
          total: 2,
          hasNextPage: true,
          nextPageMeta: {
            speakers: differs('typedEcho', ['40'], [40]),
            sort_by: 'created_at',
            sort_dir: 'desc',
            limit: 1,
            offset: 1,
          },
        })
      );
      const next = await list(first.meta.nextPageMeta);
      expect(ids(next)).toEqual([30]);
      expect(next.meta.hasNextPage).toBe(false);
      expect(next.meta.nextPageMeta.offset).toBeNull();
    });

    // The client's "Recently Updated" option; Rails ordered by the column.
    it('orders by updated_at as Rails did', async () => {
      const body = await list({ sort_by: 'updated_at', sort_dir: 'desc' });
      expect(body.data.stories.map((s: any) => s.id)).toEqual([36, 30, 35]);
      const ascending = await list({ sort_by: 'updated_at', sort_dir: 'asc' });
      expect(ascending.data.stories.map((s: any) => s.id)).toEqual([
        35, 30, 36,
      ]);
    });

    it('never serves restricted stories or private communities', async () => {
      const notFound = {
        error: 'Not Found',
        message: 'The requested resource could not be found.',
      };
      for (const path of [
        rio + '/stories/31',
        rio + '/stories/32',
        rio + '/stories/33',
        rio + '/stories/34',
        rio + '/places/51',
        rio + '/places/53',
        '/explore/communities/sierra_alta/stories',
        '/explore/communities/sierra_alta/stories/34',
        '/explore/communities/sierra_alta/places/53',
      ]) {
        const response = await target.request(path);
        expect(response.status, path).toBe(404);
        expect(await response.json(), path).toStrictEqual(notFound);
      }
      // Place 52 is in the public community but has no story: Rails served it.
      const unread = await target.request(rio + '/places/52');
      expect(unread.status).toBe(toV2(differs('unreadPlace', 200, 404)));
      expect(await unread.json()).toStrictEqual(notFound);
      const hidden = await target.request('/explore/communities/sierra_alta');
      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toStrictEqual({
        error: 'Community Not Found',
      });
      const all = JSON.stringify([
        await get('/explore/communities'),
        await get('/explore/communities?search=Sierra'),
        await get(rio),
        await list({ limit: 100 }),
      ]);
      expect(all).not.toMatch(
        /Sierra|Community Story|Editors Story|Unclassified/
      );
    });

    // ---- migrated users (WF-07) -------------------------------------------

    const send = (
      cookie: string,
      method: string,
      path: string,
      body?: unknown
    ) =>
      target.request(path, {
        method,
        headers: {
          Cookie: cookie,
          Origin: ORIGIN,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    /** Sign in with the Rails password, as the V2 client does. */
    const signIn = async (username: keyof typeof password) => {
      const prelogin = await send('', 'POST', '/v2/auth/prelogin', {
        identifier: username,
      });
      expect(prelogin.status, username).toBe(200);
      const { salt, params } = (await prelogin.json()) as any;
      const cost = String(params.cost).padStart(2, '0');
      const key = makeDerivedKey();
      const login = await send('', 'POST', '/v2/auth/login', {
        identifier: username,
        derivedKey: await hash(password[username], `$2b$${cost}$${salt}`),
        upgrade: {
          algorithm: ARGON2ID_ALGORITHM,
          salt: makeVerifierSalt(),
          params: { ...ARGON2ID_PARAMS },
          derivedKey: key,
        },
      });
      expect(login.status, username).toBe(200);
      return {
        cookie: login.headers.get('set-cookie')!.split(';')[0]!,
        key,
      };
    };

    /** Administrators must generate recovery codes before anything else. */
    const passRecoveryGate = async ({
      cookie,
      key,
    }: {
      cookie: string;
      key: string;
    }) => {
      const blocked = await send(cookie, 'GET', '/v2/stories');
      expect(blocked.status).toBe(403);
      expect(((await blocked.json()) as any).code).toBe(
        'recovery_codes_required'
      );
      const codes = await send(cookie, 'POST', '/v2/auth/recovery-codes', {
        currentDerivedKey: key,
      });
      expect(codes.status).toBe(201);
    };

    const storyIds = async (cookie: string) => {
      const response = await send(cookie, 'GET', '/v2/stories?limit=100');
      expect(response.status).toBe(200);
      const { data } = (await response.json()) as any;
      return (data.stories ?? data)
        .map((story: any) => story.id as number)
        .sort((a: number, b: number) => a - b);
    };

    /** Story 30's own media file, as the signed-in API links it. */
    const storyMediaPath = async (cookie: string) => {
      const response = await send(cookie, 'GET', '/v2/stories/30');
      expect(response.status).toBe(200);
      const paths = JSON.stringify(await response.json()).match(
        /\/v2\/(?:public\/communities\/rio_verde\/)?media\/[0-9a-f-]+/g
      );
      const path = paths?.find((p) => p.endsWith(expected.storyFileId));
      expect(path).toBeDefined();
      return path!;
    };

    it('lets migrated users work with what their role allows', async () => {
      const session = await signIn('admin_rio');
      await passRecoveryGate(session);
      const admin = session.cookie;
      expect(await storyIds(admin)).toEqual([30, 31, 32, 35, 36]);
      const mediaPath = await storyMediaPath(admin);
      const media = await send(admin, 'GET', mediaPath);
      expect(media.status).toBe(200);
      expect(Buffer.from(await media.arrayBuffer()).toString()).toBe(
        await readFile(
          join(fixtureDir, 'blobs', 'st', 'or', 'storymedia01'),
          'utf8'
        )
      );

      for (const [username, visible, hidden] of [
        ['nullemail_user', [30, 35, 36], [31, 32]],
        ['member_rio', [30, 31, 35, 36], [32]],
      ] as const) {
        const { cookie } = await signIn(username);
        expect(await storyIds(cookie), username).toEqual(visible);
        for (const id of hidden)
          expect(
            (await send(cookie, 'GET', '/v2/stories/' + id)).status,
            username
          ).toBe(404);
        const edit = await send(cookie, 'PATCH', '/v2/stories/30', {
          title: 'Not allowed',
        });
        expect(edit.status, username).toBe(403);
      }

      const other = await signIn('admin_sierra');
      await passRecoveryGate(other);
      const stranger = other.cookie;
      expect((await send(stranger, 'GET', mediaPath)).status).toBe(404);
      expect(await storyIds(stranger)).toEqual([34]);
      expect((await send(stranger, 'GET', '/v2/stories/30')).status).toBe(404);
      expect(
        (await send(stranger, 'PATCH', '/v2/stories/30', { title: 'Taken' }))
          .status
      ).toBe(404);
      expect((await get(rio + '/stories/30')).data.title).toBe('Public Story');

      const edit = await send(admin, 'PATCH', '/v2/stories/30', {
        title: 'Edited after migration',
      });
      expect(edit.status).toBe(200);
      expect((await get(rio + '/stories/30')).data.title).toBe(
        'Edited after migration'
      );
      expect((await list({ speakers: [40] })).data.stories[1].title).toBe(
        'Edited after migration'
      );
    }, 180_000);
  });

  // A stale entry would hide a future difference.
  it('uses every allowlisted difference', () => {
    expect([...used].sort()).toEqual(Object.keys(ALLOWED).sort());
  });
});
