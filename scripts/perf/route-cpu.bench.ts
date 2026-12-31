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
 *    without the profiler: a later route finds shared code already compiled;
 *  - SQL statements per request that the repositories prepare. The BEGIN and
 *    COMMIT of better-sqlite3 are not counted, and on Workers several can go
 *    as one D1 batch, so this is not a count of D1 round trips;
 *  - where one V8 CPU profile spends its time, by package and by function. The
 *    shares are of samples of the main thread, waiting included. The CPU time
 *    is of all threads (crypto.subtle works on another one), so a share times
 *    the CPU time is not the cost of a package.
 *
 * A LOCAL BENCHMARK IS NOT WORKERS CPU TIME. Node's V8 shares the engine
 * family with workerd, so the ranking of JavaScript cost centres is
 * informative; the absolute numbers are not (they also depend on the machine
 * and its load: compare runs on the same machine, never across machines).
 * Not represented here: isolate startup, the D1 client's serialisation and
 * round trips, the `db.batch` branches that repositories take on D1 only, R2
 * bindings, the native stream tee and FixedLengthStream of the Workers upload
 * path (this bench runs the Node pass-through) and the console write of a log
 * line. The numbers do include Node's own `Request` and `Headers`, which are
 * slower than the platform's: the first workload measures them alone. SQLite is synchronous, so its native time is in
 * every request total but in no named bucket.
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
  /** Share of the workload's profiled samples whose top frame this is. */
  self: number;
}

export interface CpuSample {
  label: string;
  ops: number;
  /** CPU microseconds per operation. */
  cpuUsPerOp: number;
  /** CPU microseconds of the first call in the process; `undefined` for primitives. */
  firstCallUs?: number;
  /** SQL statements one request executed; `undefined` for primitives. */
  statements?: number;
  /** Top functions by self time. */
  buckets: CpuBucket[];
  /** Inclusive share per package or source file, largest first. */
  packages: Array<{ where: string; total: number }>;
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

interface ProfileNode {
  id: number;
  callFrame: { functionName: string; url: string };
  children?: number[];
}

const CWD = process.cwd();

function whereOf(url: string): string {
  if (!url) return '(native)';
  const marker = url.lastIndexOf('node_modules/');
  if (marker !== -1) {
    const rest = url.slice(marker + 'node_modules/'.length).split('/');
    const name = rest[0]!.startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
    return name!;
  }
  if (url.startsWith('node:')) return 'node built-in';
  const onDisk = url.replace(/^file:\/\//, '').replace(/^\/([A-Za-z]:)/, '$1');
  return onDisk.startsWith(`${CWD}/`) ? onDisk.slice(CWD.length + 1) : url;
}

const cpuUs = (start: NodeJS.CpuUsage) => {
  const usage = process.cpuUsage(start);
  return usage.user + usage.system;
};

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
): Promise<CpuSample[]> {
  const samples: CpuSample[] = workloads.map((workload) => ({
    label: workload.label,
    ops: workload.iterations,
    cpuUsPerOp: 0,
    ...(workload.request ? { firstCallUs: 0 } : {}),
    buckets: [],
    packages: [],
  }));

  // First call of every request path before any of them is warm.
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
  const windows: Array<{ from: number; to: number }> = [];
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
    const stopRequested = performance.now();
    const { profile } = (await post('Profiler.stop')) as {
      profile: {
        nodes: ProfileNode[];
        samples: number[];
        timeDeltas: number[];
        startTime: number;
        endTime: number;
      };
    };
    session.disconnect();
    // Both clocks are the same monotonic source: the profile in microseconds
    // since boot, `performance.now()` in milliseconds since the process
    // started. The stop time fixes the offset; the idle gap around each
    // window absorbs its jitter.
    const offset = profile.endTime - stopRequested * 1000;
    for (const window of windows) {
      window.from = window.from * 1000 + offset;
      window.to = window.to * 1000 + offset;
    }

    const byId = new Map(profile.nodes.map((node) => [node.id, node]));
    const parents = new Map<number, number>();
    for (const node of profile.nodes)
      for (const child of node.children ?? []) parents.set(child, node.id);
    const self = windows.map(() => new Map<string, CpuBucket>());
    const total = windows.map(() => new Map<string, number>());
    const hits = windows.map(() => 0);
    let clock = profile.startTime;
    for (let i = 0; i < profile.samples.length; i += 1) {
      clock += profile.timeDeltas[i] ?? 0;
      const index = windows.findIndex(
        (window) => clock >= window.from && clock <= window.to
      );
      if (index === -1) continue;
      hits[index] += 1;
      const top = byId.get(profile.samples[i]!)!;
      const key = `${whereOf(top.callFrame.url)}\u0000${
        top.callFrame.functionName || '(anonymous)'
      }`;
      const bucket = self[index]!.get(key);
      if (bucket) bucket.self += 1;
      else
        self[index]!.set(key, {
          where: whereOf(top.callFrame.url),
          fn: top.callFrame.functionName || '(anonymous)',
          self: 1,
        });
      const seen = new Set<string>();
      for (
        let current: number | undefined = profile.samples[i], depth = 0;
        current !== undefined && depth < 512;
        current = parents.get(current), depth += 1
      ) {
        const { functionName, url } = byId.get(current)!.callFrame;
        const where = whereOf(url);
        // V8 puts every sample under a synthetic root, which is no package.
        if (functionName !== '(root)' && !seen.has(where)) {
          seen.add(where);
          total[index]!.set(where, (total[index]!.get(where) ?? 0) + 1);
        }
      }
    }
    // Fewer windows than samples means that a workload threw: keep its error.
    for (const [index, sample] of samples.slice(0, windows.length).entries()) {
      sample.buckets = [...self[index]!.values()]
        .map((bucket) => ({
          ...bucket,
          self: bucket.self / Math.max(1, hits[index]!),
        }))
        .sort((a, b) => b.self - a.self)
        .slice(0, options.top);
      sample.packages = [...total[index]!.entries()]
        .map(([where, count]) => ({
          where,
          total: count / Math.max(1, hits[index]!),
        }))
        .sort((a, b) => b.total - a.total)
        .slice(0, options.top);
    }
  }
  return samples;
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
): Promise<{ samples: CpuSample[]; note: string }> {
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
  const samples = await profileWorkloads(
    [
      {
        label: 'Request construction only (POST body; not app)',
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
    note: 'Local Node CPU; not Workers CPU time (see file header).',
  };
}

/** Print the report when executed directly. */
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const { samples, note } = await runRouteCpuBench({
    iterations: Number(process.env.BENCH_ITER ?? 500),
  });
  const share = (value: number) => `${(value * 100).toFixed(0)}%`;
  console.log(note);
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
    console.log(
      `  incl: ${sample.packages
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
