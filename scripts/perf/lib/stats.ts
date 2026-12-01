/**
 * Pure statistics helpers for the offline load harness (#144, first slice).
 *
 * Percentiles use the nearest-rank rule the cutover runbook's `jq` uses
 * (`docs/CUTOVER-RUNBOOK.md` §5): for a sample of N sorted values the
 * percentile-p element is at zero-based index `ceil(N * p) - 1`, clamped to
 * `[0, N-1]`. An empty sample has no percentile (`null`).
 *
 * Expected statuses (the statuses a scenario declares as a pass) are counted
 * apart from unexpected errors, so a scenario can treat a documented status as
 * a pass while still failing on a real `5xx`.
 */

/** One timed request: the HTTP status and the wall-clock duration in ms. */
export interface Sample {
  status: number;
  durationMs: number;
}

/** A duration distribution over a non-empty sample (all values in ms). */
export interface Distribution {
  count: number;
  min: number;
  max: number;
  p50: number;
  p95: number;
  p99: number;
}

/** Aggregate summary of one scenario's samples. */
export interface SampleSummary {
  count: number;
  expectedCount: number;
  errorCount: number;
  /** Unexpected errors / count, in [0, 1]. 0 when there are no samples. */
  unexpectedErrorRate: number;
  /** Expected statuses / count, in [0, 1]. */
  expectedRate: number;
  /** Status code -> number of samples with that status. */
  statusCounts: Record<number, number>;
  /** Duration distribution, or `null` for an empty sample. */
  duration: Distribution | null;
  /** Requests per second over the scenario's wall-clock window. */
  throughputRps: number;
}

/** A CPU/memory snapshot. CPU values are milliseconds, memory values bytes. */
export interface ResourceSnapshot {
  cpuUserMs: number;
  cpuSystemMs: number;
  rssBytes: number;
  heapUsedBytes: number;
}

/**
 * Nearest-rank percentile of an already-ascending-sorted list.
 * Returns `null` for an empty list. `p` is a fraction in (0, 1].
 */
export function nearestRankPercentile(
  sorted: readonly number[],
  p: number
): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  if (!(p > 0)) return sorted[0]!;
  const rank = Math.ceil(n * p) - 1;
  const index = Math.min(Math.max(rank, 0), n - 1);
  return sorted[index]!;
}

/** p50/p95/p99 plus min/max over an unsorted list, or `null` when empty. */
export function distribution(values: readonly number[]): Distribution | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    min: sorted[0]!,
    max: sorted[sorted.length - 1]!,
    p50: nearestRankPercentile(sorted, 0.5)!,
    p95: nearestRankPercentile(sorted, 0.95)!,
    p99: nearestRankPercentile(sorted, 0.99)!,
  };
}

/** Requests per second for `count` requests over `elapsedMs` milliseconds. */
export function throughputRps(count: number, elapsedMs: number): number {
  if (elapsedMs <= 0 || count <= 0) return 0;
  return (count * 1000) / elapsedMs;
}

/**
 * Summarise one scenario's samples. A status is "expected" when it is in
 * `expectedStatuses`; every other status is an unexpected error. The two
 * populations are reported separately and never merged.
 */
export function summarize(
  samples: readonly Sample[],
  expectedStatuses: readonly number[],
  elapsedMs: number
): SampleSummary {
  const expected = new Set(expectedStatuses);
  const statusCounts: Record<number, number> = {};
  let expectedCount = 0;
  let errorCount = 0;
  const durations: number[] = [];
  for (const sample of samples) {
    statusCounts[sample.status] = (statusCounts[sample.status] ?? 0) + 1;
    if (expected.has(sample.status)) expectedCount += 1;
    else errorCount += 1;
    durations.push(sample.durationMs);
  }
  const count = samples.length;
  return {
    count,
    expectedCount,
    errorCount,
    unexpectedErrorRate: count === 0 ? 0 : errorCount / count,
    expectedRate: count === 0 ? 0 : expectedCount / count,
    statusCounts,
    duration: distribution(durations),
    throughputRps: throughputRps(count, elapsedMs),
  };
}

/** Current CPU (user/system ms) and memory (rss/heapUsed bytes). */
export function resourceSnapshot(): ResourceSnapshot {
  const cpu = process.cpuUsage();
  const mem = process.memoryUsage();
  return {
    cpuUserMs: cpu.user / 1000,
    cpuSystemMs: cpu.system / 1000,
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
  };
}

/** `end - start` for each field (CPU and memory consumed over the window). */
export function resourceDelta(
  start: ResourceSnapshot,
  end: ResourceSnapshot
): ResourceSnapshot {
  return {
    cpuUserMs: end.cpuUserMs - start.cpuUserMs,
    cpuSystemMs: end.cpuSystemMs - start.cpuSystemMs,
    rssBytes: end.rssBytes - start.rssBytes,
    heapUsedBytes: end.heapUsedBytes - start.heapUsedBytes,
  };
}
