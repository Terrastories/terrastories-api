/**
 * PostgreSQL smoke test for the offline load runner (#144).
 *
 * The server suites skip unless QA_POSTGRES_URL points at a PostgreSQL
 * server, EXCEPT under QA_REQUIRE_POSTGRES=true (the CI database gate): then
 * a missing server FAILS this file instead, so a gate that must run them can
 * never pass on skips alone. The harness creates its OWN throwaway database on
 * that server, migrates and seeds it, and drops it again, so nothing else is
 * touched. With a server it runs a tiny load and asserts the report has the
 * SAME schema as the SQLite report (the same key shape at every depth, the
 * same scenarios in the same order) and no unexpected status. It makes NO
 * timing assertions.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runLoad } from '../../../scripts/perf/load.js';
import {
  createPostgresAppHarness,
  createPostgresHarnessCleanup,
  DATABASE_NAME_PATTERN,
  defaultPerfDatabaseName,
  perfPostgresSkipReason,
  PRODUCTION_POOL_SIZE,
  resolvePerfDatabaseName,
  resolvePerfPostgresUrl,
  resolvePerfPostgresSuiteGate,
  type PostgresHarnessCleanupActions,
} from '../../../scripts/perf/lib/pg-app.js';
import { SEEDED_STORY_COUNT } from '../../../scripts/perf/lib/dataset.js';
import { scenarios } from '../../../scripts/perf/scenarios/v1.js';
import { createPostgresClient } from '../../../src/db/index.js';
import { DatabaseConfigSchema } from '../../../src/shared/config/schema.js';

const gate = resolvePerfPostgresSuiteGate();
const pgUrl = resolvePerfPostgresUrl();
// A skip is stated in the log, never silent.
if (gate.mode === 'skip')
  console.warn(`[perf-load:postgres] skipped: ${gate.reason}`);
// CI sets QA_REQUIRE_POSTGRES=true: a missing PostgreSQL server must FAIL this
// file instead of silently skipping the suites that need one.
if (gate.mode === 'fail') {
  describe('perf load PostgreSQL prerequisites (required in CI)', () => {
    it('are present', () => {
      throw new Error(`perf load PostgreSQL smoke cannot run: ${gate.reason}`);
    });
  });
}
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const cli = resolve(repoRoot, 'scripts/perf/load.ts');

/** The JSON type of a value: `null`, `array`, `object`, or its JS type. */
function jsonType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Paths at which the key shapes of two reports differ. Objects must have the
 * same keys at every depth and a value must have the same JSON type in both;
 * values themselves are never compared. An array's length depends on values
 * (`breaches`, for one), so only the shape of its items counts: each item must
 * have a same-shaped item in the other array, and an empty array has no item
 * whose shape could differ.
 */
function keyShapeDifferences(
  left: unknown,
  right: unknown,
  leftName = 'left',
  rightName = 'right',
  path = '$'
): string[] {
  const leftType = jsonType(left);
  const rightType = jsonType(right);
  if (leftType !== rightType)
    return [
      `${path} is ${leftType} in the ${leftName} but ${rightType} in the ${rightName}`,
    ];

  if (leftType === 'array') {
    const leftItems = left as unknown[];
    const rightItems = right as unknown[];
    if (leftItems.length === 0 || rightItems.length === 0) return [];
    const unmatched = (items: unknown[], others: unknown[], name: string) =>
      items.flatMap((item, index) =>
        others.some((other) => keyShapeDifferences(item, other).length === 0)
          ? []
          : [
              `${path}[${index}] of the ${name} has no same-shaped item in the other report`,
            ]
      );
    return [
      ...unmatched(leftItems, rightItems, leftName),
      ...unmatched(rightItems, leftItems, rightName),
    ];
  }

  if (leftType !== 'object') return [];
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const onlyIn = (
    record: Record<string, unknown>,
    other: Record<string, unknown>,
    name: string
  ) =>
    Object.keys(record)
      .filter((key) => !(key in other))
      .sort()
      .map((key) => `${path}.${key} exists only in the ${name}`);
  return [
    ...onlyIn(leftRecord, rightRecord, leftName),
    ...onlyIn(rightRecord, leftRecord, rightName),
    ...Object.keys(leftRecord)
      .filter((key) => key in rightRecord)
      .sort()
      .flatMap((key) =>
        keyShapeDifferences(
          leftRecord[key],
          rightRecord[key],
          leftName,
          rightName,
          `${path}.${key}`
        )
      ),
  ];
}

describe('perf load PostgreSQL smoke', () => {
  it('reads only a PostgreSQL QA_POSTGRES_URL', () => {
    expect(resolvePerfPostgresUrl({})).toBeNull();
    expect(resolvePerfPostgresUrl({ QA_POSTGRES_URL: '   ' })).toBeNull();
    expect(
      resolvePerfPostgresUrl({ QA_POSTGRES_URL: 'sqlite::memory:' })
    ).toBeNull();
    expect(
      resolvePerfPostgresUrl({ QA_POSTGRES_URL: 'postgresql://u@h/db' })
    ).toBe('postgresql://u@h/db');
    expect(
      resolvePerfPostgresUrl({ QA_POSTGRES_URL: 'postgres://u@h/db' })
    ).toBe('postgres://u@h/db');
  });

  it('refuses --backend postgres without a PostgreSQL URL', async () => {
    await expect(createPostgresAppHarness(null)).rejects.toThrow(
      /QA_POSTGRES_URL/
    );
  });

  it('accepts only perf_load_* names for an explicit database', () => {
    expect(defaultPerfDatabaseName()).toMatch(DATABASE_NAME_PATTERN);
    expect(resolvePerfDatabaseName({})).toBeUndefined();
    expect(
      resolvePerfDatabaseName({ PERF_PG_DATABASE_NAME: '   ' })
    ).toBeUndefined();
    expect(
      resolvePerfDatabaseName({
        PERF_PG_DATABASE_NAME: 'perf_load_test_abc_123',
      })
    ).toBe('perf_load_test_abc_123');
    for (const unsafe of ['postgres', 'perf_load_', 'perf_load_UPPER', 'x'])
      expect(() =>
        resolvePerfDatabaseName({ PERF_PG_DATABASE_NAME: unsafe })
      ).toThrow(/invalid PostgreSQL database name/);
  });

  it('names why the server suites would skip', () => {
    expect(perfPostgresSkipReason({})).toBe('QA_POSTGRES_URL is not set');
    expect(perfPostgresSkipReason({ QA_POSTGRES_URL: '  ' })).toBe(
      'QA_POSTGRES_URL is not set'
    );
    expect(perfPostgresSkipReason({ QA_POSTGRES_URL: 'sqlite::memory:' })).toBe(
      'QA_POSTGRES_URL does not point at PostgreSQL'
    );
    expect(
      perfPostgresSkipReason({ QA_POSTGRES_URL: ' postgresql://u@h/db ' })
    ).toBeUndefined();
  });

  it('fails closed when a gate requires the server and it is missing', () => {
    // Without the require flag a missing server only skips...
    expect(resolvePerfPostgresSuiteGate({})).toEqual({
      mode: 'skip',
      reason: 'QA_POSTGRES_URL is not set',
    });
    expect(
      resolvePerfPostgresSuiteGate({ QA_POSTGRES_URL: 'sqlite::memory:' })
    ).toEqual({
      mode: 'skip',
      reason: 'QA_POSTGRES_URL does not point at PostgreSQL',
    });
    // ...but the CI gate that exists to run these suites (QA_REQUIRE_POSTGRES
    // =true) must FAIL instead of passing on their skips, for either reason.
    expect(
      resolvePerfPostgresSuiteGate({ QA_REQUIRE_POSTGRES: 'true' })
    ).toEqual({
      mode: 'fail',
      reason: 'QA_POSTGRES_URL is not set',
    });
    expect(
      resolvePerfPostgresSuiteGate({
        QA_POSTGRES_URL: 'sqlite::memory:',
        QA_REQUIRE_POSTGRES: 'true',
      })
    ).toEqual({
      mode: 'fail',
      reason: 'QA_POSTGRES_URL does not point at PostgreSQL',
    });
    // With a server the suites always run, and only the exact flag requires
    // it (as with DRILL_REQUIRE_POSTGRES).
    expect(
      resolvePerfPostgresSuiteGate({
        QA_POSTGRES_URL: 'postgresql://u@h/db',
        QA_REQUIRE_POSTGRES: 'true',
      })
    ).toEqual({ mode: 'run', reason: '' });
    expect(
      resolvePerfPostgresSuiteGate({ QA_REQUIRE_POSTGRES: '1' }).mode
    ).toBe('skip');
  });

  it('sizes the application pool like the production runtime', () => {
    // `getDb()` hands postgres.js `config.database.poolSize`. No environment
    // variable overrides it, so production always runs the schema default; a
    // smaller benchmark-specific pool (the harness used 5) would understate
    // what the production runtime sustains.
    expect(DatabaseConfigSchema.parse({}).poolSize).toBe(10);
    expect(PRODUCTION_POOL_SIZE).toBe(DatabaseConfigSchema.parse({}).poolSize);
  });

  it.skipIf(gate.mode !== 'run')(
    'produces the same report schema as SQLite with no unexpected statuses',
    async () => {
      const pg = await runLoad({
        backend: 'postgres',
        iterations: 3,
        concurrency: 2,
        warmup: 0,
      });
      const sqlite = await runLoad({
        backend: 'sqlite',
        iterations: 3,
        concurrency: 2,
        warmup: 0,
      });
      // Non-zero warm-up: exercises `removeStoriesExcept()` (the warm-up
      // writes are deleted before the measured phase), which a warmup of 0
      // never reaches. The measured read set must still be exactly the
      // seeded dataset, identical to the zero-warm-up run above.
      const pgWarm = await runLoad({
        backend: 'postgres',
        iterations: 3,
        concurrency: 2,
        warmup: 5,
      });

      expect(pg.profile).toBe('node-postgresql');
      expect(sqlite.profile).toBe('node-sqlite');
      // Same key shape at every depth: identical keys on the report and on
      // every nested object, and the same item shape for every array (not
      // only the same top-level keys).
      expect(
        keyShapeDifferences(pg, sqlite, 'PostgreSQL report', 'SQLite report')
      ).toEqual([]);
      expect(pg.scenarioVersion).toBe(sqlite.scenarioVersion);
      expect(pg.transport).toBe('in-process');
      // ...and the same scenarios in the same order.
      const names = scenarios.map((scenario) => scenario.name);
      expect(pg.scenarios.map((summary) => summary.name)).toEqual(names);
      expect(sqlite.scenarios.map((summary) => summary.name)).toEqual(names);
      expect(pg.seededStories).toBe(SEEDED_STORY_COUNT);
      expect(pg.measuredStoryIds.length).toBe(SEEDED_STORY_COUNT);

      for (const summary of pg.scenarios) {
        expect(summary.count).toBe(3);
        expect(summary.duration).not.toBeNull();
        expect(summary.errorCount).toBe(0);
        expect(summary.unexpectedErrorRate).toBe(0);
      }
      // No PostgreSQL threshold row is enforced yet (owner decision, #144).
      expect(pg.breaches).toEqual([]);

      // The warm-up really wrote (one `story-write` request per warm-up
      // iteration), its stories were removed again, and every measured
      // request still succeeded against exactly the seeded read set.
      expect(pgWarm.warmup).toBe(5);
      expect(pgWarm.warmupWrites).toBe(5);
      expect(pgWarm.warmupWrites).toBeGreaterThan(0);
      expect(pgWarm.measuredStoryIds).toEqual(pg.measuredStoryIds);
      expect(pgWarm.measuredStoryIds.length).toBe(SEEDED_STORY_COUNT);
      expect(pgWarm.seededStories).toBe(SEEDED_STORY_COUNT);
      for (const summary of pgWarm.scenarios) {
        expect(summary.count).toBe(3);
        expect(summary.duration).not.toBeNull();
        expect(summary.errorCount).toBe(0);
        expect(summary.unexpectedErrorRate).toBe(0);
      }
      expect(pgWarm.breaches).toEqual([]);
      // The warm-up setting changes values, never the report's structure.
      expect(
        keyShapeDifferences(pgWarm, pg, 'warm-up report', 'report')
      ).toEqual([]);
    },
    180_000
  );

  it.skipIf(gate.mode !== 'run')(
    'drops its perf_load_* database and exits 130 on SIGINT',
    async () => {
      const admin = createPostgresClient(pgUrl!, {
        max: 1,
        onnotice: () => undefined,
      });
      const databaseExists = async (name: string): Promise<boolean> => {
        const rows = await admin<{ exists: boolean }[]>`
          SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = ${name}) AS exists
        `;
        return rows[0]?.exists === true;
      };
      // Drop a database the child left behind. `WITH (FORCE)` (PostgreSQL
      // 13+) terminates remaining backends itself; older servers get their
      // backends terminated explicitly first.
      const dropDatabase = async (name: string): Promise<void> => {
        const identifier = `"${name.replaceAll('"', '""')}"`;
        try {
          await admin.unsafe(
            `DROP DATABASE IF EXISTS ${identifier} WITH (FORCE)`
          );
          return;
        } catch {
          // `WITH (FORCE)` unsupported: fall back to terminating backends.
        }
        await admin`
          SELECT pg_terminate_backend(pid)
          FROM pg_stat_activity
          WHERE datname = ${name} AND pid <> pg_backend_pid()
        `;
        await admin.unsafe(`DROP DATABASE IF EXISTS ${identifier}`);
      };
      // A unique name owned by THIS test: the child is told to create exactly
      // this database, so concurrent load runs on the same server are never
      // observed or dropped by this test's polling and cleanup.
      const databaseName = `perf_load_test_${randomBytes(6).toString('hex')}`;
      // Spawned with `--import tsx` (as in process-kill-recovery.test.ts) so
      // the child process IS the load runner: the `tsx` CLI launcher forks a
      // separate Node process and relays signals to it on a 30ms IPC budget,
      // which can SIGKILL the runner before its cleanup/drop can complete.
      const child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          cli,
          '--backend',
          'postgres',
          // A huge iteration count keeps the measured phase running long
          // enough for the signal to land mid-run (after setup), whatever
          // the machine speed; it never completes.
          '--iterations',
          '100000',
          '--concurrency',
          '2',
          '--warmup',
          '0',
          // Padded on purpose: the flag is trimmed like the
          // PERF_PG_DATABASE_NAME value, so the child creates exactly
          // `databaseName` (it rejects an untrimmed name and creates nothing).
          '--pg-database-name',
          `  ${databaseName}  `,
        ],
        { cwd: repoRoot, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stderr = '';
      let stdout = '';
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      const exitPromise = new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
      }>((resolveExit, rejectExit) => {
        child.once('exit', (code, signal) => resolveExit({ code, signal }));
        child.once('error', rejectExit);
      });
      try {
        // Wait until the child's throwaway database appears...
        let appeared = false;
        const deadline = Date.now() + 120_000;
        while (!appeared && Date.now() < deadline) {
          if (child.exitCode !== null) break;
          appeared = await databaseExists(databaseName);
          if (!appeared)
            await new Promise((resolveWait) => setTimeout(resolveWait, 100));
        }
        expect(
          appeared,
          `child never created ${databaseName}; stderr: ${stderr}`
        ).toBe(true);

        // ...and until its setup has seeded the story dataset, so the
        // SIGINT lands after setup rather than during database creation.
        const target = new URL(pgUrl!);
        target.pathname = `/${databaseName}`;
        const probe = createPostgresClient(target.toString(), {
          max: 1,
          onnotice: () => undefined,
        });
        try {
          let seeded = false;
          const seedDeadline = Date.now() + 120_000;
          while (!seeded && Date.now() < seedDeadline) {
            if (child.exitCode !== null) break;
            seeded = await probe<{ count: string }[]>`
              SELECT count(*)::text AS count FROM stories
            `
              .then((rows) => Number(rows[0]?.count) >= SEEDED_STORY_COUNT)
              .catch(() => false);
            if (!seeded)
              await new Promise((resolveWait) => setTimeout(resolveWait, 100));
          }
          expect(
            seeded,
            `child database was never seeded; stderr: ${stderr}`
          ).toBe(true);
        } finally {
          await probe.end({ timeout: 5 }).catch(() => undefined);
        }

        child.kill('SIGINT');
        let timer: ReturnType<typeof setTimeout> | undefined;
        const exit = await Promise.race([
          exitPromise,
          new Promise<never>((_resolve, rejectExit) => {
            timer = setTimeout(
              () =>
                rejectExit(
                  new Error(
                    `child did not exit after SIGINT; stderr: ${stderr}`
                  )
                ),
              60_000
            );
          }),
        ]).finally(() => {
          if (timer !== undefined) clearTimeout(timer);
        });
        expect(exit.signal).toBeNull();
        expect(exit.code).toBe(130);
        // The interrupted run's database is gone (cleanup ran before exit,
        // so this holds immediately), and no report was emitted.
        expect(await databaseExists(databaseName)).toBe(false);
        expect(stdout.trim()).toBe('');
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await exitPromise.catch(() => undefined);
        }
        // Drop only THIS test's database if a failure path left it behind: a
        // SIGKILLed runner cannot run its own cleanup, and a leaked
        // perf_load_* database would poison later runs. Other runs' databases
        // are never touched.
        await dropDatabase(databaseName).catch((error: unknown) => {
          console.error(
            `[perf-load] failed to drop leftover database ${databaseName}`,
            error
          );
        });
        await admin.end({ timeout: 5 }).catch(() => undefined);
      }
    },
    180_000
  );
});

describe('report key shape', () => {
  const differences = (left: unknown, right: unknown) =>
    keyShapeDifferences(left, right, 'left', 'right');

  it('ignores values, key order and array lengths that carry no item shape', () => {
    const left = { a: 1, b: [{ c: 'x', d: null }], e: { f: 2 } };
    const right = { e: { f: 3 }, b: [{ d: null, c: 'y' }], a: 0 };
    expect(differences(left, right)).toEqual([]);

    // `breaches` is empty on one backend and populated on the other.
    expect(
      differences({ breaches: [] }, { breaches: [{ metric: 'p95' }] })
    ).toEqual([]);
    expect(
      differences({ breaches: [{ metric: 'p95' }] }, { breaches: [] })
    ).toEqual([]);
  });

  it('reports a key missing at any depth and a different JSON type', () => {
    expect(differences({ a: { b: 1 } }, { a: { c: 1 } })).toEqual([
      '$.a.b exists only in the left',
      '$.a.c exists only in the right',
    ]);
    expect(differences({ a: 1, b: 2 }, { a: 1 })).toEqual([
      '$.b exists only in the left',
    ]);
    expect(differences({ a: 1 }, { a: '1' })).toEqual([
      '$.a is number in the left but string in the right',
    ]);
    expect(differences({ a: null }, { a: { b: 1 } })).toEqual([
      '$.a is null in the left but object in the right',
    ]);
  });

  it('reports an array whose items have a different shape', () => {
    expect(differences({ a: [{ b: 1 }] }, { a: [{}] })).toEqual([
      '$.a[0] of the left has no same-shaped item in the other report',
      '$.a[0] of the right has no same-shaped item in the other report',
    ]);
    expect(differences({ a: [1, 'x'] }, { a: [1] })).toEqual([
      '$.a[1] of the left has no same-shaped item in the other report',
    ]);
  });
});

describe('PostgreSQL harness cleanup', () => {
  /** Fake cleanup actions that record every call in `calls`, in order. */
  function fakeActions(failures: Partial<PostgresHarnessCleanupActions> = {}) {
    const calls: string[] = [];
    const record =
      (name: keyof PostgresHarnessCleanupActions) =>
      async (): Promise<void> => {
        calls.push(name);
        await failures[name]?.();
      };
    const actions: PostgresHarnessCleanupActions = {
      endPool: record('endPool'),
      terminateBackends: record('terminateBackends'),
      dropDatabase: record('dropDatabase'),
      endAdmin: record('endAdmin'),
    };
    return { actions, calls };
  }

  /** The rejection of a `close()` that must reject. */
  async function rejection(
    close: () => Promise<void>
  ): Promise<AggregateError> {
    try {
      await close();
    } catch (error) {
      return error as AggregateError;
    }
    throw new Error('close() resolved although a cleanup step failed');
  }

  it('drops the database even when draining the application pool fails', async () => {
    const drainFailed = new Error('drain failed');
    const { actions, calls } = fakeActions({
      endPool: async () => {
        throw drainFailed;
      },
    });
    const close = createPostgresHarnessCleanup(actions);

    const error = await rejection(close);
    expect(error).toBeInstanceOf(AggregateError);
    expect(error.errors).toEqual([drainFailed]);
    // The failure skipped nothing that came after it.
    expect(calls).toEqual([
      'endPool',
      'terminateBackends',
      'dropDatabase',
      'endAdmin',
    ]);
  });

  it('drops the database even when terminating backends fails', async () => {
    const { actions, calls } = fakeActions({
      terminateBackends: async () => {
        throw new Error('connection lost');
      },
    });
    const close = createPostgresHarnessCleanup(actions);

    // The drop alone decides whether the database is gone, so this resolves.
    await expect(close()).resolves.toBeUndefined();
    expect(calls).toEqual([
      'endPool',
      'terminateBackends',
      'dropDatabase',
      'endAdmin',
    ]);
  });

  it('retries a failed drop instead of becoming a no-op', async () => {
    const dropFailed = new Error('database is being accessed by other users');
    let failNextDrop = true;
    const { actions, calls } = fakeActions({
      dropDatabase: async () => {
        if (!failNextDrop) return;
        failNextDrop = false;
        throw dropFailed;
      },
    });
    const close = createPostgresHarnessCleanup(actions);

    expect((await rejection(close)).errors).toEqual([dropFailed]);
    expect(calls).toEqual([
      'endPool',
      'terminateBackends',
      'dropDatabase',
      'endAdmin',
    ]);

    // The retry repeats only what has not succeeded, and closes the admin
    // client it used on the way.
    await expect(close()).resolves.toBeUndefined();
    expect(calls.slice(4)).toEqual([
      'terminateBackends',
      'dropDatabase',
      'endAdmin',
    ]);

    // A cleanup that fully succeeded stays a no-op.
    await close();
    expect(calls).toHaveLength(7);
  });

  it('shares one attempt between concurrent callers', async () => {
    const { actions, calls } = fakeActions();
    const close = createPostgresHarnessCleanup(actions);

    await Promise.all([close(), close()]);
    expect(calls).toEqual([
      'endPool',
      'terminateBackends',
      'dropDatabase',
      'endAdmin',
    ]);
  });
});
