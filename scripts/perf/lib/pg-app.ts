/**
 * PostgreSQL Hono harness for the perf scripts (#144).
 *
 * The PostgreSQL twin of `sqlite-app.ts`: it builds the same Hono app
 * (`createHonoApp`) the production runtime starts, on a freshly migrated
 * PostgreSQL database, and seeds the same one public community, one
 * administrator with a known client-stretched derived key, one live session
 * and the fixed story dataset.
 *
 * The target comes from `QA_POSTGRES_URL` (the repository's dedicated
 * PostgreSQL test-server variable, never `DATABASE_URL`, which the Vitest
 * config pins to in-memory SQLite). Each run creates its OWN throwaway
 * database on that server, migrates it with the PostgreSQL migration history,
 * and drops it again on close, so concurrent runs and other PostgreSQL suites
 * never share schema or data and no existing database is reset.
 */
import { randomBytes } from 'node:crypto';
import { and, eq, notInArray } from 'drizzle-orm';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator';
import type postgres from 'postgres';
import { createHonoApp } from '../../../src/hono-app.js';
import { createPostgresClient } from '../../../src/db/index.js';
import { HonoFoundationRepository } from '../../../src/repositories/hono-foundation.repository.js';
import { CommunitySovereigntyRepository } from '../../../src/repositories/community-sovereignty.repository.js';
import { HonoFoundationService } from '../../../src/services/hono-foundation.service.js';
import { communitiesPg } from '../../../src/db/schema/communities.js';
import { usersPg } from '../../../src/db/schema/users.js';
import { storiesPg } from '../../../src/db/schema/stories.js';
import { sessionLifetime } from '../../../src/shared/session-policy.js';
import { createJsonLogger } from '../../../src/shared/observability/log.js';
import { DatabaseConfigSchema } from '../../../src/shared/config/schema.js';
import {
  argon2Seed,
  makeDerivedKey,
} from '../../../tests/hono/auth-test-utils.js';
import { SEEDED_STORY_COUNT } from './dataset.js';

/** The dedicated PostgreSQL test-server variable this harness reads. */
export const POSTGRES_URL_ENV = 'QA_POSTGRES_URL';

/** Optional explicit name for the throwaway database (env or CLI flag). */
export const DATABASE_NAME_ENV = 'PERF_PG_DATABASE_NAME';

/**
 * Accepted throwaway database names. Restricted to the `perf_load_` namespace
 * and a conservative identifier alphabet so a caller-supplied name can never
 * target (and later drop) an unrelated database.
 */
export const DATABASE_NAME_PATTERN = /^perf_load_[a-z0-9_]{1,40}$/;

/**
 * Pool size of the production runtime. `getDb()` hands postgres.js
 * `config.database.poolSize`, which no environment variable overrides, so
 * production always runs this schema default. It is read from the schema
 * rather than through `getConfig()`: that validates the whole process
 * environment, so a benchmark would depend on production secrets to size
 * its pool.
 */
export const PRODUCTION_POOL_SIZE = DatabaseConfigSchema.parse({}).poolSize;

const POSTGRES_MIGRATIONS = 'src/db/migrations/postgres';

/** A fresh random throwaway database name (the default when none is given). */
export function defaultPerfDatabaseName(): string {
  return `perf_load_${randomBytes(6).toString('hex')}`;
}

/** Fail closed unless `name` is a safe `perf_load_*` identifier. */
export function assertPerfDatabaseName(name: string): string {
  if (!DATABASE_NAME_PATTERN.test(name))
    throw new Error(
      `invalid PostgreSQL database name "${name}": expected --pg-database-name or ${DATABASE_NAME_ENV} to match ${DATABASE_NAME_PATTERN}`
    );
  return name;
}

/**
 * The explicitly requested database name from the environment, or `undefined`.
 * A set-but-invalid value throws instead of silently falling back to a random
 * name, so a typo can never make a run drop the wrong database.
 */
export function resolvePerfDatabaseName(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const raw = env[DATABASE_NAME_ENV]?.trim();
  if (!raw) return undefined;
  return assertPerfDatabaseName(raw);
}

/**
 * The PostgreSQL server URL when it is set and actually points at
 * PostgreSQL, otherwise `null` (so a caller can skip cleanly). `DATABASE_URL`
 * is deliberately not consulted: it is not a PostgreSQL selector here.
 */
export function resolvePerfPostgresUrl(
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const raw = env[POSTGRES_URL_ENV]?.trim();
  if (!raw || !/^(?:postgres|postgresql):\/\//.test(raw)) return null;
  return raw;
}

/**
 * Why the PostgreSQL-targeted perf suites cannot run, or `undefined` when
 * they can: the first unmet precondition of `resolvePerfPostgresUrl`, worded
 * for a skip notice or the failure of a gate that requires the server.
 */
export function perfPostgresSkipReason(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  if (!env[POSTGRES_URL_ENV]?.trim()) return `${POSTGRES_URL_ENV} is not set`;
  if (resolvePerfPostgresUrl(env) === null)
    return `${POSTGRES_URL_ENV} does not point at PostgreSQL`;
  return undefined;
}

/** Fail-closed marker of the CI gate that exists to run the PostgreSQL suites. */
export const REQUIRE_POSTGRES_ENV = 'QA_REQUIRE_POSTGRES';

/** How the file holding the PostgreSQL-targeted perf suites must behave. */
export interface PerfPostgresSuiteGate {
  /**
   * `run` with a PostgreSQL server. Otherwise `skip`, EXCEPT under
   * `QA_REQUIRE_POSTGRES=true`: then `fail`, so the CI gate that exists to
   * run these suites can never pass on skips alone.
   */
  mode: 'run' | 'skip' | 'fail';
  /** Why the suites cannot run; empty for `run`. */
  reason: string;
}

/**
 * Decide whether the file that holds the PostgreSQL-targeted perf suites may
 * run them, must skip them (stating it in the log, never silently: a suite
 * that skips proves nothing in a job that provides no server), or must fail
 * because a gate requires the server.
 */
export function resolvePerfPostgresSuiteGate(
  env: NodeJS.ProcessEnv = process.env
): PerfPostgresSuiteGate {
  const reason = perfPostgresSkipReason(env);
  if (reason === undefined) return { mode: 'run', reason: '' };
  return {
    mode: env[REQUIRE_POSTGRES_ENV] === 'true' ? 'fail' : 'skip',
    reason,
  };
}

/** What `createPostgresHarnessCleanup` needs to release one harness. */
export interface PostgresHarnessCleanupActions {
  /** Drain the application pool. */
  endPool(): Promise<void>;
  /** Terminate every other backend connected to the throwaway database. */
  terminateBackends(): Promise<void>;
  /** Drop the throwaway database. */
  dropDatabase(): Promise<void>;
  /** Close the admin client, leaving a usable one behind for a retry. */
  endAdmin(): Promise<void>;
}

/**
 * The `close()` of a PostgreSQL harness: drain the application pool, drop the
 * throwaway database, close the admin client.
 *
 * A step that fails never skips the steps after it, so a failed drain still
 * attempts the drop. Nothing counts as done before it has succeeded: a
 * rejected cleanup is retried by the next call (only the steps that are still
 * outstanding), concurrent callers share one attempt, and a cleanup that
 * fully succeeded stays a no-op. Resolves once every step succeeded;
 * otherwise rejects with an `AggregateError` holding every failure.
 */
export function createPostgresHarnessCleanup(
  actions: PostgresHarnessCleanupActions
): () => Promise<void> {
  const done = { endPool: false, dropDatabase: false, endAdmin: false };
  let pending: Promise<void> | undefined;

  const attempt = async (): Promise<void> => {
    const errors: unknown[] = [];
    const failed: string[] = [];
    const step = async (
      name: 'endPool' | 'dropDatabase' | 'endAdmin'
    ): Promise<void> => {
      try {
        await actions[name]();
        done[name] = true;
      } catch (error) {
        errors.push(error);
        failed.push(
          `${name} (${error instanceof Error ? error.message : String(error)})`
        );
      }
    };

    if (!done.endPool) await step('endPool');
    if (!done.dropDatabase) {
      // Best effort: whether the database is gone is decided by the drop
      // below alone (it also succeeds when there was nothing to terminate),
      // so a failure here surfaces through the drop failing, never alone.
      await actions.terminateBackends().catch(() => undefined);
      await step('dropDatabase');
    }
    // An attempt that gets this far may have used an admin client, so every
    // attempt closes one (even when only the drop is being retried).
    await step('endAdmin');
    if (errors.length > 0)
      throw new AggregateError(
        errors,
        `PostgreSQL perf harness cleanup failed: ${failed.join('; ')}`
      );
  };

  return async () => {
    if (done.endPool && done.dropDatabase && done.endAdmin) return;
    pending ??= attempt().finally(() => {
      pending = undefined;
    });
    await pending;
  };
}

export interface PostgresAppHarness {
  db: ReturnType<typeof drizzlePostgres>;
  app: ReturnType<typeof createHonoApp>;
  repository: HonoFoundationRepository;
  sovereignty: CommunitySovereigntyRepository;
  service: HonoFoundationService;
  /** Live session token; send it as the `ts_session` cookie value. */
  token: string;
  /** The client-stretched key the seeded account authenticates with. */
  derivedKey: string;
  user: typeof usersPg.$inferSelect;
  community: typeof communitiesPg.$inferSelect;
  /** The instant the session was issued. */
  now: Date;
  serverSecret: string;
  /** Unique throwaway database this harness migrated, seeded and owns. */
  databaseName: string;
  /** Ids of the seeded story dataset (the measured read set). */
  seededStoryIds(): Promise<number[]>;
  /** Delete stories in the seeded community except `ids` (warm-up cleanup). */
  removeStoriesExcept(ids: readonly number[]): Promise<void>;
  /**
   * Close the pool and drop the throwaway database. Rejects (with every
   * failure) while any part is unfinished; calling it again then retries
   * exactly those parts.
   */
  close(): Promise<void>;
}

/**
 * Build the app on a throwaway PostgreSQL database and seed community + admin
 * + session + the fixed story dataset. Throws (never silently falls back to
 * SQLite) when no PostgreSQL URL is configured.
 *
 * `requestedDatabaseName` (or `PERF_PG_DATABASE_NAME`) names the throwaway
 * database explicitly; without one a random `perf_load_*` name is generated.
 * The explicit name is only ever dropped when THIS call created it.
 */
export async function createPostgresAppHarness(
  url: string | null = resolvePerfPostgresUrl(),
  requestedDatabaseName?: string
): Promise<PostgresAppHarness> {
  if (!url)
    throw new Error(
      `--backend postgres requires ${POSTGRES_URL_ENV} to point at a PostgreSQL server; nothing ran`
    );

  const requested = requestedDatabaseName ?? resolvePerfDatabaseName();
  const databaseName = requested
    ? assertPerfDatabaseName(requested)
    : defaultPerfDatabaseName();
  // The admin client of the current cleanup attempt. postgres.js rejects
  // every query issued after `end()`, so the cleanup swaps in a fresh client
  // each time it closes one: a retried cleanup still reaches the server.
  const newAdminClient = (): postgres.Sql =>
    createPostgresClient(url, {
      max: 1,
      onnotice: () => undefined,
    });
  let admin = newAdminClient();
  let client: postgres.Sql | null = null;
  // Only a database this call actually created may ever be dropped: with an
  // explicit name, a failed CREATE (the database already existed) must not
  // take the pre-existing database down with it.
  let created = false;

  try {
    await admin`CREATE DATABASE ${admin(databaseName)}`;
    created = true;
    const target = new URL(url);
    target.pathname = `/${databaseName}`;
    const pool = createPostgresClient(target.toString(), {
      // The production pool size, so throughput reflects what the production
      // runtime sustains.
      max: PRODUCTION_POOL_SIZE,
      onnotice: () => undefined,
    });
    client = pool;
    const db = drizzlePostgres(pool);
    await migratePostgres(db, { migrationsFolder: POSTGRES_MIGRATIONS });

    const [community] = await db
      .insert(communitiesPg)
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
      .insert(usersPg)
      .values({
        email: 'bench@example.test',
        username: 'bench',
        displayName: 'Bench',
        ...seed,
        firstName: 'B',
        lastName: 'B',
        role: 'admin',
        communityId: community!.id,
        isActive: true,
      })
      .returning();
    await db.insert(storiesPg).values(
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
      // Keep the JSON report on stdout clean: per-request log lines are
      // discarded rather than interleaved with it.
      logger: createJsonLogger({ level: 'error', sink: () => {} }),
    });
    return {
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
      databaseName,
      seededStoryIds: async () =>
        (
          await db
            .select({ id: storiesPg.id })
            .from(storiesPg)
            .where(eq(storiesPg.communityId, community!.id))
        ).map((row) => row.id),
      removeStoriesExcept: async (ids) => {
        if (ids.length === 0) return;
        await db
          .delete(storiesPg)
          .where(
            and(
              eq(storiesPg.communityId, community!.id),
              notInArray(storiesPg.id, [...ids])
            )
          );
      },
      close: createPostgresHarnessCleanup({
        // Bound the graceful drain: when close races an in-flight load
        // (the SIGINT/SIGTERM path in `load.ts`), a graceful `end()` can
        // pend indefinitely on connections still held by that work, which
        // would block the DROP below forever. With a timeout, postgres.js
        // destroys the connections and rejects queued queries instead, so
        // cleanup always proceeds. On the normal path no queries are in
        // flight and the drain completes long before the timeout.
        endPool: () => pool.end({ timeout: 5 }),
        terminateBackends: async () => {
          await admin`SELECT pg_terminate_backend(pid)
            FROM pg_stat_activity
            WHERE datname = ${databaseName} AND pid <> pg_backend_pid()`;
        },
        dropDatabase: async () => {
          await admin`DROP DATABASE IF EXISTS ${admin(databaseName)}`;
        },
        endAdmin: async () => {
          const used = admin;
          admin = newAdminClient();
          await used.end();
        },
      }),
    };
  } catch (error) {
    if (client) await client.end().catch(() => undefined);
    if (created)
      await admin`DROP DATABASE IF EXISTS ${admin(databaseName)}`.catch(
        (dropError: unknown) => {
          const reason =
            dropError instanceof Error ? dropError.message : String(dropError);
          process.stderr.write(
            `perf-load: cleanup failed, PostgreSQL database "${databaseName}" may be left behind: ${reason}\n`
          );
        }
      );
    await admin.end().catch(() => undefined);
    throw error;
  }
}
