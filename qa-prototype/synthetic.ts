/**
 * The small synthetic community of the QA prototype: an account for each of
 * viewer, member and editor (the stand-in of scripts/walkthrough/local-app.ts
 * brings the admin, with an old V1 password), a few places, speakers and
 * stories of each audience, and tiny valid pictures and audio. None of it is
 * real content. Every password is made for one run and lives in memory.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { eq } from 'drizzle-orm';
import type { WidenedQaDatabase } from '../scripts/qa/qa-database.js';
import {
  ARGON2ID_ALGORITHM,
  POLICY_PARAMS,
  argonDerivedKey,
  randomPassword,
} from '../scripts/walkthrough/kdf.js';
import { tablesFor } from '../src/db/dialect.js';
import { sha256Hex } from '../src/shared/auth-crypto.js';
import {
  deriveDescriptionForWrite,
  deriveTopicNormalized,
  deriveUserIdentityColumns,
} from '../src/shared/utils/derived-columns.js';

/** Public stories without a place, so that every list has a second page. */
export const FILLERS = 24;

/** A picture of one colour, as a valid PNG. */
export function png(
  width: number,
  height: number,
  color: readonly [number, number, number]
): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const head = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(head));
    return Buffer.concat([size, head, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits for each of red, green and blue
  header[9] = 2; // colour type: red, green, blue
  // The filter byte, then the colour of each pixel of the row.
  const pixels = Array.from({ length: width }, () => color).flat();
  const row = Buffer.from([0, ...pixels]);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk(
      'IDAT',
      deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))
    ),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** A short, quiet tone, as a valid WAV file. */
export function wav(seconds = 0.6): Buffer {
  const rate = 8000;
  const samples = Math.round(rate * seconds);
  const buf = Buffer.alloc(44 + samples);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + samples, 4);
  buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(samples, 40);
  for (let at = 0; at < samples; at += 1)
    buf[44 + at] =
      128 + Math.round(60 * Math.sin((2 * Math.PI * 440 * at) / rate));
  return buf;
}

export interface Synthetic {
  accounts: Record<'viewer' | 'member' | 'editor', Account>;
  /** Every title the seed wrote: a copy of the checklist must hold none. */
  titles: string[];
  /** One story of each audience, to ask for it by number. */
  ids: { public: number; members: number; editors: number };
  /** A picture and an audio file a test sends through the page. */
  media: { picture: Buffer; audio: Buffer };
}

interface Account {
  identifier: string;
  password: string;
}

type Put = (key: string, bytes: Uint8Array) => Promise<unknown>;

export async function seedSynthetic(
  db: WidenedQaDatabase,
  put: Put,
  seeded: { slug: string; admin: Account }
): Promise<Synthetic> {
  const t = tablesFor(db);
  const [community] = await db
    .select()
    .from(t.communities)
    .where(eq(t.communities.slug, seeded.slug));
  const [admin] = await db
    .select()
    .from(t.users)
    .where(eq(t.users.username, seeded.admin.identifier));
  const communityId = community.id as number;
  const now = Date.now();
  /** A time `ago` seconds before now: the smallest is the newest. */
  const at = (ago: number) => new Date(now - ago * 1000);
  const titles: string[] = [];

  // ---- accounts with a password of their own ----------------------------

  const accounts = {} as Synthetic['accounts'];
  for (const role of ['viewer', 'member', 'editor'] as const) {
    const identifier = `${role}-qa`;
    const password = randomPassword();
    const email = `${identifier}@qa.example.test`;
    const salt = randomBytes(16).toString('base64');
    const key = await argonDerivedKey(password, salt, POLICY_PARAMS);
    await db.insert(t.users).values({
      email,
      username: identifier,
      displayName: `${role} (QA)`,
      ...deriveUserIdentityColumns({ email, username: identifier }),
      firstName: role,
      lastName: 'QA',
      role,
      communityId,
      isActive: true,
      passwordHash: await sha256Hex(key),
      passwordAlgorithm: ARGON2ID_ALGORITHM,
      passwordSalt: salt,
      passwordParams: JSON.stringify(POLICY_PARAMS),
      passwordVerifier: await sha256Hex(key),
    });
    accounts[role] = { identifier, password };
  }

  // ---- files and attachments --------------------------------------------

  const file = async (name: string, mimeType: string, bytes: Buffer) => {
    const id = randomUUID();
    const key = `communities/${communityId}/${id}.bin`;
    await db.insert(t.files).values({
      id,
      filename: `${id}.bin`,
      originalName: name,
      path: key,
      storageKey: key,
      url: `/v2/media/${id}`,
      mimeType,
      size: bytes.length,
      byteSize: bytes.length,
      uploadedBy: admin.id,
      communityId,
      culturalRestrictions: null,
      createdAt: at(9_000),
      updatedAt: at(9_000),
    });
    await put(key, bytes);
    return id;
  };
  const attach = (
    fileId: string,
    ownerType: string,
    ownerId: number,
    role: string,
    ordinal = 0
  ) =>
    db.insert(t.attachments).values({
      communityId,
      fileId,
      ownerType,
      ownerId,
      role,
      ordinal,
      createdAt: at(9_000),
    });
  const picture = (color: readonly [number, number, number]) =>
    png(320, 200, color);

  // ---- places, one of them without coordinates --------------------------

  const place = async (
    name: string,
    extra: {
      region?: string;
      typeOfPlace?: string;
      latitude: number | null;
      longitude: number | null;
    }
  ) =>
    (
      await db
        .insert(t.places)
        .values({
          name,
          ...deriveDescriptionForWrite(`<p>The place ${name}.</p>`),
          communityId,
          latitude: extra.latitude,
          longitude: extra.longitude,
          typeOfPlace: extra.typeOfPlace ?? null,
          region: extra.region ?? null,
          isRestricted: false,
          createdAt: at(8_000),
          updatedAt: at(8_000),
        })
        .returning()
    )[0] as { id: number };
  const riverbend = await place('Riverbend', {
    region: 'North',
    typeOfPlace: 'landing',
    latitude: 6.8,
    longitude: -58.15,
  });
  const delta = await place('Delta of the mist', {
    region: 'South',
    typeOfPlace: 'sacred place',
    latitude: 6.9,
    longitude: -58.2,
  });
  await place('Unmapped spot', { latitude: null, longitude: null });
  // Only the interview place of a story: whoever may not edit it gets the
  // name and no link (#494).
  const porch = await place('Porch of the telling', {
    latitude: 6.75,
    longitude: -58.1,
  });
  await attach(
    await file('riverbend.png', 'image/png', picture([36, 112, 168])),
    'place',
    riverbend.id,
    'place_photo'
  );
  await attach(
    await file('riverbend-name.wav', 'audio/wav', wav()),
    'place',
    riverbend.id,
    'place_name_audio'
  );

  // ---- speakers ----------------------------------------------------------

  const speaker = async (
    name: string,
    extra: {
      affiliation: string;
      birthplaceId?: number;
      birthDate?: string;
      photo?: boolean;
    }
  ) => {
    const [row] = await db
      .insert(t.speakers)
      .values({
        name,
        communityId,
        birthplaceId: extra.birthplaceId ?? null,
        birthDate: extra.birthDate ?? null,
        affiliation: extra.affiliation,
        isActive: true,
        createdAt: at(7_000),
        updatedAt: at(7_000),
      })
      .returning();
    if (extra.photo)
      await attach(
        await file(`${name}.png`, 'image/png', picture([120, 72, 48])),
        'speaker',
        row.id,
        'speaker_photo'
      );
    return row as { id: number };
  };
  const maria = await speaker('Maria of the river', {
    affiliation: 'River village',
    birthplaceId: riverbend.id,
    birthDate: '1948-03-09',
    photo: true,
  });
  const benito = await speaker('Benito', {
    affiliation: 'Upriver village',
    birthDate: '1952-11-20',
  });

  // ---- stories: the newest is the first ----------------------------------

  const story = async (
    title: string,
    extra: {
      privacy: 'public' | 'members_only' | 'editors';
      ago: number;
      language?: string;
      topic?: string;
      places?: number[];
      speakers?: number[];
      interviewerId?: number;
      interviewLocationId?: number;
      media?: string[];
    }
  ) => {
    titles.push(title);
    const [row] = await db
      .insert(t.stories)
      .values({
        title,
        slug: `qa-${titles.length}`,
        ...deriveDescriptionForWrite(`<p>The text of ${title}.</p>`),
        communityId,
        createdBy: admin.id,
        isRestricted: false,
        privacyLevel: extra.privacy,
        topic: extra.topic ?? null,
        topicNormalized: deriveTopicNormalized(extra.topic ?? null),
        language: extra.language ?? 'en',
        dateInterviewed: at(extra.ago + 1_000),
        interviewLocationId: extra.interviewLocationId ?? null,
        interviewerId: extra.interviewerId ?? null,
        createdAt: at(extra.ago),
        updatedAt: at(extra.ago),
      })
      .returning();
    for (const [sortOrder, id] of (extra.places ?? []).entries())
      await db.insert(t.storyPlaces).values({
        communityId,
        storyId: row.id,
        placeId: id,
        sortOrder,
        createdAt: at(extra.ago),
        updatedAt: at(extra.ago),
      });
    for (const [sortOrder, id] of (extra.speakers ?? []).entries())
      await db.insert(t.storySpeakers).values({
        communityId,
        storyId: row.id,
        speakerId: id,
        sortOrder,
        createdAt: at(extra.ago),
        updatedAt: at(extra.ago),
      });
    for (const [ordinal, id] of (extra.media ?? []).entries())
      await db.insert(t.attachments).values({
        communityId,
        fileId: id,
        ownerType: 'story',
        ownerId: row.id,
        role: 'story_media',
        ordinal,
        createdAt: at(extra.ago),
      });
    return row as { id: number };
  };
  const told = await story('How the river got its name', {
    privacy: 'public',
    ago: 100,
    topic: 'water',
    places: [riverbend.id],
    speakers: [maria.id],
    interviewerId: maria.id,
    interviewLocationId: porch.id,
    media: [
      await file('river-story.png', 'image/png', picture([46, 125, 50])),
      await file('river-story.wav', 'audio/wav', wav()),
    ],
  });
  const sung = await story('Song of the forest', {
    privacy: 'members_only',
    ago: 200,
    language: 'pt',
    topic: 'forest',
    places: [delta.id],
    speakers: [benito.id],
    media: [await file('forest.png', 'image/png', picture([104, 159, 56]))],
  });
  const drafted = await story('Draft for editors only', {
    privacy: 'editors',
    ago: 300,
  });
  await story('The old landing, with no place yet', {
    privacy: 'public',
    ago: 400,
  });
  // The story the stand-in brings is older than these, so it comes last.
  await db
    .update(t.stories)
    .set({ createdAt: at(500), updatedAt: at(500) })
    .where(eq(t.stories.title, 'Migrated story with media'));
  for (let index = 1; index <= FILLERS; index += 1)
    await story(`Filler story ${index}`, {
      privacy: 'public',
      ago: 1_000 + index,
      topic: 'filler',
    });

  return {
    accounts,
    titles,
    ids: { public: told.id, members: sung.id, editors: drafted.id },
    media: { picture: picture([200, 60, 120]), audio: wav() },
  };
}
