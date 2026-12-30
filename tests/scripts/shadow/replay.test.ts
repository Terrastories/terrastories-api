/**
 * Replay of recorded requests (#434): two local servers with synthetic answers
 * stand in for the private V1 and V2.
 */
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { crawl } from '../../../scripts/shadow/crawl.js';
import { HEADER } from '../../../scripts/shadow/record-requests.js';
import { run } from '../../../scripts/shadow/replay.js';

/** Everything that must never appear in output holds this marker. */
const MARK = 'ZZSECRET';
const SLUG = MARK + '_é';
const INDEX = '/api/communities';
const COMMUNITY = INDEX + '/' + encodeURIComponent(SLUG);
const STORIES = COMMUNITY + '/stories';
const CAPTURED = '2026-06-01T00:00:00.000Z';

type Side = 'v1' | 'v2';
type Json = any;
interface Reply {
  status?: number;
  body?: Json;
  headers?: Record<string, string>;
}
type Change = (side: Side, path: string, body: Json) => Reply | undefined;

let change: Change = () => undefined;
const seen: Array<{ side: Side; method: string; url: string }> = [];
const secrets: unknown[] = [];
const origins = {} as Record<Side, string>;
const servers: Server[] = [];

const story = (id: number) => ({
  id,
  title: `${MARK} ${id}`,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

function answer(path: string, query: URLSearchParams): Json {
  const card = { name: MARK, slug: SLUG, updatedAt: CAPTURED };
  if (path === INDEX) return { data: [card] };
  if (path === COMMUNITY)
    return {
      data: {
        ...card,
        points: [],
        filters: [{ category: 'topic', value: MARK, label: MARK }],
      },
    };
  if (path === STORIES)
    return {
      data: { points: [], stories: [story(1)] },
      meta: {
        total: 1,
        hasNextPage: false,
        nextPageMeta: {
          topic: query.getAll('topic[]'),
          sort_by: query.get('sort_by') ?? 'created_at',
          sort_dir: query.get('sort_dir') ?? 'desc',
        },
      },
    };
  if (path === STORIES + '/1') return { data: story(1) };
  if (path === COMMUNITY + '/places/5') return { data: { id: 5, name: MARK } };
  return undefined;
}

beforeAll(async () => {
  for (const side of ['v1', 'v2'] as const) {
    const server = createServer((req, res) => {
      seen.push({ side, method: req.method!, url: req.url! });
      if (req.headers.cookie || req.headers.authorization)
        secrets.push(req.headers);
      const url = new URL(req.url!, origins[side]);
      const path = url.pathname.replace(/^\/explore/, '/api');
      const body = answer(path, url.searchParams);
      const reply = change(side, path, body) ?? {};
      res.writeHead(reply.status ?? (body ? 200 : 404), {
        'Content-Type': 'application/json',
        ...reply.headers,
      });
      res.end(JSON.stringify(reply.body ?? body ?? { error: MARK }));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    origins[side] =
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    servers.push(server);
  }
});
afterAll(() => {
  for (const server of servers) server.close();
});
beforeEach(() => {
  change = () => undefined;
  seen.length = 0;
  secrets.length = 0;
});

const line = (path: string, status = 200) =>
  JSON.stringify({ time: '2026-06-02T00:00:00+00:00', path, status });

/** Replay a recording and collect everything the tool writes. */
async function replay(
  lines: string[],
  args: string[] = [],
  header: string = HEADER
) {
  const dir = await mkdtemp(join(tmpdir(), 'replay-' + MARK));
  const requests = join(dir, 'requests.jsonl');
  const out = join(dir, 'records.jsonl');
  await writeFile(requests, [header, ...lines].join('\n') + '\n');
  const printed: string[] = [];
  const code = await run(
    [
      ...['--requests', requests, '--out', out, '--captured-at', CAPTURED],
      ...['--v1', origins.v1, '--v2', origins.v2, '--delay-ms', '0'],
      ...args,
    ],
    (text) => printed.push(text)
  );
  const written = await readFile(out, 'utf8').catch(() => '');
  const text = printed.join('\n');
  for (const output of [text, written]) {
    expect(output).not.toMatch(/ZZSECRET|%C3%A9|é|127\.0\.0\.1/i);
    expect(output).not.toContain(dir);
  }
  const records = written
    .split('\n')
    .filter(Boolean)
    .map((row) => JSON.parse(row));
  return { code, text, records, out, requests };
}

/** Change V2's answer to one path. */
const onV2 =
  (match: string, edit: (body: Json) => void): Change =>
  (side, path, body) => {
    if (side === 'v2' && path === match) edit(body);
    return undefined;
  };

describe('shadow:replay', () => {
  it('sends each distinct request once to both servers, GET only', async () => {
    const search = `${INDEX}?search=${MARK}%20x`;
    const result = await replay([
      line(search),
      line(STORIES + `?topic[]=${MARK}&limit=10`),
      line(search),
      line(STORIES + '/1'),
      line(COMMUNITY + '/places/5'),
      line(COMMUNITY),
    ]);
    expect(result.text).toContain(
      'recorded requests: 6, distinct 5, replayed 6 (5 distinct)'
    );
    expect(result.text).toContain('equal: 6 requests (5 distinct)');
    expect(result.text).toContain('unexplained differences: 100.00% (6/6)');
    expect(result.code).toBe(0);
    expect(result.records).toEqual([]);
    expect(seen).toHaveLength(10);
    expect(seen.every((r) => r.method === 'GET')).toBe(true);
    expect(secrets).toEqual([]);
    for (const [side, prefix] of [
      ['v1', '/api'],
      ['v2', '/explore'],
    ])
      expect(seen.filter((r) => r.side === side).map((r) => r.url)).toContain(
        `${prefix}/communities?search=${MARK}%20x`
      );
    expect((await stat(result.out)).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['another version', HEADER.replace('1}', '2}')],
    ['another format', `{"format":"${MARK}","version":1}`],
    ['no header', line(INDEX)],
  ])('refuses a file with %s', async (_name, header) => {
    const result = await replay([line(INDEX)], [], header);
    expect(result.code).toBe(2);
    expect(result.text).toContain('not a recording this tool can read');
    expect(seen).toEqual([]);
  });

  it('never sends a path that fails the rules of the recorder', async () => {
    const refused = [
      '/api/users/' + MARK,
      `${INDEX}?token=${MARK}`,
      `${INDEX}/..%2f${MARK}`,
      `${INDEX}/%2e%2e`,
      `${INDEX}/${MARK}/`,
      `${INDEX}?search=${MARK}#x`,
      `${INDEX}?search=${MARK}\n`,
      `https://our.terrastories.app${INDEX}`,
      `//our.terrastories.app${INDEX}`,
      `${STORIES}?limit=${MARK}`,
      `${INDEX}?REDACTED`,
    ];
    const result = await replay([...refused.map((p) => line(p)), line(INDEX)]);
    expect(seen).toHaveLength(2);
    expect(result.text).toContain('refused paths: 11, first: line 2');
    expect(result.code).toBe(1);
  });

  it('reports damaged lines and does not repeat them', async () => {
    const result = await replay([
      line(INDEX),
      MARK,
      `{"time":"x","path":"${INDEX}?search=${MARK}`,
      JSON.stringify({ time: MARK, path: INDEX, status: 200 }),
      line(INDEX, 99),
      JSON.stringify({ ...JSON.parse(line(INDEX)), method: 'POST' }),
      'null',
    ]);
    expect(result.text).toContain('damaged lines: 6, first: line 3');
    expect(result.text).toContain('unexplained differences: 14.28% (1/7)');
    expect(result.code).toBe(1);
  });

  it('weighs a fingerprint by how often its requests were recorded', async () => {
    change = onV2(COMMUNITY, (b) => (b.data.name = MARK + 'x'));
    const result = await replay([
      line(INDEX),
      line(COMMUNITY),
      line(COMMUNITY),
      line(COMMUNITY + '?'),
    ]);
    expect(result.code).toBe(1);
    expect(result.records).toHaveLength(2);
    expect(result.records[0]).toMatchObject({
      route: 'community',
      path: 'data.name',
      verdict: 'unexplained',
      request: { route: 'community', line: 3 },
      recorded: 2,
    });
    expect(result.text).toContain(
      `${result.records[0].fingerprint} unexplained requests=3 distinct=2 value value data.name (string / string) first: line 3 /api/communities/:slug`
    );
    expect(result.text).toContain('unexplained differences: 25.00% (1/4)');
  });

  it('gives a bug the fingerprint that the crawl gives it', async () => {
    change = onV2(STORIES, (b) => (b.data.stories[0].title += 'x'));
    const crawled = await crawl({
      v1: origins.v1,
      v2: origins.v2,
      communities: [SLUG],
      capturedAt: new Date(CAPTURED),
      delayMs: 0,
    });
    const result = await replay([
      // The default order, stated or not, has no label in the crawl either.
      line(STORIES),
      line(STORIES + '?sort_by=created_at&sort_dir=desc&limit=10&offset=0'),
      line(STORIES + '?sort_by=title&sort_dir=asc'),
      line(STORIES + '?sort_by=title&sort_dir=desc'),
      line(STORIES + '?sort_by=updated_at'),
      line(STORIES + '?sort_dir=asc'),
      line(`${STORIES}?topic%5B%5D=${MARK}&sort_by=created_at`),
    ]);
    const ids = (records: Array<{ fingerprint: string }>) =>
      [...new Set(records.map((r) => r.fingerprint))].sort();
    expect(ids(result.records)).toHaveLength(6);
    expect(ids(result.records)).toEqual(ids(crawled.records));
  });

  it('names every filter and the order of a combined query, never a value', async () => {
    change = onV2(STORIES, (b) => (b.data.stories[0].title += 'x'));
    const result = await replay([
      line(
        `${STORIES}?topic=${MARK}&region[]=${MARK}&topic[]=${MARK}&sort_by=title&sort_dir=asc`
      ),
    ]);
    expect(result.records[0].query).toBe(
      'sort=title asc filter=region filter=topic'
    );
  });

  it('counts a V1 status that differs from the live one apart', async () => {
    const result = await replay([
      line(INDEX),
      // A browser that holds the answer gets 304 from live V1.
      line(INDEX, 304),
      line(INDEX, 503),
      line(STORIES + '/9'),
      line(STORIES + '/9'),
      line(STORIES + '/9', 404),
    ]);
    expect(result.text).toContain(
      'private V1 status differs from live V1: 3 requests'
    );
    expect(result.text).toContain(
      'live 200, private V1 404: 2 requests, first: line 5 /api/communities/:slug/stories/:id'
    );
    expect(result.text).toContain('live 503, private V1 200: 1 requests');
    expect(result.text).toContain('both servers answered 200: 3 requests');
    expect(result.text).toContain('equal: 6 requests (2 distinct)');
    expect(result.code).toBe(0);
  });

  it('fails when no pair of 200 answers was compared', async () => {
    const result = await replay([line(STORIES + '/9', 404)]);
    expect(result.text).toContain('equal: 1 requests');
    expect(result.code).toBe(1);
  });

  it.each<[string, Reply]>([
    ['server-error', { status: 500, body: MARK }],
    [
      'redirect',
      {
        status: 302,
        headers: { Location: 'https://our.terrastories.app/' + MARK },
      },
    ],
    ['too-large', { body: ' '.repeat(33 * 1024 * 1024) }],
  ])(
    'counts %s as failed, not as free of differences',
    async (code, reply) => {
      change = (side, path) =>
        side === 'v2' && path === COMMUNITY ? reply : undefined;
      const result = await replay(
        [line(INDEX), line(COMMUNITY), line(COMMUNITY)],
        // A busy machine needs more than the default for the large body.
        ['--timeout-ms', '100000']
      );
      expect(result.code).toBe(1);
      expect(result.text).toContain('failed: 2 requests (1 distinct)');
      expect(result.text).toContain(
        `failed v2 ${code}: 2 requests, first: line 3 /api/communities/:slug`
      );
      expect(result.text).toContain('unexplained differences: 33.33% (1/3)');
    },
    120_000
  );

  it('stops when a server keeps failing, and counts what it did not send', async () => {
    change = (side) => (side === 'v2' ? { status: 503 } : undefined);
    const result = await replay(
      Array.from({ length: 30 }, (_, i) => line(`${STORIES}/${i + 1}`))
    );
    expect(result.code).toBe(1);
    expect(seen).toHaveLength(20);
    expect(result.text).toContain('replayed 10 (10 distinct)');
    expect(result.text).toContain(
      'stopped after 10 failed requests in a row: 20 requests not sent'
    );
  });

  it('still checks V2 for leaks when V1 fails', async () => {
    change = (side, path, body) =>
      path !== COMMUNITY
        ? undefined
        : side === 'v1'
          ? { status: 500 }
          : { body: { data: { ...body.data, token: 'sk.' + MARK } } };
    const result = await replay([line(COMMUNITY)]);
    expect(result.records).toMatchObject([{ kind: 'leak' }]);
    expect(result.text).toContain('unexplained: 1 requests');
    expect(result.text).toContain('failed v1 server-error: 1 requests');
  });

  it('names what one request cannot decide, and keeps it unexplained', async () => {
    change = (side, path, body) => {
      if (path === STORIES) body.meta.hasNextPage = true;
      if (side === 'v1') return undefined;
      if (path === COMMUNITY) body.data.filters = [];
      if (path === STORIES) body.data.stories = [story(2)];
      return /\/(1|5)$/.test(path)
        ? { status: 404, body: { error: MARK } }
        : undefined;
    };
    const result = await replay([
      line(COMMUNITY),
      line(STORIES),
      line(STORIES + '/1'),
      line(COMMUNITY + '/places/5'),
    ]);
    expect(result.code).toBe(1);
    expect(result.records.every((r) => r.verdict === 'unexplained')).toBe(true);
    for (const name of [
      'option-may-have-no-story-in-v1',
      'row-may-be-on-another-page',
      'story-may-be-newer-than-copy',
      'place-may-have-no-public-story',
    ])
      expect(result.text).toContain('undecided=' + name);
    expect(result.text).toContain(
      'unexplained only by what one request cannot decide: 4 requests'
    );
  });

  it('cannot tell a place without coordinates from one at 0,0', async () => {
    const at = async (...coordinates: number[]) => {
      change = (side, path, body) => {
        if (path.endsWith('/places/5'))
          body.data.points =
            side === 'v2'
              ? []
              : [
                  {
                    type: 'Feature',
                    id: 5,
                    geometry: { type: 'Point', coordinates },
                    properties: {
                      name: 'P',
                      description: null,
                      placenameAudio: null,
                      photo: null,
                      thumbnail: null,
                      region: null,
                      typeOfPlace: null,
                    },
                  },
                ];
        return undefined;
      };
      const result = await replay([line(COMMUNITY + '/places/5')]);
      expect(result.records).toMatchObject([{ verdict: 'unexplained' }]);
      return result.text;
    };
    expect(await at(0, 0)).toContain('undecided=place-may-have-no-coordinates');
    expect(await at(0, 5)).not.toContain('undecided=');
  });

  /** Stories of one page, by id and day of January, newest first. */
  const dated = (...rows: Array<[number, number]>) =>
    rows.map(([id, day]) => ({
      ...story(id),
      createdAt: `2026-01-0${day}T00:00:00.000Z`,
    }));

  it.each<[string, string, boolean, Json[], Json[]]>([
    [
      'ties with the last row before a next page',
      '?limit=2',
      true,
      dated([9, 2], [2, 1]),
      dated([9, 2], [1, 1]),
    ],
    [
      'ties with the first row after an earlier page',
      '?limit=2&offset=2',
      false,
      dated([2, 2], [1, 1]),
      dated([3, 2], [1, 1]),
    ],
    [
      'is on the last page of a title sort',
      '?sort_by=title&sort_dir=asc&offset=2',
      false,
      dated([1, 1]),
      dated([2, 2]),
    ],
  ])('calls a story undecided that %s', async (_name, query, more, v1, v2) => {
    change = (side, _path, body) => {
      body.data.stories = side === 'v1' ? v1 : v2;
      body.meta.hasNextPage = more;
      return undefined;
    };
    const result = await replay([line(STORIES + query)]);
    expect(result.text).toContain('undecided=row-may-be-on-another-page');
    expect(result.code).toBe(1);
  });

  it.each<[string, string, boolean, Json[], Json[]]>([
    [
      'the only page is compared',
      '?limit=10&offset=0',
      false,
      dated([2, 1]),
      dated([1, 1]),
    ],
    [
      'the only page of a title sort is compared',
      '?sort_by=title&sort_dir=asc',
      false,
      dated([1, 1]),
      dated([2, 1]),
    ],
    [
      'it is in the middle of the page',
      '?limit=3&offset=3',
      true,
      dated([9, 3], [2, 2], [1, 1]),
      dated([9, 3], [4, 2], [1, 1]),
    ],
    [
      'it ties with the first row of the first page',
      '?limit=2',
      true,
      dated([2, 2], [1, 1]),
      dated([3, 2], [1, 1]),
    ],
    [
      'it ties with the last row of the last page',
      '?limit=2&offset=2',
      false,
      dated([9, 2], [2, 1]),
      dated([9, 2], [1, 1]),
    ],
  ])('is certain about a story when %s', async (_name, query, more, v1, v2) => {
    change = (side, _path, body) => {
      body.data.stories = side === 'v1' ? v1 : v2;
      body.meta.hasNextPage = more;
      return undefined;
    };
    const result = await replay([line(STORIES + query)]);
    expect(result.text).toContain('unexplained: 1 requests');
    expect(result.text).not.toContain('undecided=');
  });

  it('keeps the whole label when a value holds a question mark', async () => {
    change = onV2(STORIES, (b) => (b.data.stories[0].title += 'x'));
    const result = await replay([
      line(`${STORIES}?region=${MARK}?&sort_by=title&sort_dir=asc`),
    ]);
    expect(result.records[0].query).toBe('sort=title asc filter=region');
  });

  it('prints the exact share', async () => {
    const result = await replay([
      ...Array.from({ length: 57 }, () => line(INDEX)),
      ...Array.from({ length: 43 }, () => line('/' + MARK)),
    ]);
    expect(result.text).toContain('unexplained differences: 57.00% (57/100)');
  });

  it.each(['//', '///', '//elsewhere//'])(
    'sends only to the given servers when a base ends in %s',
    async (end) => {
      const asked: string[] = [];
      vi.stubGlobal('fetch', async (url: URL) => {
        asked.push(url.href);
        throw new Error('stub');
      });
      try {
        await replay(
          [line(INDEX)],
          ['--v1', origins.v1 + end, '--v2', origins.v2 + end]
        );
      } finally {
        vi.unstubAllGlobals();
      }
      const base = end.replace(/\/+$/, '');
      expect(asked).toEqual([
        `${origins.v1}${base}/api/communities`,
        `${origins.v2}${base}/explore/communities`,
      ]);
    }
  );

  it.each<[string, string, (side: Side, data: Json) => void]>([
    [
      'an option that V1 repeats',
      COMMUNITY,
      (side, data) => {
        if (side === 'v1') data.filters.push(data.filters[0]);
      },
    ],
    [
      'a story of another date',
      STORIES,
      (side, data) => {
        if (side === 'v2')
          data.stories = [{ ...story(2), createdAt: CAPTURED }];
      },
    ],
    [
      'a story that V2 repeats',
      STORIES,
      (side, data) => {
        data.stories = (side === 'v1' ? [2, 1] : [2, 2]).map(story);
      },
    ],
    [
      'stories out of V2 title order',
      STORIES + '?sort_by=title&sort_dir=asc',
      (side, data) => {
        data.stories = (side === 'v1' ? [1, 2] : [3, 2]).map(story);
      },
    ],
  ])('does not call %s undecided', async (_name, target, edit) => {
    change = (side, path, body) => {
      if (path === target.split('?')[0]) edit(side, body.data);
      // Another page exists, so that alone does not decide.
      if (path === STORIES) body.meta.hasNextPage = true;
      return undefined;
    };
    const result = await replay([line(target)]);
    expect(result.text).toContain('unexplained: 1 requests');
    expect(result.text).not.toContain('undecided=');
    expect(result.text).toContain('one request cannot decide: 0 requests');
  });

  it('checks the media mapping over the whole run', async () => {
    const blob = `/rails/active_storage/blobs/redirect/${MARK}/x.png`;
    change = (side, path) => {
      if (!/\/(1|2)$/.test(path)) return undefined;
      const file = '0b0f6c3e-1111-4222-8333-94444555566' + path.at(-1);
      const url =
        side === 'v1'
          ? origins.v1 + blob
          : `${origins.v2}/v2/public/communities/${encodeURIComponent(SLUG)}/media/${file}`;
      return { status: 200, body: { data: { media: [{ url }] } } };
    };
    const result = await replay([line(STORIES + '/1'), line(STORIES + '/2')]);
    expect(result.records.map((r) => [r.kind, r.request.line])).toEqual([
      ['value', 2],
      ['value', 3],
      ['mapping', 3],
    ]);
    expect(result.text).toContain('allowed: 1 requests');
  });

  it('counts communities whose Mapbox exposure is unknown or not requested', async () => {
    const plain = await replay([line(COMMUNITY)]);
    expect(plain.text).toContain('mapbox exposure not stated: 1 communities');
    const other = await replay(
      [line(COMMUNITY)],
      ['--mapbox-hidden', SLUG, '--mapbox-exposed', MARK]
    );
    expect(other.text).toContain('mapbox exposure not stated: 0 communities');
    expect(other.text).toContain(
      'mapbox exposure stated but not requested: 1 communities'
    );
  });

  it.each([
    ['the live V1', ['--v1', 'https://our.terrastories.app']],
    ['the live V1 as V2', ['--v2', 'https://terrastories.herokuapp.com']],
    ['credentials', ['--v1', `http://${MARK}:${MARK}@127.0.0.1`]],
    ['an unknown option', ['--' + MARK]],
    ['a word as a number', ['--delay-ms', MARK]],
    ['a bad time', ['--captured-at', MARK]],
    ['a missing recording', ['--requests', '/nonexistent/' + MARK]],
    ['an output it cannot create', ['--out', '/nonexistent/' + MARK]],
    [
      'contradicting exposure',
      ['--mapbox-hidden', MARK, '--mapbox-exposed', MARK],
    ],
  ])('refuses %s without repeating it', async (_name, args) => {
    const result = await replay([line(INDEX)], args);
    expect(result.code).toBe(2);
    expect(result.text).not.toBe('');
    expect(seen).toEqual([]);
  });

  it('never overwrites a file, the recording included', async () => {
    const { requests } = await replay([line(INDEX)]);
    const before = await readFile(requests, 'utf8');
    seen.length = 0;
    const result = await replay([line(INDEX)], ['--out', requests]);
    expect(result.code).toBe(2);
    expect(await readFile(requests, 'utf8')).toBe(before);
    expect(seen).toEqual([]);
  });
});
