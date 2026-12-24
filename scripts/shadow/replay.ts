/**
 * Outer loop of the shadow (#434): send recorded public GET requests to the
 * private V1 and to V2, and compare each pair of answers.
 *
 *   npm run --silent shadow:replay -- --requests FILE --v1 URL --v2 URL
 *     --captured-at ISO_TIME --out FILE
 *
 * Paths hold what visitors typed. Nothing here prints or writes one: output
 * names a request by its line in the recording and its route. Operator guide:
 * scripts/shadow/REPLAY-REQUESTS.md
 *
 * Exit 0: every recorded request was compared, none has an unexplained
 * difference and at least one pair answered 200; 1: anything else; 2: the run
 * did not happen or did not finish.
 */
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { describe, exposure, integer } from './cli.js';
import {
  checkV2,
  compareAnswers,
  fingerprint,
  mediaMapping,
  ROUTES,
  type CompareOptions,
  type Difference,
  type Route,
} from './compare.js';
import {
  checkUrl,
  client,
  RefusedError,
  type Failure,
  type Side,
} from './crawl.js';
import { HEADER, pathProblem } from './record-requests.js';

const USAGE =
  'usage: shadow:replay --requests FILE --v1 URL --v2 URL ' +
  '--captured-at ISO_TIME --out FILE [--delay-ms N] [--timeout-ms N] ' +
  '[--mapbox-exposed SLUG] [--mapbox-hidden SLUG] [--v1-default-style URL]';

/** The shadow is down or refuses us: more requests would only add load. */
const MAX_FAILED_IN_A_ROW = 10;

/** One distinct path. Only its line and route may leave this process. */
interface Request {
  path: string;
  route: Route;
  community?: string;
  /** Line in the recording that has it first. */
  line: number;
  /** How often each live V1 status was recorded. */
  live: Map<number, number>;
}
type At = Pick<Request, 'route' | 'line'>;

/** Lines that are not sent, and the first of them. */
interface Unsent {
  count: number;
  first?: number;
}

export interface Recording {
  recorded: number;
  damaged: Unsent;
  refused: Unsent;
  requests: Request[];
}

function routeOf(target: string): Pick<Request, 'route' | 'community'> {
  const [slug, list, id] = target.split('?', 1)[0]!.split('/').slice(3);
  if (slug === undefined) return { route: 'communities' };
  const community = decodeURIComponent(slug);
  if (list === undefined) return { route: 'community', community };
  if (list === 'places') return { route: 'place', community };
  return { route: id === undefined ? 'stories' : 'story', community };
}

export function readRecording(text: string): Recording {
  const [header, ...lines] = text.split('\n');
  if (header !== HEADER)
    throw new RefusedError('--requests is not a recording this tool can read');
  if (lines.at(-1) === '') lines.pop();
  const damaged: Unsent = { count: 0 };
  const refused: Unsent = { count: 0 };
  const requests = new Map<string, Request>();
  for (const [index, text] of lines.entries()) {
    const line = index + 2;
    const skip = (unsent: Unsent) => {
      unsent.count++;
      unsent.first ??= line;
    };
    let record: Record<string, unknown> | null = null;
    try {
      record = JSON.parse(text);
    } catch {
      // Counted as damaged below.
    }
    const { time, path: target, status } = record ?? {};
    if (
      // Exactly what the recorder writes: a method, say, must not be ignored.
      Object.keys(record ?? {}).join() !== 'time,path,status' ||
      typeof time !== 'string' ||
      Number.isNaN(Date.parse(time)) ||
      typeof target !== 'string' ||
      typeof status !== 'number' ||
      !/^[1-5]\d\d$/.test(String(status))
    ) {
      skip(damaged);
      continue;
    }
    if (pathProblem(target)) {
      skip(refused);
      continue;
    }
    const request = requests.get(target) ?? {
      path: target,
      ...routeOf(target),
      line,
      live: new Map<number, number>(),
    };
    request.live.set(status, (request.live.get(status) ?? 0) + 1);
    requests.set(target, request);
  }
  return {
    recorded: lines.length,
    damaged,
    refused,
    requests: [...requests.values()],
  };
}

/**
 * The label the crawl gives a list query, so that one bug has one fingerprint
 * in both tools. The crawl does not label the default order; it never combines
 * filters, so a combined query has a label of its own.
 */
function label({ route, path: target }: Request): string | undefined {
  if (route !== 'stories') return undefined;
  const query = new URLSearchParams(target.split('?')[1]);
  // pathProblem has limited both values to the known words.
  const by = query.getAll('sort_by').at(-1) || 'created_at';
  const dir = query.getAll('sort_dir').at(-1) || 'desc';
  const filters = [...query.keys()]
    .map((key) => key.replace(/\[\]$/, ''))
    .filter((k) => !['sort_by', 'sort_dir', 'limit', 'offset'].includes(k));
  const parts = [...new Set(filters)].sort().map((name) => 'filter=' + name);
  if (by !== 'created_at' || dir !== 'desc') parts.unshift(`sort=${by} ${dir}`);
  return parts.join(' ') || undefined;
}

/**
 * Differences that a rule of allowed.ts or compare.ts might explain with
 * further requests. They stay unexplained; the name says what is not known.
 */
function undecided(d: Difference): string | undefined {
  if (d.verdict !== 'unexplained') return undefined;
  if (d.kind === 'status' && d.v1.status === 200 && d.v2.status === 404) {
    if (d.route === 'story') return 'story-may-be-newer-than-copy';
    if (d.route === 'place') return 'place-may-have-no-public-story';
  }
  if (
    d.route === 'community' &&
    /^data\.filters(\[\])?$/.test(d.path) &&
    d.direction === 'missing'
  )
    return 'option-may-have-no-story-in-v1';
  if (d.route === 'stories' && d.path === 'data.stories[]' && d.kind === 'rows')
    return 'row-may-be-on-another-page';
  return undefined;
}

export type Outcome =
  'equal' | 'allowed' | 'changed' | 'unexplained' | 'failed';
export type Replayed = Difference & {
  fingerprint: string;
  request: At;
  /** How often the request was recorded. */
  recorded: number;
};

interface Result {
  at: At;
  recorded: number;
  outcome: Outcome;
  both200: boolean;
  records: Replayed[];
  failures: Array<{ side: Side; code: Failure['code'] }>;
  /** Live statuses that the private V1 did not repeat. */
  mismatches: Array<{ live: number; v1: number; recorded: number }>;
}

export interface ReplayOptions extends Pick<
  CompareOptions,
  'capturedAt' | 'mapboxExposed' | 'v1DefaultStyle'
> {
  v1: string;
  v2: string;
  delayMs?: number;
  timeoutMs?: number;
}

/** One request at a time per server, in the order of the recording. */
export async function replay(
  requests: Request[],
  { v1, v2, delayMs = 250, timeoutMs, ...context }: ReplayOptions
): Promise<Result[]> {
  const bases = { v1: checkUrl(v1), v2: checkUrl(v2) };
  const { get } = client(bases, timeoutMs);
  const mapping = mediaMapping();
  const results: Result[] = [];
  let failedInARow = 0;

  for (const request of requests) {
    if (failedInARow === MAX_FAILED_IN_A_ROW) break;
    await new Promise((done) => setTimeout(done, delayMs));
    const { route, line, live } = request;
    const [a, b] = await Promise.all([
      get('v1', request.path),
      get('v2', request.path.replace(/^\/api/, '/explore')),
    ]);

    const conflicts = new Map<string, Difference>();
    const options: CompareOptions = {
      ...context,
      community: request.community,
      query: label(request),
      v2Origin: bases.v2.origin,
      onMedia: (pair) => {
        const conflict = mapping(route, pair);
        if (conflict)
          conflicts.set(JSON.stringify([pair.v1, pair.v2]), conflict);
      },
    };
    const differences =
      'answer' in a && 'answer' in b
        ? compareAnswers(route, a.answer, b.answer, options)
        : // V2 is still checked for leaks when only V1 failed.
          'answer' in b
          ? checkV2(route, b.answer, options)
          : [];
    differences.push(...conflicts.values());

    const failures: Result['failures'] = [];
    if ('code' in a) failures.push({ side: 'v1', code: a.code });
    if ('code' in b) failures.push({ side: 'v2', code: b.code });
    failedInARow = failures.length > 0 ? failedInARow + 1 : 0;

    const has = (verdict: string) =>
      differences.some((d) => d.verdict === verdict);
    const status = 'answer' in a ? a.answer.status : a.status;
    const recorded = [...live.values()].reduce((sum, n) => sum + n, 0);
    const at = { route, line };
    results.push({
      at,
      recorded,
      outcome: has('unexplained')
        ? 'unexplained'
        : failures.length > 0
          ? 'failed'
          : has('changed')
            ? 'changed'
            : has('allowed')
              ? 'allowed'
              : 'equal',
      both200:
        'answer' in a &&
        'answer' in b &&
        a.answer.status === 200 &&
        b.answer.status === 200,
      records: differences.map((d) => ({
        ...d,
        fingerprint: fingerprint(d),
        request: at,
        recorded,
      })),
      failures,
      mismatches: [...live]
        // 304: the browser already held this 200 answer.
        .filter(([was]) => status && (was === 304 ? 200 : was) !== status)
        .map(([was, times]) => ({ live: was, v1: status!, recorded: times })),
    });
  }
  return results;
}

const first = (at: At) => `first: line ${at.line} ${ROUTES[at.route]}`;
const total = (list: Array<{ recorded: number }>) =>
  list.reduce((sum, item) => sum + item.recorded, 0);

/** Groups in the order of their key, which is also printed. */
function grouped<T>(
  items: T[],
  key: (item: T) => string
): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(key(item));
    if (group) group.push(item);
    else groups.set(key(item), [item]);
  }
  return [...groups].sort(([a], [b]) => a.localeCompare(b));
}

/** Counts are recorded requests, so a path recorded twice counts twice. */
export function summarize(recording: Recording, results: Result[]): string[] {
  const { recorded, requests, damaged, refused } = recording;
  const replayed = total(results);
  const lines = [
    `recorded requests: ${recorded}, distinct ${requests.length}, replayed ${replayed} (${results.length} distinct)`,
  ];
  for (const [name, { count, first }] of [
    ['damaged lines', damaged],
    ['refused paths', refused],
  ] as const)
    if (count > 0) lines.push(`${name}: ${count}, first: line ${first}`);
  const unsent = recorded - damaged.count - refused.count - replayed;
  if (unsent > 0)
    lines.push(
      `stopped after ${MAX_FAILED_IN_A_ROW} failed requests in a row: ${unsent} requests not sent`
    );

  const by = (outcome: Outcome) => results.filter((r) => r.outcome === outcome);
  for (const outcome of [
    'equal',
    'allowed',
    'changed',
    'unexplained',
    'failed',
  ] as const)
    lines.push(
      `${outcome}: ${total(by(outcome))} requests (${by(outcome).length} distinct)`
    );
  lines.push(
    `unexplained only by what one request cannot decide: ${total(
      by('unexplained').filter((r) =>
        r.records.every((d) => d.verdict !== 'unexplained' || undecided(d))
      )
    )} requests`
  );
  const free = total([...by('equal'), ...by('allowed'), ...by('changed')]);
  // Rounded down, so that 100.00% means all.
  const share = recorded ? Math.floor((free / recorded) * 10_000) / 100 : 0;
  lines.push(
    `recorded requests free of unexplained differences: ${share.toFixed(2)}% (${free}/${recorded})`,
    `both servers answered 200: ${total(results.filter((r) => r.both200))} requests`
  );

  const mismatches = results.flatMap(({ at, mismatches }) =>
    mismatches.map((m) => ({ ...m, at }))
  );
  lines.push(
    `private V1 status differs from live V1: ${total(mismatches)} requests`
  );
  for (const [key, group] of grouped(
    mismatches,
    (m) => `live ${m.live}, private V1 ${m.v1}`
  ))
    lines.push(`${key}: ${total(group)} requests, ${first(group[0]!.at)}`);

  for (const [key, group] of grouped(
    results.flatMap((r) => r.records),
    (r) => `${r.fingerprint} ${r.verdict}`
  )) {
    // A request may have the same difference in many rows.
    const affected = [
      ...new Map(group.map((r) => [r.request.line, r])).values(),
    ];
    const d = group[0]!;
    const open = undecided(d);
    lines.push(
      `${key} requests=${total(affected)} distinct=${affected.length} ` +
        `${describe(d)} ${open ? `undecided=${open} ` : ''}${first(d.request)}`
    );
  }
  for (const [key, group] of grouped(
    results.flatMap(({ at, recorded, failures }) =>
      failures.map((f) => ({ ...f, at, recorded }))
    ),
    (f) => `failed ${f.side} ${f.code}`
  ))
    lines.push(`${key}: ${total(group)} requests, ${first(group[0]!.at)}`);
  return lines;
}

export const passed = (recording: Recording, results: Result[]) =>
  total(results) === recording.recorded &&
  results.every((r) => r.outcome !== 'unexplained' && r.outcome !== 'failed') &&
  // Equal errors alone would prove nothing.
  results.some((r) => r.both200);

export async function run(
  argv: string[],
  print: (line: string) => void = console.log
): Promise<number> {
  try {
    // parseArgs and file errors repeat the input, so they are not printed.
    const { values } = parseArgs({
      args: argv,
      options: {
        requests: { type: 'string' },
        v1: { type: 'string' },
        v2: { type: 'string' },
        'captured-at': { type: 'string' },
        out: { type: 'string' },
        'delay-ms': { type: 'string' },
        'timeout-ms': { type: 'string' },
        'mapbox-exposed': { type: 'string', multiple: true },
        'mapbox-hidden': { type: 'string', multiple: true },
        'v1-default-style': { type: 'string' },
      },
    });
    const { requests, v1, v2, out } = values;
    const capturedAt = new Date(values['captured-at'] ?? '');
    if (!requests || !v1 || !v2 || !out || Number.isNaN(capturedAt.getTime()))
      throw new RefusedError(USAGE);
    const options: ReplayOptions = {
      v1: checkUrl(v1).href,
      v2: checkUrl(v2).href,
      capturedAt,
      delayMs: integer(values['delay-ms'], 0, 60_000, USAGE),
      timeoutMs: integer(values['timeout-ms'], 1, 600_000, USAGE),
      mapboxExposed: exposure(
        values['mapbox-exposed'],
        values['mapbox-hidden'],
        USAGE
      ),
      v1DefaultStyle: values['v1-default-style'],
    };
    // npm runs scripts from the repository root, not from your folder.
    const file = (name: string) =>
      path.resolve(process.env.INIT_CWD ?? process.cwd(), name);
    const text = await readFile(file(requests), 'utf8').catch(() => {
      throw new RefusedError('--requests cannot be read');
    });
    const recording = readRecording(text);
    // Opened before the run, and never over a file such as the recording.
    const output = await open(file(out), 'wx', 0o600).catch(() => {
      throw new RefusedError('--out exists already or cannot be created');
    });
    try {
      const results = await replay(recording.requests, options);
      await output.writeFile(
        results
          .flatMap((r) => r.records)
          .map((r) => JSON.stringify(r) + '\n')
          .join('')
      );
      for (const line of summarize(recording, results)) print(line);
      const slugs = new Set(
        recording.requests.flatMap((r) => r.community ?? [])
      );
      const stated = Object.keys(options.mapboxExposed ?? {});
      print(
        `mapbox exposure not stated: ${[...slugs].filter((s) => !stated.includes(s)).length} communities`
      );
      print(
        `mapbox exposure stated but not requested: ${stated.filter((s) => !slugs.has(s)).length} communities`
      );
      return passed(recording, results) ? 0 : 1;
    } finally {
      await output.close();
    }
  } catch (error) {
    print(
      error instanceof RefusedError
        ? error.message
        : (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS')
          ? USAGE
          : 'replay did not finish'
    );
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await run(process.argv.slice(2));
