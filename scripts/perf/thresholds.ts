/**
 * Per-profile capacity thresholds for the offline load harness (#144).
 *
 * The Node numbers are PROPOSALS recorded before benchmarking (see
 * `docs/CUTOVER-RUNBOOK.md` §4C, dated); throughput floors and the field-kit
 * hardware owner are left to the owner. The Workers rows restate the runbook
 * §5 / SPEC-V2 §12 gates and are carried as data only — this slice enforces
 * nothing but the Node+SQLite rows, and only when the runner is invoked with
 * `--enforce`.
 *
 * The S21 rows (`search`, `large-list`, `spatial`, `upload`) are
 * `reportOnly`: a run lists what exceeds them under `advisories`, and they never
 * fail a run or CI until the owner decides to enforce them.
 *
 * `unexpectedErrorRate` is a fraction in [0, 1]. A `null` latency bound means
 * "not a numeric gate here" (owner/TBD or a non-latency budget); such rows are
 * never enforced.
 */

export type LoadProfile =
  'node-sqlite' | 'node-postgresql' | 'workers-free' | 'workers-paid' | 'all';

export interface ThresholdRow {
  profile: LoadProfile;
  /** Matches `Scenario.thresholdKey`. */
  scenario: string;
  p95Ms: number | null;
  p99Ms: number | null;
  /** Maximum tolerated fraction of unexpected errors. */
  maxUnexpectedErrorRate: number;
  /** Human budget note (memory, plan limits, owner). */
  budget: string;
  /** Whether `listBreaches` enforces this row. */
  enforced: boolean;
  /** Listed under `advisories` when exceeded; never fails a run. */
  reportOnly?: boolean;
}

/** Proposed, unenforced bounds for the S21 scenarios, on both Node profiles. */
const REPORT_ONLY_ROWS: ThresholdRow[] = (
  ['node-sqlite', 'node-postgresql'] as const
).flatMap((profile) =>
  (
    [
      ['search', 250, 500],
      ['large-list', 100, 300],
      ['spatial', 150, 400],
      ['upload', 250, 500],
    ] as const
  ).map(([scenario, p95Ms, p99Ms]) => ({
    profile,
    scenario,
    p95Ms,
    p99Ms,
    maxUnexpectedErrorRate: 0,
    budget: 'proposal; enforcement awaits an owner decision',
    enforced: false,
    reportOnly: true,
  }))
);

export const THRESHOLDS: ThresholdRow[] = [
  {
    profile: 'node-sqlite',
    scenario: 'reads',
    p95Ms: 50,
    p99Ms: 150,
    maxUnexpectedErrorRate: 0,
    budget: 'memory <= 512 MB; field-kit HW: owner TBD',
    enforced: true,
  },
  {
    profile: 'node-sqlite',
    scenario: 'story-write',
    p95Ms: 100,
    p99Ms: 300,
    maxUnexpectedErrorRate: 0,
    budget: 'memory <= 512 MB; field-kit HW: owner TBD',
    enforced: true,
  },
  {
    profile: 'node-sqlite',
    scenario: 'login/password',
    p95Ms: 500,
    p99Ms: 1000,
    maxUnexpectedErrorRate: 0,
    budget:
      'login rejects answer 401 (200 expected for this successful-login scenario)',
    enforced: true,
  },
  {
    profile: 'node-postgresql',
    scenario: 'reads',
    p95Ms: 50,
    p99Ms: 150,
    maxUnexpectedErrorRate: 0,
    budget: 'memory <= 1 GB; pool size TBD (later slice)',
    enforced: false,
  },
  {
    profile: 'node-postgresql',
    scenario: 'story-write',
    p95Ms: 100,
    p99Ms: 300,
    maxUnexpectedErrorRate: 0,
    budget: 'memory <= 1 GB; pool size TBD (later slice)',
    enforced: false,
  },
  {
    profile: 'node-postgresql',
    scenario: 'login/password',
    p95Ms: 500,
    p99Ms: 1000,
    maxUnexpectedErrorRate: 0,
    budget: 'memory <= 1 GB; pool size TBD (later slice)',
    enforced: false,
  },
  {
    profile: 'workers-free',
    scenario: 'all',
    p95Ms: null,
    p99Ms: null,
    maxUnexpectedErrorRate: 0,
    budget: 'CPU < 10 ms, no 1102; 128 MB, D1 500 MB, 100k writes/day',
    enforced: false,
  },
  {
    profile: 'workers-paid',
    scenario: 'routes+crons',
    p95Ms: null,
    p99Ms: null,
    maxUnexpectedErrorRate: 0,
    budget: 'CPU < half limit, no CPU-limit hits; WORKERS-PAID-PROFILE.md',
    enforced: false,
  },
  {
    profile: 'all',
    scenario: 'upload/bundle/export',
    p95Ms: null,
    p99Ms: null,
    maxUnexpectedErrorRate: 0,
    budget: 'owner TBD; src/shared/export-policy.ts',
    enforced: false,
  },
  ...REPORT_ONLY_ROWS,
];

/** One scenario's measured result, ready to compare against a threshold. */
export interface ScenarioResult {
  profile: string;
  scenario: string;
  p95Ms: number | null;
  p99Ms: number | null;
  unexpectedErrorRate: number;
  /** Scenario name; several scenarios may share one threshold key. */
  name?: string;
}

export interface Breach {
  /** Which scenario exceeded the bound (set on advisories). */
  name?: string;
  profile: string;
  scenario: string;
  metric: 'p95' | 'p99' | 'unexpectedErrorRate';
  threshold: number;
  /**
   * The measured value, or `null` when the measurement was missing
   * (`null`/`NaN`). A missing measurement against an enforced numeric bound is
   * itself a breach (`missing: true`); it must never count as a pass.
   */
  actual: number | null;
  /** True when `actual` is `null` because the measurement was null/NaN. */
  missing: boolean;
}

/** A measurement is missing when it is `null` or `NaN` (never a usable number). */
function isMissingMeasurement(value: number | null | undefined): boolean {
  return value === null || value === undefined || Number.isNaN(value);
}

/** What exceeds the report-only rows. Never a reason to fail a run. */
export function listAdvisories(
  results: readonly ScenarioResult[],
  rows: readonly ThresholdRow[] = THRESHOLDS
): Breach[] {
  const advisoryRows = rows
    .filter((row) => row.reportOnly)
    .map((row) => ({ ...row, enforced: true }));
  return results.flatMap((result) =>
    listBreaches([result], advisoryRows).map((breach) => ({
      ...breach,
      ...(result.name !== undefined && { name: result.name }),
    }))
  );
}

/**
 * Compare measured results to the enforced threshold rows. A result breaches
 * when its p95/p99 exceeds the bound, when a required percentile/error-rate
 * measurement is missing (`null`/`NaN`) against an enforced numeric bound, or
 * when its unexpected-error fraction exceeds the allowed rate. A `null` bound on
 * the row means "no numeric gate for that metric" and never breaches. Non-
 * enforced rows and results with no matching row are ignored.
 */
export function listBreaches(
  results: readonly ScenarioResult[],
  rows: readonly ThresholdRow[] = THRESHOLDS
): Breach[] {
  const breaches: Breach[] = [];
  for (const result of results) {
    const row = rows.find(
      (candidate) =>
        candidate.enforced &&
        candidate.profile === result.profile &&
        candidate.scenario === result.scenario
    );
    if (!row) continue;
    if (row.p95Ms !== null) {
      if (isMissingMeasurement(result.p95Ms))
        breaches.push({
          profile: result.profile,
          scenario: result.scenario,
          metric: 'p95',
          threshold: row.p95Ms,
          actual: null,
          missing: true,
        });
      else if (result.p95Ms! > row.p95Ms)
        breaches.push({
          profile: result.profile,
          scenario: result.scenario,
          metric: 'p95',
          threshold: row.p95Ms,
          actual: result.p95Ms!,
          missing: false,
        });
    }
    if (row.p99Ms !== null) {
      if (isMissingMeasurement(result.p99Ms))
        breaches.push({
          profile: result.profile,
          scenario: result.scenario,
          metric: 'p99',
          threshold: row.p99Ms,
          actual: null,
          missing: true,
        });
      else if (result.p99Ms! > row.p99Ms)
        breaches.push({
          profile: result.profile,
          scenario: result.scenario,
          metric: 'p99',
          threshold: row.p99Ms,
          actual: result.p99Ms!,
          missing: false,
        });
    }
    if (isMissingMeasurement(result.unexpectedErrorRate))
      breaches.push({
        profile: result.profile,
        scenario: result.scenario,
        metric: 'unexpectedErrorRate',
        threshold: row.maxUnexpectedErrorRate,
        actual: null,
        missing: true,
      });
    else if (result.unexpectedErrorRate > row.maxUnexpectedErrorRate)
      breaches.push({
        profile: result.profile,
        scenario: result.scenario,
        metric: 'unexpectedErrorRate',
        threshold: row.maxUnexpectedErrorRate,
        actual: result.unexpectedErrorRate,
        missing: false,
      });
  }
  return breaches;
}
