/**
 * PostgreSQL smoke test for the offline load runner (#144).
 *
 * Skips unless QA_POSTGRES_URL points at a PostgreSQL server. The harness
 * creates its OWN throwaway database on that server, migrates and seeds it,
 * and drops it again, so nothing else is touched. With a server it runs a tiny
 * load and asserts the report has the SAME schema as the SQLite report (same
 * top-level keys, same scenarios in the same order) and no unexpected status.
 * It makes NO timing assertions.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { runLoad } from '../../../scripts/perf/load.js';
import {
  createPostgresAppHarness,
  DATABASE_NAME_PATTERN,
  defaultPerfDatabaseName,
  resolvePerfDatabaseName,
  resolvePerfPostgresUrl,
} from '../../../scripts/perf/lib/pg-app.js';
import { SEEDED_STORY_COUNT } from '../../../scripts/perf/lib/dataset.js';
import { scenarios } from '../../../scripts/perf/scenarios/v1.js';
import { createPostgresClient } from '../../../src/db/index.js';

const pgUrl = resolvePerfPostgresUrl();
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const cli = resolve(repoRoot, 'scripts/perf/load.ts');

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

  it.skipIf(pgUrl === null)(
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
      // Same JSON schema: identical top-level keys...
      expect(Object.keys(pg).sort()).toEqual(Object.keys(sqlite).sort());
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
    },
    180_000
  );

  it.skipIf(pgUrl === null)(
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
          '--pg-database-name',
          databaseName,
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
