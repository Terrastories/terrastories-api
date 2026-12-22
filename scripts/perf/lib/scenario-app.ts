/**
 * What the search, spatial and upload scenarios (#144 S21) need on top of
 * either backend harness: a bulk-seeded dataset community with its own admin
 * session, and the same Hono app built over a real local file storage in a
 * temporary directory (the base harnesses only stub `storage.read`).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHonoApp } from '../../../src/hono-app.js';
import type { HonoFoundationRepository } from '../../../src/repositories/hono-foundation.repository.js';
import { createLocalStorage } from '../../../src/node-storage.js';
import {
  communitiesPg,
  communitiesSqlite,
} from '../../../src/db/schema/communities.js';
import { placesPg, placesSqlite } from '../../../src/db/schema/places.js';
import { storiesPg, storiesSqlite } from '../../../src/db/schema/stories.js';
import {
  storyPlacesPg,
  storyPlacesSqlite,
} from '../../../src/db/schema/story_places.js';
import { usersPg, usersSqlite } from '../../../src/db/schema/users.js';
import { tokenDigest } from '../../../src/services/hono-foundation.service.js';
import { createJsonLogger } from '../../../src/shared/observability/log.js';
import { sessionLifetime } from '../../../src/shared/session-policy.js';
import { datasetStoryCount, placeCoordinates, SEARCH_TERM } from './dataset.js';

/** Rows per multi-row INSERT: far below both drivers' bound-parameter caps. */
const CHUNK = 500;

export interface SeededDataset {
  /** Live session token of the dataset community's administrator. */
  token: string;
  communityId: number;
  places: number;
  stories: number;
}

/** Bulk-insert the dataset community: places, stories and their links. */
export async function seedDataset(
  backend: 'sqlite' | 'postgres',
  // Either Drizzle database; the two dialect builders share this surface.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: any,
  repository: HonoFoundationRepository,
  places: number
): Promise<SeededDataset> {
  const pg = backend === 'postgres';
  const tables = (
    pg
      ? {
          communities: communitiesPg,
          users: usersPg,
          places: placesPg,
          stories: storiesPg,
          storyPlaces: storyPlacesPg,
        }
      : {
          communities: communitiesSqlite,
          users: usersSqlite,
          places: placesSqlite,
          stories: storiesSqlite,
          storyPlaces: storyPlacesSqlite,
        }
  ) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

  // Private, so the anonymous `public-read` listing does not change.
  const [community] = await db
    .insert(tables.communities)
    .values({
      name: 'Bench data',
      slug: 'bench-data',
      publicStories: false,
      isActive: true,
    })
    .returning();
  const [user] = await db
    .insert(tables.users)
    .values({
      email: 'bench-data@example.test',
      username: 'bench-data',
      displayName: 'Bench data',
      passwordHash: 'x',
      firstName: 'B',
      lastName: 'D',
      role: 'admin',
      communityId: community.id,
      isActive: true,
    })
    .returning();

  const insertChunked = async <T>(
    table: unknown,
    total: number,
    row: (index: number) => T
  ): Promise<number[]> => {
    const ids: number[] = [];
    for (let start = 0; start < total; start += CHUNK) {
      const inserted: Array<{ id: number }> = await db
        .insert(table)
        .values(
          Array.from({ length: Math.min(CHUNK, total - start) }, (_, offset) =>
            row(start + offset)
          )
        )
        .returning();
      for (const { id } of inserted) ids.push(id);
    }
    return ids;
  };

  const placeIds = await insertChunked(tables.places, places, (index) => ({
    name: `Dataset place ${index + 1}`,
    communityId: community.id,
    ...placeCoordinates(index),
  }));
  const stories = datasetStoryCount(places);
  const storyIds = await insertChunked(tables.stories, stories, (index) => ({
    title:
      index % 10 === 0
        ? `Story of the ${SEARCH_TERM} ${index + 1}`
        : `Dataset story ${index + 1}`,
    slug: `dataset-story-${index + 1}`,
    communityId: community.id,
    createdBy: user.id,
    privacyLevel: 'public',
    isRestricted: false,
  }));
  await insertChunked(tables.storyPlaces, stories, (index) => ({
    communityId: community.id,
    storyId: storyIds[index]!,
    placeId: placeIds[index % placeIds.length]!,
    sortOrder: 0,
  }));

  const token = 'b'.repeat(64);
  const now = new Date();
  await repository.createSession({
    tokenHash: await tokenDigest(token),
    user: user as never,
    kind: 'standard',
    createdAt: now,
    idleExpiresAt: new Date(now.getTime() + sessionLifetime),
    absoluteExpiresAt: new Date(now.getTime() + sessionLifetime),
  });
  return { token, communityId: community.id, places, stories };
}

export interface ScenarioApp {
  app: ReturnType<typeof createHonoApp>;
  /** Temporary media root the upload scenario writes to. */
  storageRoot: string;
  /** Remove the temporary media root. */
  close(): Promise<void>;
}

/** The harness app, rebuilt over a real local storage adapter. */
export async function createScenarioApp(
  repository: HonoFoundationRepository,
  serverSecret: string
): Promise<ScenarioApp> {
  const storageRoot = await mkdtemp(path.join(tmpdir(), 'perf-load-media-'));
  const remove = (): Promise<void> =>
    rm(storageRoot, { recursive: true, force: true });
  let app: ReturnType<typeof createHonoApp>;
  try {
    app = createHonoApp({
      repository,
      storage: await createLocalStorage(storageRoot),
      serverSecret,
      secureCookies: false,
      logger: createJsonLogger({ level: 'error', sink: () => {} }),
    });
  } catch (error) {
    await remove();
    throw error;
  }
  return {
    app,
    storageRoot,
    close: remove,
  };
}
