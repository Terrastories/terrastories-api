/**
 * Smoke test for the #295 route CPU micro-benchmark. Runs a few iterations
 * in-process and asserts the shape of the report. It makes NO timing
 * assertions — the numbers are the operator's manual run
 * (`npx tsx scripts/perf/route-cpu.bench.ts`).
 */
import { describe, expect, it } from 'vitest';
import { runRouteCpuBench } from '../../../scripts/perf/route-cpu.bench.js';

describe('perf route-cpu bench smoke', () => {
  it('reports a finite non-negative CPU number and attributed shares per sample', async () => {
    const { samples, note } = await runRouteCpuBench({
      iterations: 20,
      top: 4,
    });

    // The caveat travels with the numbers.
    expect(note).toMatch(/not Workers CPU time/i);
    expect(samples.length).toBeGreaterThan(0);

    const requests = samples.filter(
      (sample) => sample.firstCallUs !== undefined
    );
    // Every request route carries its first-call CPU time and statement count;
    // the primitives carry neither.
    expect(requests.length).toBe(6);
    for (const sample of samples) {
      expect(sample.ops).toBeGreaterThan(0);
      expect(Number.isFinite(sample.cpuUsPerOp)).toBe(true);
      expect(sample.cpuUsPerOp).toBeGreaterThanOrEqual(0);
      const isRequest = sample.firstCallUs !== undefined;
      expect(isRequest).toBe(
        sample.label.includes('/v2/') || sample.label.includes('/health')
      );
      expect(Number.isInteger(sample.statements)).toBe(isRequest);
      expect(sample.buckets.length).toBeLessThanOrEqual(4);
      expect(sample.packages.length).toBeLessThanOrEqual(4);
      for (const value of [
        sample.firstCallUs ?? 0,
        ...sample.buckets.map((bucket) => bucket.self),
        ...sample.packages.map((entry) => entry.total),
      ]) {
        expect(Number.isFinite(value)).toBe(true);
        expect(value).toBeGreaterThanOrEqual(0);
      }
    }
    // Every measured request took its success path (the bench throws otherwise)
    // and the protected ones reached the database.
    for (const sample of requests)
      expect(sample.statements).toBeGreaterThanOrEqual(0);
    expect(
      samples.find((sample) => sample.label === 'GET /health')!.statements
    ).toBe(0);
    expect(
      samples.find((sample) => sample.label === 'GET /v2/auth/me')!.statements
    ).toBeGreaterThan(0);
  }, 120_000);
});
