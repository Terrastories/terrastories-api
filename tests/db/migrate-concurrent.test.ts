/**
 * #149 — concurrent starts of the real migration runner (`src/db/migrate.ts`,
 * the process the production image starts before the server).
 *
 * Drizzle's migrator reads the journal head outside its own transaction, so two
 * runners that both read "nothing applied" both apply the whole set. Without a
 * lock the loser then applies again from its stale read; in the runs seen here
 * it exits 1 on the first duplicate object (SQLite: "table `attachments`
 * already exists"; PostgreSQL: 23505 on a catalog unique index), so
 * `node dist/db/migrate.js && exec node dist/hono-server.js` never reaches the
 * server.
 *
 * Every scenario starts real processes, as the image does, and compares what
 * they leave behind with one runner's result. The PostgreSQL half uses the same
 * target selector and reset guard as the other PostgreSQL suites
 * (`QA_POSTGRES_URL` + `ALLOW_POSTGRES_TEST_RESET`): `npm run
 * test:postgres:suites` finds this file through that selector and runs the half
 * in the CI database job, failing on any skipped test. Without a target the
 * suite is skipped and its title says why.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import type postgres from 'postgres';
import { closeDb, createPostgresClient, getDb } from '../../src/db/index.js';
import {
  migrateDatabase,
  MigrationLockError,
  POSTGRES_MIGRATION_LOCK_KEY,
  resolveMigrationLockTimeoutMs,
} from '../../src/db/migrate.js';
import { loadConfig } from '../../src/shared/config/index.js';
import { resolvePostgresQaTarget } from '../../scripts/qa/qa-database.js';

interface RunResult {
  code: number | null;
  signal: string | null;
  output: string;
}

interface Runner {
  child: ChildProcess;
  done: Promise<RunResult>;
  /** Everything the runner has logged so far. */
  output: () => string;
  /** Resolves once the runner has logged a line matching `pattern`. */
  printed: (pattern: RegExp) => Promise<void>;
}

/** The line the runner logs right before it touches the database. */
const STARTED = /Running (SQLite\/D1-compatible|PostgreSQL) migrations/;

/** Longest a runner may take before the test kills and fails on it. */
const WATCHDOG_MS = 120_000;
/** Settling time after both runners have reached the lock a test holds. */
const PARKED_GRACE_MS = 1_000;
/** The lock wait the bounded-wait scenarios give the runner. */
const SHORT_LOCK_WAIT_MS = 1_500;
/**
 * Slack under a measured wait: the runner's start line is polled for, not
 * signalled, so a wait timed from it can read a little shorter than it was.
 */
const WAIT_SLACK_MS = 100;
const LOCK_ERROR = /Another migration holds the database lock/;
/**
 * A statement timeout set on the database for one scenario: far under
 * SHORT_LOCK_WAIT_MS, and far over the time a trivial statement needs.
 */
const DATABASE_STATEMENT_TIMEOUT_MS = 500;
/** The runner's line for a lock connection lost under a running migration. */
const LOCK_LOST = /Lost the connection holding the migration lock/;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(
  check: () => Promise<boolean>,
  label: string,
  timeoutMs = 30_000,
  diagnose: () => Promise<unknown> = async () => null
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error(
    `timed out waiting for ${label}\n${JSON.stringify(await diagnose(), null, 1)}`
  );
}

/**
 * Start `node --import tsx src/db/migrate.ts` in production mode with the
 * configuration the image passes (the shape the entrypoint tests use).
 * `--import tsx` keeps the runner in this child process, so SIGKILL reaches it.
 */
function startRunner(
  databaseUrl: string,
  extraEnv: NodeJS.ProcessEnv = {}
): Runner {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/db/migrate.ts'],
    {
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_ENV: 'production',
        JWT_SECRET: 'j'.repeat(48),
        SESSION_SECRET: 's'.repeat(48),
        DATABASE_URL: databaseUrl,
        DATABASE_SSL: 'disable',
        ...extraEnv,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  let output = '';
  let settled = false;
  child.stdout?.on('data', (chunk: Buffer) => (output += chunk));
  child.stderr?.on('data', (chunk: Buffer) => (output += chunk));
  const done = new Promise<RunResult>((resolve) => {
    const watchdog = setTimeout(() => {
      void child.kill('SIGKILL');
    }, WATCHDOG_MS);
    child.on('exit', (code, signal) => {
      clearTimeout(watchdog);
      settled = true;
      resolve({ code, signal, output });
    });
  });
  const printed = (pattern: RegExp) =>
    new Promise<void>((resolve, reject) => {
      const poll = setInterval(() => {
        if (pattern.test(output)) {
          clearInterval(poll);
          resolve();
        } else if (settled) {
          clearInterval(poll);
          void done.then((result) =>
            reject(
              new Error(
                `runner exited before logging ${String(pattern)}:\n${result.output}`
              )
            )
          );
        }
      }, 20);
    });
  return { child, done, printed, output: () => output };
}

function expectSuccess(result: RunResult, label = 'runner'): void {
  expect(result.code, `${label} output:\n${result.output}`).toBe(0);
}

/** True once the runner has exited, however it exited. */
function hasExited(runner: Runner): boolean {
  return runner.child.exitCode !== null || runner.child.signalCode !== null;
}

/** Fails with the runner's output when it exited before the test expected. */
function expectStillRunning(runner: Runner): void {
  expect(
    [runner.child.exitCode, runner.child.signalCode],
    `the runner exited early; its output:\n${runner.output()}`
  ).toEqual([null, null]);
}

/**
 * Start a runner with the short lock wait, for a test that already holds the
 * lock. The wait is timed from the line the runner logs just before it
 * touches the database, so a slow process start is not counted as waiting.
 */
async function refuseAfterShortWait(databaseUrl: string): Promise<{
  result: RunResult;
  waitedMs: number;
}> {
  const runner = startRunner(databaseUrl, {
    DB_MIGRATION_LOCK_TIMEOUT_MS: String(SHORT_LOCK_WAIT_MS),
  });
  await runner.printed(STARTED);
  const startedAt = Date.now();
  const result = await runner.done;
  return { result, waitedMs: Date.now() - startedAt };
}

function expectLockRefusal(result: RunResult, waitedMs: number): void {
  expect(result.code, result.output).toBe(1);
  expect(result.output).toMatch(LOCK_ERROR);
  expect(result.output).toContain(`${SHORT_LOCK_WAIT_MS} ms`);
  // Not at once, and not the default wait, nor better-sqlite3's own five
  // seconds: the setting reached the lock.
  expect(waitedMs).toBeGreaterThanOrEqual(SHORT_LOCK_WAIT_MS - WAIT_SLACK_MS);
  expect(waitedMs).toBeLessThan(SHORT_LOCK_WAIT_MS * 3);
}

/** Start two runners in one tick so they reach the database together. */
function startPair(databaseUrl: string): [Runner, Runner] {
  return [startRunner(databaseUrl), startRunner(databaseUrl)];
}

/** Both runners exit 0 and the database equals `reference`. */
async function expectPairResult(
  runners: [Runner, Runner],
  state: () => unknown | Promise<unknown>,
  reference: unknown,
  label: string
): Promise<void> {
  const results = await Promise.all(runners.map((runner) => runner.done));
  expectSuccess(results[0]!, `${label}: runner 1`);
  expectSuccess(results[1]!, `${label}: runner 2`);
  expect(await state(), label).toEqual(reference);
}

/* ------------------------------------------------------------------ */
/* SQLite                                                              */
/* ------------------------------------------------------------------ */

interface SqliteState {
  schema: Array<Record<string, unknown>>;
  journal: Array<Record<string, unknown>>;
}

/**
 * Everything a runner leaves in a SQLite file: every schema object with its
 * SQL, and the migration journal. Opening the file also replays a hot journal
 * left by a killed runner.
 */
function sqliteState(dbPath: string): SqliteState {
  const sqlite = new Sqlite(dbPath);
  try {
    const schema = sqlite
      .prepare(
        'SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name'
      )
      .all() as Array<Record<string, unknown>>;
    const hasJournal = schema.some(
      (row) => row.type === 'table' && row.name === '__drizzle_migrations'
    );
    const journal = hasJournal
      ? (sqlite
          .prepare(
            'SELECT hash, created_at FROM __drizzle_migrations ORDER BY id'
          )
          .all() as Array<Record<string, unknown>>)
      : [];
    return { schema, journal };
  } finally {
    sqlite.close();
  }
}

/**
 * Bytes of a SQLite file's rollback journal: more than zero once a runner has
 * modified pages inside a transaction it has not committed.
 */
function rollbackJournalBytes(dbPath: string): number {
  const journalPath = `${dbPath}-journal`;
  return existsSync(journalPath) ? statSync(journalPath).size : 0;
}

/**
 * Hold SQLite's write lock: pre-create the journal table so a runner's journal
 * read is not itself a write, then keep a write transaction open. SQLite keeps
 * the text of a CREATE statement, so the table is created with the runner's own
 * statement, taken from the reference run. The row is rolled back, so nothing
 * of this lock survives `release()`.
 */
function holdSqliteWriteLock(
  dbPath: string,
  createJournalTableSql: string
): { release: () => void } {
  const holder = new Sqlite(dbPath);
  holder.exec(createJournalTableSql);
  holder.exec('BEGIN IMMEDIATE');
  holder.exec(
    "INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('held-by-test', -1)"
  );
  return {
    release: () => {
      holder.exec('ROLLBACK');
      holder.close();
    },
  };
}

describe('concurrent migration processes (SQLite file)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tsapi-migrate-race-'));
  const referencePath = join(dir, 'reference.sqlite');
  let reference: SqliteState;
  /** The runner's own CREATE statement for the journal table. */
  let journalTableSql = '';

  beforeAll(async () => {
    expectSuccess(await startRunner(referencePath).done, 'single runner');
    reference = sqliteState(referencePath);
    expect(reference.journal.length).toBeGreaterThan(0);
    journalTableSql = String(
      reference.schema.find((row) => row.name === '__drizzle_migrations')?.sql
    );
    expect(journalTableSql).toMatch(/^CREATE TABLE/);
  }, 60_000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('both runners exit 0 when they reach an empty database together and leave exactly one run', async () => {
    for (const round of [1, 2]) {
      const dbPath = join(dir, `synchronised-${round}.sqlite`);
      const lock = holdSqliteWriteLock(dbPath, journalTableSql);
      const runners = startPair(dbPath);
      // Each runner has done all it can without the write lock this test
      // holds and is now waiting for it. Releasing it starts both at once.
      await Promise.all(runners.map((runner) => runner.printed(STARTED)));
      await sleep(PARKED_GRACE_MS);
      lock.release();

      await expectPairResult(
        runners,
        () => sqliteState(dbPath),
        reference,
        `round ${round}`
      );
    }
  }, 120_000);

  it('both runners exit 0 on an unsynchronised simultaneous start', async () => {
    for (const round of [1, 2, 3]) {
      const dbPath = join(dir, `together-${round}.sqlite`);
      await expectPairResult(
        startPair(dbPath),
        () => sqliteState(dbPath),
        reference,
        `round ${round}`
      );
    }
  }, 120_000);

  it('both runners exit 0 on an already migrated database and leave it unchanged', async () => {
    await expectPairResult(
      startPair(referencePath),
      () => sqliteState(referencePath),
      reference,
      'already migrated'
    );
  }, 120_000);

  it('a runner killed mid-migration leaves nothing applied and a clean rerun reaches one run', async () => {
    const dbPath = join(dir, 'killed.sqlite');
    // A read transaction held open lets the runner apply everything but not
    // commit: SQLite cannot take the exclusive lock a commit needs.
    const reader = new Sqlite(dbPath);
    reader.exec('BEGIN');
    reader.prepare('SELECT count(*) FROM sqlite_master').get();
    const runner = startRunner(dbPath);
    try {
      await runner.printed(STARTED);
      await waitFor(
        async () => rollbackJournalBytes(dbPath) > 0 || hasExited(runner),
        'the runner to open its rollback journal',
        30_000,
        async () => runner.output()
      );
      // Let it reach the commit the reader's lock is holding up.
      await sleep(1_500);
      expectStillRunning(runner);
      expect(
        rollbackJournalBytes(dbPath),
        'the interrupted migration must have had a rollback journal'
      ).toBeGreaterThan(0);
      runner.child.kill('SIGKILL');
      expect((await runner.done).signal).toBe('SIGKILL');
    } finally {
      reader.exec('ROLLBACK');
      reader.close();
    }

    // Reopening the file rolled the interrupted migration back.
    expect(sqliteState(dbPath), 'after the kill').toEqual({
      schema: [],
      journal: [],
    });

    expectSuccess(await startRunner(dbPath).done, 'rerun after the kill');
    expect(sqliteState(dbPath)).toEqual(reference);
  }, 120_000);

  it('a runner waits a bounded time for the write lock, then fails with a clear message', async () => {
    const dbPath = join(dir, 'bounded.sqlite');
    const lock = holdSqliteWriteLock(dbPath, journalTableSql);
    let refusal: { result: RunResult; waitedMs: number };
    try {
      refusal = await refuseAfterShortWait(dbPath);
    } finally {
      lock.release();
    }
    expectLockRefusal(refusal.result, refusal.waitedMs);
    // The refused runner changed nothing, and the lock is free again: only
    // the journal table this test created is there.
    expect(sqliteState(dbPath), 'after the refusal').toEqual({
      schema: reference.schema.filter(
        (row) => row.tbl_name === '__drizzle_migrations'
      ),
      journal: [],
    });

    expectSuccess(await startRunner(dbPath).done, 'runner after the refusal');
    expect(sqliteState(dbPath)).toEqual(reference);
  }, 120_000);
});

/* ------------------------------------------------------------------ */
/* PostgreSQL                                                          */
/* ------------------------------------------------------------------ */

const pgDecision = resolvePostgresQaTarget(
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);
/** The selected target; empty only while the PostgreSQL suite is skipped. */
const pgUrl = pgDecision.status === 'ready' ? pgDecision.url : '';

interface PostgresState {
  tables: unknown[];
  columns: unknown[];
  constraints: unknown[];
  indexes: unknown[];
  triggers: unknown[];
  functions: unknown[];
  journal: unknown[];
}

/** Everything a runner leaves in a PostgreSQL database. */
async function postgresState(client: postgres.Sql): Promise<PostgresState> {
  const read = async (query: string) =>
    (await client.unsafe(query)) as unknown[];
  return {
    tables: await read(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1"
    ),
    columns: await read(
      `SELECT table_name, ordinal_position::int AS position, column_name, data_type,
              datetime_precision::int AS precision, is_nullable, column_default
         FROM information_schema.columns WHERE table_schema = 'public'
        ORDER BY 1, 2`
    ),
    constraints: await read(
      `SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def
         FROM pg_constraint WHERE connamespace = 'public'::regnamespace ORDER BY 1, 2`
    ),
    indexes: await read(
      `SELECT tablename, indexname, indexdef FROM pg_indexes
        WHERE schemaname = 'public' ORDER BY 1, 2`
    ),
    triggers: await read(
      `SELECT tgrelid::regclass::text AS tbl, tgname, pg_get_triggerdef(oid) AS def
         FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`
    ),
    functions: await read(
      `SELECT proname, pg_get_function_identity_arguments(oid) AS args
         FROM pg_proc WHERE pronamespace = 'public'::regnamespace ORDER BY 1, 2`
    ),
    journal: await read(
      'SELECT id, hash, created_at::text AS created_at FROM drizzle.__drizzle_migrations ORDER BY id'
    ),
  };
}

/**
 * The suite name carries the reason it skipped: without a selected test
 * database nothing here can run, and the skip line says what is missing.
 */
const describePostgres =
  pgDecision.status === 'ready'
    ? describe
    : (name: string, suite: () => void) =>
        describe.skip(`${name} — skipped: ${pgDecision.reason}`, suite);

/**
 * The first table the first PostgreSQL migration creates. An uncommitted table
 * of that name makes a runner wait at its first write, after its journal read.
 * An exclusive lock on a catalog is no barrier for this: on PostgreSQL 13 it
 * also stalls new sessions while they start, before they belong to a database.
 */
function firstMigrationTable(): string {
  const folder = join(process.cwd(), 'src/db/migrations/postgres');
  const journal = JSON.parse(
    readFileSync(join(folder, 'meta', '_journal.json'), 'utf8')
  ) as { entries: Array<{ tag: string }> };
  const sql = readFileSync(
    join(folder, `${journal.entries[0]?.tag}.sql`),
    'utf8'
  );
  const name = /CREATE TABLE (?:IF NOT EXISTS )?"?([a-z_]+)"?/i.exec(sql)?.[1];
  if (!name) {
    throw new Error('the first PostgreSQL migration creates no table');
  }
  return name;
}

describePostgres('concurrent migration processes (PostgreSQL)', () => {
  // A private database per scenario: other PostgreSQL suites drop and
  // recreate the shared schema, so this suite must not touch it.
  const databases: string[] = [];
  let admin: postgres.Sql | null = null;
  let referenceUrl = '';
  let reference: PostgresState;

  /**
   * A one-connection client: each barrier below is an open transaction on the
   * holder, and its statements must all land on that session.
   */
  const connect = (url: string) =>
    createPostgresClient(url, {
      max: 1,
      onnotice: () => undefined,
    });

  const createDatabase = async (label: string): Promise<string> => {
    if (!admin) throw new Error('PostgreSQL admin client is not open');
    const name = `migrate_race_${label}_${randomBytes(4).toString('hex')}`;
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    databases.push(name);
    const target = new URL(pgUrl);
    target.pathname = `/${name}`;
    return target.toString();
  };

  /** The database name of a URL `createDatabase` returned. */
  const nameOf = (url: string) => new URL(url).pathname.slice(1);

  const readState = async (url: string): Promise<PostgresState> => {
    const client = connect(url);
    try {
      return await postgresState(client);
    } finally {
      await client.end();
    }
  };

  /**
   * `pg_stat_activity` is read through the autocommit admin connection: from
   * inside an open barrier transaction the view is the one cached at that
   * transaction's first read, which never shows a runner that arrived later.
   */
  const liveAdmin = (): postgres.Sql => {
    if (!admin) throw new Error('PostgreSQL admin client is not open');
    return admin;
  };

  /** Backends still connected to the database, other than `keep`. */
  const backendsIn = async (name: string, keep: number): Promise<number> => {
    const [row] = await liveAdmin().unsafe(
      'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = $1 AND pid <> $2',
      [name, keep]
    );
    return Number(row?.n ?? 0);
  };

  /** What every backend of the database is doing (failure diagnostics). */
  const backendsOf = (name: string) =>
    liveAdmin().unsafe(
      `SELECT pid, backend_type, state, wait_event_type, wait_event, left(query, 90) AS query
         FROM pg_stat_activity WHERE datname = $1 ORDER BY pid`,
      [name]
    );

  /** Backends of the database that are blocked on a lock. */
  const lockWaiters = async (name: string): Promise<number> => {
    const [row] = await liveAdmin().unsafe(
      `SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = $1 AND wait_event_type = 'Lock'`,
      [name]
    );
    return Number(row?.n ?? 0);
  };

  /** The journal table a runner creates, so its journal read is not a write. */
  const createJournalTable = async (client: postgres.Sql): Promise<void> => {
    await client.unsafe('CREATE SCHEMA IF NOT EXISTS drizzle');
    await client.unsafe(
      'CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at bigint)'
    );
  };

  /**
   * Terminate a backend and require that it was really ended: a refused
   * termination must not pass for the scenario that depends on it.
   */
  const terminateBackend = async (pid: number): Promise<void> => {
    const [row] = await liveAdmin().unsafe(
      'SELECT pg_terminate_backend($1) AS terminated',
      [pid]
    );
    expect(row?.terminated, `terminating backend ${pid}`).toBe(true);
  };

  /** Backends of the database that are blocked on a lock. */
  const lockWaiterPids = async (name: string): Promise<number[]> =>
    (
      await liveAdmin().unsafe(
        `SELECT pid::int AS pid FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock' ORDER BY pid`,
        [name]
      )
    ).map((row) => Number(row.pid));

  /** Sessions that hold the migration advisory lock of the database. */
  const lockHolderPids = async (name: string): Promise<number[]> =>
    (
      await liveAdmin().unsafe(
        `SELECT l.pid::int AS pid FROM pg_locks l
          WHERE l.locktype = 'advisory' AND l.granted
            AND l.database = (SELECT oid FROM pg_database WHERE datname = $1)
          ORDER BY l.pid`,
        [name]
      )
    ).map((row) => Number(row.pid));

  /** True when no migration ever wrote to the database. */
  const migrationNeverWrote = async (url: string): Promise<boolean> => {
    const probe = connect(url);
    try {
      const [schema] =
        await probe`SELECT count(*)::int AS n FROM information_schema.schemata
                      WHERE schema_name = 'drizzle'`;
      const [tables] =
        await probe`SELECT count(*)::int AS n FROM information_schema.tables
                      WHERE table_schema = 'public'`;
      return schema?.n === 0 && tables?.n === 0;
    } finally {
      await probe.end();
    }
  };

  beforeAll(async () => {
    admin = createPostgresClient(pgUrl, {
      max: 1,
      onnotice: () => undefined,
    });
    referenceUrl = await createDatabase('reference');
    expectSuccess(
      await startRunner(referenceUrl).done,
      'single PostgreSQL runner'
    );
    reference = await readState(referenceUrl);
    expect(reference.journal.length).toBeGreaterThan(0);
  }, 120_000);

  afterAll(async () => {
    if (!admin) return;
    for (const name of databases.reverse()) {
      await admin.unsafe(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '" +
          name +
          "' AND pid <> pg_backend_pid()"
      );
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`);
    }
    await admin.end();
  }, 60_000);

  it('both runners exit 0 when they reach an empty database together and leave exactly one run', async () => {
    const url = await createDatabase('synchronised');
    const holder = connect(url);
    try {
      await createJournalTable(holder);
      // The holder has one connection, so these statements share the
      // transaction the first one opens.
      await holder.unsafe('BEGIN');
      let started: [Runner, Runner] | undefined;
      try {
        // An uncommitted table with the name of the migration's first CREATE
        // TABLE: each runner finishes its journal read and then waits here.
        await holder.unsafe(
          `CREATE TABLE public."${firstMigrationTable()}" (barrier integer)`
        );
        const pair = startPair(url);
        started = pair;
        await Promise.all(
          pair.map(async (runner) => {
            await runner.printed(STARTED);
          })
        );
        await waitFor(
          // At least: an autovacuum worker may queue on the same barrier. A
          // runner that exits early ends the wait as well, so the failure is
          // its own output and not a timeout.
          async () =>
            (await lockWaiters(nameOf(url))) >= 2 || pair.some(hasExited),
          'both runners to wait for the first table',
          30_000,
          () => backendsOf(nameOf(url))
        );
        pair.forEach((runner) => expectStillRunning(runner));
        await sleep(PARKED_GRACE_MS);
      } finally {
        // Rolling back removes the conflicting table and starts both at once.
        await holder.unsafe('ROLLBACK');
      }
      const runners = started;
      if (!runners) throw new Error('the runners were never started');
      await expectPairResult(
        runners,
        () => readState(url),
        reference,
        'synchronised start'
      );
    } finally {
      await holder.end();
    }
  }, 120_000);

  it('both runners exit 0 on an unsynchronised simultaneous start', async () => {
    for (const round of [1, 2, 3]) {
      const url = await createDatabase(`together${round}`);
      await expectPairResult(
        startPair(url),
        () => readState(url),
        reference,
        `round ${round}`
      );
    }
  }, 120_000);

  it('both runners exit 0 on an already migrated database and leave it unchanged', async () => {
    await expectPairResult(
      startPair(referenceUrl),
      () => readState(referenceUrl),
      reference,
      'already migrated'
    );
  }, 120_000);

  it('a runner killed mid-migration leaves nothing applied and a clean rerun reaches one run', async () => {
    const url = await createDatabase('killed');
    const holder = connect(url);
    try {
      const [holderBackend] = await holder`SELECT pg_backend_pid() AS pid`;
      const holderPid = Number(holderBackend?.pid);
      await createJournalTable(holder);
      let exit: Promise<RunResult> | undefined;
      await holder.begin(async (tx) => {
        // The runner applies the first migration and then blocks on its
        // first journal insert: mid-transaction, with nothing committed.
        await tx.unsafe(
          'LOCK TABLE drizzle.__drizzle_migrations IN SHARE MODE'
        );
        const runner = startRunner(url);
        exit = runner.done;
        await runner.printed(STARTED);
        await waitFor(
          // At least: an autovacuum worker may queue on the same barrier. A
          // runner that exits early ends the wait as well.
          async () =>
            (await lockWaiters(nameOf(url))) >= 1 || hasExited(runner),
          'the runner to wait inside its migration transaction',
          30_000,
          () => backendsOf(nameOf(url))
        );
        expectStillRunning(runner);
        runner.child.kill('SIGKILL');
      });
      // Ending the transaction lets the dead runner's backend finish its
      // statement and roll the whole migration back.
      if (!exit) throw new Error('the runner was never started');
      expect((await exit).signal).toBe('SIGKILL');
      await waitFor(
        async () => (await backendsIn(nameOf(url), holderPid)) === 0,
        'the killed runner to leave the server',
        30_000,
        () => backendsOf(nameOf(url))
      );
      const afterKill = await readState(url);
      expect(afterKill.tables, 'tables after the kill').toEqual([]);
      expect(afterKill.journal, 'journal rows after the kill').toEqual([]);
    } finally {
      await holder.end();
    }

    expectSuccess(await startRunner(url).done, 'rerun after the kill');
    expect(await readState(url)).toEqual(reference);
  }, 120_000);

  it('a runner waits a bounded time for the advisory lock, then fails with a clear message', async () => {
    const url = await createDatabase('bounded');
    // Another session holds the migration lock of this database.
    const holder = connect(url);
    let refusal: { result: RunResult; waitedMs: number };
    try {
      await holder`select pg_advisory_lock(${POSTGRES_MIGRATION_LOCK_KEY})`;
      refusal = await refuseAfterShortWait(url);
    } finally {
      // Ending the session releases the advisory lock.
      await holder.end();
    }
    expectLockRefusal(refusal.result, refusal.waitedMs);
    // The refused runner changed nothing, and the lock is free again.
    expect(await migrationNeverWrote(url)).toBe(true);

    expectSuccess(await startRunner(url).done, 'runner after the refusal');
    expect(await readState(url)).toEqual(reference);
  }, 120_000);

  it('a runner whose lock connection is terminated while it waits exits non-zero and changes nothing', async () => {
    const url = await createDatabase('terminated');
    // Another session holds the migration lock of this database, so the
    // runner's own lock session can do nothing but wait.
    const holder = connect(url);
    let result: RunResult;
    try {
      await holder`select pg_advisory_lock(${POSTGRES_MIGRATION_LOCK_KEY})`;
      const runner = startRunner(url);
      try {
        await runner.printed(STARTED);
        let waiting: number[] = [];
        await waitFor(
          async () =>
            (waiting = await lockWaiterPids(nameOf(url))).length > 0 ||
            hasExited(runner),
          'the runner to wait for the advisory lock',
          30_000,
          () => backendsOf(nameOf(url))
        );
        // The one session blocked on a lock is the runner's.
        expect(waiting).toHaveLength(1);
        expectStillRunning(runner);
        await terminateBackend(waiting[0]!);
        result = await runner.done;
      } finally {
        if (!hasExited(runner)) {
          runner.child.kill('SIGKILL');
          await runner.done;
        }
      }
    } finally {
      // Ending the session releases the advisory lock.
      await holder.end();
    }

    // Exit 0 here would start the image's server on an unmigrated database.
    expect(result.code, result.output).toBe(1);
    expect(result.output).toMatch(/Migration failed/);
    expect(result.output).toMatch(
      /terminating connection due to administrator command/
    );
    expect(await migrationNeverWrote(url)).toBe(true);

    // The dead session left nothing behind: the lock is free and a run completes.
    expectSuccess(
      await startRunner(url).done,
      'runner after the terminated wait'
    );
    expect(await readState(url)).toEqual(reference);
  }, 120_000);

  it('a statement timeout set on the database does not cut the documented wait for the lock', async () => {
    const url = await createDatabase('statement_timeout');
    // Shorter than the runner's wait: it would cancel the lock statement
    // itself, well before the runner's own bound.
    await liveAdmin().unsafe(
      `ALTER DATABASE "${nameOf(url)}" SET statement_timeout = '${DATABASE_STATEMENT_TIMEOUT_MS}ms'`
    );
    const probe = connect(url);
    try {
      // The setting reaches new sessions, the runner's included.
      expect(await probe`SHOW statement_timeout`).toEqual([
        { statement_timeout: `${DATABASE_STATEMENT_TIMEOUT_MS}ms` },
      ]);
    } finally {
      await probe.end();
    }

    const holder = connect(url);
    let refusal: { result: RunResult; waitedMs: number };
    try {
      await holder`select pg_advisory_lock(${POSTGRES_MIGRATION_LOCK_KEY})`;
      refusal = await refuseAfterShortWait(url);
    } finally {
      // Ending the session releases the advisory lock.
      await holder.end();
    }
    // The whole documented wait, then the runner's own refusal: not a
    // statement cancelled by the database.
    expectLockRefusal(refusal.result, refusal.waitedMs);
    expect(refusal.result.output).not.toMatch(/statement timeout/);
  }, 120_000);

  it('a runner that loses its lock connection mid-migration warns and still finishes its migration', async () => {
    const url = await createDatabase('locklost');
    const holder = connect(url);
    let runner: Runner | undefined;
    let exit: Promise<RunResult> | undefined;
    try {
      await createJournalTable(holder);
      // Returning from the callback ends the holder's transaction, and with
      // it the barrier: the runner's journal insert then goes through.
      await holder.begin(async (tx) => {
        // As in the kill scenario: the runner applies the first migration
        // and blocks on its first journal insert, mid-transaction, under the
        // lock.
        await tx.unsafe(
          'LOCK TABLE drizzle.__drizzle_migrations IN SHARE MODE'
        );
        const started = startRunner(url);
        runner = started;
        exit = started.done;
        await started.printed(STARTED);
        await waitFor(
          // At least: an autovacuum worker may queue on the same barrier. A
          // runner that exits early ends the wait as well.
          async () =>
            (await lockWaiters(nameOf(url))) >= 1 || hasExited(started),
          'the runner to wait inside its migration transaction',
          30_000,
          () => backendsOf(nameOf(url))
        );
        expectStillRunning(started);
        // The one session holding the advisory lock is the runner's own.
        const sessions = await lockHolderPids(nameOf(url));
        expect(sessions).toHaveLength(1);
        await terminateBackend(sessions[0]!);
        // Losing the lock does not stop the migration: still held up here,
        // and already saying what it no longer has.
        await sleep(PARKED_GRACE_MS);
        expectStillRunning(started);
        expect(started.output()).toMatch(LOCK_LOST);
      });
      if (!exit) throw new Error('the runner was never started');
      const result = await exit;
      expectSuccess(result);
      // Nothing was cut short: the whole set is applied, exactly as after an
      // uninterrupted run.
      expect(await readState(url)).toEqual(reference);
    } finally {
      if (runner && !hasExited(runner)) {
        runner.child.kill('SIGKILL');
        await runner.done;
      }
      await holder.end();
    }
  }, 120_000);

  it('one process leaves the advisory lock free after success, failure and a timed-out wait', async () => {
    const url = await createDatabase('inprocess');
    const name = nameOf(url);
    const probe = connect(url);
    const previous = {
      url: process.env.DATABASE_URL,
      timeout: process.env.DB_MIGRATION_LOCK_TIMEOUT_MS,
    };
    /** Take the lock if it is free, and let go of it again. */
    const lockIsFree = async (): Promise<boolean> => {
      const [row] =
        await probe`SELECT pg_try_advisory_lock(${POSTGRES_MIGRATION_LOCK_KEY}) AS taken`;
      if (row?.taken) {
        await probe`SELECT pg_advisory_unlock(${POSTGRES_MIGRATION_LOCK_KEY})`;
      }
      return Boolean(row?.taken);
    };
    /** Point this process's own database client at the private database. */
    const useDatabase = async (): Promise<void> => {
      loadConfig(true, true);
      await closeDb();
    };
    try {
      process.env.DATABASE_URL = url;
      await useDatabase();

      // Timed-out wait: another session still holds the lock.
      const holder = connect(url);
      try {
        await holder`select pg_advisory_lock(${POSTGRES_MIGRATION_LOCK_KEY})`;
        process.env.DB_MIGRATION_LOCK_TIMEOUT_MS = String(SHORT_LOCK_WAIT_MS);
        const refusal = await migrateDatabase().catch(
          (error: unknown) => error
        );
        expect(refusal).toBeInstanceOf(MigrationLockError);
        expect((refusal as Error).message).toMatch(LOCK_ERROR);
        // The lock is still the holder's: the refused run did not take it,
        // and no connection of this process is left waiting for it.
        expect(await lockIsFree()).toBe(false);
        await waitFor(
          async () => (await lockWaiters(name)) === 0,
          'the refused run to stop waiting'
        );
      } finally {
        await holder.end();
      }
      expect(await lockIsFree()).toBe(true);

      // Failure: the migrator itself stops on a table that is already there
      // in another shape. The lock must not stay held after the failed run.
      await probe`CREATE TABLE communities (probe integer)`;
      await expect(migrateDatabase()).rejects.toThrow();
      expect(await lockIsFree()).toBe(true);
      await probe`DROP TABLE communities`;

      // Success.
      delete process.env.DB_MIGRATION_LOCK_TIMEOUT_MS;
      await migrateDatabase();
      expect(await lockIsFree()).toBe(true);
      expect(await readState(url)).toEqual(reference);
    } finally {
      process.env.DATABASE_URL = previous.url;
      if (previous.timeout === undefined) {
        delete process.env.DB_MIGRATION_LOCK_TIMEOUT_MS;
      } else {
        process.env.DB_MIGRATION_LOCK_TIMEOUT_MS = previous.timeout;
      }
      await useDatabase();
      await probe.end();
    }
  }, 120_000);
});

describe('the lock wait setting', () => {
  it('is ten minutes unless the environment names a positive number of milliseconds', () => {
    expect(resolveMigrationLockTimeoutMs({})).toBe(10 * 60_000);
    expect(
      resolveMigrationLockTimeoutMs({ DB_MIGRATION_LOCK_TIMEOUT_MS: '' })
    ).toBe(10 * 60_000);
    expect(
      resolveMigrationLockTimeoutMs({ DB_MIGRATION_LOCK_TIMEOUT_MS: ' 1500 ' })
    ).toBe(1_500);
    for (const invalid of ['0', '-1', '1.5', 'soon', '99999999999']) {
      expect(
        () =>
          resolveMigrationLockTimeoutMs({
            DB_MIGRATION_LOCK_TIMEOUT_MS: invalid,
          }),
        invalid
      ).toThrow(/DB_MIGRATION_LOCK_TIMEOUT_MS must be a whole number/);
    }
  });
});

describe('the SQLite migration lock in one process', () => {
  const sqliteClient = async (): Promise<Sqlite.Database> =>
    (
      (await getDb()) as unknown as {
        $client: Sqlite.Database;
      }
    ).$client;
  /** Journal rows, or null while the journal table does not exist. */
  const journalRows = (client: Sqlite.Database): number | null => {
    const table = client
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'"
      )
      .get();
    return table
      ? Number(
          (
            client
              .prepare('SELECT count(*) AS n FROM __drizzle_migrations')
              .get() as { n: number }
          ).n
        )
      : null;
  };

  afterAll(async () => {
    await closeDb();
  });

  it('is released after a successful run and after a failed one', async () => {
    // Success: the migrator's COMMIT ended the immediate transaction.
    // The connection is shared, so its own busy timeout must come back too.
    const busyTimeout = (of: Sqlite.Database): unknown =>
      of.pragma('busy_timeout', { simple: true });
    let client = await sqliteClient();
    client.pragma('busy_timeout = 1234');
    await migrateDatabase();
    expect(busyTimeout(client)).toBe(1234);
    expect(client.inTransaction).toBe(false);
    expect(journalRows(client)).toBeGreaterThan(0);

    // Failure: the first table exists in another shape. The migrator's
    // ROLLBACK must end the transaction that held the write lock, taking
    // the journal table the failed run created with it.
    await closeDb();
    client = await sqliteClient();
    client.pragma('busy_timeout = 1234');
    client.exec('CREATE TABLE attachments (probe integer)');
    await expect(migrateDatabase()).rejects.toMatchObject({
      cause: {
        code: 'SQLITE_ERROR',
        message: expect.stringContaining('already exists'),
      },
    });
    expect(busyTimeout(client)).toBe(1234);
    expect(client.inTransaction).toBe(false);
    expect(journalRows(client)).toBeNull();

    client.exec('DROP TABLE attachments');
    await migrateDatabase();
    expect(client.inTransaction).toBe(false);
    expect(journalRows(client)).toBeGreaterThan(0);
  }, 60_000);
});
