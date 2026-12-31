/**
 * Tests for the #295 route CPU micro-benchmark. The attribution and the clock
 * alignment are pure functions, tested on a small hand-written profile; one
 * short end-to-end run checks the shape of the report only. It makes NO
 * assertions on real samples or timing: the numbers are the operator's manual
 * run (`npx tsx scripts/perf/route-cpu.bench.ts`).
 */
import { describe, expect, it } from 'vitest';
import {
  alignWindows,
  attributeSamples,
  runRouteCpuBench,
  type CpuProfile,
} from '../../../scripts/perf/route-cpu.bench.js';

const frame = (functionName: string, url = '') => ({ functionName, url });

/**
 * root -> drizzle-orm -> better-sqlite3 -> (native), plus idle and program
 * leaves. The samples sit at 1100, 1200, 1300, 1400, 1500 and 1600 us.
 */
function handWrittenProfile(): CpuProfile {
  return {
    startTime: 1_000,
    endTime: 2_000,
    nodes: [
      { id: 1, callFrame: frame('(root)'), children: [2, 5, 6] },
      {
        id: 2,
        callFrame: frame(
          'execute',
          'file:///repo/node_modules/drizzle-orm/sqlite.js'
        ),
        children: [3],
      },
      {
        id: 3,
        callFrame: frame(
          'run',
          'file:///repo/node_modules/better-sqlite3/lib/database.js'
        ),
        children: [4],
      },
      { id: 4, callFrame: frame('Statement#run') },
      { id: 5, callFrame: frame('(idle)') },
      { id: 6, callFrame: frame('(program)') },
    ],
    samples: [4, 3, 2, 5, 6, 2],
    timeDeltas: [100, 100, 100, 100, 100, 100],
  };
}

describe('attributeSamples', () => {
  it('reports own and inclusive shares of non-idle samples', () => {
    const [attribution] = attributeSamples(
      handWrittenProfile(),
      [{ from: 1_050, to: 1_350 }],
      { top: 8 }
    );
    expect(attribution!.hits).toBe(3);
    const byName = new Map(
      attribution!.packages.map((entry) => [entry.where, entry])
    );
    // Each of the three samples has a different innermost package.
    expect(byName.get('(native)')!.own).toBeCloseTo(1 / 3);
    expect(byName.get('better-sqlite3')!.own).toBeCloseTo(1 / 3);
    expect(byName.get('drizzle-orm')!.own).toBeCloseTo(1 / 3);
    // Every sample also sits under drizzle-orm, but only one under native.
    expect(byName.get('drizzle-orm')!.total).toBe(1);
    expect(byName.get('better-sqlite3')!.total).toBeCloseTo(2 / 3);
    expect(byName.get('(native)')!.total).toBeCloseTo(1 / 3);
  });

  it('leaves (idle) and (program) out of the denominator', () => {
    const [attribution] = attributeSamples(
      handWrittenProfile(),
      [{ from: 1_350, to: 1_650 }],
      { top: 8 }
    );
    // The idle and program samples are in the window but not counted.
    expect(attribution!.hits).toBe(1);
    const drizzle = attribution!.packages.find(
      (entry) => entry.where === 'drizzle-orm'
    )!;
    expect(drizzle.own).toBe(1);
    expect(drizzle.total).toBe(1);
  });

  it('includes samples on the window edges', () => {
    const [attribution] = attributeSamples(
      handWrittenProfile(),
      [{ from: 1_100, to: 1_200 }],
      { top: 8 }
    );
    expect(attribution!.hits).toBe(2);
  });
});

describe('alignWindows', () => {
  const windows = [{ from: 30, to: 40 }];
  const marker = { from: 10, to: 20 };
  /** One sample per given time, in us; the marker calls one native function. */
  const profileOf = (times: number[], name = 'clockMarker'): CpuProfile => ({
    startTime: 0,
    endTime: 100_000,
    nodes: [
      { id: 1, callFrame: frame('(root)'), children: [2] },
      { id: 2, callFrame: frame(name), children: [3] },
      { id: 3, callFrame: frame('now') },
    ],
    samples: [1, ...times.map((_, i) => (i % 2 ? 3 : 2)), 1],
    timeDeltas: [
      1,
      ...times.map((time, i) => time - (i ? times[i - 1]! : 1)),
      1,
    ],
  });

  it('takes the middle of the offsets that the marker samples allow', () => {
    // 10 ms is at most 1_010_200 us and 20 ms at least 1_019_800 us.
    const { windows: aligned, alignment } = alignWindows(
      windows,
      profileOf([1_010_200, 1_015_000, 1_019_800]),
      marker
    );
    expect(alignment).toEqual({ slopUs: 400, ok: true });
    expect(aligned).toEqual([{ from: 1_030_000, to: 1_040_000 }]);
  });

  it('refuses when the samples leave too much room', () => {
    const { windows: aligned, alignment } = alignWindows(
      windows,
      profileOf([1_012_000, 1_014_000]),
      marker
    );
    expect(alignment).toEqual({ slopUs: 8_000, ok: false });
    expect(aligned).toEqual([]);
  });

  it('refuses when the samples do not fit in the marker', () => {
    const { alignment } = alignWindows(
      windows,
      profileOf([1_010_000, 1_028_000]),
      marker
    );
    expect(alignment).toEqual({ slopUs: 8_000, ok: false });
  });

  it('refuses when the marker has no sample', () => {
    const { windows: aligned, alignment } = alignWindows(
      windows,
      profileOf([1_010_200, 1_019_800], 'other'),
      marker
    );
    expect(alignment).toEqual({ slopUs: 10_000, ok: false });
    expect(aligned).toEqual([]);
  });
});

describe('runRouteCpuBench', () => {
  it('runs every workload and prepares statements on every database route', async () => {
    const { samples, note, alignment } = await runRouteCpuBench({
      iterations: 5,
      top: 4,
    });

    expect(note).toMatch(/not Workers CPU time/i);
    expect(alignment.slopUs).toBeGreaterThanOrEqual(0);
    expect(samples.length).toBeGreaterThan(0);

    const requests = samples.filter(
      (sample) => sample.firstCallUs !== undefined
    );
    expect(requests.length).toBe(6);
    for (const sample of samples) {
      const isRequest = sample.firstCallUs !== undefined;
      expect(sample.ops).toBeGreaterThan(0);
      expect(Number.isFinite(sample.cpuUsPerOp)).toBe(true);
      expect(sample.cpuUsPerOp).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(sample.statements)).toBe(isRequest);
      expect(sample.buckets.length).toBeLessThanOrEqual(4);
    }

    const health = samples.find((sample) => sample.label === 'GET /health')!;
    expect(health.statements).toBe(0);
    for (const sample of requests.filter(
      (sample) => sample.label !== 'GET /health'
    ))
      expect(sample.statements).toBeGreaterThan(0);
  }, 120_000);

  it.each([0, -1, 1.5, Number.NaN])(
    'refuses %s iterations',
    async (iterations) => {
      await expect(runRouteCpuBench({ iterations })).rejects.toThrow(
        'iterations must be a positive whole number'
      );
    }
  );
});
