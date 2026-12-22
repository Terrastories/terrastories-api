/**
 * Shared in-memory SQLite Hono harness for the perf scripts (#144).
 *
 * Builds the same Hono app production runs (`createHonoApp`, started by
 * `src/hono-server.ts`) on a freshly migrated in-memory SQLite database and
 * seeds one public community, one administrator with a known client-stretched
 * derived key, and one live session. The seeding was lifted verbatim out of
 * `scripts/perf/protected-request.bench.ts` so the micro-benchmark and the
 * load runner share one fixture instead of duplicating it.
 *
 * Offline by construction: better-sqlite3 `:memory:`, no network, no staging.
 */
import Sqlite from 'better-sqlite3';
import { and, eq, notInArray } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createHonoApp } from '../../../src/hono-app.js';
import { HonoFoundationRepository } from '../../../src/repositories/hono-foundation.repository.js';
import { CommunitySovereigntyRepository } from '../../../src/repositories/community-sovereignty.repository.js';
import { HonoFoundationService } from '../../../src/services/hono-foundation.service.js';
import { communitiesSqlite } from '../../../src/db/schema/communities.js';
import { usersSqlite } from '../../../src/db/schema/users.js';
import { storiesSqlite } from '../../../src/db/schema/stories.js';
import { sessionLifetime } from '../../../src/shared/session-policy.js';
import { createJsonLogger } from '../../../src/shared/observability/log.js';
import {
  argon2Seed,
  makeDerivedKey,
} from '../../../tests/hono/auth-test-utils.js';
import { SEEDED_STORY_COUNT } from './dataset.js';

export { SEEDED_STORY_COUNT };

export interface SqliteAppHarness {
  sqlite: Sqlite.Database;
  db: ReturnType<typeof drizzle>;
  app: ReturnType<typeof createHonoApp>;
  repository: HonoFoundationRepository;
  sovereignty: CommunitySovereigntyRepository;
  service: HonoFoundationService;
  /** Live session token; send it as the `ts_session` cookie value. */
  token: string;
  /** The client-stretched key the seeded account authenticates with. */
  derivedKey: string;
  user: typeof usersSqlite.$inferSelect;
  community: typeof communitiesSqlite.$inferSelect;
  /** The instant the session was issued (also the bench's reference `now`). */
  now: Date;
  serverSecret: string;
  /** Ids of the seeded story dataset (the measured read set). */
  seededStoryIds(): Promise<number[]>;
  /** Delete stories in the seeded community except `ids` (warm-up cleanup). */
  removeStoriesExcept(ids: readonly number[]): Promise<void>;
  /** Close the in-memory database. */
  close(): Promise<void>;
}

/** Build the app on in-memory SQLite and seed community + admin + session. */
export async function createSqliteAppHarness(): Promise<SqliteAppHarness> {
  const sqlite = new Sqlite(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite);
  migrate(db, { migrationsFolder: 'src/db/migrations' });
  const [community] = await db
    .insert(communitiesSqlite)
    .values({
      name: 'Bench',
      slug: 'bench',
      publicStories: true,
      isActive: true,
    })
    .returning();
  const derivedKey = makeDerivedKey();
  const seed = await argon2Seed(derivedKey);
  const [user] = await db
    .insert(usersSqlite)
    .values({
      email: 'bench@example.test',
      username: 'bench',
      displayName: 'Bench',
      ...seed,
      passwordHash: 'x',
      firstName: 'B',
      lastName: 'B',
      role: 'admin',
      communityId: community!.id,
      isActive: true,
    } as never)
    .returning();
  // Fixed story dataset for the `story-read` scenario. Seeded here, before any
  // warm-up, so the measured read workload is a constant independent of
  // `--warmup` (see SEEDED_STORY_COUNT). Public, non-restricted stories in the
  // seeded community are readable by the seeded admin session.
  await db.insert(storiesSqlite).values(
    Array.from({ length: SEEDED_STORY_COUNT }, (_, index) => ({
      title: `Seeded story ${index + 1}`,
      slug: `seeded-story-${index + 1}`,
      communityId: community!.id,
      createdBy: user!.id,
      privacyLevel: 'public',
      isRestricted: false,
    }))
  );
  const repository = new HonoFoundationRepository(db as never);
  const sovereignty = new CommunitySovereigntyRepository(db as never);
  const storage = { read: async () => null };
  const service = new HonoFoundationService(repository, storage as never);
  const now = new Date();
  const token = 'a'.repeat(64);
  const { tokenDigest } =
    await import('../../../src/services/hono-foundation.service.js');
  const tokenHash = await tokenDigest(token);
  await repository.createSession({
    tokenHash,
    user: user as never,
    kind: 'standard',
    createdAt: now,
    idleExpiresAt: new Date(now.getTime() + sessionLifetime),
    absoluteExpiresAt: new Date(now.getTime() + sessionLifetime),
  });
  const serverSecret = makeDerivedKey();
  const app = createHonoApp({
    repository,
    storage,
    serverSecret,
    secureCookies: false,
    // Keep the JSON report on stdout clean: the harness asserts statuses, so
    // per-request log lines are discarded rather than interleaved with it.
    logger: createJsonLogger({ level: 'error', sink: () => {} }),
  });
  return {
    sqlite,
    db,
    app,
    repository,
    sovereignty,
    service,
    token,
    derivedKey,
    user: user as never,
    community: community as never,
    now,
    serverSecret,
    seededStoryIds: async () =>
      (
        await db
          .select({ id: storiesSqlite.id })
          .from(storiesSqlite)
          .where(eq(storiesSqlite.communityId, community!.id))
      ).map((row) => row.id),
    removeStoriesExcept: async (ids) => {
      if (ids.length === 0) return;
      await db
        .delete(storiesSqlite)
        .where(
          and(
            eq(storiesSqlite.communityId, community!.id),
            notInArray(storiesSqlite.id, [...ids])
          )
        );
    },
    close: async () => {
      sqlite.close();
    },
  };
}
