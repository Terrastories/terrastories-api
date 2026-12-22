/**
 * Smoke test for the offline load runner (#144).
 *
 * Runs a tiny load (5 iterations, concurrency 2) in-process and asserts the
 * report shape, that no scenario produced an UNEXPECTED status, and that every
 * scenario path is a real route in `honoPersonaRouteTable()`. It makes NO
 * timing assertions — throughput/latency are the operator's manual run.
 */
import { describe, expect, it } from 'vitest';
import { runLoad } from '../../../scripts/perf/load.js';
import {
  createSqliteAppHarness,
  SEEDED_STORY_COUNT,
} from '../../../scripts/perf/lib/sqlite-app.js';
import { perfRouteTable } from '../../../scripts/perf/lib/route-table.js';
import { summarize } from '../../../scripts/perf/lib/stats.js';
import {
  SCENARIO_VERSION,
  scenarios,
} from '../../../scripts/perf/scenarios/v1.js';

describe('perf load smoke', () => {
  it('produces a well-formed report with no unexpected statuses', async () => {
    const report = await runLoad({
      profile: 'node-sqlite',
      iterations: 5,
      concurrency: 2,
      warmup: 0,
    });

    expect(report.scenarioVersion).toBe(SCENARIO_VERSION);
    expect(report.profile).toBe('node-sqlite');
    expect(report.transport).toBe('in-process');
    expect(typeof report.gitSha).toBe('string');
    expect(report.gitSha.length).toBeGreaterThan(0);
    expect(report.treeClean).toBeTypeOf('boolean');
    expect(report.iterations).toBe(5);
    expect(report.concurrency).toBe(2);
    expect(report.scenarios).toHaveLength(scenarios.length);
    // A failed cleanup would leave a directory behind.
    expect(report.cleanupFailures).toEqual([]);
    expect(report.resources.cpu).toBeTypeOf('object');
    expect(report.resources.memory.rssBytes).toBeGreaterThan(0);

    for (const summary of report.scenarios) {
      expect(summary.count).toBe(5);
      // No unexpected status: every status was in the scenario's expected set.
      expect(summary.errorCount).toBe(0);
      expect(summary.unexpectedErrorRate).toBe(0);
      expect(summary.expectedCount).toBe(5);
      expect(summary.statusCounts).toBeTypeOf('object');
    }
  });

  it('uses only paths present in the route table', () => {
    const table = perfRouteTable();
    const known = new Set(
      table.map((route) => `${route.method} ${route.path}`)
    );
    for (const scenario of scenarios)
      expect(known.has(`${scenario.method} ${scenario.path}`)).toBe(true);
  });

  it('seeds a fixed story dataset that GET /v2/stories returns non-empty', async () => {
    const harness = await createSqliteAppHarness();
    try {
      const response = await harness.app.request('http://test/v2/stories', {
        headers: { Cookie: `ts_session=${harness.token}` },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        data: { stories: unknown[] };
        meta: { total: number };
      };
      expect(body.data.stories.length).toBe(SEEDED_STORY_COUNT);
      expect(body.meta.total).toBe(SEEDED_STORY_COUNT);
      expect(body.data.stories.length).toBeGreaterThan(0);
    } finally {
      harness.sqlite.close();
    }
  });

  it('story-read measures the SAME non-empty dataset for --warmup 0 and --warmup 5', async () => {
    const zero = await runLoad({ iterations: 2, concurrency: 2, warmup: 0 });
    const five = await runLoad({ iterations: 2, concurrency: 2, warmup: 5 });

    // The dataset size is a fixed fact, identical across warm-up settings.
    expect(zero.seededStories).toBe(SEEDED_STORY_COUNT);
    expect(five.seededStories).toBe(SEEDED_STORY_COUNT);
    expect(zero.seededStories).toBe(five.seededStories);
    expect(zero.seededStories).toBeGreaterThan(0);

    // Both runs read successfully (no unexpected statuses) — not an empty read.
    const readZero = zero.scenarios.find((s) => s.name === 'story-read')!;
    const readFive = five.scenarios.find((s) => s.name === 'story-read')!;
    expect(readZero.errorCount).toBe(0);
    expect(readFive.errorCount).toBe(0);
    expect(readZero.statusCounts).toMatchObject({ 200: 2 });
    expect(readFive.statusCounts).toMatchObject({ 200: 2 });
  });

  it('warms the write route but keeps the measured read set identical across --warmup 0/5/10', async () => {
    const zero = await runLoad({ iterations: 2, concurrency: 2, warmup: 0 });
    const five = await runLoad({ iterations: 2, concurrency: 2, warmup: 5 });
    const ten = await runLoad({ iterations: 2, concurrency: 2, warmup: 10 });

    // The write route IS exercised during warm-up: a non-zero warm-up issues
    // write requests, and `--warmup 0` issues none. This is an observable
    // counter, not a timing inference.
    expect(zero.warmupWrites).toBe(0);
    expect(five.warmupWrites).toBe(5);
    expect(ten.warmupWrites).toBe(10);
    expect(five.warmupWrites).toBeGreaterThan(0);

    // The measured read set is exactly the seeded set — same non-empty ids, in
    // the same order — for every warm-up value (not merely the same count).
    expect(zero.measuredStoryIds.length).toBe(SEEDED_STORY_COUNT);
    expect(five.measuredStoryIds).toEqual(zero.measuredStoryIds);
    expect(ten.measuredStoryIds).toEqual(zero.measuredStoryIds);
    expect(new Set(zero.measuredStoryIds).size).toBe(SEEDED_STORY_COUNT);
  });

  it('login scenario expects only 200 and classifies a 401 as unexpected', () => {
    const login = scenarios.find((s) => s.name === 'login')!;
    expect(login.expectedStatuses).toEqual([200]);

    // A rejected login (401) must be an UNEXPECTED error, never a pass.
    const summary = summarize(
      [
        { status: 200, durationMs: 1 },
        { status: 401, durationMs: 1 },
      ],
      login.expectedStatuses,
      2
    );
    expect(summary.expectedCount).toBe(1);
    expect(summary.errorCount).toBe(1);
    expect(summary.statusCounts).toMatchObject({ 200: 1, 401: 1 });
    expect(summary.unexpectedErrorRate).toBe(0.5);
  });
});
