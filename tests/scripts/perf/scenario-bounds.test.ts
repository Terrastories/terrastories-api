/**
 * S21 scenario checks (#144) on a dataset of more than 10000 places.
 *
 * The paging check counts the rows each SQL statement hands back to JavaScript
 * for the exact requests the spatial and list scenarios issue. It makes no
 * timing assertion: if paging moves out of SQL again, a statement returns as
 * many rows as the dataset matches and the bound fails.
 */
import { readdir } from 'node:fs/promises';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SCENARIO_PAGE_SIZE } from '../../../scripts/perf/lib/dataset.js';
import {
  createScenarioApp,
  seedDataset,
  type SeededDataset,
} from '../../../scripts/perf/lib/scenario-app.js';
import {
  createSqliteAppHarness,
  type SqliteAppHarness,
} from '../../../scripts/perf/lib/sqlite-app.js';
import {
  scenarios,
  type HarnessContext,
} from '../../../scripts/perf/scenarios/v1.js';
import { HonoFoundationRepository } from '../../../src/repositories/hono-foundation.repository.js';
import {
  countingClient,
  type StatementRecord,
} from '../../helpers/counting-client.js';

const PLACES = 10_500;
const records: StatementRecord[] = [];
let harness: SqliteAppHarness;
let dataset: SeededDataset;
let app: Awaited<ReturnType<typeof createScenarioApp>>;
let ctx: HarnessContext;

beforeAll(async () => {
  harness = await createSqliteAppHarness();
  dataset = await seedDataset('sqlite', harness.db, harness.repository, PLACES);
  app = await createScenarioApp(
    new HonoFoundationRepository(
      drizzle(countingClient(harness.sqlite, records)) as never
    ),
    harness.serverSecret
  );
  ctx = {
    request: async (path, init) => app.app.request(`http://test${path}`, init),
    sessionCookie: `ts_session=${harness.token}`,
    loginEmail: 'bench@example.test',
    derivedKey: harness.derivedKey,
    datasetCookie: `ts_session=${dataset.token}`,
    datasetPlaces: dataset.places,
  };
}, 120_000);

afterAll(async () => {
  await app?.close();
  await harness?.close();
});

async function send(name: string) {
  const scenario = scenarios.find((candidate) => candidate.name === name)!;
  const request = scenario.buildRequest(ctx, 0);
  const response = await ctx.request(request.path, request);
  expect(scenario.expectedStatuses).toContain(response.status);
  return { scenario, body: await response.json() };
}

describe('perf S21 scenarios on a large dataset', () => {
  it.each(['place-near', 'place-bounds', 'place-list-deep'])(
    '%s reads about one page of rows, not the dataset',
    async (name) => {
      records.length = 0;
      const { body } = await send(name);
      const { data, meta } = body as {
        data: unknown[];
        meta: { total: number };
      };
      // Far more matches than a page, or the bound would prove nothing.
      expect(meta.total).toBeGreaterThan(SCENARIO_PAGE_SIZE * 20);
      expect(data).toHaveLength(SCENARIO_PAGE_SIZE);
      expect(records.length).toBeGreaterThan(0);
      expect(
        records.filter((record) => record.rows > SCENARIO_PAGE_SIZE)
      ).toEqual([]);
      // Per request too: batched fetching or a query per match would keep
      // every single statement small.
      expect(records.length).toBeLessThan(SCENARIO_PAGE_SIZE);
      expect(
        records.reduce((total, record) => total + record.rows, 0)
      ).toBeLessThanOrEqual(SCENARIO_PAGE_SIZE * 2);
    }
  );

  it('story-search finds the seeded matches', async () => {
    const { body } = await send('story-search');
    const { data, meta } = body as {
      data: { stories: unknown[] };
      meta: { total: number };
    };
    expect(meta.total).toBe(Math.ceil(dataset.stories / 10));
    expect(data.stories).toHaveLength(SCENARIO_PAGE_SIZE);
  });

  it('media-upload cleanup leaves no file behind', async () => {
    const stored = async () =>
      (
        await readdir(app.storageRoot, {
          recursive: true,
          withFileTypes: true,
        })
      ).filter((entry) => entry.isFile()).length;
    const { scenario, body } = await send('media-upload');
    expect(await stored()).toBeGreaterThan(0);
    await scenario.cleanup!(ctx, body);
    expect(await stored()).toBe(0);
  });
});
