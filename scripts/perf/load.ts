/**
 * Offline load/capacity runner for the Node profiles (#144).
 *
 *   npm run perf:load:sqlite                 # report only, never fails CI
 *   npm run perf:load:sqlite -- --enforce    # exit non-zero on a breach
 *   npm run perf:load:postgres               # needs QA_POSTGRES_URL
 *   npm run perf:load:sqlite -- --iterations 200 --concurrency 8 --warmup 20
 *
 * Runs entirely in-process (no network, no staging): a warm-up pass, then each
 * versioned scenario with C parallel loops. `--backend sqlite` (the default)
 * uses an in-memory SQLite app; `--backend postgres` (`npm run
 * perf:load:postgres`) builds the same app on a throwaway PostgreSQL database
 * created from QA_POSTGRES_URL and dropped afterwards (see `lib/pg-app.ts`).
 * Both emit the SAME JSON report shape (scenarioVersion, profile, git SHA,
 * `transport: 'in-process'`, per-scenario percentiles/throughput/error rate,
 * CPU/memory) to stdout. A failed cleanup is listed under `cleanupFailures` and
 * exits non-zero. Otherwise exits non-zero ONLY when `--enforce` is passed AND a
 * threshold breaks; thresholds are not enforced in CI yet. `PERF_PLACES` sizes
 * the dataset the search, spatial and list scenarios read (default 200; 12000
 * for the large-dataset run).
 */
import { execSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import {
  createSqliteAppHarness,
  type SqliteAppHarness,
} from './lib/sqlite-app.js';
import {
  assertPerfDatabaseName,
  createPostgresAppHarness,
  type PostgresAppHarness,
} from './lib/pg-app.js';
import { resolveDatasetPlaces, SEEDED_STORY_COUNT } from './lib/dataset.js';
import {
  createScenarioApp,
  seedDataset,
  type ScenarioApp,
} from './lib/scenario-app.js';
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
  listAdvisories,
  listBreaches,
  THRESHOLDS,
  type Breach,
  type ScenarioResult,
  type ThresholdRow,
} from './thresholds.js';

/**
 * The backend actually executed. The report's `profile` field and the
 * threshold lookup are BOTH derived from it, so a user-supplied `--profile`
 * label can never diverge from what ran.
 */
export type Backend = 'sqlite' | 'postgres';

export const BACKENDS: readonly Backend[] = ['sqlite', 'postgres'];

/** The report profile a backend maps to (thresholds are keyed by profile). */
export function profileForBackend(
  backend: Backend
): 'node-sqlite' | 'node-postgresql' {
  return backend === 'postgres' ? 'node-postgresql' : 'node-sqlite';
}

export interface LoadOptions {
  backend?: Backend;
  profile?: string;
  iterations?: number;
  concurrency?: number;
  warmup?: number;
  /** Explicit throwaway PostgreSQL database name (postgres backend only). */
  databaseName?: string;
  enforce?: boolean;
  /** Places in the dataset community; defaults to `PERF_PLACES` or 200. */
  places?: number;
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
  /** No tracked file was modified; scripts/release/evidence.ts requires it. */
  treeClean: boolean;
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
  /**
   * Number of `story-write` requests issued during the (unmeasured) warm-up
   * phase. `0` when `--warmup 0`. A non-zero value proves the write route was
   * exercised before the measured phase, so the first measured `story-write`
   * request never pays cold-start cost.
   */
  warmupWrites: number;
  /**
   * Ids of the stories the FIRST measured `story-read` request returned, in the
   * order the route returned them. Warm-up writes are removed before the
   * measured phase (see `runLoad`), so this is exactly the seeded dataset and
   * is identical for every `--warmup` value.
   */
  measuredStoryIds: number[];
  scenarios: ScenarioSummary[];
  resources: { cpu: ResourceSnapshot; memory: ResourceSnapshot };
  breaches: Breach[];
  /** Exceeded report-only bounds; never affects the exit status. */
  advisories: Breach[];
  /** What could not be cleaned up; the CLI exits non-zero when non-empty. */
  cleanupFailures: string[];
  /** Size of the dataset community the S21 scenarios read, and seeding time. */
  dataset: { places: number; stories: number; seedMs: number };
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

function treeClean(): boolean {
  try {
    return (
      execSync('git status --porcelain --untracked-files=no', {
        stdio: ['ignore', 'pipe', 'ignore'],
      }).toString() === ''
    );
  } catch {
    return false;
  }
}

/**
 * Pull the ordered story ids out of a `GET /v2/stories` response body
 * (`{ data: { stories: [{ id, ... }] }, meta }`). Returns `[]` for any shape
 * that does not match, so a capture never throws inside the measured loop.
 */
function extractStoryIds(body: unknown): number[] {
  const stories = (body as { data?: { stories?: unknown } } | undefined)?.data
    ?.stories;
  if (!Array.isArray(stories)) return [];
  return stories
    .map((story) => (story as { id?: unknown } | undefined)?.id)
    .filter((id): id is number => typeof id === 'number');
}

/**
 * With `PERF_ANNOUNCE_MEASURED=1`, the first measured request writes this line
 * to stderr, so a caller can tell setup and warm-up are over.
 */
export const MEASURED_MARKER = 'perf-load: measured request started';

/** Run one scenario's `total` requests across `concurrency` parallel loops. */
async function runScenario(
  ctx: HarnessContext,
  scenario: Scenario,
  total: number,
  concurrency: number,
  onFirstResponse?: (body: unknown) => void,
  onStart?: () => void,
  cleanup?: (body: string) => Promise<void>
): Promise<{ summary: SampleSummary; concurrency: number }> {
  const samples: Sample[] = [];
  const created: string[] = [];
  let next = 0;
  let captured = false;
  const started = performance.now();
  const worker = async () => {
    for (;;) {
      const iteration = next++;
      if (iteration >= total) return;
      const request = scenario.buildRequest(ctx, iteration);
      const requestStarted = performance.now();
      const pending = ctx.request(request.path, {
        method: request.method,
        headers: request.headers,
        body: request.body,
      });
      onStart?.();
      const response = await pending;
      const durationMs = performance.now() - requestStarted;
      // Drain the body so keep-alive and timing reflect a full round-trip.
      const buffer = await response.arrayBuffer();
      // Capture the first measured response body for observability (all
      // `story-read` responses are identical, so any first sample is the set).
      if (onFirstResponse && !captured) {
        captured = true;
        try {
          onFirstResponse(JSON.parse(new TextDecoder().decode(buffer)));
        } catch {
          // A non-JSON body just means nothing to capture; never fail the run.
        }
      }
      samples.push({ status: response.status, durationMs });
      if (
        scenario.cleanup &&
        scenario.expectedStatuses.includes(response.status)
      )
        created.push(new TextDecoder().decode(buffer));
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedMs = performance.now() - started;
  for (const body of created) await cleanup?.(body);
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
 * Validate every option BEFORE any fixture/app is built. A NaN, 0, negative or
 * non-integer must never reach the runner (it would create zero
 * workers/iterations and produce null percentiles + a 0% error rate that looks
 * like a pass), an unknown backend must never silently fall back to SQLite,
 * and a `--profile` must name the profile of the backend that will run.
 * Throws a clear error the CLI turns into a non-zero exit.
 */
function validateOptions(options: LoadOptions): void {
  resolveDatasetPlaces(options.places);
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
  if (options.backend !== undefined && !BACKENDS.includes(options.backend))
    throw new Error(
      `invalid --backend "${String(options.backend)}": expected "sqlite" or "postgres"`
    );
  if (options.databaseName !== undefined) {
    assertPerfDatabaseName(options.databaseName);
    if ((options.backend ?? 'sqlite') !== 'postgres')
      throw new Error(
        `--pg-database-name requires --backend postgres (got "${options.backend ?? 'sqlite'}")`
      );
  }
  const profile = profileForBackend(options.backend ?? 'sqlite');
  if (options.profile !== undefined && options.profile !== profile)
    throw new Error(
      `unsupported --profile "${options.profile}" for --backend "${options.backend ?? 'sqlite'}": expected "${profile}"`
    );
}

/** What `--enforce` must say when nothing can fail for the chosen backend. */
export function enforceWarning(
  backend: Backend,
  rows: readonly ThresholdRow[] = THRESHOLDS
): string | undefined {
  const profile = profileForBackend(backend);
  if (rows.some((row) => row.enforced && row.profile === profile))
    return undefined;
  return `perf-load: WARNING: --enforce has no effect: no threshold row is enforced for profile "${profile}", so this run cannot fail on a breach`;
}

/** Execute the full warm-up + measured load and return the JSON report. */
export async function runLoad(options: LoadOptions = {}): Promise<LoadReport> {
  validateOptions(options);
  const iterations = options.iterations ?? 50;
  const concurrency = options.concurrency ?? 4;
  const warmup = options.warmup ?? 10;
  const backend = options.backend ?? 'sqlite';
  // Bound to the backend that actually ran; never a user-supplied label.
  const profile = profileForBackend(backend);

  const places = resolveDatasetPlaces(options.places);

  let harness: SqliteAppHarness | PostgresAppHarness | undefined;
  // The promise, not the app: a signal can arrive while it is still being built.
  let pendingApp: Promise<ScenarioApp> | undefined;
  // Requests still running; the media directory is removed only after them.
  const inflight = new Set<Promise<unknown>>();
  const cleanupFailures: string[] = [];
  const cleanupFailed = (what: string, error: unknown): void => {
    const reason = error instanceof Error ? error.message : String(error);
    cleanupFailures.push(`${what}: ${reason}`);
    process.stderr.write(`perf-load: cleanup failed, ${what}: ${reason}\n`);
  };
  let cleanupPromise: Promise<void> | undefined;
  // Run the harness cleanup at most once, whether the finally below or a
  // signal handler gets there first (the PostgreSQL close drops its
  // throwaway `perf_load_*` database; a second close must be a no-op). It never
  // rejects: a failed cleanup is reported on stderr, so it can neither replace
  // the load's own error nor discard a completed report.
  const closeHarness = (): Promise<void> => {
    if (!harness) return Promise.resolve();
    cleanupPromise ??= (async () => {
      let app: ScenarioApp | undefined;
      try {
        // A creation failure surfaces on the main path, and removes its own
        // directory.
        app = await pendingApp?.catch(() => undefined);
        // Bounded, so a stuck request cannot hold up the database drop.
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled(inflight),
          new Promise((resolve) => {
            timer = setTimeout(resolve, 5_000);
          }),
        ]);
        clearTimeout(timer);
        await app?.close();
      } catch (error) {
        cleanupFailed(
          `media directory "${app?.storageRoot}" may be left behind`,
          error
        );
      }
      try {
        await harness!.close();
      } catch (error) {
        const database =
          'databaseName' in harness!
            ? `PostgreSQL database "${harness.databaseName}"`
            : 'the in-memory SQLite database';
        cleanupFailed(`${database} may be left behind`, error);
      }
    })();
    return cleanupPromise;
  };
  // Interrupt handling: a Ctrl-C/SIGTERM must not leave a PostgreSQL
  // `perf_load_*` database behind (the default signal exit skips the
  // finally cleanup entirely). The first signal records the conventional
  // exit status (130 for SIGINT, 143 for SIGTERM), runs the same cleanup,
  // then exits with that status; later signals are ignored so cleanup
  // still runs exactly once. Registered BEFORE the harness is built: a
  // signal during PostgreSQL setup (the database exists but the harness
  // has not returned yet) is recorded and honoured as soon as creation
  // finishes, and the creation failure path already drops the database.
  let interruptExitCode: number | undefined;
  const onSignal = (exitCode: number): void => {
    if (interruptExitCode !== undefined) return;
    interruptExitCode = exitCode;
    if (!harness) return; // honoured right after creation, below
    void closeHarness().then(() => process.exit(exitCode));
  };
  const onSigint = (): void => onSignal(130);
  const onSigterm = (): void => onSignal(143);
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    harness =
      backend === 'postgres'
        ? await createPostgresAppHarness(undefined, options.databaseName)
        : await createSqliteAppHarness();
    if (interruptExitCode !== undefined) {
      await closeHarness();
      process.exit(interruptExitCode);
    }
    const seedStarted = performance.now();
    const dataset = await seedDataset(
      backend,
      harness.db,
      harness.repository,
      places
    );
    const seedMs = Math.round(performance.now() - seedStarted);
    // No await between this check and the assignment, so cleanup either sees
    // the pending app or it is never created.
    if (interruptExitCode !== undefined) throw new Error('load interrupted');
    pendingApp = createScenarioApp(harness.repository, harness.serverSecret);
    const scenarioApp = await pendingApp;
    const ctx: HarnessContext = {
      // Once interrupted, no new requests are issued: the load loops stop
      // at their next iteration instead of spinning on queries the closing
      // pool rejects instantly (a pure-microtask spin that would starve
      // timers and stall the drain in `closeHarness`). The throw lands in
      // the catch below, which exits with the interrupted status.
      request: async (path, init) => {
        if (interruptExitCode !== undefined)
          throw new Error('load interrupted');
        const pending = Promise.resolve(
          scenarioApp.app.request(`http://test${path}`, init)
        );
        inflight.add(pending);
        try {
          return await pending;
        } finally {
          inflight.delete(pending);
        }
      },
      sessionCookie: `ts_session=${harness!.token}`,
      loginEmail: harness!.user.email ?? 'bench@example.test',
      derivedKey: harness!.derivedKey,
      datasetCookie: `ts_session=${dataset.token}`,
      datasetPlaces: dataset.places,
    };
    // A failed per-request cleanup is recorded, not thrown: it must not discard
    // the measurements. The temporary media directory is removed at the end.
    const cleanupRequest = async (
      scenario: Scenario,
      body: string
    ): Promise<void> => {
      try {
        await scenario.cleanup!(ctx, JSON.parse(body));
      } catch (error) {
        if (interruptExitCode !== undefined) throw error;
        cleanupFailed(`${scenario.name} left something behind`, error);
      }
    };
    // Warm-up: not measured, just primes the JIT, the pool and the database
    // pages. It DOES exercise the `story-write` route (so the first measured
    // write is not paying cold-start cost), but the stories it creates are
    // removed again before the measured phase (see below). That keeps the
    // dataset the measured `story-read` sees EXACTLY the seeded set
    // (SEEDED_STORY_COUNT) for every `--warmup` value, so read percentiles stay
    // comparable.
    const seededIds = await harness.seededStoryIds();
    let warmupWrites = 0;
    for (const scenario of scenarios) {
      for (let i = 0; i < warmup; i++) {
        const request = scenario.buildRequest(ctx, i);
        const response = await ctx.request(request.path, {
          method: request.method,
          headers: request.headers,
          body: request.body,
        });
        const buffer = await response.arrayBuffer();
        if (
          scenario.cleanup &&
          scenario.expectedStatuses.includes(response.status)
        )
          await cleanupRequest(scenario, new TextDecoder().decode(buffer));
        if (scenario.name === 'story-write') warmupWrites += 1;
      }
    }
    // Approach (c): drop every story the warm-up created so the measured read
    // set is exactly the seeded dataset again. `seededIds` is non-empty (the
    // harness always seeds SEEDED_STORY_COUNT stories), so the cleanup is safe.
    if (warmupWrites > 0 && seededIds.length > 0)
      await harness.removeStoriesExcept(seededIds);

    let announced = process.env.PERF_ANNOUNCE_MEASURED !== '1';
    const announceMeasured = (): void => {
      if (announced) return;
      announced = true;
      process.stderr.write(`${MEASURED_MARKER}\n`);
    };

    const cpuStart = resourceSnapshot();
    const results: ScenarioResult[] = [];
    const summaries: ScenarioSummary[] = [];
    let measuredStoryIds: number[] = [];
    for (const scenario of scenarios) {
      const effective = Math.min(concurrency, scenario.maxConcurrency);
      const { summary, concurrency: used } = await runScenario(
        ctx,
        scenario,
        iterations,
        effective,
        scenario.name === 'story-read'
          ? (body) => {
              measuredStoryIds = extractStoryIds(body);
            }
          : undefined,
        announceMeasured,
        (body) => cleanupRequest(scenario, body)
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
        name: scenario.name,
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

    // The same array the final cleanup appends to, in `finally` below.
    return {
      cleanupFailures,
      scenarioVersion: SCENARIO_VERSION,
      profile,
      gitSha: gitSha(),
      treeClean: treeClean(),
      transport: 'in-process',
      timestamp: new Date().toISOString(),
      iterations,
      concurrency,
      warmup,
      seededStories: SEEDED_STORY_COUNT,
      warmupWrites,
      measuredStoryIds,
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
      advisories: listAdvisories(results),
      dataset: { places: dataset.places, stories: dataset.stories, seedMs },
    };
  } catch (error) {
    // Interrupted while the harness was still being built (or a request
    // failed because the signal handler closed it): cleanup has run (or,
    // for a failed PostgreSQL creation, the harness itself dropped the
    // database), so exit with the interrupted status instead of letting
    // the database leak or a misleading report/error surface.
    if (interruptExitCode !== undefined) {
      await closeHarness();
      process.exit(interruptExitCode);
    }
    throw error;
  } finally {
    // The handlers stay until cleanup is done: a signal during the database
    // drop must not kill the process halfway through it.
    await closeHarness();
    process.removeListener('SIGINT', onSigint);
    process.removeListener('SIGTERM', onSigterm);
  }
}

/**
 * Parse CLI arguments, failing CLOSED on anything malformed.
 *
 * Accepted forms (both `--flag value` and `--flag=value`):
 *   --enforce            boolean flag, true
 *   --enforce=true|false boolean flag with explicit value
 *   --backend <b>        "sqlite" (default) or "postgres"
 *   --profile <p>        string (must match the selected backend, checked later)
 *   --iterations <n>     integer >= 1 (validated later)
 *   --concurrency <n>    integer >= 1 (validated later)
 *   --warmup <n>         integer >= 0 (validated later)
 *   --pg-database-name <name>  perf_load_* identifier (postgres backend only;
 *                             surrounding whitespace is ignored, as it is for
 *                             PERF_PG_DATABASE_NAME)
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
      case '--backend': {
        const { raw, next } = takeValue(arg, inline, i);
        const value = requireNonBlank(arg, raw);
        if (value !== 'sqlite' && value !== 'postgres')
          throw new Error(
            `invalid --backend "${value}": expected "sqlite" or "postgres"`
          );
        options.backend = value;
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
      case '--pg-database-name': {
        const { raw, next } = takeValue(arg, inline, i);
        options.databaseName = requireNonBlank(arg, raw).trim();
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
  if (options.enforce) {
    const warning = enforceWarning(options.backend ?? 'sqlite');
    if (warning) process.stderr.write(`${warning}\n`);
  }
  const report = await runLoad(options);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (
    report.cleanupFailures.length > 0 ||
    (options.enforce && report.breaches.length > 0)
  )
    process.exitCode = 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
