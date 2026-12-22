/**
 * Database Migration Runner
 *
 * Runs pending migrations for the configured database without crossing dialects.
 * SQLite/D1-compatible and PostgreSQL migration histories are intentionally kept
 * separate because Drizzle migration SQL is dialect-specific.
 *
 * The image starts this runner before the server, so copies of it can start
 * against one database at once (a rolling restart, several replicas). Drizzle's
 * migrator reads the journal head outside its transaction and then applies
 * what is missing: two runners that both read "nothing applied" both apply,
 * and the loser exits 1 on the first duplicate object. The runner therefore
 * holds a database lock across the whole read-and-apply: a PostgreSQL session
 * advisory lock on one dedicated connection, and on SQLite the database's own
 * write lock (`BEGIN IMMEDIATE`). A second runner waits for the first, bounded
 * by DB_MIGRATION_LOCK_TIMEOUT_MS, then reads the committed journal and has
 * nothing left to do.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SQL } from 'drizzle-orm';
import { migrate as migrateSqlite } from 'drizzle-orm/better-sqlite3/migrator';
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator';
import {
  createPostgresClient,
  getDb,
  resolvePostgresSsl,
  testConnection,
} from './index.js';
import { getConfig } from '../shared/config/index.js';
import type { AppConfig } from '../shared/config/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export type MigrationDialect = 'sqlite' | 'postgresql';

/** Environment variable that overrides the default lock wait, in milliseconds. */
export const MIGRATION_LOCK_TIMEOUT_ENV = 'DB_MIGRATION_LOCK_TIMEOUT_MS';

/**
 * How long a runner waits for another migration to finish before it exits 1.
 * Long enough for a table-rewrite migration on a production-sized database;
 * a refused runner has changed nothing, so a restart resumes the wait.
 */
export const DEFAULT_MIGRATION_LOCK_TIMEOUT_MS = 10 * 60_000;

/**
 * The session advisory lock every runner of one database takes. PostgreSQL
 * scopes advisory locks to a database, and the low 32 bits are non-zero, so it
 * cannot collide with the application's single-int4 transaction locks.
 */
export const POSTGRES_MIGRATION_LOCK_KEY = 249_149_000_000_001;

/**
 * How long the runner waits for its PostgreSQL lock session to end before it
 * destroys the connection, in seconds. A session that still answers ends at
 * once; only one that cannot, because its backend was terminated or the
 * server is gone, uses up the whole time.
 */
const LOCK_SESSION_END_TIMEOUT_SECONDS = 5;

/** Another runner held the lock for the whole wait; nothing was changed. */
export class MigrationLockError extends Error {
  constructor(waitedMs: number) {
    super(
      `Another migration holds the database lock; gave up after ${waitedMs} ms without changing anything. Wait for it to finish and restart, or raise ${MIGRATION_LOCK_TIMEOUT_ENV}.`
    );
    this.name = 'MigrationLockError';
  }
}

export function resolveMigrationLockTimeoutMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env[MIGRATION_LOCK_TIMEOUT_ENV]?.trim();
  if (!raw) return DEFAULT_MIGRATION_LOCK_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(
      `${MIGRATION_LOCK_TIMEOUT_ENV} must be a whole number of milliseconds between 1 and 2147483647`
    );
  }
  return value;
}

export function getMigrationPlan(databaseUrl: string): {
  dialect: MigrationDialect;
  migrationsFolder: string;
} {
  const isPostgres =
    databaseUrl.startsWith('postgresql://') ||
    databaseUrl.startsWith('postgres://');

  if (!isPostgres && /^[a-z][a-z0-9+.-]*:\/\//i.test(databaseUrl)) {
    // Report only the scheme: the full URL can carry credentials.
    const scheme = databaseUrl.slice(0, databaseUrl.indexOf('://') + 3);
    throw new Error(`Unsupported database URL dialect: ${scheme}`);
  }

  if (isPostgres) {
    const migrationsFolder = path.join(__dirname, 'migrations', 'postgres');
    const journalPath = path.join(migrationsFolder, 'meta', '_journal.json');

    if (!existsSync(journalPath)) {
      throw new Error(
        'PostgreSQL migration history is not present. Refusing to run the SQLite/D1 migration set against PostgreSQL.'
      );
    }

    return { dialect: 'postgresql', migrationsFolder };
  }

  return {
    dialect: 'sqlite',
    migrationsFolder: path.join(__dirname, 'migrations'),
  };
}

type SqliteDatabase = ReturnType<
  typeof import('drizzle-orm/better-sqlite3').drizzle
>;
type PostgresDatabase = ReturnType<
  typeof import('drizzle-orm/postgres-js').drizzle
>;

/** What the lock below needs from the migrator's session. */
interface SqliteSession {
  dialect: { sqlToQuery(query: SQL): { sql: string } };
  run(query: SQL): unknown;
}

/**
 * A SQLite database handle as the lock reads it: Drizzle declares `session`
 * protected.
 */
interface SqliteHandle {
  session: SqliteSession;
}

/** A long wait deserves one operator-visible line: startup is not hung. */
function reportLockWait(lockStartedAt: number): void {
  const waitedMs = Date.now() - lockStartedAt;
  if (waitedMs >= 1_000) {
    console.log(`⏳ Waited ${waitedMs} ms for another migration to finish`);
  }
}

/**
 * Runs the SQLite migrator inside `BEGIN IMMEDIATE` on its own connection.
 *
 * The immediate transaction takes SQLite's write lock before the migrator reads
 * the journal, and the migrator's own statements, COMMIT and ROLLBACK included,
 * run inside it. Drizzle opens its transaction with a deferred `BEGIN`, which
 * fails inside an open transaction, so the session handed to it treats that
 * one statement as already done. Should a later Drizzle stop sending exactly
 * `BEGIN`, the runner fails instead of migrating without the lock: its
 * statements either error or are rolled back in the `finally`.
 */
function withSqliteMigrationLock<T>(
  database: SqliteDatabase,
  timeoutMs: number,
  migrate: (locked: SqliteDatabase) => T
): T {
  const handle = database as unknown as SqliteHandle;
  const client = database.$client;
  const session = handle.session;
  // SQLite's busy timeout is the bounded wait for the write lock. The
  // connection is shared, so its own setting comes back on every path.
  const previousBusyTimeout = client.pragma('busy_timeout', { simple: true });
  const restoreBusyTimeout = () =>
    client.pragma(`busy_timeout = ${Number(previousBusyTimeout)}`);
  client.pragma(`busy_timeout = ${timeoutMs}`);
  const lockStartedAt = Date.now();
  try {
    client.exec('BEGIN IMMEDIATE');
  } catch (error) {
    restoreBusyTimeout();
    if ((error as { code?: unknown } | null)?.code === 'SQLITE_BUSY') {
      throw new MigrationLockError(timeoutMs);
    }
    throw error;
  }
  reportLockWait(lockStartedAt);

  let migratorBegan = false;
  const run = session.run.bind(session);
  const lockedSession = Object.create(session) as SqliteSession;
  lockedSession.run = (query) => {
    // An SQL object carries its text only once a dialect compiles it.
    if (session.dialect.sqlToQuery(query).sql === 'BEGIN') {
      migratorBegan = true;
      return undefined;
    }
    return run(query);
  };
  const locked = Object.create(database) as SqliteDatabase;
  (locked as unknown as SqliteHandle).session = lockedSession;
  try {
    const result = migrate(locked);
    if (!migratorBegan) {
      throw new Error(
        'The SQLite migrator did not open the transaction this runner locked; refusing to commit'
      );
    }
    return result;
  } finally {
    // Success and a failed migration both end with the migrator's COMMIT or
    // ROLLBACK; an error that escaped between leaves the lock to this line.
    if (client.inTransaction) client.exec('ROLLBACK');
    restoreBusyTimeout();
  }
}

async function withPostgresMigrationLock<T>(
  config: AppConfig,
  timeoutMs: number,
  migrate: () => Promise<T>
): Promise<T> {
  // One dedicated connection: the lock belongs to the session, and the
  // migrator runs its transaction on other connections of the pool.
  let lockHeld = false;
  let endingSession = false;
  const lock = createPostgresClient(config.database.url, {
    max: 1,
    // The lock lives exactly as long as this session. postgres.js would
    // otherwise close the connection by itself after 30-60 minutes, or after
    // an idle timeout set on it, and take the lock with it while the
    // migration still runs. Zero is "no idle timeout".
    max_lifetime: null,
    idle_timeout: 0,
    ssl: resolvePostgresSsl(config.database),
    onnotice: () => undefined,
    onclose: () => {
      // postgres.js reports every closed connection here, this session's own
      // end included, and says nothing about why. Only a session that held
      // the lock has lost something; the migration itself goes on untouched.
      if (!lockHeld || endingSession) return;
      console.error(
        '⚠️ Lost the connection holding the migration lock while migrations were running: this runner no longer keeps other copies out, so one that starts now can apply migrations to the same database at the same time. This runner finishes the migration it has begun.'
      );
    },
  });
  try {
    // lock_timeout bounds the wait of the blocking lock statement below, and
    // statement_timeout must not cut that wait shorter: a timeout set on the
    // database or the role would otherwise cancel the statement, and the
    // runner would report that instead of its own refusal. Both settings go
    // first on purpose: postgres.js applies its connect timeout to a
    // connection's first statement, and the lock statement must not be that
    // first statement, or a long wait would end as a lost connection.
    await lock`select set_config('lock_timeout', ${`${timeoutMs}ms`}, false), set_config('statement_timeout', '0', false)`;
    const lockStartedAt = Date.now();
    try {
      await lock`select pg_advisory_lock(${POSTGRES_MIGRATION_LOCK_KEY})`;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === '55P03') {
        throw new MigrationLockError(timeoutMs);
      }
      throw error;
    }
    lockHeld = true;
    reportLockWait(lockStartedAt);
    return await migrate();
  } finally {
    endingSession = true;
    // Ending the session releases the lock on every path: a failed migration, a
    // lock that was never taken, or a connection that was already lost.
    try {
      // Bounded, because that last case does not settle on its own: postgres.js
      // closes a connection only after the reply to its running statement, and
      // a backend terminated while the lock statement waited never sends one.
      await lock.end({ timeout: LOCK_SESSION_END_TIMEOUT_SECONDS });
    } catch (error) {
      // An error here must not hide the error that led here.
      console.error('⚠️ Ending the migration lock session failed:', error);
    }
  }
}

/**
 * Applies the pending migrations under the database's migration lock.
 * Rejects when a migration fails or the lock cannot be taken in time.
 */
export async function migrateDatabase(): Promise<void> {
  const config = getConfig();
  const plan = getMigrationPlan(config.database.url);
  const lockTimeoutMs = resolveMigrationLockTimeoutMs();
  const database = await getDb();

  if (plan.dialect === 'postgresql') {
    console.log('📊 Running PostgreSQL migrations...');
    await withPostgresMigrationLock(config, lockTimeoutMs, () =>
      migratePostgres(database as PostgresDatabase, {
        migrationsFolder: plan.migrationsFolder,
      })
    );
  } else {
    console.log('📊 Running SQLite/D1-compatible migrations...');
    withSqliteMigrationLock(
      database as SqliteDatabase,
      lockTimeoutMs,
      (locked) =>
        migrateSqlite(locked, { migrationsFolder: plan.migrationsFolder })
    );
  }
}

async function runMigrations() {
  // Only the success path ends the process with 0. A promise that never
  // settles drains the event loop instead, and Node would then exit with the
  // default code, 0, as if the migrations had run: the image would start its
  // server on a database that was never migrated.
  process.exitCode = 1;
  try {
    console.log('🔄 Running database migrations...');

    await migrateDatabase();

    const connectionTest = await testConnection();
    if (!connectionTest.connected) {
      throw new Error('Database connection test failed after migrations');
    }

    console.log('✅ Migrations completed successfully!');
    console.log('🔍 Database connection test: ✅');
    process.exit(0);
  } catch (error) {
    console.error('❌ Migration failed:', error);
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void runMigrations();
}
