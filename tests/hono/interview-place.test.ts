/**
 * The place where an interview was held is not a place the story is about
 * (#494, SPEC-V2 §6.4a). For every caller: a place is associated with a story
 * only through a `story_places` edge. The interview place is a name on the
 * story, and it is listed, opened, counted, searched, filtered, mapped and
 * served as media only for an editor or an admin of the community, or when a
 * story the caller can read also has it as a story place.
 *
 * The database factory keeps the cases backend-neutral, as in
 * role-matrix-a.test.ts: a normal run uses in-memory SQLite, and the
 * PostgreSQL persona gate runs the same matrix through
 * tests/scripts/qa-postgres/interview-place-postgres.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import {
  decidePostgresPersonaQa,
  openPersonaQaDatabase,
} from '../../scripts/qa/qa-database.js';
import { tablesFor } from '../../src/db/dialect.js';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import {
  CommunityReadDetailResponseSchema,
  CommunityStoryDetailResponseSchema,
  CommunityStoriesListResponseSchema,
} from '../../src/shared/schemas/community-reads.js';
import {
  PublicPlaceDetailResponseSchema,
  PublicPlacesListResponseSchema,
  PublicStoriesListResponseSchema,
  PublicStoryDetailResponseSchema,
} from '../../src/shared/schemas/public-content.js';
import { PublicCommunityDetailResponseSchema } from '../../src/shared/schemas/public-communities.js';
import { deriveUserIdentityColumns } from '../../src/shared/utils/derived-columns.js';
import {
  argon2Seed,
  makeDerivedKey,
  makeServerSecret,
} from './auth-test-utils.js';

// The PostgreSQL wrapper imports this file inside the persona gate, so the
// same decision every persona wrapper makes selects the backend here. A
// normal test run has no gate marker and always stays on in-memory SQLite.
const personaDecision = decidePostgresPersonaQa(
  process.env.QA_PERSONAS_POSTGRES,
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);

interface TestDatabase {
  // Both Drizzle dialects expose the same runtime surface, but their
  // TypeScript overloads are incompatible (as in scripts/qa/qa-database.ts).
  db: any;
  close: () => Promise<void>;
}

async function openTestDatabase(): Promise<TestDatabase> {
  if (!personaDecision.run) {
    const sqlite = new Sqlite(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const sqliteDb = drizzle(sqlite);
    migrate(sqliteDb, { migrationsFolder: 'src/db/migrations' });
    return {
      db: sqliteDb,
      close: async () => {
        sqlite.close();
      },
    };
  }
  const database = await openPersonaQaDatabase();
  if (database.dialect !== 'postgresql') {
    await database.close();
    throw new Error(
      'The interview-place matrix requires the PostgreSQL persona database'
    );
  }
  return { db: database.db, close: database.close };
}

const T0 = new Date('2026-06-01T12:00:00.000Z');
const ISO = T0.toISOString();
const ORIGIN = 'https://api.example.test';
const SLUG = 'interview-river';
const KEY = makeDerivedKey();

let opened: TestDatabase | undefined;
let db: any;
let tables: ReturnType<typeof tablesFor>;
let app: ReturnType<typeof createHonoApp>;

const ids: Record<string, number> = {};
const fileIds: Record<string, string> = {};
const cookies: Record<string, string> = {};
/** The place summary a caller gets for a place they may open. */
const summaryOf = new Map<number, Record<string, unknown>>();
const nameOf = new Map<number, string>();
/** The interview place of each story that has one. */
const interviewOf = new Map<number, number>();

async function insertRow(
  table: any,
  values: Record<string, unknown>
): Promise<number> {
  const [row] = await db
    .insert(table)
    .values(values)
    .returning({ id: table.id });
  return row.id as number;
}

interface PlaceFields {
  name: string;
  region: string;
  typeOfPlace: string;
  latitude: number;
  longitude: number;
}

async function place(key: string, fields: PlaceFields): Promise<void> {
  const id = await insertRow(tables.places, {
    ...fields,
    communityId: ids.community!,
    isRestricted: false,
    createdAt: T0,
    updatedAt: T0,
  });
  ids[key] = id;
  nameOf.set(id, fields.name);
  summaryOf.set(id, {
    id,
    name: fields.name,
    description: null,
    typeOfPlace: fields.typeOfPlace,
    region: fields.region,
    latitude: fields.latitude,
    longitude: fields.longitude,
    createdAt: ISO,
    updatedAt: ISO,
  });
}

async function story(
  key: string,
  fields: {
    title: string;
    privacyLevel: 'public' | 'members_only' | 'editors';
    /** A #162 restricted story: hidden from every caller. */
    restricted?: boolean;
    interviewLocationId?: number;
    storyPlaceIds?: number[];
  }
): Promise<void> {
  const id = await insertRow(tables.stories, {
    title: fields.title,
    slug: `interview-${key}`,
    communityId: ids.community!,
    language: 'en',
    privacyLevel: fields.privacyLevel,
    isRestricted: fields.restricted ?? false,
    interviewLocationId: fields.interviewLocationId ?? null,
    interviewerId: ids.speaker ?? null,
    createdAt: T0,
    updatedAt: T0,
  });
  ids[key] = id;
  if (fields.interviewLocationId !== undefined) {
    interviewOf.set(id, fields.interviewLocationId);
  }
  for (const [sortOrder, placeId] of (fields.storyPlaceIds ?? []).entries()) {
    await db.insert(tables.storyPlaces).values({
      communityId: ids.community!,
      storyId: id,
      placeId,
      sortOrder,
      createdAt: T0,
      updatedAt: T0,
    });
  }
}

async function photo(key: string, ownerId: number): Promise<void> {
  const fileId = crypto.randomUUID();
  fileIds[key] = fileId;
  await db.insert(tables.files).values({
    id: fileId,
    filename: `${key}.png`,
    originalName: `${key}.png`,
    path: `communities/${ids.community!}/${key}.png`,
    storageKey: `communities/${ids.community!}/${key}.png`,
    url: `/v2/media/${fileId}`,
    mimeType: 'image/png',
    size: 4,
    byteSize: 4,
    communityId: ids.community!,
    uploadedBy: null,
    isActive: true,
    createdAt: T0,
    updatedAt: T0,
  });
  await db.insert(tables.attachments).values({
    communityId: ids.community!,
    ownerType: 'place',
    ownerId,
    fileId,
    role: 'place_photo',
    ordinal: 0,
    createdAt: T0,
  });
}

beforeAll(async () => {
  opened = await openTestDatabase();
  db = opened.db;
  tables = tablesFor(db);
  const seed = await argon2Seed(KEY);
  let userSeq = 0;

  ids.community = await insertRow(tables.communities, {
    name: 'River Nation',
    slug: SLUG,
    locale: 'en',
    publicStories: true,
    isActive: true,
    createdAt: T0,
    updatedAt: T0,
  });
  ids.otherCommunity = await insertRow(tables.communities, {
    name: 'Other Nation',
    slug: 'interview-other',
    locale: 'en',
    publicStories: true,
    isActive: true,
    createdAt: T0,
    updatedAt: T0,
  });

  const makeUser = async (
    key: string,
    role: string,
    communityId: number
  ): Promise<string> => {
    userSeq += 1;
    const email = `interview-${key}@matrix.example.test`;
    const username = `interview${key}${userSeq}`;
    await insertRow(tables.users, {
      email,
      username,
      ...deriveUserIdentityColumns({ email, username }),
      ...seed,
      firstName: key,
      lastName: 'User',
      role,
      communityId,
      isActive: true,
      createdAt: T0,
      updatedAt: T0,
    });
    return email;
  };
  const accounts: Record<string, { email: string; slug: string }> = {
    viewer: { email: '', slug: SLUG },
    member: { email: '', slug: SLUG },
    editor: { email: '', slug: SLUG },
    admin: { email: '', slug: SLUG },
    other: { email: '', slug: 'interview-other' },
  };
  accounts.viewer!.email = await makeUser('viewer', 'viewer', ids.community);
  accounts.member!.email = await makeUser('member', 'member', ids.community);
  accounts.editor!.email = await makeUser('editor', 'editor', ids.community);
  accounts.admin!.email = await makeUser('admin', 'admin', ids.community);
  accounts.other!.email = await makeUser('other', 'admin', ids.otherCommunity);

  app = createHonoApp({
    repository: new HonoFoundationRepository(db),
    secureCookies: false,
    serverSecret: makeServerSecret(),
    storage: {
      // Four bytes, as each file row of the fixture says.
      read: async (_key: string) => ({
        body: new Uint8Array([1, 2, 3, 4]),
        size: 4,
      }),
    },
  });

  for (const [key, account] of Object.entries(accounts)) {
    const res = await app.request(ORIGIN + '/v2/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        identifier: account.email,
        derivedKey: KEY,
        communitySlug: account.slug,
      }),
    });
    expect(res.status).toBe(200);
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
    expect(cookie).toMatch(/^ts_session=.+/);
    cookies[key] = cookie!;
  }

  // Insertion order is id order, which is the order of every list below.
  await place('story', {
    name: 'Story Bend',
    region: 'North',
    typeOfPlace: 'River',
    latitude: 1,
    longitude: -50,
  });
  await place('both', {
    name: 'Shared Clearing',
    region: 'North',
    typeOfPlace: 'River',
    latitude: 2,
    longitude: -51,
  });
  // Only the interview place of a public story: a caller who may not edit it
  // gets its name on that story and nothing else.
  await place('home', {
    name: 'Interview Porch',
    region: 'Harbor',
    typeOfPlace: 'House',
    latitude: 3,
    longitude: -52,
  });
  // The interview place of a public story, and a story place only of a
  // members-only story.
  await place('hiddenEdge', {
    name: 'Rapid Fork',
    region: 'South',
    typeOfPlace: 'Rapid',
    latitude: 4,
    longitude: -53,
  });
  // Only the interview place of an editors-only story.
  await place('editors', {
    name: 'Back Room',
    region: 'West',
    typeOfPlace: 'Room',
    latitude: 5,
    longitude: -54,
  });
  // Only the interview place of a restricted story (#162), which nobody reads.
  await place('locked', {
    name: 'Locked Shed',
    region: 'Yard',
    typeOfPlace: 'Shed',
    latitude: 7,
    longitude: -56,
  });
  ids.restricted = await insertRow(tables.places, {
    name: 'Restricted Interview Room',
    region: 'Harbor',
    typeOfPlace: 'Room',
    latitude: 6,
    longitude: -55,
    communityId: ids.community!,
    isRestricted: true,
    createdAt: T0,
    updatedAt: T0,
  });

  ids.speaker = await insertRow(tables.speakers, {
    name: 'Ana River',
    communityId: ids.community!,
    isActive: true,
    createdAt: T0,
    updatedAt: T0,
  });

  await photo('homePhoto', ids.home!);
  await photo('bothPhoto', ids.both!);

  await story('porch', {
    title: 'Porchtide Song',
    privacyLevel: 'public',
    interviewLocationId: ids.home,
    storyPlaceIds: [ids.story!],
  });
  await story('clearing', {
    title: 'Clearing Song',
    privacyLevel: 'public',
    interviewLocationId: ids.both,
    storyPlaceIds: [ids.story!],
  });
  await story('thirdBend', {
    title: 'Third Bend Tale',
    privacyLevel: 'public',
    storyPlaceIds: [ids.both!],
  });
  await story('rapid', {
    title: 'Rapid Song',
    privacyLevel: 'public',
    interviewLocationId: ids.hiddenEdge,
  });
  await story('membersFeast', {
    title: 'Members Feast',
    privacyLevel: 'members_only',
    storyPlaceIds: [ids.hiddenEdge!],
  });
  await story('restrictedRoom', {
    title: 'Restricted Room Tale',
    privacyLevel: 'public',
    interviewLocationId: ids.restricted,
  });
  await story('editorsDraft', {
    title: 'Editors Draft',
    privacyLevel: 'editors',
    interviewLocationId: ids.editors,
  });
  await story('sealed', {
    title: 'Sealed Tale',
    privacyLevel: 'public',
    restricted: true,
    interviewLocationId: ids.locked,
  });
  await story('plain', {
    title: 'Plain Tale',
    privacyLevel: 'public',
    storyPlaceIds: [ids.story!],
  });
});

afterAll(async () => {
  await opened?.close();
});

interface Persona {
  name: string;
  /** The signed-in account of the caller; the anonymous caller has none. */
  account?: string;
  /** Reads the community through its own-community routes. */
  own: boolean;
  /** May read community stories: member, editor and admin. */
  member: boolean;
  /** Manages the places of the community: editor and admin. */
  editor: boolean;
}

const PERSONAS: Persona[] = [
  { name: 'anonymous', own: false, member: false, editor: false },
  {
    name: 'viewer',
    account: 'viewer',
    own: true,
    member: false,
    editor: false,
  },
  { name: 'member', account: 'member', own: true, member: true, editor: false },
  { name: 'editor', account: 'editor', own: true, member: true, editor: true },
  { name: 'admin', account: 'admin', own: true, member: true, editor: true },
  {
    name: 'another community',
    account: 'other',
    own: false,
    member: false,
    editor: false,
  },
];

/** The community's routes as the caller reaches them. */
function routes(p: Persona) {
  const base = p.own ? '/v2' : `/v2/public/communities/${SLUG}`;
  return {
    community: p.own ? '/v2/community' : base,
    stories: `${base}/stories`,
    story: (storyId: number) => `${base}/stories/${storyId}`,
    places: `${base}/places`,
    place: (placeId: number) => `${base}/places/${placeId}`,
    media: (fileId: string) =>
      p.own ? `/v2/media/${fileId}` : `${base}/media/${fileId}`,
  };
}

/** Every unrestricted place, in id order. */
const EVERY_PLACE = () => [
  ids.story!,
  ids.both!,
  ids.home!,
  ids.hiddenEdge!,
  ids.editors!,
  ids.locked!,
];

/** The places the caller may open: exactly the places in its list of places. */
const openPlaces = (p: Persona): number[] =>
  p.editor
    ? EVERY_PLACE()
    : p.member
      ? [ids.story!, ids.both!, ids.hiddenEdge!]
      : [ids.story!, ids.both!];

/**
 * The places on the caller's map: an interview place that no readable story
 * has as a story place is on no map, for an editor and an admin too. One that
 * only a restricted story names is left off the same way.
 */
const mappedPlaces = (p: Persona): number[] =>
  openPlaces(p).filter(
    (id) => id !== ids.home && id !== ids.editors && id !== ids.locked
  );

/** Every story, in id order. */
const ALL_STORIES = () => [
  ids.porch!,
  ids.clearing!,
  ids.thirdBend!,
  ids.rapid!,
  ids.membersFeast!,
  ids.restrictedRoom!,
  ids.editorsDraft!,
  ids.plain!,
];
const readableStories = (p: Persona): number[] =>
  ALL_STORIES().filter((storyId) => {
    if (storyId === ids.editorsDraft) return p.editor;
    if (storyId === ids.membersFeast) return p.member;
    return true;
  });

/** What `interviewLocation` the caller gets on a story. */
function interviewLocation(p: Persona, storyId: number): unknown {
  const placeId = interviewOf.get(storyId);
  // No interview place, or a restricted one: a restricted place stays hidden
  // completely, its name too (#162).
  if (placeId === undefined || placeId === ids.restricted) return null;
  return openPlaces(p).includes(placeId)
    ? summaryOf.get(placeId)
    : { name: nameOf.get(placeId) };
}

/** The names of the places the caller may not open. */
const closedNames = (p: Persona): string[] =>
  [...nameOf.entries()]
    .filter(([placeId]) => !openPlaces(p).includes(placeId))
    .map(([, name]) => name);

async function get(p: Persona, path: string) {
  const cookie = p.account ? cookies[p.account] : undefined;
  const res = await app.request(ORIGIN + path, {
    headers: cookie ? { cookie } : {},
  });
  const text = await res.text();
  // A media answer is bytes, not JSON.
  let json: any = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: res.status, text, json };
}

function readPlacesList(json: unknown) {
  const parsed = PublicPlacesListResponseSchema.safeParse(json);
  expect(parsed.success).toBe(true);
  if (!parsed.success) throw new Error('the place list is not its schema');
  return parsed.data;
}

function readCommunity(p: Persona, json: unknown) {
  const parsed = (
    p.own
      ? CommunityReadDetailResponseSchema
      : PublicCommunityDetailResponseSchema
  ).safeParse(json);
  expect(parsed.success).toBe(true);
  if (!parsed.success)
    throw new Error('the community answer is not its schema');
  return parsed.data;
}

function readStoryList(p: Persona, json: unknown) {
  const parsed = (
    p.own ? CommunityStoriesListResponseSchema : PublicStoriesListResponseSchema
  ).safeParse(json);
  expect(parsed.success).toBe(true);
  if (!parsed.success) throw new Error('the story list is not its schema');
  return parsed.data;
}

function readStoryDetail(p: Persona, json: unknown) {
  const parsed = (
    p.own ? CommunityStoryDetailResponseSchema : PublicStoryDetailResponseSchema
  ).safeParse(json);
  expect(parsed.success).toBe(true);
  if (!parsed.success) throw new Error('the story answer is not its schema');
  return parsed.data;
}

const sorted = (values: number[]) => [...values].sort((a, b) => a - b);
const encode = encodeURIComponent;

describe.each(PERSONAS)('an interview place, seen by $name', (p) => {
  const r = routes(p);
  const NOT_FOUND = { error: 'Not found' };

  it('is in the list of places only when the caller may open it', async () => {
    const res = await get(p, r.places);
    expect(res.status).toBe(200);
    const list = readPlacesList(res.json);
    expect(list.data.map((placeRow) => placeRow.id)).toEqual(openPlaces(p));
    expect(list.meta.total).toBe(openPlaces(p).length);
    for (const name of closedNames(p)) {
      expect(res.text).not.toContain(name);
    }
  });

  it('opens by id only for an editor, an admin, or through a story place of a readable story', async () => {
    const missing = await get(p, r.place(2147483000));
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual(NOT_FOUND);

    for (const placeId of [...EVERY_PLACE(), ids.restricted!]) {
      const res = await get(p, r.place(placeId));
      if (openPlaces(p).includes(placeId)) {
        expect(res.status).toBe(200);
        expect(PublicPlaceDetailResponseSchema.parse(res.json).data.id).toBe(
          placeId
        );
      } else {
        // The same answer as a missing id: nothing says the place exists.
        expect(res.status).toBe(404);
        expect(res.json).toEqual(NOT_FOUND);
      }
    }
  });

  it('is a name on the story, and the place only for a caller who may open it', async () => {
    for (const storyId of readableStories(p)) {
      const res = await get(p, r.story(storyId));
      expect(res.status).toBe(200);
      const detail = readStoryDetail(p, res.json);
      expect(detail.data.interviewLocation).toEqual(
        interviewLocation(p, storyId)
      );
      // The raw answer, not only the parsed one: a name is all there is.
      expect(res.json.data.interviewLocation).toEqual(
        interviewLocation(p, storyId)
      );
    }
    // The interviewer does not change: a speaker stays a record.
    const porch = await get(p, r.story(ids.porch!));
    expect(readStoryDetail(p, porch.json).data.interviewer?.id).toBe(
      ids.speaker
    );

    // The story nobody reads (#162) stays out of every answer.
    for (const storyId of [
      ...ALL_STORIES().filter((id) => !readableStories(p).includes(id)),
      ids.sealed!,
    ]) {
      const res = await get(p, r.story(storyId));
      expect(res.status).toBe(404);
      expect(res.json).toEqual(NOT_FOUND);
    }
  });

  it('is the same on every story of the story list', async () => {
    const res = await get(p, `${r.stories}?limit=100`);
    expect(res.status).toBe(200);
    const list = readStoryList(p, res.json);
    // The list is newest first; compare it in id order like the fixture.
    expect(
      list.data.stories
        .map((storyRow) => [storyRow.id, storyRow.interviewLocation] as const)
        .sort((a, b) => a[0] - b[0])
    ).toEqual(
      readableStories(p).map((storyId) => [
        storyId,
        interviewLocation(p, storyId),
      ])
    );
    expect(list.meta.total).toBe(readableStories(p).length);
  });

  it('is on no map unless a story on that map has it as a story place', async () => {
    const community = await get(p, r.community);
    expect(community.status).toBe(200);
    expect(
      readCommunity(p, community.json).data.points.map((point) => point.id)
    ).toEqual(mappedPlaces(p));

    const list = await get(p, r.stories);
    expect(
      readStoryList(p, list.json).data.points.map((point) => point.id)
    ).toEqual(mappedPlaces(p));

    // The search path builds its points apart from the list path. Only the
    // own-community routes take a search.
    if (p.own) {
      const search = await get(p, `${r.stories}?search=${encode('Porchtide')}`);
      expect(
        readStoryList(p, search.json).data.points.map((point) => point.id)
      ).toEqual([ids.story]);
    }

    // A filtered list maps the story places of its stories, never their
    // interview places.
    const filtered = await get(p, `${r.stories}?place=${ids.story}`);
    expect(
      sorted(
        readStoryList(p, filtered.json).data.points.map((point) => point.id)
      )
    ).toEqual([ids.story]);

    const detail = await get(p, r.story(ids.porch!));
    expect(
      readStoryDetail(p, detail.json).data.points.map((point) => point.id)
    ).toEqual([ids.story]);
  });

  it('is a filter option only when the caller may open it', async () => {
    const res = await get(p, r.community);
    const { filters, storiesCount } = readCommunity(p, res.json).data;
    const options = (category: string) =>
      filters
        .filter((option) => option.category === category)
        .map((option) => option.value);

    expect(options('place')).toEqual(openPlaces(p));
    const open = openPlaces(p).map((placeId) => summaryOf.get(placeId)!);
    expect(options('region')).toEqual(
      [...new Set(open.map((row) => row.region))].sort()
    );
    expect(options('typeOfPlace')).toEqual(
      [...new Set(open.map((row) => row.typeOfPlace))].sort()
    );
    // A count of stories counts stories; the interview place changes none.
    expect(storiesCount).toBe(readableStories(p).length);
    for (const name of closedNames(p)) {
      expect(res.text).not.toContain(name);
    }
  });

  it('filters stories only through a story place, for an editor and an admin too', async () => {
    const listed = async (query: string) => {
      const res = await get(p, `${r.stories}?${query}&limit=100`);
      expect(res.status).toBe(200);
      const list = readStoryList(p, res.json);
      return {
        ids: sorted(list.data.stories.map((storyRow) => storyRow.id)),
        total: list.meta.total,
        points: sorted(list.data.points.map((point) => point.id)),
      };
    };
    const readable = (storyIds: number[]) =>
      sorted(
        storyIds.filter((storyId) => readableStories(p).includes(storyId))
      );

    // The interview place of a story does not make that story a story of the place.
    expect(await listed(`place=${ids.home}`)).toEqual({
      ids: [],
      total: 0,
      points: [],
    });
    expect(await listed(`place=${ids.editors}`)).toEqual({
      ids: [],
      total: 0,
      points: [],
    });
    expect(await listed(`place=${ids.both}`)).toEqual({
      ids: [ids.thirdBend],
      total: 1,
      points: [ids.both],
    });
    expect(await listed(`place=${ids.hiddenEdge}`)).toEqual({
      ids: readable([ids.membersFeast!]),
      total: readable([ids.membersFeast!]).length,
      points: readable([ids.membersFeast!]).length ? [ids.hiddenEdge] : [],
    });
    expect(await listed(`place=${ids.restricted}`)).toEqual({
      ids: [],
      total: 0,
      points: [],
    });
    // The story that names this place is restricted: it selects nothing.
    expect(await listed(`place=${ids.locked}`)).toEqual({
      ids: [],
      total: 0,
      points: [],
    });

    // The region and the type of an interview place select no story.
    expect(await listed('region=Harbor')).toEqual({
      ids: [],
      total: 0,
      points: [],
    });
    expect(await listed('typeOfPlace=House')).toEqual({
      ids: [],
      total: 0,
      points: [],
    });
    expect(await listed('typeOfPlace=Room')).toEqual({
      ids: [],
      total: 0,
      points: [],
    });
    expect(await listed('typeOfPlace=Shed')).toEqual({
      ids: [],
      total: 0,
      points: [],
    });
    expect(await listed('region=Yard')).toEqual({
      ids: [],
      total: 0,
      points: [],
    });
    expect(await listed('region=North')).toEqual({
      ids: readable([ids.porch!, ids.clearing!, ids.thirdBend!, ids.plain!]),
      total: readable([ids.porch!, ids.clearing!, ids.thirdBend!, ids.plain!])
        .length,
      points: [ids.story, ids.both],
    });
  });

  // Only the own-community routes take a search.
  if (p.own) {
    it('is found by the place search only by an editor or an admin', async () => {
      const res = await get(p, `${r.places}?search=${encode('Porch')}`);
      expect(res.status).toBe(200);
      const list = readPlacesList(res.json);
      expect(list.data.map((placeRow) => placeRow.id)).toEqual(
        p.editor ? [ids.home] : []
      );
      expect(list.meta.total).toBe(p.editor ? 1 : 0);
      if (!p.editor) expect(res.text).not.toContain('Interview Porch');
    });
  }

  it('has its media served only to an editor or an admin', async () => {
    const home = await get(p, r.media(fileIds.homePhoto!));
    expect(home.status).toBe(p.own && p.editor ? 200 : 404);
    if (home.status === 404) expect(home.json).toEqual(NOT_FOUND);

    // A place everybody may open through a story place serves its media to all.
    const both = await get(p, r.media(fileIds.bothPhoto!));
    expect(both.status).toBe(200);
  });

  if (!p.own && p.account) {
    it('stays closed to the other community on its own-community routes', async () => {
      for (const path of [
        `/v2/stories/${ids.porch}`,
        `/v2/stories/${ids.restrictedRoom}`,
        `/v2/places/${ids.home}`,
        `/v2/places/${ids.both}`,
        `/v2/media/${fileIds.homePhoto}`,
        `/v2/media/${fileIds.bothPhoto}`,
      ]) {
        const res = await get(p, path);
        expect(res.status).toBe(404);
        expect(res.json).toEqual(NOT_FOUND);
      }
    });
  }
});
