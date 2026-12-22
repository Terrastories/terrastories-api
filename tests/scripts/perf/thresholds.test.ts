/**
 * Unit tests for the load-harness threshold table and breach detection (#144).
 */
import { describe, expect, it } from 'vitest';
import {
  listAdvisories,
  listBreaches,
  THRESHOLDS,
  type ScenarioResult,
} from '../../../scripts/perf/thresholds.js';
import { enforceWarning } from '../../../scripts/perf/load.js';

describe('listBreaches', () => {
  it('flags a p95 breach', () => {
    const results: ScenarioResult[] = [
      {
        profile: 'node-sqlite',
        scenario: 'reads',
        p95Ms: 60,
        p99Ms: 100,
        unexpectedErrorRate: 0,
      },
    ];
    const breaches = listBreaches(results);
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toMatchObject({
      scenario: 'reads',
      metric: 'p95',
      threshold: 50,
      actual: 60,
    });
  });

  it('flags a p99 breach', () => {
    const results: ScenarioResult[] = [
      {
        profile: 'node-sqlite',
        scenario: 'story-write',
        p95Ms: 90,
        p99Ms: 350,
        unexpectedErrorRate: 0,
      },
    ];
    const breaches = listBreaches(results);
    expect(breaches.map((b) => b.metric)).toEqual(['p99']);
  });

  it('flags an unexpected-error breach on the login scenario', () => {
    const results: ScenarioResult[] = [
      {
        profile: 'node-sqlite',
        scenario: 'login/password',
        p95Ms: 100,
        p99Ms: 200,
        unexpectedErrorRate: 0.01,
      },
    ];
    const breaches = listBreaches(results);
    expect(breaches.map((b) => b.metric)).toEqual(['unexpectedErrorRate']);
  });

  it('passes a report within every bound', () => {
    const results: ScenarioResult[] = [
      {
        profile: 'node-sqlite',
        scenario: 'reads',
        p95Ms: 40,
        p99Ms: 120,
        unexpectedErrorRate: 0,
      },
      {
        profile: 'node-sqlite',
        scenario: 'story-write',
        p95Ms: 80,
        p99Ms: 250,
        unexpectedErrorRate: 0,
      },
      {
        profile: 'node-sqlite',
        scenario: 'login/password',
        p95Ms: 300,
        p99Ms: 700,
        unexpectedErrorRate: 0,
      },
    ];
    expect(listBreaches(results)).toEqual([]);
  });

  it('ignores non-enforced profiles and unknown scenarios', () => {
    const results: ScenarioResult[] = [
      {
        profile: 'workers-free',
        scenario: 'all',
        p95Ms: 99999,
        p99Ms: 99999,
        unexpectedErrorRate: 1,
      },
      {
        profile: 'node-sqlite',
        scenario: 'made-up',
        p95Ms: 99999,
        p99Ms: 99999,
        unexpectedErrorRate: 1,
      },
    ];
    expect(listBreaches(results)).toEqual([]);
  });

  it('carries the recorded Node+SQLite rows as enforced data', () => {
    const enforced = THRESHOLDS.filter((row) => row.enforced);
    expect(enforced.map((row) => row.scenario).sort()).toEqual([
      'login/password',
      'reads',
      'story-write',
    ]);
  });

  it('treats a null p95 against an enforced numeric row as a breach', () => {
    const results: ScenarioResult[] = [
      {
        profile: 'node-sqlite',
        scenario: 'reads',
        p95Ms: null,
        p99Ms: 100,
        unexpectedErrorRate: 0,
      },
    ];
    const breaches = listBreaches(results);
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toMatchObject({
      scenario: 'reads',
      metric: 'p95',
      threshold: 50,
      actual: null,
      missing: true,
    });
  });

  it('treats a NaN p99 against an enforced numeric row as a breach', () => {
    const results: ScenarioResult[] = [
      {
        profile: 'node-sqlite',
        scenario: 'reads',
        p95Ms: 40,
        p99Ms: Number.NaN,
        unexpectedErrorRate: 0,
      },
    ];
    const breaches = listBreaches(results);
    expect(breaches.map((b) => b.metric)).toEqual(['p99']);
    expect(breaches[0]).toMatchObject({ actual: null, missing: true });
  });

  it('does not breach when the row has no numeric p95 bound', () => {
    const results: ScenarioResult[] = [
      {
        profile: 'workers-free',
        scenario: 'all',
        p95Ms: null,
        p99Ms: null,
        unexpectedErrorRate: 0,
      },
    ];
    // workers-free is not enforced, so nothing breaches regardless.
    expect(listBreaches(results)).toEqual([]);
  });

  it('treats a NaN unexpectedErrorRate against an enforced row as a breach', () => {
    const results: ScenarioResult[] = [
      {
        profile: 'node-sqlite',
        scenario: 'reads',
        p95Ms: 40,
        p99Ms: 120,
        unexpectedErrorRate: Number.NaN,
      },
    ];
    const breaches = listBreaches(results);
    expect(breaches.map((b) => b.metric)).toEqual(['unexpectedErrorRate']);
    expect(breaches[0]).toMatchObject({ actual: null, missing: true });
  });

  it('flags a normal over-threshold value with missing: false', () => {
    const results: ScenarioResult[] = [
      {
        profile: 'node-sqlite',
        scenario: 'reads',
        p95Ms: 60,
        p99Ms: 100,
        unexpectedErrorRate: 0,
      },
    ];
    const breaches = listBreaches(results);
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toMatchObject({
      metric: 'p95',
      actual: 60,
      missing: false,
    });
  });
});

describe('listAdvisories', () => {
  it('names the scenario when two share a threshold key', () => {
    const slow = (name: string): ScenarioResult => ({
      profile: 'node-sqlite',
      scenario: 'spatial',
      name,
      p95Ms: 9999,
      p99Ms: 1,
      unexpectedErrorRate: 0,
    });
    const advisories = listAdvisories([
      slow('place-near'),
      slow('place-bounds'),
    ]);
    expect(advisories.map((a) => [a.scenario, a.name, a.metric])).toEqual([
      ['spatial', 'place-near', 'p95'],
      ['spatial', 'place-bounds', 'p95'],
    ]);
  });
});

describe('enforceWarning', () => {
  it('warns only for a backend with no enforced rows', () => {
    expect(enforceWarning('postgres')).toMatch(/node-postgresql/);
    expect(enforceWarning('sqlite')).toBeUndefined();
  });
});
