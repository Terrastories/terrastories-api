/**
 * Unit tests for the pure load-harness statistics (#144).
 */
import { describe, expect, it } from 'vitest';
import {
  distribution,
  nearestRankPercentile,
  resourceDelta,
  resourceSnapshot,
  summarize,
  throughputRps,
} from '../../../scripts/perf/lib/stats.js';

describe('nearestRankPercentile', () => {
  it('uses the nearest-rank rule (ceil(N*p)-1) on a sorted sample', () => {
    const sorted = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    // ceil(10*0.5)-1 = 4 -> 5
    expect(nearestRankPercentile(sorted, 0.5)).toBe(5);
    // ceil(10*0.95)-1 = 9 -> 10
    expect(nearestRankPercentile(sorted, 0.95)).toBe(10);
    // ceil(10*0.99)-1 = 9 -> 10
    expect(nearestRankPercentile(sorted, 0.99)).toBe(10);
  });

  it('matches the runbook jq for a small sample', () => {
    // jq: .cpuTime[((.cpuTime|length)*0.99|ceil)-1]
    const sorted = [3, 7, 11];
    // ceil(3*0.99)-1 = ceil(2.97)-1 = 3-1 = 2 -> 11
    expect(nearestRankPercentile(sorted, 0.99)).toBe(11);
    // ceil(3*0.5)-1 = ceil(1.5)-1 = 2-1 = 1 -> 7
    expect(nearestRankPercentile(sorted, 0.5)).toBe(7);
  });

  it('returns null for an empty sample', () => {
    expect(nearestRankPercentile([], 0.95)).toBeNull();
    expect(distribution([])).toBeNull();
  });

  it('clamps a single value and p<=0', () => {
    expect(nearestRankPercentile([42], 0.99)).toBe(42);
    expect(nearestRankPercentile([42], 0)).toBe(42);
  });
});

describe('distribution', () => {
  it('reports min/max/p50/p95/p99 over an unsorted list', () => {
    const d = distribution([9, 1, 5, 3, 7]);
    expect(d).toEqual({
      count: 5,
      min: 1,
      max: 9,
      p50: 5,
      p95: 9,
      p99: 9,
    });
  });
});

describe('throughputRps', () => {
  it('computes requests per second', () => {
    expect(throughputRps(100, 1000)).toBe(100);
    expect(throughputRps(0, 1000)).toBe(0);
    expect(throughputRps(100, 0)).toBe(0);
  });
});

describe('summarize', () => {
  it('counts expected statuses apart from unexpected errors', () => {
    const summary = summarize(
      [
        { status: 200, durationMs: 10 },
        { status: 200, durationMs: 20 },
        { status: 429, durationMs: 30 },
        { status: 500, durationMs: 40 },
      ],
      [200, 429],
      1000
    );
    expect(summary.count).toBe(4);
    expect(summary.expectedCount).toBe(3);
    expect(summary.errorCount).toBe(1);
    expect(summary.unexpectedErrorRate).toBeCloseTo(0.25);
    expect(summary.expectedRate).toBeCloseTo(0.75);
    expect(summary.statusCounts).toEqual({ 200: 2, 429: 1, 500: 1 });
    expect(summary.throughputRps).toBe(4);
    expect(summary.duration?.p50).toBe(20);
  });

  it('treats a 429 as expected, not an error, when so configured', () => {
    const summary = summarize(
      [{ status: 429, durationMs: 5 }],
      [200, 429],
      100
    );
    expect(summary.errorCount).toBe(0);
    expect(summary.expectedCount).toBe(1);
    expect(summary.unexpectedErrorRate).toBe(0);
  });

  it('handles an empty sample without dividing by zero', () => {
    const summary = summarize([], [200], 0);
    expect(summary.count).toBe(0);
    expect(summary.unexpectedErrorRate).toBe(0);
    expect(summary.expectedRate).toBe(0);
    expect(summary.duration).toBeNull();
    expect(summary.throughputRps).toBe(0);
  });
});

describe('resourceSnapshot / resourceDelta', () => {
  it('produces a non-negative delta', () => {
    const start = resourceSnapshot();
    const end = resourceSnapshot();
    const delta = resourceDelta(start, end);
    expect(delta.cpuUserMs).toBeGreaterThanOrEqual(0);
    expect(delta.rssBytes).toBeTypeOf('number');
  });
});
