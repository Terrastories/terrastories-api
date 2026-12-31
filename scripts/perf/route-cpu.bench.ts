/**
 * Micro-benchmark for #295 (Workers Free 10 ms CPU budget). Not run in CI
 * (tests/scripts/perf/route-cpu-bench.test.ts runs a few iterations only).
 *
 *   npx tsx scripts/perf/route-cpu.bench.ts            # BENCH_ITER=<n> to change
 *
 * Per request or call, on an in-memory SQLite database with an in-memory
 * storage adapter:
 *  - CPU time per operation (process.cpuUsage, user + system), taken while the
 *    V8 profiler samples, so its own cost is in the number;
 *  - CPU time of the first call of each route, in the order of the report and
 *    without the profiler. It is not fully cold: the setup already ran the
 *    migrations, the inserts and createSession. Warm calls run with the
 *    profiler on, so the two columns are not directly comparable;
 *  - SQL statements per request that the repositories prepare. The BEGIN and
 *    COMMIT of better-sqlite3 are not counted, and on Workers several can go
 *    as one D1 batch, so this is not a count of D1 round trips;
 *  - where one V8 CPU profile spends its time, by package and by function, as
 *    an own share (samples whose innermost frame is in that package) and an
 *    inclusive share, "with its synchronous callees". Work after an `await`
 *    can lose its caller, so that one is a lower bound. The shares are of non-idle
 *    samples of the main thread: "(idle)" and "(program)" are left out. The
 *    CPU time is of all threads (crypto.subtle works on another one), so a
 *    share times the CPU time is not the cost of a package.
 *
 * A LOCAL BENCHMARK IS NOT WORKERS CPU TIME. Node's V8 shares the engine
 * family with workerd, so the ranking of JavaScript cost centres is
 * informative; the absolute numbers are not (they also depend on the machine
 * and its load: compare runs on the same machine, never across machines).
 * Not represented here: isolate startup, the D1 client's serialisation and
 * round trips, the `db.batch` branches that repositories take on D1 only, R2
 * bindings, the native stream tee and FixedLengthStream of the Workers upload
 * path (this bench runs the Node pass-through) and the console write of a log
 * line. The numbers do include Node's own `Request` and `Headers`, not
 * the ones of workerd: the first workload measures building one small
 * POST request with JSON.stringify. "(native)" is all code without
 * JavaScript source: SQLite on the database routes, and also JSON and crypto.
 * SQLite is inside the inclusive share of drizzle-orm, which calls it, and on
 * D1 it is not Worker CPU: D1 runs it elsewhere, so the Worker only serialises
 * the query and waits for the answer. The own share of drizzle-orm is all of
 * its code, not only the building of queries. Shares are omitted when the
 * profiler clock and performance.now() cannot be aligned within a few ms.
 */
import { Session } from 'node:inspector';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import type { FoundationStorage } from '../../src/services/hono-foundation.service.js';
import { tokenDigest } from '../../src/services/hono-foundation.service.js';
import { createJsonLogger } from '../../src/shared/observability/log.js';
import { communitiesSqlite } from '../../src/db/schema/communities.js';
import { usersSqlite } from '../../src/db/schema/users.js';
import { sessionLifetime } from '../../src/shared/session-policy.js';
import { crc32Update } from '../../src/shared/utils/deterministic-zip.js';
import { StreamingSha256 } from '../../src/shared/utils/sha256-stream.js';
import { deriveDescriptionForWrite } from '../../src/shared/utils/derived-columns.js';
import { validateMediaHeaderBytes } from '../../src/shared/schemas/media-v2.js';
import { CreateStoryRequestSchema } from '../../src/shared/schemas/story-writes.js';
import { validateDescriptionForWrite } from '../../src/shared/utils/safe-description.js';
import {
  argon2Seed,
  makeDerivedKey,
} from '../../tests/hono/auth-test-utils.js';

export interface CpuBucket {
  /** Package name (`node_modules/<name>`) or repository-relative file. */
  where: string;
  fn: string;
  /** Share of the workload's non-idle samples whose top frame this is. */
  self: number;
}

/** A package or source file, by its own samples and by its whole subtree. */
export interface CpuPackage {
  where: string;
  /** Share of non-idle samples whose innermost frame is in this package. */
  own: number;
  /** Share of non-idle samples with any frame in it: its synchronous callees. */
  total: number;
}

export interface CpuSample {
  label: string;
  ops: number;
  /** CPU microseconds per operation. */
  cpuUsPerOp: number;
  /**
   * CPU microseconds of the first call in the process, without the profiler.
   * Not fully cold: the setup already ran the migrations, the inserts and
   * createSession. `undefined` for primitives.
   */
  firstCallUs?: number;
  /** SQL statements one request prepared; `undefined` for primitives. */
  statements?: number;
  /** Top functions by self time. */
  buckets: CpuBucket[];
  /**
   * Own and inclusive share per package or source file, largest own first.
   * Empty, as `buckets`, when the clocks are not aligned well enough for the
   * length of this workload.
   */
  packages: CpuPackage[];
}

export interface RouteCpuBenchOptions {
  /** Measured iterations per workload (default 500). */
  iterations?: number;
  /** CPU-profile sampling interval in microseconds (default 100). */
  sampleIntervalUs?: number;
  /** Buckets reported per workload (default 8). */
  top?: number;
}

interface Workload {
  label: string;
  iterations: number;
  /** Measure the first call and warm up like a request; off for primitives. */
  request?: boolean;
  work: () => Promise<unknown> | unknown;
}

export interface ProfileNode {
  id: number;
  callFrame: { functionName: string; url: string };
  children?: number[];
}

/** The parts of a V8 CPU profile this report reads. */
export interface CpuProfile {
  nodes: ProfileNode[];
  samples: number[];
  timeDeltas: number[];
  startTime: number;
  endTime: number;
}

/** A measured window on the profiler's clock, in microseconds. */
export interface ProfileWindow {
  from: number;
  to: number;
}

export interface WindowAttribution {
  /** Non-idle samples in the window: the denominator of the shares. */
  hits: number;
  buckets: CpuBucket[];
  packages: CpuPackage[];
}

/** How well the profiler's clock and performance.now() agree. */
export interface ClockAlignment {
  /** The most the offset between the two clocks can be wrong, in us. */
  slopUs: number;
  /** False when that is too much: the shares are then not reported. */
  ok: boolean;
}

/** Maximum accepted uncertainty of the clock offset, in microseconds. */
export const ALIGNMENT_TOLERANCE_US = 5_000;

const CWD = process.cwd();

export function whereOf(url: string, cwd = CWD): string {
  if (!url) return '(native)';
  const marker = url.lastIndexOf('node_modules/');
  if (marker !== -1) {
    const rest = url.slice(marker + 'node_modules/'.length).split('/');
    const name = rest[0]!.startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
    return name!;
  }
  if (url.startsWith('node:')) return 'node built-in';
  const onDisk = url.replace(/^file:\/\//, '').replace(/^\/([A-Za-z]:)/, '$1');
  return onDisk.startsWith(`${cwd}/`) ? onDisk.slice(cwd.length + 1) : url;
}

/** V8 writes garbage collection without a url, like native code. */
const whereOfFrame = (
  frame: { functionName: string; url: string },
  cwd: string
) =>
  frame.functionName === '(garbage collector)'
    ? frame.functionName
    : whereOf(frame.url, cwd);

const cpuUs = (start: NodeJS.CpuUsage) => {
  const usage = process.cpuUsage(start);
  return usage.user + usage.system;
};

/**
 * Keeps the thread busy for a known time, so that its samples can be found in
 * the profile by the name of this function.
 */
export function clockMarker(durationMs: number): { from: number; to: number } {
  const from = performance.now();
  let to = from;
  let value = 0;
  while (to - from < durationMs) {
    for (let i = 0; i < 2_000; i += 1) value = (value * 31 + i) | 0;
    to = performance.now();
  }
  // Always true: it only keeps the loop above from being optimized away.
  return value === (value | 0) ? { from, to } : { from: 0, to: 0 };
}

/**
 * Map performance.now() windows onto the profiler's clock, with the samples of
 * `clockMarker`. All of them were taken between its start and its end, so the
 * first one bounds the offset from above and the last one from below. The
 * offset is the middle of that range and `slopUs` is its width: the most the
 * offset can be wrong. V8 stamps a sample with a small error, so the bounds
 * can also cross by a little; `slopUs` is then by how much. When it is above
 * the tolerance, or when the marker has no sample, the windows are dropped, so
 * no share is reported.
 */
export function alignWindows(
  windows: Array<{ from: number; to: number }>,
  profile: CpuProfile,
  marker: { from: number; to: number },
  toleranceUs = ALIGNMENT_TOLERANCE_US
): { windows: ProfileWindow[]; alignment: ClockAlignment } {
  const inMarker = new Set<number>();
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const open = profile.nodes
    .filter((node) => node.callFrame.functionName === clockMarker.name)
    .map((node) => node.id);
  for (let id = open.pop(); id !== undefined; id = open.pop()) {
    inMarker.add(id);
    open.push(...(byId.get(id)?.children ?? []));
  }
  let first = Number.NaN;
  let last = Number.NaN;
  let clock = profile.startTime;
  for (const [i, id] of profile.samples.entries()) {
    clock += profile.timeDeltas[i] ?? 0;
    if (!inMarker.has(id)) continue;
    if (Number.isNaN(first)) first = clock;
    last = clock;
  }
  const low = last - marker.to * 1000;
  const high = first - marker.from * 1000;
  // Without a sample, all of the marker's time is uncertain.
  const slopUs = Number.isNaN(first)
    ? (marker.to - marker.from) * 1000
    : Math.abs(high - low);
  const alignment = { slopUs, ok: slopUs <= toleranceUs };
  const offset = (low + high) / 2;
  return {
    windows: alignment.ok
      ? windows.map((window) => ({
          from: window.from * 1000 + offset,
          to: window.to * 1000 + offset,
        }))
      : [],
    alignment,
  };
}

/**
 * Attribute the samples of one CPU profile to measured windows. "(idle)" and
 * "(program)" samples are left out entirely, so the shares are of non-idle
 * samples. A sample belongs to a window when it falls inside it, edges
 * included. Own share counts the innermost frame; inclusive share counts a
 * package once per sample, however many frames of it are on the stack.
 */
export function attributeSamples(
  profile: CpuProfile,
  windows: ProfileWindow[],
  options: { top: number; cwd?: string }
): WindowAttribution[] {
  const cwd = options.cwd ?? CWD;
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const parents = new Map<number, number>();
  for (const node of profile.nodes)
    for (const child of node.children ?? []) parents.set(child, node.id);
  const self = windows.map(() => new Map<string, CpuBucket>());
  const own = windows.map(() => new Map<string, number>());
  const total = windows.map(() => new Map<string, number>());
  const hits = windows.map(() => 0);
  let clock = profile.startTime;
  for (let i = 0; i < profile.samples.length; i += 1) {
    clock += profile.timeDeltas[i] ?? 0;
    const index = windows.findIndex(
      (window) => clock >= window.from && clock <= window.to
    );
    if (index === -1) continue;
    const top = byId.get(profile.samples[i]!);
    if (!top) continue;
    const { functionName } = top.callFrame;
    // Waiting, or time that V8 cannot attribute to a function.
    if (functionName === '(idle)' || functionName === '(program)') continue;
    const where = whereOfFrame(top.callFrame, cwd);
    hits[index] += 1;
    own[index]!.set(where, (own[index]!.get(where) ?? 0) + 1);
    const key = `${where}\u0000${functionName || '(anonymous)'}`;
    const bucket = self[index]!.get(key);
    if (bucket) bucket.self += 1;
    else
      self[index]!.set(key, {
        where,
        fn: functionName || '(anonymous)',
        self: 1,
      });
    const seen = new Set<string>();
    for (
      let current: number | undefined = profile.samples[i], depth = 0;
      current !== undefined && depth < 512;
      current = parents.get(current), depth += 1
    ) {
      const frame = byId.get(current)!.callFrame;
      const name = whereOfFrame(frame, cwd);
      // V8 puts every sample under a synthetic root, which is no package.
      if (frame.functionName !== '(root)' && !seen.has(name)) {
        seen.add(name);
        total[index]!.set(name, (total[index]!.get(name) ?? 0) + 1);
      }
    }
  }
  return windows.map((_, index) => {
    const denominator = Math.max(1, hits[index]!);
    return {
      hits: hits[index]!,
      buckets: [...self[index]!.values()]
        .map((bucket) => ({ ...bucket, self: bucket.self / denominator }))
        .sort((a, b) => b.self - a.self)
        .slice(0, options.top),
      packages: [...total[index]!.keys()]
        .map((name) => ({
          where: name,
          own: (own[index]!.get(name) ?? 0) / denominator,
          total: total[index]!.get(name)! / denominator,
        }))
        .sort((a, b) => b.own - a.own || b.total - a.total),
    };
  });
}

/**
 * First calls, then steady state, then one CPU profile for everything.
 * Starting the profiler deoptimizes the isolate, so it is started after the
 * first calls and every workload is warmed up again inside its own window.
 */
export async function profileWorkloads(
  workloads: Workload[],
  options: { sampleIntervalUs: number; top: number },
  /** Runs once the first calls are measured and before anything is warm. */
  afterFirstCalls: () => Promise<void> = async () => {}
): Promise<{ samples: CpuSample[]; alignment: ClockAlignment }> {
  const samples: CpuSample[] = workloads.map((workload) => ({
    label: workload.label,
    ops: workload.iterations,
    cpuUsPerOp: 0,
    ...(workload.request ? { firstCallUs: 0 } : {}),
    buckets: [],
    packages: [],
  }));

  // First call of every request path, without the profiler. The setup has
  // already run, so this is not fully cold; warm calls run with it on.
  for (const [index, workload] of workloads.entries()) {
    if (!workload.request) continue;
    const before = process.cpuUsage();
    await workload.work();
    samples[index]!.firstCallUs = cpuUs(before);
  }
  await afterFirstCalls();

  const session = new Session();
  session.connect();
  const post = (method: string, params?: object) =>
    new Promise<Record<string, unknown>>((resolve, reject) =>
      session.post(method, params, (error, result) =>
        error ? reject(error) : resolve(result as Record<string, unknown>)
      )
    );
  const idle = () => new Promise((resolve) => setTimeout(resolve, 25));
  await post('Profiler.enable');
  await post('Profiler.setSamplingInterval', {
    interval: options.sampleIntervalUs,
  });
  await post('Profiler.start');
  const marker = clockMarker(50);
  const windows: Array<{ from: number; to: number }> = [];
  let alignment: ClockAlignment = { slopUs: 0, ok: false };
  try {
    for (const [index, workload] of workloads.entries()) {
      for (let i = 0; i < Math.min(workload.iterations, 300); i += 1)
        await workload.work();
      await idle();
      const before = process.cpuUsage();
      const started = performance.now();
      for (let i = 0; i < workload.iterations; i += 1) await workload.work();
      const ended = performance.now();
      samples[index]!.cpuUsPerOp = cpuUs(before) / workload.iterations;
      windows.push({ from: started, to: ended });
      await idle();
    }
  } finally {
    const { profile } = (await post('Profiler.stop')) as {
      profile: CpuProfile;
    };
    session.disconnect();
    const aligned = alignWindows(windows, profile, marker);
    alignment = aligned.alignment;
    // Fewer windows than samples means that a workload threw: keep its error.
    if (alignment.ok) {
      const attributed = attributeSamples(profile, aligned.windows, {
        top: options.top,
      });
      for (const [index, sample] of samples
        .slice(0, attributed.length)
        .entries()) {
        // A window hardly longer than the offset error can miss its samples.
        const window = aligned.windows[index]!;
        if (window.to - window.from < 20 * alignment.slopUs) continue;
        sample.buckets = attributed[index]!.buckets;
        sample.packages = attributed[index]!.packages;
      }
    }
  }
  return { samples, alignment };
}

/** In-memory storage: every byte is counted once, nothing is hashed. */
function createMemoryStorage(): FoundationStorage {
  return {
    async read() {
      return null;
    },
    async put(_key, body) {
      if (body instanceof Uint8Array) return { size: body.byteLength };
      const reader = body.getReader();
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value!.byteLength;
      }
      return { size };
    },
    async delete() {},
  };
}

const JPEG_HEAD = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xdb,
]);

const STORY_TEXT =
  'Uma historia curta sobre o rio, a aldeia e as pessoas. '.repeat(20);
const STORY_HTML =
  '<p>Uma historia curta sobre o rio, a aldeia e as pessoas.</p><p>Segundo <strong>paragrafo</strong> com <a href="https://example.org/rio">uma ligacao</a>.</p>';

export async function runRouteCpuBench(
  options: RouteCpuBenchOptions = {}
): Promise<{ samples: CpuSample[]; note: string; alignment: ClockAlignment }> {
  const iterations = options.iterations ?? 500;
  if (!Number.isSafeInteger(iterations) || iterations < 1)
    throw new RangeError('iterations must be a positive whole number');
  const few = Math.max(1, Math.round(iterations / 10));

  const sqlite = new Sqlite(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzle(sqlite);
  migrate(db, { migrationsFolder: 'src/db/migrations' });
  const [community] = await db
    .insert(communitiesSqlite)
    .values({
      name: 'Bench',
      slug: 'bench',
      publicStories: true,
      isActive: true,
    })
    .returning();
  const derivedKey = makeDerivedKey();
  const [user] = await db
    .insert(usersSqlite)
    .values({
      email: 'bench@example.test',
      username: 'bench',
      displayName: 'Bench',
      ...(await argon2Seed(derivedKey)),
      passwordHash: 'x',
      firstName: 'B',
      lastName: 'B',
      role: 'admin',
      communityId: community!.id,
      isActive: true,
    } as never)
    .returning();
  const repository = new HonoFoundationRepository(db as never);
  const issuedAt = new Date();
  const token = 'a'.repeat(64);
  await repository.createSession({
    tokenHash: await tokenDigest(token),
    user: user as never,
    kind: 'standard',
    createdAt: issuedAt,
    idleExpiresAt: new Date(issuedAt.getTime() + sessionLifetime),
    absoluteExpiresAt: new Date(issuedAt.getTime() + sessionLifetime),
  });
  const app = createHonoApp({
    repository,
    storage: createMemoryStorage(),
    serverSecret: makeDerivedKey(),
    secureCookies: false,
    logger: createJsonLogger({ level: 'info', sink: () => {} }),
  });
  const origin = 'https://bench.example.test';
  // Hono answers synchronously or by promise; always await, like a server.
  const jsonPost =
    (withSession: boolean) =>
    async (path: string, body: string): Promise<Response> =>
      app.request(`${origin}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(withSession ? { Cookie: `ts_session=${token}` } : {}),
        },
        body,
      });
  const post = jsonPost(true);
  const healthRequest = new Request(`${origin}/health`);
  const meRequest = new Request(`${origin}/v2/auth/me`, {
    headers: { Cookie: `ts_session=${token}` },
  });

  const jpeg = new Uint8Array(16 * 1024);
  jpeg.set(JPEG_HEAD);
  // The client's work, so it is not part of the measured request.
  const jpegSha256 = createHash('sha256').update(jpeg).digest('hex');
  const mediaRequest = async (): Promise<Response> =>
    app.request(
      `${origin}/v2/media?filename=photo.jpg&role=user_photo&ownerType=user&ownerId=${user!.id}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'image/jpeg',
          'Content-Length': String(jpeg.byteLength),
          'x-content-sha256': jpegSha256,
          Cookie: `ts_session=${token}`,
        },
        body: jpeg,
      }
    );

  const routes = new Map<string, () => Promise<Response>>([
    ['GET /health', async () => app.fetch(healthRequest)],
    ['GET /v2/auth/me', async () => app.fetch(meRequest)],
    [
      'POST /v2/stories (plain-text description)',
      () =>
        post(
          '/v2/stories',
          JSON.stringify({ title: 'Bench story', description: STORY_TEXT })
        ),
    ],
    [
      'POST /v2/stories (HTML description)',
      () =>
        post(
          '/v2/stories',
          JSON.stringify({ title: 'Bench story', description: STORY_HTML })
        ),
    ],
    // No cookie: a presented cookie rotates that session row instead.
    [
      'POST /v2/auth/login',
      () =>
        jsonPost(false)(
          '/v2/auth/login',
          JSON.stringify({ identifier: 'bench@example.test', derivedKey })
        ),
    ],
    ['POST /v2/media (16 KiB JPEG, Node pass-through)', mediaRequest],
  ]);
  // Every measured request must take the success path.
  const okRoutes = new Map<string, () => Promise<void>>();
  for (const [label, run] of routes)
    okRoutes.set(label, async () => {
      const response = await run();
      if (response.status !== 200 && response.status !== 201)
        throw new Error(`${label}: unexpected status ${response.status}`);
    });

  /** The description part of a story write, exactly as the route runs it. */
  const describe = (description: string) => () => {
    const parsed = CreateStoryRequestSchema.safeParse({
      title: 'Bench story',
      description,
    });
    return deriveDescriptionForWrite(parsed.data!.description);
  };

  // SQL statements of one request each. Taken right after the first calls, so nothing is warmed up early
  // and the session's once-a-minute last-seen touch (two more statements) has
  // not fired yet.
  const statements = new Map<string, number>();
  const countStatements = async () => {
    type Client = { prepare(source: string): unknown };
    const client = sqlite as unknown as Client;
    const prepare = client.prepare.bind(client);
    let count = 0;
    client.prepare = (source: string) => {
      count += 1;
      return prepare(source);
    };
    try {
      for (const [label, run] of okRoutes) {
        count = 0;
        await run();
        statements.set(label, count);
      }
    } finally {
      client.prepare = prepare;
    }
  };

  const megabyte = new Uint8Array(1024 * 1024).fill(0x5a);
  const { samples, alignment } = await profileWorkloads(
    [
      {
        label: 'Request construction only (POST body via JSON.stringify)',
        iterations,
        work: () =>
          new Request(`${origin}/v2/stories`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Bench story' }),
          }),
      },
      ...[...okRoutes].map(([label, work]) => ({
        label,
        iterations,
        request: true as const,
        work,
      })),
      {
        label: 'description write: schema check + column derivation (HTML)',
        iterations,
        work: describe(STORY_HTML),
      },
      {
        label: 'validateDescriptionForWrite (HTML)',
        iterations,
        work: () => validateDescriptionForWrite(STORY_HTML),
      },
      {
        label: 'validateMediaHeaderBytes (JPEG, 8 KiB)',
        iterations,
        work: () => {
          const header = new Uint8Array(8192);
          header.set(JPEG_HEAD);
          return validateMediaHeaderBytes({
            headerBytes: header,
            declaredMime: 'image/jpeg',
            filename: 'photo.jpg',
          });
        },
      },
      {
        label: 'StreamingSha256, 1 MiB (pure TypeScript)',
        iterations: few,
        work: () => new StreamingSha256().update(megabyte).digestHex(),
      },
      {
        label: 'crypto.subtle.digest SHA-256, 1 MiB (native)',
        iterations: few,
        work: () => crypto.subtle.digest('SHA-256', megabyte),
      },
      {
        label: 'crc32Update, 1 MiB',
        iterations: few,
        work: () => crc32Update(0, megabyte),
      },
      {
        label: 'tokenDigest (session token)',
        iterations,
        work: () => tokenDigest(token),
      },
    ],
    {
      sampleIntervalUs: options.sampleIntervalUs ?? 100,
      top: options.top ?? 8,
    },
    countStatements
  );
  for (const sample of samples)
    sample.statements = statements.get(sample.label);
  sqlite.close();
  return {
    samples,
    alignment,
    note: 'Local Node CPU; not Workers CPU time (see file header).',
  };
}

/** Print the report when executed directly. */
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const { samples, note, alignment } = await runRouteCpuBench({
    iterations: Number(process.env.BENCH_ITER ?? 500),
  });
  const share = (value: number) => `${(value * 100).toFixed(0)}%`;
  console.log(note);
  if (!alignment.ok)
    console.log(
      `The profiler clock could not be aligned (uncertain by up to ${(alignment.slopUs / 1000).toFixed(1)} ms): shares are not reported. Run it again.`
    );
  console.log(
    `${'workload'.padEnd(56)}${'cpu/op'.padStart(10)}${'1st call'.padStart(9)}${'sql'.padStart(5)}`
  );
  for (const sample of samples) {
    console.log(
      `${sample.label.padEnd(56)}${`${sample.cpuUsPerOp.toFixed(1)} us`.padStart(10)}${
        sample.firstCallUs === undefined
          ? ''.padStart(9)
          : `${Math.round(sample.firstCallUs)} us`.padStart(9)
      }${sample.statements === undefined ? ''.padStart(5) : String(sample.statements).padStart(5)}`
    );
    if (!alignment.ok) continue;
    if (sample.packages.length === 0) {
      console.log('  (measured too briefly for shares: raise BENCH_ITER)');
      continue;
    }
    console.log(
      `  own: ${sample.packages
        .slice(0, 5)
        .map((entry) => `${entry.where} ${share(entry.own)}`)
        .join(', ')}`
    );
    console.log(
      `  with its synchronous callees: ${[...sample.packages]
        .sort((a, b) => b.total - a.total)
        .slice(0, 5)
        .map((entry) => `${entry.where} ${share(entry.total)}`)
        .join(', ')}`
    );
    console.log(
      `  self: ${sample.buckets
        .slice(0, 6)
        .map((bucket) => `${bucket.where}:${bucket.fn} ${share(bucket.self)}`)
        .join(', ')}`
    );
  }
}
