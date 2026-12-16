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
import { describe, expect, it } from 'vitest';
import { runLoad } from '../../../scripts/perf/load.js';
import {
  createPostgresAppHarness,
  resolvePerfPostgresUrl,
} from '../../../scripts/perf/lib/pg-app.js';
import { SEEDED_STORY_COUNT } from '../../../scripts/perf/lib/dataset.js';
import { scenarios } from '../../../scripts/perf/scenarios/v1.js';

const pgUrl = resolvePerfPostgresUrl();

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
    },
    180_000
  );
});
