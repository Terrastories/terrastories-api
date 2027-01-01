/**
 * The stand-in for a migrated community that has an account of each role,
 * for the tests of scripts/walkthrough/real-user.ts. The admin is the
 * migrated Rails account that startLocalApp makes; this adds a viewer, a
 * member and an editor, each with a V1 (bcrypt) password, and content that
 * each role sees a different part of.
 *
 * Every name, title and word of the fixture holds a random tag.
 * `privateValues` lists them all with the passwords: the output of a run may
 * hold none of them.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import { count, eq, getTableColumns, like } from 'drizzle-orm';
import { expect } from 'vitest';
import { PNG_BYTES, wavBytes } from '../../../scripts/walkthrough/client.js';
import {
  RAILS_BCRYPT_ALGORITHM,
  railsBcryptKey,
  randomPassword,
} from '../../../scripts/walkthrough/kdf.js';
import type { Role } from '../../../scripts/walkthrough/real-user-run.js';
import { tablesFor } from '../../../src/db/dialect.js';
import type { WidenedQaDatabase } from '../../../scripts/qa/qa-database.js';
import { sha256Hex } from '../../../src/shared/auth-crypto.js';
import {
  deriveDescriptionForWrite,
  deriveTopicNormalized,
  deriveUserIdentityColumns,
} from '../../../src/shared/utils/derived-columns.js';

// Both Drizzle dialects take the same values: the widened handle of the
// persona QA database (scripts/qa/qa-database.ts).
type AnyDb = WidenedQaDatabase;

export interface Account {
  identifier: string;
  password: string;
}

export interface PrivateValues {
  /** The random tag every private value holds. */
  tag: string;
  /** Names of people and places, display names, the community name. */
  names: string[];
  titles: string[];
  /** Every word of the names and titles: a search word comes from them. */
  words: string[];
  logins: string[];
  emails: string[];
  passwords: string[];
  fileNames: string[];
  coordinates: string[];
}

export interface RealUserFixture {
  accounts: Record<Role, Account>;
  privateValues: PrivateValues;
  /** Rows of the stand-in community per table, to prove a run left none. */
  counts: () => Promise<Record<string, number>>;
  /**
   * The rows a run may leave behind, read in the database itself: every
   * story, place, speaker, file, account and import whose name starts with
   * "qa-", as a run names what it makes.
   */
  leftovers: () => Promise<Leftovers>;
  /** The account as the database holds it now. */
  account: (role: Role) => Promise<AccountRow>;
  /** Gives the display name of an account another form. */
  setDisplayName: (role: Role, name: string) => Promise<void>;
  /** Undoes what a sign-in stored: the account has its V1 (bcrypt) password again. */
  revertUpgrade: (role: Role) => Promise<void>;
  /**
   * Gives a story, a place or a speaker another name, as someone else may
   * while a run is on: the run must then leave it alone.
   */
  rename: (
    kind: 'story' | 'place' | 'speaker',
    id: number,
    name: string
  ) => Promise<void>;
  /** The place whose name holds "Import" (with `placeCalledImport`). */
  importPlace?: { id: number };
}

/** What a run left, by kind: ids, and for an account and an import its state. */
export interface Leftovers {
  stories: number[];
  places: number[];
  speakers: number[];
  files: string[];
  users: Array<{ id: number; active: boolean }>;
  imports: Array<{ id: number; status: string }>;
}

export interface AccountRow {
  displayName: string | null;
  passwordAlgorithm: string;
  active: boolean;
}

export interface SeedOptions {
  /**
   * A real place with "Import" in its name: a search that the server
   * ignores must not make a run take it for one of its own.
   */
  placeCalledImport?: boolean;
  /**
   * How many filler stories make the story list a second page (101, the
   * most, by default). A test that looks at no list asks for 0: the run
   * then reads a few pages instead of a hundred.
   */
  fillers?: number;
}

/** Every name a run gives starts with this. */
export const RUN_PREFIX = 'qa-';

export type Put = (key: string, bytes: Uint8Array) => Promise<unknown>;

/** The words of a text, as a search box would offer them. */
export const wordsOf = (text: string): string[] =>
  text.match(/[\p{L}\p{N}]{2,}/gu) ?? [];

/**
 * The output of a run holds nothing private: none of the values of the
 * fixture, and nothing shaped like a credential (a derived key or a digest,
 * a cookie, a file id, an address, an email address, a generated password).
 * `more` holds what a test made on the way: the codes of a sheet.
 */
export function expectNothingPrivate(
  output: string,
  fixture: RealUserFixture,
  more: string[] = []
): void {
  const text = output.toLowerCase();
  const p = fixture.privateValues;
  const values = [
    p.tag,
    ...p.names,
    ...p.titles,
    ...p.words,
    ...p.logins,
    ...p.emails,
    ...p.passwords,
    ...p.fileNames,
    ...p.coordinates,
    ...more,
  ].filter((value) => value.length >= 4);
  for (const value of values)
    expect(text, 'the output holds a private value').not.toContain(
      value.toLowerCase()
    );
  expect(output).not.toMatch(/\b[a-f0-9]{64}\b/);
  expect(output).not.toMatch(/ts_session/i);
  expect(output).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/i);
  expect(output).not.toMatch(/https?:\/\//);
  expect(output).not.toMatch(/@/);
  expect(output).not.toMatch(/\bwt-[A-Za-z0-9_-]{20,}/);
}

/** The stand-in rows of one community; `admin` is its existing admin. */
export async function seedRealUser(
  db: AnyDb,
  put: Put,
  seeded: { slug: string; admin: Account },
  options: SeedOptions = {}
): Promise<RealUserFixture> {
  const t = tablesFor(db);
  const tag = randomBytes(4).toString('hex');
  const [community] = await db
    .select()
    .from(t.communities)
    .where(eq(t.communities.slug, seeded.slug));
  const [adminRow] = await db
    .select()
    .from(t.users)
    .where(eq(t.users.username, seeded.admin.identifier));
  const communityId = community.id as number;
  const adminId = adminRow.id as number;
  const now = Date.now();
  const at = (secondsAgo: number) => new Date(now - secondsAgo * 1000);

  const names = [community.name as string, adminRow.displayName as string];
  /** Invented names, regions, topics and titles: every word is private. */
  const invented: string[] = [];
  const titles: string[] = [];
  const logins = [seeded.admin.identifier];
  const emails = [adminRow.email as string];
  const passwords = [seeded.admin.password];
  const fileNames: string[] = [];
  const coordinates: string[] = [];

  // ---- accounts: a V1 (bcrypt) password each ---------------------------
  const accounts = { admin: seeded.admin } as Record<Role, Account>;
  /** The V1 columns of each account made here, to undo an upgrade of its stored password. */
  const v1 = new Map<Role, Record<string, string>>();
  for (const role of ['viewer', 'member', 'editor'] as const) {
    const identifier = `${tag}-${role}`;
    const password = randomPassword();
    const email = `${identifier}@fixture.example.test`;
    const salt = (await bcrypt.genSalt(10, 'a')).slice(7);
    const wrapped = await railsBcryptKey(password, salt, 10);
    const columns = {
      passwordHash: wrapped,
      passwordAlgorithm: RAILS_BCRYPT_ALGORITHM,
      passwordSalt: salt,
      passwordParams: JSON.stringify({ cost: 10 }),
      passwordVerifier: await sha256Hex(wrapped),
    };
    await db.insert(t.users).values({
      email,
      username: identifier,
      displayName: `${tag} ${role} display`,
      ...deriveUserIdentityColumns({ email, username: identifier }),
      firstName: tag,
      lastName: role,
      role,
      communityId,
      isActive: true,
      // A migrated Rails account: bcrypt wrapped, upgraded at first login.
      ...columns,
    });
    v1.set(role, columns);
    accounts[role] = { identifier, password };
    names.push(`${tag} ${role} display`);
    logins.push(identifier);
    emails.push(email);
    passwords.push(password);
  }

  // ---- media objects -----------------------------------------------------
  const file = async (name: string, type: 'image/png' | 'audio/wav') => {
    const bytes = type === 'image/png' ? PNG_BYTES : wavBytes();
    const id = randomUUID();
    const key = `communities/${communityId}/${id}.bin`;
    await db.insert(t.files).values({
      id,
      filename: `${id}.bin`,
      originalName: name,
      path: key,
      storageKey: key,
      url: `/v2/media/${id}`,
      mimeType: type,
      size: bytes.length,
      byteSize: bytes.length,
      uploadedBy: adminId,
      communityId,
      culturalRestrictions: null,
      createdAt: at(9_000),
      updatedAt: at(9_000),
    });
    await put(key, bytes);
    fileNames.push(name);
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

  // ---- places ------------------------------------------------------------
  // The names, regions and words of this fixture are invented (they end in
  // "holm" or "kin"), so none can be a word of the fixed English output.
  const place = async (
    name: string,
    extra: {
      region: string;
      typeOfPlace: string;
      latitude: number;
      longitude: number;
    },
    secondsAgo: number
  ) => {
    const [row] = await db
      .insert(t.places)
      .values({
        name,
        ...deriveDescriptionForWrite(`<p>${tag} place text</p>`),
        communityId,
        latitude: extra.latitude,
        longitude: extra.longitude,
        typeOfPlace: extra.typeOfPlace,
        region: extra.region,
        isRestricted: false,
        createdAt: at(secondsAgo),
        updatedAt: at(secondsAgo),
      })
      .returning();
    invented.push(name, extra.region);
    // "landing" is a word of the fixed output; the invented type is not.
    if (extra.typeOfPlace.includes(tag)) invented.push(extra.typeOfPlace);
    coordinates.push(String(extra.latitude), String(extra.longitude));
    return row as { id: number };
  };
  const harbour = await place(
    `${tag} Zephyrholm`,
    {
      region: `${tag} Northholm`,
      typeOfPlace: 'landing',
      latitude: -12.3456,
      longitude: 45.6789,
    },
    8_000
  );
  const delta = await place(
    `${tag} Mistyfellholm`,
    {
      region: `${tag} Southholm`,
      typeOfPlace: `${tag} sacredholm`,
      latitude: -12.6789,
      longitude: 45.1234,
    },
    7_900
  );
  // No story: only an editor and an admin list it.
  await place(
    `${tag} Lonenholm`,
    {
      region: `${tag} Eastholm`,
      typeOfPlace: 'landing',
      latitude: 1.2345,
      longitude: 2.3456,
    },
    7_800
  );
  // A real place that a run must never touch, whatever a search answers.
  let importPlace: { id: number } | undefined;
  if (options.placeCalledImport)
    importPlace = await place(
      `${tag} Importholm`,
      {
        region: `${tag} Westholm`,
        typeOfPlace: 'landing',
        latitude: 3.4567,
        longitude: 4.5678,
      },
      7_700
    );
  await attach(
    await file(`${tag}-harbour.png`, 'image/png'),
    'place',
    harbour.id,
    'place_photo'
  );
  await attach(
    await file(`${tag}-harbour-name.wav`, 'audio/wav'),
    'place',
    harbour.id,
    'place_name_audio'
  );

  // ---- the map settings, for an admin to save them unchanged --------------
  await db.insert(t.communityMapConfigs).values({
    communityId,
    styleUrl: null,
    basemapStyle: null,
    centerLatitude: -12.5,
    centerLongitude: 45.4,
    southWestLatitude: -13,
    southWestLongitude: 44.9,
    northEastLatitude: -12,
    northEastLongitude: 45.9,
    zoom: 9.25,
    pitch: 0,
    bearing: 0,
    threeDimensional: false,
    projection: 'mercator',
    staticMapFileId: null,
    createdAt: at(9_000),
    updatedAt: at(9_000),
  });
  coordinates.push('-12.5', '45.4', '9.25');

  // ---- speakers ----------------------------------------------------------
  const speaker = async (
    name: string,
    extra: {
      affiliation: string;
      birthplaceId?: number;
      birthDate?: string;
      photo?: string;
    },
    secondsAgo: number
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
        createdAt: at(secondsAgo),
        updatedAt: at(secondsAgo),
      })
      .returning();
    if (extra.photo)
      await attach(
        await file(extra.photo, 'image/png'),
        'speaker',
        row.id,
        'speaker_photo'
      );
    invented.push(name, extra.affiliation);
    return row as { id: number };
  };
  const aurora = await speaker(
    `${tag} Aurorholm Riverwhisper`,
    {
      affiliation: `${tag} Riverwhisperkin`,
      birthplaceId: harbour.id,
      birthDate: '1948-03-09',
      photo: `${tag}-aurora.png`,
    },
    7_000
  );
  const benito = await speaker(
    `${tag} Benitholm Cloudsinger`,
    {
      affiliation: `${tag} Cloudsingerkin`,
      birthDate: '1952-11-20',
    },
    6_900
  );
  // No story: only an editor and an admin list them.
  await speaker(
    `${tag} Hiddholm Storyweaver`,
    {
      affiliation: `${tag} Storyweaverkin`,
    },
    6_800
  );

  // ---- stories, the oldest first ---------------------------------------
  let slugNo = 0;
  const story = async (
    title: string,
    extra: {
      privacy: 'public' | 'members_only' | 'editors';
      language: string;
      topic?: string;
      places?: Array<{ id: number }>;
      speakers?: Array<{ id: number }>;
      interviewLocationId?: number;
      interviewerId?: number;
      media?: string[];
      link?: string;
    },
    secondsAgo: number
  ) => {
    slugNo += 1;
    const [row] = await db
      .insert(t.stories)
      .values({
        title,
        ...deriveDescriptionForWrite(`<p>${tag} story text</p>`),
        slug: `fixture-${tag}-${slugNo}`,
        communityId,
        createdBy: adminId,
        isRestricted: false,
        privacyLevel: extra.privacy,
        topic: extra.topic ?? null,
        topicNormalized: deriveTopicNormalized(extra.topic ?? null),
        language: extra.language,
        dateInterviewed: at(secondsAgo + 1_000),
        interviewLocationId: extra.interviewLocationId ?? null,
        interviewerId: extra.interviewerId ?? null,
        createdAt: at(secondsAgo),
        updatedAt: at(secondsAgo),
      })
      .returning();
    for (const [ordinal, placeRow] of (extra.places ?? []).entries())
      await db.insert(t.storyPlaces).values({
        communityId,
        storyId: row.id,
        placeId: placeRow.id,
        sortOrder: ordinal,
        createdAt: at(secondsAgo),
        updatedAt: at(secondsAgo),
      });
    for (const [ordinal, speakerRow] of (extra.speakers ?? []).entries())
      await db.insert(t.storySpeakers).values({
        communityId,
        storyId: row.id,
        speakerId: speakerRow.id,
        sortOrder: ordinal,
        createdAt: at(secondsAgo),
        updatedAt: at(secondsAgo),
      });
    for (const [ordinal, fileId] of (extra.media ?? []).entries())
      await attach(fileId, 'story', row.id, 'story_media', ordinal);
    if (extra.link)
      await db.insert(t.externalMediaLinks).values({
        communityId,
        storyId: row.id,
        url: extra.link,
        ordinal: 0,
        createdAt: at(secondsAgo),
      });
    titles.push(title);
    invented.push(title);
    if (extra.topic) invented.push(extra.topic);
    return row as { id: number };
  };
  await story(
    `${tag} Zephyrholm Taleholm`,
    {
      privacy: 'public',
      language: 'en',
      topic: `${tag} waterwaykin`,
      places: [harbour],
      speakers: [aurora],
      interviewLocationId: harbour.id,
      interviewerId: aurora.id,
      media: [
        await file(`${tag}-tale.png`, 'image/png'),
        await file(`${tag}-tale.wav`, 'audio/wav'),
      ],
      link: `https://example.test/${tag}-songholm`,
    },
    5_000
  );
  // Members and editors only.
  await story(
    `${tag} Mistyfellholm Songholm`,
    {
      privacy: 'members_only',
      language: 'pt',
      topic: `${tag} forestpathkin`,
      places: [delta],
      speakers: [benito],
      media: [await file(`${tag}-song.png`, 'image/png')],
    },
    4_900
  );
  // Editors only.
  await story(
    `${tag} Editorsholm Draftholm`,
    {
      privacy: 'editors',
      language: 'en',
    },
    4_800
  );
  await story(
    `${tag} Quietfellholm Chronicolm`,
    {
      privacy: 'public',
      language: 'pt',
      topic: `${tag} waterwaykin`,
      places: [delta],
      speakers: [aurora],
      link: `https://example.test/${tag}-chronicle`,
    },
    4_700
  );
  // A second page of the story list at 100 rows a page.
  for (let index = 1; index <= (options.fillers ?? 101); index += 1) {
    titles.push(`${tag} Fillerholm ${index}`);
    invented.push(`${tag} Fillerholm`);
    await db.insert(t.stories).values({
      title: `${tag} Fillerholm ${index}`,
      communityId,
      createdBy: adminId,
      isRestricted: false,
      privacyLevel: 'public',
      language: 'en',
      slug: `fixture-${tag}-filler-${index}`,
      createdAt: at(4_000 - index),
      updatedAt: at(4_000 - index),
    });
  }

  // ---- the welcome page --------------------------------------------------
  await attach(
    await file(`${tag}-logo.png`, 'image/png'),
    'community',
    communityId,
    'sponsor_logo'
  );

  const privateValues: PrivateValues = {
    tag,
    names,
    titles,
    // The invented words a search box can pick: no plain number (a count
    // in the output could equal it).
    words: [
      ...new Set(invented.flatMap(wordsOf).filter((w) => !/^\d+$/.test(w))),
    ],
    logins,
    emails,
    passwords,
    fileNames,
    coordinates,
  };

  const communityTables = {
    stories: t.stories,
    places: t.places,
    speakers: t.speakers,
    files: t.files,
    attachments: t.attachments,
    users: t.users,
    storyPlaces: t.storyPlaces,
    storySpeakers: t.storySpeakers,
    externalMediaLinks: t.externalMediaLinks,
    importManifests: t.importManifests,
    loginCodes: t.loginCodes,
  };
  return {
    accounts,
    privateValues,
    counts: async () => {
      const out: Record<string, number> = {};
      for (const [name, table] of Object.entries(communityTables)) {
        const { communityId: column } = getTableColumns(table as never);
        const [row] = await db
          .select({ n: count() })
          .from(table as never)
          .where(eq(column as never, communityId));
        out[name] = Number(row?.n ?? 0);
      }
      return out;
    },
    leftovers: async () => {
      const pattern = `${RUN_PREFIX}%`;
      const ids = async (column: unknown, table: unknown) => {
        const rows = (await db
          .select({ id: getTableColumns(table as never).id })
          .from(table as never)
          .where(like(column as never, pattern))) as Array<{ id: unknown }>;
        return rows.map((row) => row.id);
      };
      const users = (await db
        .select({
          id: t.users.id,
          active: t.users.isActive,
        })
        .from(t.users)
        .where(like(t.users.username, pattern))) as Array<{
        id: number;
        active: unknown;
      }>;
      const imports = (await db
        .select({
          id: t.importManifests.id,
          status: t.importManifests.status,
        })
        .from(t.importManifests)
        .where(like(t.importManifests.sourceFileName, pattern))) as Array<{
        id: number;
        status: string;
      }>;
      return {
        stories: (await ids(t.stories.title, t.stories)) as number[],
        places: (await ids(t.places.name, t.places)) as number[],
        speakers: (await ids(t.speakers.name, t.speakers)) as number[],
        files: (await ids(t.files.originalName, t.files)) as string[],
        users: users.map((row) => ({
          id: row.id,
          active: Boolean(row.active),
        })),
        imports,
      };
    },
    account: async (role) => {
      const [row] = (await db
        .select({
          displayName: t.users.displayName,
          passwordAlgorithm: t.users.passwordAlgorithm,
          active: t.users.isActive,
        })
        .from(t.users)
        .where(eq(t.users.username, accounts[role].identifier))) as Array<{
        displayName: string | null;
        passwordAlgorithm: string;
        active: unknown;
      }>;
      return {
        displayName: row?.displayName ?? null,
        passwordAlgorithm: row?.passwordAlgorithm ?? '',
        active: Boolean(row?.active),
      };
    },
    setDisplayName: async (role, name) => {
      await db
        .update(t.users)
        .set({ displayName: name })
        .where(eq(t.users.username, accounts[role].identifier));
      names.push(name);
    },
    /** Undoes what a sign-in stored: the account has its V1 (bcrypt) password again. */
    revertUpgrade: async (role) => {
      const columns = v1.get(role);
      if (!columns) throw new Error(`the ${role} account was not made here`);
      await db
        .update(t.users)
        .set(columns)
        .where(eq(t.users.username, accounts[role].identifier));
    },
    rename: async (kind, id, name) => {
      if (kind === 'story') {
        await db
          .update(t.stories)
          .set({ title: name })
          .where(eq(t.stories.id, id));
        titles.push(name);
      } else if (kind === 'place') {
        await db.update(t.places).set({ name }).where(eq(t.places.id, id));
        names.push(name);
      } else {
        await db.update(t.speakers).set({ name }).where(eq(t.speakers.id, id));
        names.push(name);
      }
    },
    ...(importPlace ? { importPlace } : {}),
  };
}
