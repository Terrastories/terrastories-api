/**
 * Offline load/capacity runner for the Node+SQLite (Hono) profile (#144).
 *
 *   npm run perf:load:sqlite                 # report only, never fails CI
 *   npm run perf:load:sqlite -- --enforce    # exit non-zero on a breach
 *   npm run perf:load:sqlite -- --iterations 200 --concurrency 8 --warmup 20
 *
 * Runs entirely in-process against an in-memory SQLite Hono app (no network,
 * no staging): a warm-up pass, then each versioned scenario with C parallel
 * loops. Writes a JSON report (scenarioVersion, profile, git SHA,
 * `transport: 'in-process'`, per-scenario percentiles/throughput/error rate,
 * CPU/memory) to stdout. Exits non-zero ONLY when `--enforce` is passed AND a
 * threshold breaks; thresholds are not enforced in CI yet.
 */
import { execSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createSqliteAppHarness } from './lib/sqlite-app.js';
import {
  resourceDelta,
  resourceSnapshot,
  summarize,
  type ResourceSnapshot,
  type Sample,
  type SampleSummary,
} from './lib/stats.js';
import {
  SCENARIO_VERSION,
  scenarios,
  type HarnessContext,
  type Scenario,
} from './scenarios/v1.js';
import {
  listBreaches,
  type Breach,
  type ScenarioResult,
} from './thresholds.js';

export interface LoadOptions {
  profile?: string;
  iterations?: number;
  concurrency?: number;
  warmup?: number;
  enforce?: boolean;
}

export interface ScenarioSummary extends SampleSummary {
  name: string;
  thresholdKey: string;
  method: string;
  path: string;
  concurrency: number;
}

export interface LoadReport {
  scenarioVersion: string;
  profile: string;
  gitSha: string;
  transport: 'in-process';
  timestamp: string;
  iterations: number;
  concurrency: number;
  warmup: number;
  scenarios: ScenarioSummary[];
  resources: { cpu: ResourceSnapshot; memory: ResourceSnapshot };
  breaches: Breach[];
}

function gitSha(): string {
  try {
    return execSync('git rev-parse HEAD', {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    return 'unknown';
  }
}

/** Run one scenario's `total` requests across `concurrency` parallel loops. */
async function runScenario(
  ctx: HarnessContext,
  scenario: Scenario,
  total: number,
  concurrency: number
): Promise<{ summary: SampleSummary; concurrency: number }> {
  const samples: Sample[] = [];
  let next = 0;
  const started = performance.now();
  const worker = async () => {
    for (;;) {
      const iteration = next++;
      if (iteration >= total) return;
      const request = scenario.buildRequest(ctx, iteration);
      const requestStarted = performance.now();
      const response = await ctx.request(request.path, {
        method: request.method,
        headers: request.headers,
        body: request.body,
      });
      const durationMs = performance.now() - requestStarted;
      // Drain the body so keep-alive and timing reflect a full round-trip.
      await response.arrayBuffer();
      samples.push({ status: response.status, durationMs });
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedMs = performance.now() - started;
  return {
    summary: summarize(samples, scenario.expectedStatuses, elapsedMs),
    concurrency,
  };
}

/** Execute the full warm-up + measured load and return the JSON report. */
export async function runLoad(options: LoadOptions = {}): Promise<LoadReport> {
  const iterations = Math.max(1, Math.floor(options.iterations ?? 50));
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 4));
  const warmup = Math.max(0, Math.floor(options.warmup ?? 10));
  const profile = options.profile ?? 'node-sqlite';

  const harness = await createSqliteAppHarness();
  const ctx: HarnessContext = {
    request: async (path, init) =>
      harness.app.request(`http://test${path}`, init),
    sessionCookie: `ts_session=${harness.token}`,
    loginEmail: harness.user.email ?? 'bench@example.test',
    derivedKey: harness.derivedKey,
  };

  try {
    // Warm-up: not measured, just primes the JIT, the pool and SQLite pages.
    for (const scenario of scenarios)
      for (let i = 0; i < warmup; i++) {
        const request = scenario.buildRequest(ctx, i);
        const response = await ctx.request(request.path, {
          method: request.method,
          headers: request.headers,
          body: request.body,
        });
        await response.arrayBuffer();
      }

    const cpuStart = resourceSnapshot();
    const results: ScenarioResult[] = [];
    const summaries: ScenarioSummary[] = [];
    for (const scenario of scenarios) {
      const effective = Math.min(concurrency, scenario.maxConcurrency);
      const { summary, concurrency: used } = await runScenario(
        ctx,
        scenario,
        iterations,
        effective
      );
      summaries.push({
        name: scenario.name,
        thresholdKey: scenario.thresholdKey,
        method: scenario.method,
        path: scenario.path,
        concurrency: used,
        ...summary,
      });
      results.push({
        profile,
        scenario: scenario.thresholdKey,
        p95Ms: summary.duration?.p95 ?? null,
        p99Ms: summary.duration?.p99 ?? null,
        unexpectedErrorRate: summary.unexpectedErrorRate,
      });
    }
    const cpuEnd = resourceSnapshot();

    return {
      scenarioVersion: SCENARIO_VERSION,
      profile,
      gitSha: gitSha(),
      transport: 'in-process',
      timestamp: new Date().toISOString(),
      iterations,
      concurrency,
      warmup,
      scenarios: summaries,
      resources: {
        cpu: resourceDelta(cpuStart, cpuEnd),
        memory: {
          cpuUserMs: 0,
          cpuSystemMs: 0,
          rssBytes: cpuEnd.rssBytes,
          heapUsedBytes: cpuEnd.heapUsedBytes,
        },
      },
      breaches: listBreaches(results),
    };
  } finally {
    harness.sqlite.close();
  }
}

function parseArgs(argv: readonly string[]): LoadOptions {
  const options: LoadOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case '--enforce':
        options.enforce = true;
        break;
      case '--profile':
        options.profile = value;
        i++;
        break;
      case '--iterations':
        options.iterations = Number(value);
        i++;
        break;
      case '--concurrency':
        options.concurrency = Number(value);
        i++;
        break;
      case '--warmup':
        options.warmup = Number(value);
        i++;
        break;
      default:
        break;
    }
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const report = await runLoad(options);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (options.enforce && report.breaches.length > 0) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
