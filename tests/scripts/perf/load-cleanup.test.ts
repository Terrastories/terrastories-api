/**
 * A failed cleanup in the load runner (#144) is reported in the result, so the
 * CLI can exit non-zero, and never discards the measurements.
 */
import { describe, expect, it, vi } from 'vitest';
import { runLoad } from '../../../scripts/perf/load.js';
import { scenarios } from '../../../scripts/perf/scenarios/v1.js';

vi.mock('../../../scripts/perf/lib/sqlite-app.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../../../scripts/perf/lib/sqlite-app.js')
    >();
  return {
    ...actual,
    createSqliteAppHarness: async () => {
      const harness = await actual.createSqliteAppHarness();
      return {
        ...harness,
        close: async () => {
          await harness.close();
          throw new Error('drop failed');
        },
      };
    },
  };
});

describe('perf load cleanup failures', () => {
  it('keeps the report and lists every failed cleanup', async () => {
    const upload = scenarios.find((s) => s.name === 'media-upload')!;
    const cleanup = vi
      .spyOn(upload as Required<typeof upload>, 'cleanup')
      .mockRejectedValue(new Error('delete failed'));
    try {
      const report = await runLoad({
        iterations: 1,
        concurrency: 1,
        warmup: 1,
        places: 20,
      });
      expect(report.scenarios).toHaveLength(scenarios.length);
      expect(report.cleanupFailures).toEqual([
        expect.stringContaining('delete failed'),
        expect.stringContaining('delete failed'),
        expect.stringContaining('drop failed'),
      ]);
    } finally {
      cleanup.mockRestore();
    }
  }, 180_000);
});
