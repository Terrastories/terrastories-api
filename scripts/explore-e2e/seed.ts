/**
 * Synthetic data for the Explore browser test (#430). Every name, story and
 * media byte here is invented; the media files in ./media were made with ffmpeg
 * from test patterns.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { tablesFor } from '../../src/db/dialect.js';

export const COMMUNITY = {
  river: {
    name: 'River Valley',
    slug: 'river-valley',
    description: 'Synthetic stories from the river.',
  },
  mountain: {
    name: 'Mountain Voices',
    slug: 'mountain-voices',
    description: 'Synthetic stories from the mountain.',
  },
  secret: {
    name: 'Secret Circle',
    slug: 'secret-circle',
    description: 'Private: must never be visible.',
  },
  closed: {
    name: 'Closed Camp',
    slug: 'closed-camp',
    description: 'Disabled: must never be visible.',
  },
} as const;

export const PLACES = {
  bear: {
    name: 'Bear Creek',
    region: 'North',
    typeOfPlace: 'river',
    latitude: 10.0,
    longitude: -60.0,
  },
  cedar: {
    name: 'Cedar Hill',
    region: 'South',
    typeOfPlace: 'hill',
    latitude: 9.6,
    longitude: -59.6,
  },
  eagle: {
    name: 'Eagle Lake',
    region: 'East',
    typeOfPlace: 'lake',
    latitude: 10.3,
    longitude: -59.4,
  },
} as const;

export const SPEAKERS = {
  ana: { name: 'Ana Silva', affiliation: 'River People' },
  bento: { name: 'Bento Cruz', affiliation: 'Hill People' },
} as const;

/**
 * [title, created day, updated day]. The list is written in the expected A-Z
 * order: accents and letter case do not count ("Água" before "apple"). The two
 * day columns are different permutations, so each sort gives its own order.
 */
const TITLES: [string, number, number][] = [
  ['Água fria', 5, 2],
  ['apple harvest', 11, 9],
  ['Bridge song', 2, 13],
  ['canoe makers', 8, 4],
  ['Drum night', 13, 7],
  ['Eagle watch', 1, 11],
  ['Fire keepers', 10, 1],
  ['Gathering roots', 4, 12],
  ['Hunting moon', 12, 5],
  ['Island voyage', 6, 10],
  ['Juniper tea', 3, 6],
  ['Salmon run', 9, 8],
  ['Winter camp', 7, 3],
];

export const RICH_STORY = {
  title: 'Salmon run',
  description: 'How the salmon come back each year.',
};

const placeKeys = Object.keys(PLACES) as (keyof typeof PLACES)[];
const speakerKeys = Object.keys(SPEAKERS) as (keyof typeof SPEAKERS)[];
const TOPICS = ['Fishing', 'Weaving', 'Songs', 'Plants'];

export const STORIES = TITLES.map(([title, created, updated], index) => ({
  title,
  created,
  updated,
  place: placeKeys[index % 3]!,
  speaker: speakerKeys[(index + 1) % 2]!,
  topic: TOPICS[index % 4]!,
  language: index === 0 || index === 5 ? 'es' : 'en',
}));

// Stored but not exposed, so V2 must never serve it. Not a real style.
const STORED_STYLE_URL = 'mapbox://styles/synthetic/never-real';

/** Text that no page and no response may ever contain. */
export const HIDDEN_TEXT = [
  COMMUNITY.secret.name,
  COMMUNITY.closed.name,
  'Circle only story',
  'Restricted teaching',
  'Members gathering',
  'Sacred Spring',
  'Quiet House',
  STORED_STYLE_URL,
];

const mediaDir = join(dirname(fileURLToPath(import.meta.url)), 'media');
const day = (n: number) => new Date(Date.UTC(2026, 0, n, 12));

export interface Seeded {
  secretStoryId: number;
  secretPlaceId: number;
  secretFileId: string;
  restrictedStoryId: number;
  restrictedPlaceId: number;
  membersStoryId: number;
  membersPlaceId: number;
}

export async function seed(
  databasePath: string,
  storageRoot: string
): Promise<Seeded> {
  const sqlite = new Sqlite(databasePath);
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite);
  const tables = tablesFor(db);
  const stamps = { createdAt: day(1), updatedAt: day(1) };

  const insert = async (
    table: unknown,
    values: Record<string, unknown>
  ): Promise<number> => {
    const rows = (await db
      .insert(table as never)
      .values(values as never)
      .returning()) as unknown as { id: number }[];
    return rows[0]!.id;
  };

  const community = (
    key: keyof typeof COMMUNITY,
    updated: number,
    extra: Record<string, unknown> = {}
  ) =>
    insert(tables.communities, {
      ...COMMUNITY[key],
      publicStories: true,
      isActive: true,
      createdAt: day(1),
      updatedAt: day(updated),
      ...extra,
    });
  const river = await community('river', 20);
  const mountain = await community('mountain', 10);
  const secret = await community('secret', 25, { publicStories: false });
  await community('closed', 26, { isActive: false });

  const user = await insert(tables.users, {
    email: 'seed@example.test',
    passwordHash: 'not-a-password',
    firstName: 'Synthetic',
    lastName: 'Seeder',
    role: 'viewer',
    communityId: river,
    ...stamps,
  });

  const file = async (
    communityId: number,
    source: string,
    mimeType: string
  ): Promise<string> => {
    const id = randomUUID();
    const name = `${id}-${source}`;
    const key = `communities/${communityId}/${name}`;
    const bytes = await readFile(join(mediaDir, source));
    await mkdir(join(storageRoot, dirname(key)), { recursive: true });
    await writeFile(join(storageRoot, key), bytes);
    await db.insert(tables.files).values({
      id,
      filename: name,
      originalName: source,
      path: key,
      storageKey: key,
      url: `/v2/media/${id}`,
      mimeType,
      size: bytes.byteLength,
      byteSize: bytes.byteLength,
      uploadedBy: user,
      communityId,
      isActive: true,
      ...stamps,
    });
    return id;
  };
  const image = (communityId: number) =>
    file(communityId, 'image.png', 'image/png');
  const audio = (communityId: number) =>
    file(communityId, 'audio.mp3', 'audio/mpeg');
  const attach = async (
    communityId: number,
    ownerType: 'story' | 'place' | 'speaker' | 'community',
    ownerId: number,
    role:
      | 'story_media'
      | 'place_photo'
      | 'place_name_audio'
      | 'speaker_photo'
      | 'community_display_image'
      | 'sponsor_logo',
    fileId: string,
    ordinal = 0
  ) => {
    await db
      .insert(tables.attachments)
      .values({ communityId, fileId, ownerType, ownerId, role, ordinal });
  };

  const map = async (communityId: number, extra: Record<string, unknown>) => {
    await db.insert(tables.communityMapConfigs).values({
      communityId,
      centerLatitude: 10.0,
      centerLongitude: -59.7,
      zoom: 8,
      // A stored but unexposed token: V2 must answer null. It is not a real one.
      mapboxAccessToken: ['pk', 'synthetic-never-real'].join('.'),
      mapboxStyleUrl: STORED_STYLE_URL,
      exposeMapboxCredentials: false,
      ...stamps,
      ...extra,
    });
  };
  await map(river, {});
  await map(mountain, { staticMapFileId: await image(mountain) });

  await attach(
    river,
    'community',
    river,
    'community_display_image',
    await image(river)
  );
  await attach(river, 'community', river, 'sponsor_logo', await image(river));

  const place = (communityId: number, values: Record<string, unknown>) =>
    insert(tables.places, { communityId, ...stamps, ...values });
  const placeIds: Record<string, number> = {};
  for (const key of placeKeys) {
    placeIds[key] = await place(river, {
      ...PLACES[key],
      description: `About ${PLACES[key].name}.`,
    });
    await attach(
      river,
      'place',
      placeIds[key]!,
      'place_photo',
      await image(river)
    );
    await attach(
      river,
      'place',
      placeIds[key]!,
      'place_name_audio',
      await audio(river)
    );
  }
  const restrictedPlace = await place(river, {
    name: 'Sacred Spring',
    region: 'Hidden',
    latitude: 9.9,
    longitude: -59.9,
    isRestricted: true,
  });

  const speakerIds: Record<string, number> = {};
  for (const key of speakerKeys) {
    speakerIds[key] = await insert(tables.speakers, {
      communityId: river,
      ...SPEAKERS[key],
      isActive: true,
      ...(key === 'ana'
        ? { birthDate: '1950-06-15', birthplaceId: placeIds.bear }
        : {}),
      ...stamps,
    });
    await attach(
      river,
      'speaker',
      speakerIds[key]!,
      'speaker_photo',
      await image(river)
    );
  }

  const story = async (
    communityId: number,
    values: Record<string, unknown>,
    placeId?: number,
    speakerId?: number
  ) => {
    const id = await insert(tables.stories, {
      communityId,
      createdBy: user,
      slug: randomUUID(),
      privacyLevel: 'public',
      isRestricted: false,
      ...stamps,
      ...values,
    });
    if (placeId !== undefined)
      await db
        .insert(tables.storyPlaces)
        .values({ communityId, storyId: id, placeId, ...stamps });
    if (speakerId !== undefined)
      await db
        .insert(tables.storySpeakers)
        .values({ communityId, storyId: id, speakerId, ...stamps });
    return id;
  };
  for (const item of STORIES) {
    const rich = item.title === RICH_STORY.title;
    const id = await story(
      river,
      {
        title: item.title,
        description: rich ? RICH_STORY.description : null,
        topic: item.topic,
        topicNormalized: item.topic.toLowerCase(),
        language: item.language,
        createdAt: day(item.created),
        updatedAt: day(item.updated),
      },
      placeIds[item.place],
      speakerIds[item.speaker]
    );
    if (!rich) continue;
    const media = [
      await image(river),
      await audio(river),
      await file(river, 'video.webm', 'video/webm'),
    ];
    for (const [ordinal, fileId] of media.entries())
      await attach(river, 'story', id, 'story_media', fileId, ordinal);
  }
  const restrictedStoryId = await story(
    river,
    { title: 'Restricted teaching', isRestricted: true },
    placeIds.bear,
    speakerIds.ana
  );
  // Reachable only through a story that is not public.
  const membersPlace = await place(river, {
    name: 'Quiet House',
    latitude: 9.8,
    longitude: -59.8,
  });
  const membersStoryId = await story(
    river,
    { title: 'Members gathering', privacyLevel: 'members_only' },
    membersPlace,
    speakerIds.ana
  );
  // It has an active speaker, so the restricted place alone keeps it unlisted.
  await story(
    river,
    { title: 'Restricted place only' },
    restrictedPlace,
    speakerIds.ana
  );

  const mountainPlace = await place(mountain, {
    name: 'Snow Peak',
    latitude: 10.0,
    longitude: -59.7,
  });
  const mountainSpeaker = await insert(tables.speakers, {
    communityId: mountain,
    name: 'Carla Dias',
    isActive: true,
    ...stamps,
  });
  await story(
    mountain,
    { title: 'First snow' },
    mountainPlace,
    mountainSpeaker
  );

  const secretPlaceId = await place(secret, {
    name: 'Circle Stone',
    latitude: 1,
    longitude: 1,
  });
  const secretStoryId = await story(
    secret,
    { title: 'Circle only story' },
    secretPlaceId
  );
  const secretFileId = await image(secret);
  await attach(secret, 'story', secretStoryId, 'story_media', secretFileId);

  sqlite.close();
  return {
    secretStoryId,
    secretPlaceId,
    secretFileId,
    restrictedStoryId,
    restrictedPlaceId: restrictedPlace,
    membersStoryId,
    membersPlaceId: membersPlace,
  };
}
