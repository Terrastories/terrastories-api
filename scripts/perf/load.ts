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
import {
  createSqliteAppHarness,
  SEEDED_STORY_COUNT,
} from './lib/sqlite-app.js';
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

/**
 * The only profile this slice can actually run. The report's `profile` field
 * and the threshold lookup are BOTH bound to this constant, so a user-supplied
 * `--profile` label can never diverge from what actually executed.
 */
export const SUPPORTED_PROFILE = 'node-sqlite';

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
  /**
   * Size of the fixed seeded story dataset the `story-read` scenario measures.
   * Constant across runs and independent of `--warmup`, so `story-read`
   * percentiles are comparable across runs.
   */
  seededStories: number;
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

/** A provided CLI option is invalid if it is not a finite integer >= min. */
function isInvalidInteger(value: number | undefined, min: number): boolean {
  if (value === undefined) return false; // not provided -> default applies
  return !Number.isFinite(value) || !Number.isInteger(value) || value < min;
}

/**
 * Validate every numeric option BEFORE any fixture/app is built. A NaN, 0,
 * negative or non-integer must never reach the runner (it would create zero
 * workers/iterations and produce null percentiles + a 0% error rate that looks
 * like a pass). Throws a clear error the CLI turns into a non-zero exit.
 */
function validateOptions(options: LoadOptions): void {
  if (isInvalidInteger(options.iterations, 1))
    throw new Error(
      `invalid --iterations: expected an integer >= 1, got ${String(options.iterations)}`
    );
  if (isInvalidInteger(options.concurrency, 1))
    throw new Error(
      `invalid --concurrency: expected an integer >= 1, got ${String(options.concurrency)}`
    );
  if (isInvalidInteger(options.warmup, 0))
    throw new Error(
      `invalid --warmup: expected an integer >= 0, got ${String(options.warmup)}`
    );
  if (options.profile !== undefined && options.profile !== SUPPORTED_PROFILE)
    throw new Error(
      `unsupported --profile "${options.profile}": this slice only supports "${SUPPORTED_PROFILE}"`
    );
}

/** Execute the full warm-up + measured load and return the JSON report. */
export async function runLoad(options: LoadOptions = {}): Promise<LoadReport> {
  validateOptions(options);
  const iterations = options.iterations ?? 50;
  const concurrency = options.concurrency ?? 4;
  const warmup = options.warmup ?? 10;
  // Bound to the one profile that actually ran; never a user-supplied label.
  const profile = SUPPORTED_PROFILE;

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
    // It must NOT change the dataset the measured scenarios read: the
    // `story-write` scenario is skipped here so the seeded story set (see
    // SEEDED_STORY_COUNT) stays constant and `story-read` measures the same
    // workload for `--warmup 0` and `--warmup 10` alike.
    for (const scenario of scenarios) {
      if (scenario.name === 'story-write') continue;
      for (let i = 0; i < warmup; i++) {
        const request = scenario.buildRequest(ctx, i);
        const response = await ctx.request(request.path, {
          method: request.method,
          headers: request.headers,
          body: request.body,
        });
        await response.arrayBuffer();
      }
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

    // Defensive: a zero-iteration/zero-worker run would yield null percentiles
    // and a 0% error rate that looks like a pass. Validation above prevents it;
    // assert it here too so no such report can ever be emitted.
    for (const summary of summaries)
      if (summary.count < 1 || summary.duration === null)
        throw new Error(
          `scenario ${summary.name} produced no samples; refusing to emit a pass-like report`
        );

    return {
      scenarioVersion: SCENARIO_VERSION,
      profile,
      gitSha: gitSha(),
      transport: 'in-process',
      timestamp: new Date().toISOString(),
      iterations,
      concurrency,
      warmup,
      seededStories: SEEDED_STORY_COUNT,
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

/**
 * Parse CLI arguments, failing CLOSED on anything malformed.
 *
 * Accepted forms (both `--flag value` and `--flag=value`):
 *   --enforce            boolean flag, true
 *   --enforce=true|false boolean flag with explicit value
 *   --profile <p>        string (must be a supported profile, checked later)
 *   --iterations <n>     integer >= 1 (validated later)
 *   --concurrency <n>    integer >= 1 (validated later)
 *   --warmup <n>         integer >= 0 (validated later)
 *
 * Any UNKNOWN flag, a value-taking flag with no value, a blank/whitespace-only
 * value, or a non-boolean `--enforce=` value throws. The raw string is validated
 * for blankness BEFORE numeric coercion (`Number('') === 0`, which would
 * otherwise silently pass). A malformed argument must never silently change the
 * meaning of `--enforce` or `--profile`; the CLI turns a throw into a non-zero
 * exit that prints NOTHING to stdout.
 */
export function parseArgs(argv: readonly string[]): LoadOptions {
  const options: LoadOptions = {};
  const takeValue = (
    arg: string,
    inline: string | undefined,
    i: number
  ): { raw: string; next: number } => {
    if (inline !== undefined) return { raw: inline, next: i };
    const value = argv[i + 1];
    if (value === undefined)
      throw new Error(
        `missing value for ${arg}: expected "--${arg.slice(2)} <value>"`
      );
    return { raw: value, next: i + 1 };
  };
  const requireNonBlank = (arg: string, raw: string): string => {
    if (raw.trim() === '')
      throw new Error(`empty value for ${arg}: expected a non-blank value`);
    return raw;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    switch (name) {
      case '--enforce': {
        if (inline === undefined) {
          options.enforce = true;
        } else if (inline === 'true') {
          options.enforce = true;
        } else if (inline === 'false') {
          options.enforce = false;
        } else {
          throw new Error(
            `invalid --enforce value "${inline}": expected "true" or "false"`
          );
        }
        break;
      }
      case '--profile': {
        const { raw, next } = takeValue(arg, inline, i);
        options.profile = requireNonBlank(arg, raw);
        i = next;
        break;
      }
      case '--iterations': {
        const { raw, next } = takeValue(arg, inline, i);
        options.iterations = Number(requireNonBlank(arg, raw));
        i = next;
        break;
      }
      case '--concurrency': {
        const { raw, next } = takeValue(arg, inline, i);
        options.concurrency = Number(requireNonBlank(arg, raw));
        i = next;
        break;
      }
      case '--warmup': {
        const { raw, next } = takeValue(arg, inline, i);
        options.warmup = Number(requireNonBlank(arg, raw));
        i = next;
        break;
      }
      default:
        throw new Error(`unknown argument "${arg}"`);
    }
  }
  return options;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  // Validate before building the fixture/app so an invalid numeric option or an
  // unsupported profile exits non-zero WITHOUT running any load.
  validateOptions(options);
  const report = await runLoad(options);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (options.enforce && report.breaches.length > 0) process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
