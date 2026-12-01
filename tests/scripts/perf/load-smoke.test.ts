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
import { perfRouteTable } from '../../../scripts/perf/lib/route-table.js';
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
    expect(report.iterations).toBe(5);
    expect(report.concurrency).toBe(2);
    expect(report.scenarios).toHaveLength(scenarios.length);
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
});
