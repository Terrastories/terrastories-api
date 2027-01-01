/**
 * Shadow comparison (#428): two local servers with synthetic answers stand in
 * for the private V1 and V2.
 */
import { mkdtemp, readFile } from 'node:fs/promises';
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
import { ALLOWED, DOCUMENTED, RULES } from '../../scripts/shadow/allowed.js';
import { sanitizeDescriptionForMigration } from '../../src/shared/utils/safe-description.js';
import { run } from '../../scripts/shadow/cli.js';
import {
  compareAnswers,
  fingerprint,
  mediaMapping,
  type Answer,
} from '../../scripts/shadow/compare.js';
import { checkUrl, crawl } from '../../scripts/shadow/crawl.js';

/** Everything that must never appear in output holds this marker. */
/** What Rails puts in every point. */
const PROPERTIES = {
  name: 'P',
  description: null,
  placenameAudio: null,
  photo: null,
  thumbnail: null,
  region: null,
  typeOfPlace: null,
};

const MARK = 'ZZSECRET';
const UUID = '0b0f6c3e-1111-4222-8333-944445555666';
const CAPTURED = new Date('2026-06-01T00:00:00.000Z');

const json = (body: unknown, status = 200): Answer => ({
  status,
  contentType: 'application/json; charset=utf-8',
  body: JSON.stringify(body),
});

type Side = 'v1' | 'v2';
type Json = any;

interface World {
  /** Rewrites a JSON answer before it is sent. */
  change: (side: Side, path: string, body: Json, query: URLSearchParams) => any;
  status: (side: Side, path: string) => number | undefined;
  mediaType: (side: Side, name: string) => string;
  mediaBody: (side: Side, name: string) => string;
  contentType: (side: Side, path: string) => string | undefined;
}
const same: World = {
  change: (_side, _path, body) => body,
  status: () => undefined,
  mediaType: (side) => (side === 'v1' ? 'image/svg+xml' : 'image/png'),
  mediaBody: () => 'x',
  contentType: () => undefined,
};
let world = same;
const seen: Array<{ method: string; cookie?: string; auth?: string }> = [];

const origins = {} as Record<Side, string>;
/** Each V1 blob has its own V2 file, as after a migration. */
const fileId = (name: string) =>
  UUID.slice(0, -12) +
  [...name]
    .map((c) => c.charCodeAt(0).toString(16))
    .join('')
    .padStart(12, '0');
const media = (side: Side, name: string) =>
  side === 'v1'
    ? `${origins.v1}/rails/active_storage/blobs/${name}/${MARK}.svg`
    : `${origins.v2}/v2/public/communities/c/media/${fileId(name)}?n=${name}`;

const story = (id: number) => ({
  id,
  title: `${MARK} title ${id}`,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

function answer(side: Side, path: string, query: URLSearchParams): Json {
  const card = {
    name: MARK + ' community',
    slug: 'c',
    updatedAt: '2026-01-01T00:00:00.000Z',
    mapConfig: {
      zoom: side === 'v1' ? '8.5' : 8.5,
      ...(side === 'v2' ? { protomapsApiKey: null } : {}),
    },
  };
  const point = {
    id: 50,
    geometry: { coordinates: [12.345678, -9.876543] },
    properties: { name: MARK, photo: media(side, 'p') },
  };
  if (path === '/communities') return { data: [card] };
  if (path === '/communities/c')
    return {
      data: {
        ...card,
        points: [point],
        filters: [{ category: 'topic', value: MARK, label: MARK }],
      },
    };
  if (path === '/communities/c/stories') {
    const limit = Number(query.get('limit'));
    const offset = Number(query.get('offset'));
    const all = [1, 2, 3].map(story);
    return {
      data: { points: [point], stories: all.slice(offset, offset + limit) },
      meta: { total: 3, hasNextPage: offset + limit < 3 },
    };
  }
  const id = Number(path.split('/').at(-1));
  if (path.startsWith('/communities/c/stories/'))
    return { data: { id, title: MARK, places: [{ id: 50, name: MARK }] } };
  if (path === '/communities/c/places/50')
    return { data: { id, name: MARK, points: [point] } };
  return undefined;
}

const servers: Server[] = [];

beforeAll(async () => {
  for (const side of ['v1', 'v2'] as const) {
    const server = createServer((req, res) => {
      seen.push({
        method: req.method!,
        cookie: req.headers.cookie,
        auth: req.headers.authorization,
      });
      const url = new URL(req.url!, origins[side]);
      if (/^\/(rails|v2\/public)\//.test(url.pathname)) {
        const name = url.searchParams.get('n') ?? url.pathname.split('/')[4]!;
        res.writeHead(200, { 'Content-Type': world.mediaType(side, name) });
        return res.end(world.mediaBody(side, name));
      }
      const path = url.pathname.replace(/^\/(api|explore)/, '');
      const status = world.status(side, path);
      const body = answer(side, path, url.searchParams);
      res.writeHead(status ?? (body ? 200 : 404), {
        'Content-Type': world.contentType(side, path) ?? 'application/json',
        ...(status === 302
          ? { Location: 'https://our.terrastories.app/api/communities' }
          : {}),
      });
      res.end(
        JSON.stringify(
          body
            ? world.change(side, path, body, url.searchParams)
            : { error: 'Not Found' }
        )
      );
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    origins[side] = `http://127.0.0.1:${port}`;
    servers.push(server);
  }
});
afterAll(() => {
  for (const server of servers) server.close();
});
beforeEach(() => {
  world = same;
  seen.length = 0;
});

/** Run the command line tool and collect everything it writes. */
async function cli(
  changes: Partial<World> = {},
  slugs = ['c'],
  args: string[] = []
) {
  world = { ...same, ...changes };
  const dir = await mkdtemp(join(tmpdir(), 'shadow-'));
  const out = join(dir, 'records.jsonl');
  const lines: string[] = [];
  const code = await run(
    [
      ...['--v1', origins.v1, '--v2', origins.v2, '--out', out],
      ...['--captured-at', CAPTURED.toISOString()],
      ...['--delay-ms', '0', '--page-size', '2'],
      ...slugs.flatMap((slug) => ['--community', slug]),
      ...args,
    ],
    (line) => lines.push(line)
  );
  const records = (await readFile(out, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const output = lines.join('\n') + JSON.stringify(records);
  expect(output).not.toContain(MARK);
  expect(output).not.toMatch(
    /12\.345678|9\.876543|active_storage|127\.0\.0\.1/
  );
  return {
    code,
    lines,
    unexplained: records.filter((r) => r.verdict === 'unexplained'),
    records,
  };
}

/** Change V2 answers only, on one path. */
const onV2 = (
  match: string,
  edit: (body: Json, query: URLSearchParams) => void
): Partial<World> => ({
  change: (side, path, body, query) => {
    if (side === 'v2' && path === match) edit(body, query);
    return body;
  },
});

describe('shadow:compare over two servers', () => {
  it('passes matching answers with only allowed differences', async () => {
    const result = await cli();
    expect(result.unexplained).toEqual([]);
    expect(result.code).toBe(0);
    expect(new Set(result.records.map((r) => r.reason))).toEqual(
      new Set(['mediaUrl', 'decimal', 'protomaps'])
    );
    expect(result.lines).toContain('failures: 0, skipped communities: 0');
    expect(result.lines[0]).toMatch(/media checked: [1-9]/);
    expect(seen.every((r) => r.method === 'GET')).toBe(true);
    expect(seen.some((r) => r.cookie || r.auth)).toBe(false);
  });

  it.each<[string, Partial<World>, string]>([
    [
      'status',
      { status: (s, p) => (s === 'v2' && p.endsWith('/50') ? 404 : undefined) },
      'status',
    ],
    ['structure', onV2('/communities/c', (b) => delete b.data.slug), 'missing'],
    [
      'an unlisted extra field',
      onV2('/communities/c', (b) => (b.data.extra = MARK)),
      'extra',
    ],
    ['a type', onV2('/communities/c', (b) => (b.data.name = 1)), 'type'],
    ['a value', onV2('/communities/c', (b) => (b.data.name = MARK)), 'value'],
    [
      'a wrong decimal',
      onV2('/communities/c', (b) => (b.data.mapConfig.zoom = 9)),
      'type',
    ],
    [
      'list length',
      onV2('/communities/c', (b) => b.data.points.pop()),
      'length',
    ],
  ])('fails on a mismatch in %s', async (_name, changes, kind) => {
    const result = await cli(changes);
    expect(result.code).toBe(1);
    expect(result.unexplained.map((r) => r.kind)).toContain(kind);
  });

  it('gives one bug over many rows one fingerprint', async () => {
    const result = await cli({
      change: (side, path, body) => {
        if (side === 'v2' && /\/stories\/\d+$/.test(path))
          body.data.title += 'x';
        return body;
      },
    });
    expect(result.unexplained).toHaveLength(3);
    expect(new Set(result.unexplained.map((r) => r.fingerprint)).size).toBe(1);
    expect(result.lines.join('\n')).toContain('count=3 value value data.title');
  });

  it('detects paging that hides rows', async () => {
    // Both sides agree and stop early, so only the total gives it away.
    const result = await cli({
      change: (_side, path, body) => {
        if (path === '/communities/c/stories') body.meta.hasNextPage = false;
        return body;
      },
    });
    expect(result.unexplained).toEqual([]);
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain(
      'failed v2 paging /api/communities/:slug/stories community#1'
    );
  });

  it.each([
    [500, 'server-error'],
    [302, 'redirect'],
  ])('fails on a %i answer without following it', async (status, code) => {
    const result = await cli({
      status: (s, p) =>
        s === 'v1' && p === '/communities' ? status : undefined,
    });
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain(`failed v1 ${code}`);
  });

  it('fails when a community is skipped, without naming it', async () => {
    const result = await cli({}, ['c', MARK]);
    expect(result.code).toBe(1);
    expect(result.lines).toContain('skipped community#2');
  });

  it('checks the media content type, allowing the converted formats', async () => {
    const result = await cli({
      mediaType: (s) => (s === 'v1' ? 'audio/mpeg' : 'text/html'),
    });
    expect(result.code).toBe(1);
    expect(result.unexplained.map((r) => r.route)).toContain('media');
  });

  it('learns from V1 which places have no coordinates', async () => {
    const run = (mapped: boolean, points?: unknown, type?: string) =>
      cli({
        change: (side, path, body) => {
          if (path === '/communities/c') {
            body.data.filters.push({
              category: 'places',
              value: 50,
              label: MARK,
            });
            if (!mapped) body.data.points = points ?? [];
          }
          if (path === '/communities/c/places/50')
            body.data.points =
              side === 'v2'
                ? []
                : [
                    {
                      type,
                      id: 50,
                      geometry: { type: 'Point', coordinates: [0, 0] },
                      properties: PROPERTIES,
                    },
                  ];
          return body;
        },
      });
    const onPlace = (result: Awaited<ReturnType<typeof cli>>) =>
      result.records.filter((r) => r.route === 'place');
    expect(onPlace(await run(false, undefined, 'Feature'))).toMatchObject([
      { verdict: 'allowed', reason: 'unmappedPlace' },
    ]);
    // A point that V1 would not send is not the one V2 leaves out.
    expect(onPlace(await run(false))).toMatchObject([
      { verdict: 'unexplained' },
    ]);
    expect(onPlace(await run(true, undefined, 'Feature'))).toMatchObject([
      { verdict: 'unexplained' },
    ]);
    // Without a list of points V1 says nothing about the place.
    expect(onPlace(await run(false, {}, 'Feature'))).toMatchObject([
      { verdict: 'unexplained' },
    ]);
  });

  it('counts a failed connection as a failure', async () => {
    const report = await crawl({
      v1: 'http://127.0.0.1:1',
      v2: origins.v2,
      communities: ['c'],
      capturedAt: CAPTURED,
      delayMs: 0,
    });
    expect(report.failures).toContainEqual(
      expect.objectContaining({ side: 'v1', code: 'network' })
    );
    expect(report.skipped).toEqual([1]);
  });
});

describe('the live V1 app', () => {
  it.each([
    'https://our.terrastories.app',
    'https://OUR.Terrastories.app./api',
    'http://terrastories.herokuapp.com:80',
  ])('is refused: %s', async (live) => {
    expect(() => checkUrl(live)).toThrow('live V1');
    for (const [v1, v2] of [
      [live, origins.v2],
      [origins.v1, live],
    ]) {
      const lines: string[] = [];
      const code = await run(
        [
          ...['--v1', v1!, '--v2', v2!, '--community', 'c', '--out', 'unused'],
          ...['--captured-at', CAPTURED.toISOString()],
        ],
        (line) => lines.push(line)
      );
      expect(code).toBe(2);
      expect(lines).toEqual(['refusing to run against the live V1 app']);
    }
    expect(seen).toEqual([]);
  });

  it('sends only to the given servers when a base ends in slashes', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: URL) => {
      asked.push(url.href);
      throw new Error('stub');
    });
    try {
      await crawl({
        v1: origins.v1 + '//',
        v2: origins.v2 + '//elsewhere//',
        communities: [],
        capturedAt: CAPTURED,
        delayMs: 0,
      });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(asked).toEqual([
      `${origins.v1}/api/communities`,
      `${origins.v2}//elsewhere/explore/communities`,
    ]);
  });

  it('does not repeat bad arguments back', async () => {
    const lines: string[] = [];
    expect(await run(['--' + MARK], (line) => lines.push(line))).toBe(2);
    expect(await run(['--v1', MARK], (line) => lines.push(line))).toBe(2);
    expect(lines.join()).not.toContain(MARK);
  });
});

describe('compareAnswers', () => {
  const v1 = (row: object) => json({ data: { stories: [row] } });

  it('stops at a different status or content type, not at structure', () => {
    expect(
      compareAnswers('stories', json({ a: 1 }), json({ a: 2 }, 404))
    ).toMatchObject([{ step: 'status' }]);
    expect(
      compareAnswers('stories', json({ a: 1 }), {
        ...json({ a: 2 }),
        contentType: 'text/html',
      })
    ).toMatchObject([{ step: 'content-type' }]);
    expect(
      compareAnswers('stories', json({ a: 1, b: 1 }), json({ a: 2 }))
    ).toMatchObject([
      { step: 'value', path: 'a' },
      { step: 'structure', path: 'b' },
    ]);
  });

  it('calls a row written after the copy changed, and no other', () => {
    const before = story(1);
    const after = { ...before, updatedAt: '2026-07-01T00:00:00.000Z' };
    const verdicts = (row: object) =>
      compareAnswers('stories', v1({ ...row, title: 'new' }), v1(before), {
        capturedAt: CAPTURED,
      })
        .filter((d) => d.path === 'data.stories[].title')
        .map((d) => d.verdict);
    expect(verdicts(after)).toEqual(['changed']);
    expect(verdicts(before)).toEqual(['unexplained']);
    // A nested row with no updatedAt cannot be placed.
    const nested = (name: string) =>
      v1({ ...after, places: [{ id: 9, name }] });
    expect(
      compareAnswers('story', nested('a'), nested('b'), {
        capturedAt: CAPTURED,
      }).map((d) => d.verdict)
    ).toEqual(['unexplained']);
  });

  it('reports a row added after the copy as changed, reordering as not', () => {
    const list = (...rows: object[]) => json({ data: { stories: rows } });
    const added = { ...story(2), createdAt: '2026-07-01T00:00:00.000Z' };
    expect(
      compareAnswers('stories', list(added, story(1)), list(story(1)), {
        capturedAt: CAPTURED,
      }).map((d) => d.verdict)
    ).toEqual(['changed']);
    expect(
      compareAnswers(
        'stories',
        list(story(1), story(3)),
        list(story(3), story(1))
      )
    ).toMatchObject([{ kind: 'order', verdict: 'unexplained' }]);
  });

  it('allows a 404 place only when the caller knows it has no story', () => {
    const answers = [json({}), json({}, 404)] as const;
    const verdict = (placeHasPublicStory?: boolean) =>
      compareAnswers('place', ...answers, { placeHasPublicStory })[0]!.verdict;
    expect(verdict()).toBe('unexplained');
    expect(verdict(true)).toBe('unexplained');
    expect(verdict(false)).toBe('allowed');
    expect(
      compareAnswers('story', ...answers, { placeHasPublicStory: false })[0]!
        .verdict
    ).toBe('unexplained');
  });

  it('allows the 0,0 point of a place without coordinates, and no other', () => {
    const point = (coordinates: unknown, id = 5) => ({
      type: 'Feature',
      id,
      geometry: { type: 'Point', coordinates },
      properties: PROPERTIES,
    });
    const place = (...points: object[]) => ({ data: { id: 5, points } });
    const zero = place(point([0, 0]));
    const count = (
      v1: object,
      v2: object,
      placeHasCoordinates: boolean | undefined = false,
      route: Parameters<typeof compareAnswers>[0] = 'place'
    ) =>
      compareAnswers(route, json(v1), json(v2), {
        placeHasCoordinates,
      }).filter((d) => d.verdict === 'unexplained').length;
    expect(count(zero, place())).toBe(0);
    // A real place at 0,0, or one nobody knows about.
    expect(count(zero, place(), true)).toBe(1);
    expect(compareAnswers('place', json(zero), json(place()))[0]!.verdict).toBe(
      'unexplained'
    );
    // One missing coordinate, which V1 sends as 0 beside the other.
    expect(count(place(point([0, 5])), place())).toBe(1);
    expect(count(place(point([-60.5, 0])), place())).toBe(1);
    expect(count(place(point([0, 0, 0])), place())).toBe(1);
    expect(count(place(point(['0.0', '0.0'])), place())).toBe(1);
    expect(count(place(point([null, null])), place())).toBe(1);
    // Not the point that Rails sends.
    for (const properties of [{}, [], null, { name: 'P' }])
      expect(count(place({ ...point([0, 0]), properties }), place())).toBe(1);
    // Another place's point, a second point, and the reverse.
    expect(count(place(point([0, 0], 6)), place())).toBe(1);
    expect(count(place(point([0, 0]), point([1, 1], 6)), place())).toBe(1);
    expect(count(place(), zero)).toBe(1);
    // V2 has a point, but elsewhere.
    expect(count(zero, place(point([1, 0])))).toBe(1);
    // Lists of points: V1 leaves the place out of them.
    for (const route of ['community', 'stories', 'story'] as const)
      expect(count(zero, place(), false, route)).toBe(1);
  });

  it('allows a repeated place only when nothing else is missing', () => {
    const places = (...ids: number[]) =>
      json({ data: { places: ids.map((id) => ({ id })) } });
    expect(
      compareAnswers('story', places(1, 1, 2), places(1, 2))
    ).toMatchObject([{ reason: 'duplicateEdge', verdict: 'allowed' }]);
    expect(
      compareAnswers('story', places(1, 1, 2), places(1)).some(
        (d) => d.verdict === 'unexplained'
      )
    ).toBe(true);
  });

  it('keeps fingerprints stable and free of lengths and field content', () => {
    const [short] = compareAnswers('story', json({ t: 'a' }), json({ t: 'b' }));
    const [long] = compareAnswers(
      'story',
      json({ t: 'aaaa' }),
      json({ t: 'bb' })
    );
    expect(fingerprint(short!)).toBe(fingerprint(long!));
    expect(fingerprint(short!)).toBe('e3078b80b737');
    const [keyed] = compareAnswers(
      'story',
      json({ [MARK + ' x']: 1 }),
      json({})
    );
    expect(keyed!.path).toBe('?');
  });

  it('has a narrow rule for every allowed difference', () => {
    expect([...new Set(RULES.map((r) => r.reason))].sort()).toEqual(
      Object.keys({ ...ALLOWED, ...DOCUMENTED }).sort()
    );
    for (const rule of RULES) {
      expect(rule.kind).toBeDefined();
      for (const [route, paths] of Object.entries(rule.paths))
        for (const path of paths)
          expect(path !== '' || route === 'place').toBe(true);
    }
  });
});

describe('review findings', () => {
  const LATER = '2026-07-01T00:00:00.000Z';
  const V1 = 'http://v1.test';
  const V2 = 'http://v2.test';
  const blob = (name: string) => `${V1}/rails/active_storage/blobs/x/${name}`;
  const served = (slug = 'c', origin = V2) =>
    `${origin}/v2/public/communities/${slug}/media/${UUID}`;
  const compare = (
    route: Parameters<typeof compareAnswers>[0],
    a: unknown,
    b: unknown,
    options: Parameters<typeof compareAnswers>[3] = {}
  ) =>
    compareAnswers(route, json(a), json(b), {
      capturedAt: CAPTURED,
      community: 'c',
      v2Origin: V2,
      ...options,
    });
  const verdicts = (...args: Parameters<typeof compare>) =>
    compare(...args).map((d) => d.verdict);
  const open = (...args: Parameters<typeof compare>) =>
    compare(...args).filter((d) => d.verdict === 'unexplained');

  it('counts a length difference in every row', () => {
    const rows = (...types: string[][]) => ({
      data: {
        stories: types.map((mediaContentTypes, i) => ({
          id: i,
          mediaContentTypes,
        })),
      },
    });
    expect(
      open('stories', rows(['image'], ['audio']), rows([], []))
    ).toHaveLength(2);
  });

  it('never excuses fields, types or createdAt by updatedAt', () => {
    const card = (more: object) => ({
      data: [{ slug: 'c', updatedAt: LATER, name: 'a', ...more }],
    });
    for (const [a, b] of [
      [{ extraOne: 1 }, {}],
      [{}, { leaked: 1 }],
      [{ description: 'x' }, { description: null }],
      [{ createdAt: 'a' }, { createdAt: 'b' }],
    ])
      expect(verdicts('communities', card(a!), card(b!))).toEqual([
        'unexplained',
      ]);
    expect(
      verdicts('communities', card({ name: 'a' }), card({ name: 'b' }))
    ).toEqual(['changed']);
    const media = (url: string) => card({ displayImage: url });
    expect(
      verdicts('communities', media(blob('a')), media(served('other')))
    ).toEqual(['unexplained']);
  });

  it('explains a missing row only by a later createdAt', () => {
    const list = (...rows: object[]) => ({ data: { stories: rows } });
    const edited = { ...story(2), updatedAt: LATER };
    const added = { ...edited, createdAt: LATER };
    expect(verdicts('stories', list(story(1), edited), list(story(1)))).toEqual(
      ['unexplained']
    );
    expect(verdicts('stories', list(story(1), added), list(story(1)))).toEqual([
      'changed',
    ]);
  });

  it('withholds Mapbox settings only as expected', () => {
    const card = (token: string | null, style: string | null) => ({
      data: [
        {
          slug: 'c',
          mapConfig: { mapboxAccessToken: token, mapboxStyle: style },
        },
      ],
    });
    const lost = (
      token: string,
      style: string,
      options: Parameters<typeof compare>[3] = {}
    ) =>
      open('communities', card(token, style), card(null, null), options).length;
    const own = 'mapbox://styles/example';
    expect(lost('pk.a', own)).toBe(2);
    expect(lost('pk.a', own, { mapboxExposed: { c: true } })).toBe(2);
    expect(lost('pk.a', own, { mapboxExposed: { c: false } })).toBe(0);
    expect(lost('sk.a', own)).toBe(0);
  });

  it('knows each form of the Rails default style', () => {
    const card = (style: string | null) => ({
      data: [
        {
          slug: 'c',
          mapConfig: { mapboxAccessToken: null, mapboxStyle: style },
        },
      ],
    });
    const lost = (style: string, v1DefaultStyle?: string) =>
      open('communities', card(style), card(null), { v1DefaultStyle }).length;
    expect(lost('https://api.protomaps.com/tiles/v3.json?key=k')).toBe(0);
    expect(lost('http://tiles.local/style.json')).toBe(1);
    expect(
      lost('http://tiles.local/style.json', 'http://tiles.local/style.json')
    ).toBe(0);
  });

  it('wants the V2 origin and the requested community in media URLs', () => {
    const photo = (url: string) => ({ data: { placenameAudio: url } });
    const count = (url: string) =>
      open('place', photo(blob('a')), photo(url)).length;
    expect(count(served())).toBe(0);
    expect(count(served('other'))).toBe(1);
    expect(count(served('c', 'http://elsewhere.test'))).toBe(1);
  });

  it('keeps a lost row and a leaked row apart', () => {
    const list = (...ids: number[]) => ({
      data: { stories: ids.map(story) },
    });
    const [lost] = compare('stories', list(1, 2), list(1));
    const [leaked] = compare('stories', list(1), list(1, 2));
    expect(fingerprint(lost!)).not.toBe(fingerprint(leaked!));
    expect(
      compare('stories', list(1, 2), list(1, 3)).map((d) => fingerprint(d))
    ).toHaveLength(2);
  });

  it('matches filters by category and value', () => {
    const filters = (...values: string[]) => ({
      data: {
        filters: values.map((value) => ({
          category: 'topic',
          value,
          label: value,
        })),
      },
    });
    expect(
      compare('community', filters('a', 'b', 'c'), filters('b', 'c'))
    ).toMatchObject([{ kind: 'length', direction: 'missing' }]);
  });

  it('allows only the documented media conversions', () => {
    const media = (contentType: string) => ({
      data: { media: [{ contentType }] },
    });
    const count = (a: string, b: string) =>
      open('story', media(a), media(b)).length;
    expect(count('image/svg+xml', 'image/png')).toBe(0);
    expect(count('video/mpeg', 'video/webm')).toBe(0);
    expect(count('audio/mpeg', 'video/webm')).toBe(1);
  });

  it('allows a null preview for video and PDF only', () => {
    const row = (type: string, mediaPreviewUrl: string | null) => ({
      data: {
        stories: [{ id: 1, mediaContentTypes: [type], mediaPreviewUrl }],
      },
    });
    const count = (type: string) =>
      open('stories', row(type, blob('p')), row(type, null)).length;
    expect(count('video')).toBe(0);
    expect(count('pdf')).toBe(0);
    expect(count('image')).toBe(1);
  });

  it('allows only the documented point and title orders', () => {
    const points = (...ids: number[]) => ({
      data: { points: ids.map((id) => ({ id })) },
    });
    expect(open('community', points(2, 1), points(1, 2))).toEqual([]);
    expect(open('community', points(1, 2), points(2, 1))).toHaveLength(1);
    expect(open('community', points(3, 2, 1), points(1, 2))).toHaveLength(1);
    const titled = (sort_by: string, ...titles: string[]) => ({
      data: {
        stories: titles.map((title) => ({ id: title.codePointAt(0), title })),
      },
      meta: { nextPageMeta: { sort_by, sort_dir: 'asc' } },
    });
    const order = (by: string, a: string[], b: string[]) =>
      open('stories', titled(by, ...a), titled(by, ...b)).length;
    expect(order('title', ['z', 'ñ'], ['ñ', 'z'])).toBe(0);
    expect(order('title', ['ñ', 'z'], ['z', 'ñ'])).toBe(1);
    expect(order('created_at', ['z', 'ñ'], ['ñ', 'z'])).toBe(1);
  });

  it('samples media by field, converted types always, and says how many', async () => {
    const lines: string[] = [];
    const extra = (body: Json, side: Side) => {
      body.data.media = [1, 2, 3].map((n) => ({
        contentType:
          n === 3
            ? side === 'v1'
              ? 'image/svg+xml'
              : 'image/png'
            : 'image/png',
        // Only the third V1 file name says it is a type V2 converts.
        url:
          side === 'v1' && n < 3
            ? media(side, 'm' + n).replace(/svg$/, 'png')
            : media(side, 'm' + n),
      }));
    };
    world = {
      ...same,
      change: (side, path, body) => {
        if (path === '/communities/c/stories/1') extra(body, side);
        return body;
      },
      mediaType: () => 'image/png',
    };
    const dir = await mkdtemp(join(tmpdir(), 'shadow-'));
    await run(
      [
        ...['--v1', origins.v1, '--v2', origins.v2, '--community', 'c'],
        ...['--captured-at', CAPTURED.toISOString(), '--delay-ms', '0'],
        ...['--out', join(dir, 'r'), '--media-samples', '1'],
      ],
      (line) => lines.push(line)
    );
    expect(lines).toContain(
      'media /api/communities/:slug/stories/:id data.media[].url: sampled 2/3'
    );
  });

  it('counts stories that Rails does not list', async () => {
    const result = await cli({
      change: (_side, path, body) => {
        if (path === '/communities/c') body.data.storiesCount = 5;
        return body;
      },
    });
    expect(result.lines).toContain(
      'coverage gap: 2 stories not listed, community#1'
    );
  });

  it('runs the golden contract when the allowlist changes', async () => {
    const workflow = await readFile(
      '.github/workflows/rails-migration-contract.yml',
      'utf8'
    );
    expect(workflow.match(/'scripts\/shadow\/allowed\.ts'/g)).toHaveLength(2);
  });
});

describe('credential leaks (SPEC 6.6)', () => {
  const PUBLIC = 'pk.eyJ' + MARK;
  const SECRET = 'sk.eyJ' + MARK;
  const card = (token: string | null, style: string | null, more = {}) => ({
    data: [
      {
        slug: 'c',
        mapConfig: { mapboxAccessToken: token, mapboxStyle: style },
        ...more,
      },
    ],
  });
  const leaked = (
    v1: unknown,
    v2: unknown,
    mapboxExposed?: Record<string, boolean>
  ) =>
    compareAnswers('communities', json(v1), json(v2), {
      mapboxExposed,
    }).filter((d) => d.kind === 'leak');

  it('reports what a hidden community serves, though V1 serves it too', () => {
    const both = card(PUBLIC, 'mapbox://styles/a/b');
    const found = leaked(both, both, { c: false });
    expect(found.map((d) => [d.path, d.verdict])).toEqual([
      ['data[].mapConfig.mapboxAccessToken', 'unexplained'],
      ['data[].mapConfig.mapboxStyle', 'unexplained'],
    ]);
    expect(JSON.stringify(found)).not.toContain(MARK);
    expect(leaked(both, both, { c: true })).toEqual([]);
    expect(leaked(both, both)).toEqual([]);
    // A token elsewhere than in its own field.
    const url = card(null, null, {
      u: `https://t.test/?access_token=${PUBLIC}`,
    });
    expect(leaked(url, url, { c: false })).toHaveLength(1);
  });

  it.each([undefined, { c: true }, { c: false }])(
    'reports a secret token in V2 whatever the flags: %o',
    (flags) => {
      for (const body of [
        card('sk.short', null),
        card(null, null, { u: `https://t.test/?access_token=${SECRET}` }),
        card(null, null, { description: `key ${SECRET}` }),
      ])
        expect(leaked(body, body, flags).length).toBeGreaterThan(0);
    }
  );

  it('reports a leak beside earlier differences, apart from a lost token', () => {
    const both = card(SECRET, null);
    for (const other of [json({}, 404), json({ data: [{}] })])
      expect(
        compareAnswers('communities', other, json(both)).map((d) => d.kind)
      ).toContain('leak');
    const [leak] = leaked(both, both);
    const lost = compareAnswers(
      'communities',
      json(both),
      json(card(null, null))
    );
    expect(lost.map(fingerprint)).not.toContain(fingerprint(leak!));
  });

  const exposing: Partial<World> = {
    change: (_side, path, body) => {
      if (path === '/communities/c') body.data.mapConfig.token = PUBLIC;
      return body;
    },
  };

  it('fails the run for a hidden community', async () => {
    const result = await cli(exposing, ['c'], ['--mapbox-hidden', 'c']);
    expect(result.code).toBe(1);
    expect(result.unexplained.map((r) => r.kind)).toContain('leak');
  });

  it('checks V2 even when V1 did not answer', async () => {
    const result = await cli({
      status: (s, p) =>
        s === 'v1' && p === '/communities/c' ? 500 : undefined,
      change: (_side, path, body) => {
        if (path === '/communities/c') body.data.description = SECRET;
        return body;
      },
    });
    expect(result.unexplained.map((r) => r.kind)).toContain('leak');
  });
});

describe('second review findings', () => {
  const V1 = 'http://v1.test';
  const V2 = 'http://v2.test';
  const OTHER = UUID.replace(/6$/, '7');
  const served = (id = UUID) => `${V2}/v2/public/communities/c/media/${id}`;
  const unexplained = (
    route: Parameters<typeof compareAnswers>[0],
    a: unknown,
    b: unknown,
    options: Parameters<typeof compareAnswers>[3] = {}
  ) =>
    compareAnswers(route, json(a), json(b), {
      community: 'c',
      v2Origin: V2,
      ...options,
    }).filter((d) => d.verdict === 'unexplained');

  /** Story details with media; `file` names the V2 file of each V1 blob. */
  const stories = (
    byStory: Record<number, Array<[blob: string, file: string]>>,
    contentType = 'audio/mpeg',
    kind = 'blobs'
  ): Partial<World> => ({
    change: (side, path, body) => {
      const list = byStory[Number(path.split('/stories/')[1])];
      if (list)
        body.data.media = list.map(([blob, file]) => ({
          contentType,
          url:
            side === 'v1'
              ? media(side, blob)
                  .replace('/blobs/', `/${kind}/`)
                  .replace(/svg$/, 'bin')
              : media(side, file),
        }));
      return body;
    },
    mediaType: () => contentType,
  });
  const kinds = (result: Awaited<ReturnType<typeof cli>>) =>
    result.unexplained.map((r) => r.kind);
  const unproven =
    /media identity: \d+ files byte-compared, [1-9]\d* not proven/;

  it('wants each V2 blob to be the file in its URL', () => {
    const story = (blob: unknown, url: string) => ({
      data: { media: [{ blob, url }] },
    });
    const v1 = story(7, `${V1}/rails/active_storage/blobs/a/f`);
    expect(unexplained('story', v1, story(UUID, served()))).toEqual([]);
    expect(unexplained('story', v1, story(OTHER, served()))).toMatchObject([
      { kind: 'mapping', path: 'data.media[].blob' },
    ]);
  });

  it.each<[string, Partial<World>]>([
    [
      'two V1 blobs to one V2 file',
      stories({ 1: [['a', 'a']], 2: [['b', 'a']] }),
    ],
    [
      'one V1 blob to two V2 files',
      stories({ 1: [['a', 'a']], 2: [['a', 'b']] }),
    ],
  ])('fails on %s', async (_name, changes) => {
    expect(kinds(await cli(changes))).toContain('mapping');
  });

  it('maps blobs to files within one community', () => {
    const map = mediaMapping();
    const pair = (community: string, file: string) => ({
      community,
      path: 'data.media[].url',
      v1: `${V1}/rails/active_storage/blobs/a/f`,
      v2: served(file),
    });
    expect(map('story', pair('c', UUID))).toBeUndefined();
    expect(map('story', pair('d', OTHER))).toBeUndefined();
    expect(map('story', pair('c', OTHER))).toMatchObject({ kind: 'mapping' });
  });

  it('compares the bytes of sampled files, printing neither', async () => {
    const two = stories({ 1: [['a', 'a']], 2: [['b', 'b']] });
    const result = await cli({
      ...two,
      mediaBody: (side, name) =>
        side === 'v2' && name === 'a' ? MARK + 'b' : MARK + name,
    });
    expect(result.unexplained).toMatchObject([
      { kind: 'bytes', v1: { type: 'bytes' }, v2: { type: 'bytes' } },
    ]);
    expect(Object.keys(result.unexplained[0].v1)).toEqual(['type']);
  });

  it('notices a swapped media order when the files differ in bytes', async () => {
    // V2 serves the two files in the opposite positions. Each URL pair at a
    // position is sampled, so their different bytes are a difference; with
    // one shared PNG for every blob the hashes would have matched.
    const swapped = stories({
      1: [
        ['a', 'b'],
        ['b', 'a'],
      ],
    });
    const result = await cli({
      ...swapped,
      mediaBody: (_side, name) => MARK + name,
    });
    expect(kinds(result)).toContain('bytes');
  });

  it('counts the files whose identity it cannot prove', async () => {
    const variant = stories(
      { 1: [['a', 'a']] },
      'image/png',
      'representations'
    );
    const result = await cli({
      ...variant,
      mediaBody: (side, name) => (name === 'a' ? side : 'x'),
    });
    expect(result.unexplained).toEqual([]);
    expect(result.lines.join('\n')).toMatch(unproven);
  });

  it('samples both V2 files of one V1 URL', async () => {
    const result = await cli(stories({ 1: [['a', 'a']], 2: [['a', 'b']] }));
    expect(result.lines).toContain(
      'media /api/communities/:slug/stories/:id data.media[].url: sampled 2/2'
    );
  });

  it('keeps a bug of one sort or filter apart from another', async () => {
    const result = await cli({
      change: (side, path, body, query) => {
        const hit = query.get('sort_by') === 'title' || query.has('topic[]');
        if (side === 'v2' && path === '/communities/c/stories' && hit)
          body.meta.total += 0.5;
        return body;
      },
    });
    const found = result.unexplained.filter((r) => r.path === 'meta.total');
    expect(new Set(found.map((r) => r.query))).toEqual(
      new Set(['sort=title asc', 'sort=title desc', 'filter=topic'])
    );
    expect(new Set(found.map((r) => r.fingerprint)).size).toBe(3);
    expect(result.lines.join('\n')).toContain('filter=topic');
  });

  it('takes octet-stream for SVG only when the V1 payload says SVG', async () => {
    const svg = (contentType: string): Partial<World> => ({
      ...stories({ 1: [['a', 'a']] }, contentType),
      change: (side, path, body) => {
        if (path === '/communities/c/stories/1')
          body.data.media = [
            {
              contentType:
                side === 'v2' && contentType === 'image/svg+xml'
                  ? 'image/png'
                  : contentType,
              url: media(side, 'a'),
            },
          ];
        return body;
      },
      mediaType: (side, name) =>
        name !== 'a'
          ? same.mediaType(side, name)
          : side === 'v1'
            ? 'application/octet-stream'
            : 'image/png',
    });
    expect((await cli(svg('image/svg+xml'))).unexplained).toEqual([]);
    expect(kinds(await cli(svg('image/png')))).toContain('content-type');
  });

  it('wants 200 on both sides for every id it was given', async () => {
    const result = await cli({
      status: (_s, p) => (p === '/communities/c/stories/2' ? 404 : undefined),
    });
    expect(result.code).toBe(1);
    expect(result.lines.join('\n')).toContain(
      'failed v1 unexpected-status /api/communities/:slug/stories/:id community#1 id=2'
    );
  });

  it('refuses an exposure flag for a community it does not compare', async () => {
    for (const flag of ['--mapbox-hidden', '--mapbox-exposed']) {
      const lines: string[] = [];
      const code = await run(
        [
          ...['--v1', origins.v1, '--v2', origins.v2, '--community', 'c'],
          ...['--captured-at', CAPTURED.toISOString(), '--out', 'unused'],
          ...[flag, MARK],
        ],
        (line) => lines.push(line)
      );
      expect(code).toBe(2);
      expect(lines.join()).not.toContain(MARK);
    }
    expect(seen).toEqual([]);
    expect((await cli()).lines).toContain(
      'mapbox exposure not stated: 1 communities'
    );
  });

  it('withholds only a mapbox:// or default style', () => {
    const card = (style: string | null) => ({
      data: [
        {
          slug: 'c',
          mapConfig: { mapboxAccessToken: 'pk.a', mapboxStyle: style },
        },
      ],
    });
    const lost = (style: string) =>
      unexplained('communities', card(style), card(null), {
        mapboxExposed: { c: false },
      }).filter((d) => d.path.endsWith('mapboxStyle')).length;
    expect(lost('mapbox://styles/a/b')).toBe(0);
    expect(lost('https://tiles.example/style.json')).toBe(1);
  });

  it('judges the second pair of map credentials like the first', () => {
    const card = (
      token: string | null,
      style: string | null,
      first: string | null = token
    ) => ({
      data: [
        {
          slug: 'c',
          mapConfig: {
            mapboxAccessToken: first,
            mapboxStyle: style,
            mapboxStyleUrl: style,
            mapboxStyleAccessToken: token,
          },
        },
      ],
    });
    const paths = (v1: unknown, v2: unknown, exposed: boolean) =>
      unexplained('communities', v1, v2, { mapboxExposed: { c: exposed } })
        .map((d) => d.path)
        .filter((path) => /mapboxStyle(Url|AccessToken)$/.test(path));
    const both = [
      'data[].mapConfig.mapboxStyleUrl',
      'data[].mapConfig.mapboxStyleAccessToken',
    ];
    const sorted = [...both].sort();
    const shown = card('pk.a', 'mapbox://styles/a/b');
    // Withheld: explained. Lost although exposed: not.
    expect(paths(shown, card(null, null), false)).toEqual([]);
    expect(paths(shown, card(null, null), true).sort()).toEqual(sorted);
    // Shown although withheld: a leak, also when V1 shows the same.
    expect(paths(shown, shown, false).sort()).toEqual(sorted);
    expect(paths(shown, shown, true)).toEqual([]);
    // The same for an https style, which no token marks.
    const https = card('pk.a', 'https://tiles.example/style.json');
    expect(paths(https, card(null, null), false)).toEqual([]);
    expect(paths(https, card(null, null), true).sort()).toEqual(sorted);
    const bare = card(null, 'https://tiles.example/style.json');
    expect(paths(bare, bare, false)).toEqual([both[0]]);
    // Without a public token V2 has no pair to send. Spaces around one do not
    // count: V2 trims it.
    expect(paths(bare, card(null, null), true)).toEqual([]);
    const padded = card(' pk.a ', 'mapbox://styles/a/b');
    expect(paths(padded, card(null, null), true).sort()).toEqual(sorted);
    // The token of this pair decides, not that of the first pair.
    const split = card('pk.a', 'mapbox://styles/a/b', null);
    expect(paths(split, card('pk.a', null, null), true)).toEqual([both[0]]);
  });

  it('wants each filter category in one block', () => {
    const filters = (...names: string[]) => ({
      data: {
        filters: names.map((name) => ({
          category: name[0],
          value: name,
          label: name,
        })),
      },
    });
    expect(
      unexplained('community', filters('a2', 'a1'), filters('a1', 'a2'))
    ).toEqual([]);
    expect(
      unexplained(
        'community',
        filters('a1', 'a2', 'b1'),
        filters('a1', 'b1', 'a2')
      )
    ).toHaveLength(1);
  });

  it.each([
    ['url', `${V1}/rails/active_storage/blobs/a/f`],
    ['contentType', 'image/svg+xml'],
    ['contentType', 'video/mpeg'],
  ])('reports an unmigrated %s that V1 serves too: %s', (key, value) => {
    const body = { data: { media: [{ [key]: value }] } };
    expect(unexplained('story', body, body)).toMatchObject([
      { kind: 'unmigrated', path: `data.media[].${key}` },
    ]);
  });
});

describe('third review findings', () => {
  const serving = (v1: string, v2: string): Partial<World> => ({
    mediaType: (side) => (side === 'v1' ? v1 : v2),
  });
  const media50 = (result: Awaited<ReturnType<typeof cli>>) =>
    result.unexplained.filter((r) => r.route === 'media');

  // The point photo has no contentType in the payload and an .svg name.
  it.each(['image/svg+xml', 'video/mpeg'])(
    'reports %s served by V2, though V1 serves it too',
    async (type) => {
      const found = media50(await cli(serving(type, type)));
      expect(found).toContainEqual(
        expect.objectContaining({
          kind: 'unmigrated',
          path: 'data.points[].properties.photo',
          v2: { type },
        })
      );
    }
  );

  it('wants the converted type of a file known by name', async () => {
    const octet = 'application/octet-stream';
    expect(media50(await cli(serving(octet, octet)))).toContainEqual(
      expect.objectContaining({ kind: 'content-type' })
    );
    expect(media50(await cli(serving(octet, 'image/png')))).toEqual([]);
  });

  it('hashes an audio file whatever its name says', async () => {
    const result = await cli({
      change: (side, path, body) => {
        if (path === '/communities/c/stories/1')
          body.data.media = [
            {
              contentType: 'audio/mpeg',
              url:
                side === 'v1'
                  ? media(side, 'a').replace(/svg$/, 'mpeg')
                  : media(side, 'a'),
            },
          ];
        return body;
      },
      mediaType: (side, name) =>
        name === 'a' ? 'audio/mpeg' : same.mediaType(side, name),
      mediaBody: (side, name) => (name === 'a' ? side : 'x'),
    });
    expect(media50(result)).toMatchObject([{ kind: 'bytes' }]);
  });

  it('does not compare the bytes of a file only its served type shows converted', async () => {
    // The point photo: a V1 blob URL, no contentType, SVG on V1, PNG on V2.
    const result = await cli({ mediaBody: (side) => side });
    expect(result.lines[0]).toMatch(/media checked: [1-9]/);
    expect(media50(result)).toEqual([]);
  });

  it('counts the communities V1 lists that were not passed', async () => {
    const result = await cli({
      change: (_side, path, body) => {
        if (path === '/communities' && body.data.length === 1)
          body.data.push({ ...body.data[0], slug: MARK });
        return body;
      },
    });
    expect(result.lines).toContain(
      'listed by V1 but not compared: 1 communities'
    );
  });
});

describe('a story V2 does not have', () => {
  /** V1 lists and serves story 2; the copy behind V2 lacks it. */
  const lacking = (
    createdAt: string | undefined,
    v2Status = 404
  ): Partial<World> => ({
    change: (side, path, body, query) => {
      if (path !== '/communities/c/stories') return body;
      if (side === 'v1') {
        for (const row of body.data.stories)
          if (row.id === 2) row.createdAt = createdAt;
        return body;
      }
      const limit = Number(query.get('limit'));
      const offset = Number(query.get('offset'));
      const rows = [1, 3].map(story);
      body.data.stories = rows.slice(offset, offset + limit);
      body.meta = { total: 2, hasNextPage: offset + limit < 2 };
      return body;
    },
    status: (side, path) =>
      side === 'v2' && path === '/communities/c/stories/2'
        ? v2Status
        : undefined,
  });
  const detail = (result: Awaited<ReturnType<typeof cli>>) =>
    result.records.filter((r) => r.route === 'story' && r.request.id === 2);
  const failed = (result: Awaited<ReturnType<typeof cli>>) =>
    result.lines.filter((l) => l.startsWith('failed') && l.endsWith('id=2'));

  it('is changed when V1 lists it as created after the copy', async () => {
    const result = await cli(lacking('2026-07-01T00:00:00.000Z'));
    expect(detail(result)).toMatchObject([
      { kind: 'status', verdict: 'changed' },
    ]);
    expect(failed(result)).toEqual([]);
  });

  it.each([
    ['created before the copy', '2026-01-01T00:00:00.000Z'],
    ['with no creation time', undefined],
    ['with an unreadable creation time', 'soon'],
  ])('fails when %s', async (_name, createdAt) => {
    const result = await cli(lacking(createdAt));
    expect(detail(result)).toMatchObject([
      { kind: 'status', verdict: 'unexplained' },
    ]);
    expect(failed(result).join()).toContain('unexpected-status');
  });

  it('still fails when V2 errors on a new story', async () => {
    const result = await cli(lacking('2026-07-01T00:00:00.000Z', 500));
    expect(failed(result).join()).toContain('failed v2 server-error');
    expect(result.code).toBe(1);
  });
});

describe('first real differences (#433)', () => {
  const EARLY = '2026-01-01T00:00:00.000Z';
  const unexplained = (
    route: Parameters<typeof compareAnswers>[0],
    a: unknown,
    b: unknown,
    options: Parameters<typeof compareAnswers>[3] = {}
  ) =>
    compareAnswers(route, json(a), json(b), options).filter(
      (d) => d.verdict === 'unexplained'
    );

  it('takes a NULL language as empty, and nothing else', () => {
    const list = (row: object) => ({ data: { stories: [{ id: 1, ...row }] } });
    const detail = (row: object) => ({ data: { id: 1, ...row } });
    for (const [route, wrap] of [
      ['stories', list],
      ['story', detail],
    ] as const) {
      const count = (a: object, b: object) =>
        unexplained(route, wrap(a), wrap(b)).length;
      expect(count({ language: null }, { language: '' })).toBe(0);
      expect(count({ language: '' }, { language: null })).toBe(1);
      expect(count({ language: null }, { language: 'x' })).toBe(1);
      expect(count({ title: null }, { title: '' })).toBe(1);
    }
  });

  it('takes speakers in id order', () => {
    const story = (...ids: number[]) => ({
      data: { speakers: ids.map((id) => ({ id })) },
    });
    expect(unexplained('story', story(3, 1, 2), story(1, 2, 3))).toEqual([]);
    expect(unexplained('story', story(3, 1, 2), story(2, 1, 3))).toHaveLength(
      1
    );
    expect(unexplained('story', story(1, 2), story(1, 3))).not.toEqual([]);
  });

  it('moves only tied rows in a date sort', () => {
    const list = (sort_dir: string, ...rows: Array<[number, string]>) => ({
      data: { stories: rows.map(([id, createdAt]) => ({ id, createdAt })) },
      meta: { nextPageMeta: { sort_by: 'created_at', sort_dir } },
    });
    const later = '2026-02-01T00:00:00.000Z';
    const v1 = list('desc', [9, later], [1, EARLY], [2, EARLY]);
    const count = (...rows: Array<[number, string]>) =>
      unexplained('stories', v1, list('desc', ...rows)).length;
    expect(count([9, later], [2, EARLY], [1, EARLY])).toBe(0);
    expect(count([2, EARLY], [9, later], [1, EARLY])).toBe(1);
  });

  const option = (value: string) => ({
    category: 'topic',
    value,
    label: value,
  });
  const show = (...values: string[]) => ({
    data: { filters: values.map(option) },
  });
  const gone = (value: string) => JSON.stringify(['topic', value]);

  it('drops a filter option only when V1 lists nothing for it', () => {
    const count = (a: string[], b: string[], empty?: string[]) =>
      unexplained('community', show(...a), show(...b), {
        emptyOptions: empty && new Set(empty.map(gone)),
      }).length;
    expect(count(['a', 'b'], ['a'], ['b'])).toBe(0);
    expect(count(['a', 'b'], ['a'])).toBe(1);
    expect(count(['a', 'b', 'c'], ['a'], ['b'])).toBe(1);
    expect(count(['a'], ['a', 'b'], ['b'])).toBe(1);
    // Same length: the lost option is excused, the new one is not.
    expect(count(['a', 'b'], ['a', 'c'], ['b'])).toBe(1);
  });

  const GONE = 'gone' + MARK;
  /** V1 offers one more topic than V2. */
  const oneMore = (v1ListIsEmpty: boolean): Partial<World> => ({
    change: (side, path, body, query) => {
      if (path === '/communities/c' && side === 'v1')
        body.data.filters.push({ category: 'topic', value: GONE, label: GONE });
      if (v1ListIsEmpty && query.getAll('topic[]').includes(GONE)) {
        body.data = { points: [], stories: [] };
        body.meta = { total: 0, hasNextPage: false };
      }
      return body;
    },
  });
  const onFilters = (result: Awaited<ReturnType<typeof cli>>) =>
    result.records.filter((r) => r.path.startsWith('data.filters'));

  it('asks V1 for the list of a missing option', async () => {
    const empty = await cli(oneMore(true), ['c'], ['--media-samples', '0']);
    expect(onFilters(empty)).toMatchObject([{ verdict: 'allowed' }]);
    expect(empty.unexplained).toEqual([]);
    const listed = await cli(oneMore(false));
    expect(onFilters(listed)).toMatchObject([{ verdict: 'unexplained' }]);
  });

  /** Three tied stories: V1 in any order, V2 by id unless told otherwise. */
  const ordered = (v2?: number[], v1 = [1, 3, 2]): Partial<World> => ({
    change: (side, path, body, query) => {
      if (path !== '/communities/c/stories') return body;
      const limit = Number(query.get('limit'));
      const offset = Number(query.get('offset'));
      const asc = query.get('sort_dir') === 'asc';
      const byId = asc ? [1, 2, 3] : [3, 2, 1];
      // Titles differ by id, so a title sort has no ties.
      const title = query.get('sort_by') === 'title';
      const ids = side === 'v1' ? (title ? byId : v1) : (v2 ?? byId);
      body.data.stories = ids.slice(offset, offset + limit).map(story);
      body.meta = {
        total: 3,
        hasNextPage: offset + limit < ids.length,
        nextPageMeta: {
          sort_by: query.get('sort_by') ?? 'created_at',
          sort_dir: query.get('sort_dir') ?? 'desc',
        },
      };
      return body;
    },
  });

  it('joins the pages before comparing a list', async () => {
    const result = await cli(ordered());
    expect(result.unexplained).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.records.map((r) => r.reason)).toContain('tieOrder');
  });

  it.each([
    ['lost', [3, 1]],
    ['extra', [4, 3, 2, 1]],
    ['doubled', [3, 2, 2, 1]],
    ['replaced by a second copy', [3, 2, 2]],
    ['out of its documented order', [1, 2, 3]],
  ])('still fails when a row is %s', async (_name, ids) => {
    const result = await cli(ordered(ids, [3, 2, 1]));
    expect(result.code).toBe(1);
    expect(
      result.unexplained.length +
        result.lines.filter((l) => l.startsWith('failed v2 paging')).length
    ).toBeGreaterThan(0);
  });

  it('reports a value beside a structure difference', () => {
    expect(
      unexplained('story', { data: { a: 1, b: 1 } }, { data: { a: 2 } }).map(
        (d) => d.path
      )
    ).toEqual(['data.a', 'data.b']);
  });

  it('keeps the 404 of a new story that a V2 list returned', async () => {
    const result = await cli({
      change: (side, path, body) => {
        if (side === 'v1' && path === '/communities/c/stories')
          for (const row of body.data.stories)
            if (row.id === 2) row.createdAt = '2026-07-01T00:00:00.000Z';
        return body;
      },
      status: (side, path) =>
        side === 'v2' && path === '/communities/c/stories/2' ? 404 : undefined,
    });
    expect(
      result.records.filter((r) => r.route === 'story' && r.kind === 'status')
    ).toMatchObject([{ verdict: 'unexplained' }]);
    expect(result.lines.join('\n')).toContain('unexpected-status');
  });
});

describe('community index order (#433)', () => {
  const late = '2026-03-01T00:00:00.000Z';
  const early = '2026-02-01T00:00:00.000Z';
  const list = (...cards: Array<[string, string]>) => ({
    data: cards.map(([slug, updatedAt]) => ({ slug, updatedAt })),
  });
  const v1 = list(['a', late], ['b', early], ['c', early]);
  const order = (...cards: Array<[string, string]>) =>
    compareAnswers('communities', json(v1), json(list(...cards)))
      .filter((d) => d.kind === 'order')
      .map((d) => d.reason ?? d.verdict);

  it('takes communities updated at the same time in any order', () => {
    expect(order(['a', late], ['c', early], ['b', early])).toEqual([
      'tieOrder',
    ]);
  });

  it('keeps any other order unexplained', () => {
    expect(order(['b', early], ['a', late], ['c', early])).toEqual([
      'unexplained',
    ]);
    // In order by V2's own times, which are not V1's.
    expect(order(['b', late], ['a', late], ['c', early])).toEqual([
      'unexplained',
    ]);
  });
});

describe('repeats, pages and ties (#442 review)', () => {
  const option = (value: string, label = value) => ({
    category: 'topic',
    value,
    label,
  });
  const filters = (...list: object[]) => ({ data: { filters: list } });
  const empty = (...values: string[]) => ({
    emptyOptions: new Set(values.map((v) => JSON.stringify(['topic', v]))),
  });
  const found = (
    route: Parameters<typeof compareAnswers>[0],
    a: unknown,
    b: unknown,
    options: Parameters<typeof compareAnswers>[3] = {}
  ) =>
    compareAnswers(route, json(a), json(b), options)
      .filter((d) => d.verdict === 'unexplained')
      .map((d) => [d.kind, d.path, d.direction].filter(Boolean).join(' '));

  it('compares options and reports the repeat beside them', () => {
    const [a, b, c, z] = ['a', 'b', 'c', 'z'].map((v) => option(v));
    expect(
      found('community', filters(a, b, c), filters(a, a), empty('b', 'c'))
    ).toEqual(['length data.filters missing', 'length data.filters extra']);
    expect(
      found(
        'community',
        filters(a, b, c),
        filters(option('a', 'x'), z, z),
        empty('b', 'c')
      )
    ).toEqual([
      'rows data.filters[] missing',
      'rows data.filters[] extra',
      'value data.filters[].label',
    ]);
    expect(found('community', filters(a, a, b), filters(a, b))).toEqual([
      'length data.filters missing',
    ]);
    // The same key twice under two labels is a repeat too.
    expect(
      found('community', filters(a, option('a', 'x')), filters(a))
    ).toEqual(['length data.filters missing']);
    expect(found('community', filters(a, a), filters(a, a))).toEqual([]);
    // Counting the repeat once must not let the rule excuse another loss.
    expect(
      found('community', filters(a, a, b), filters(a, z), empty('b'))
    ).toContain('rows data.filters[] missing');
  });

  it('does not take a repeated V2 place for a duplicated edge', () => {
    const places = (...ids: number[]) => ({
      data: { places: ids.map((id) => ({ id })) },
    });
    expect(found('story', places(1, 1, 2), places(1, 2))).toEqual([]);
    expect(found('story', places(1, 1, 2), places(9, 9))).not.toEqual([]);
  });

  it('takes a duplicated edge only for V1 rows that are the same', () => {
    const places = (...names: string[]) => ({
      data: { places: names.map((name) => ({ id: 1, name })) },
    });
    expect(found('story', places('A', 'A'), places('A'))).toEqual([]);
    expect(found('story', places('A', 'B'), places('A'))).toEqual([
      'length data.places missing',
    ]);
  });

  it('moves stories only among rows V1 dates alike', () => {
    const list = (...rows: Array<[number, string]>) => ({
      data: { stories: rows.map(([id, updatedAt]) => ({ id, updatedAt })) },
      meta: { nextPageMeta: { sort_by: 'updated_at', sort_dir: 'desc' } },
    });
    const [jan, feb] = ['2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'];
    // V1 itself is out of date order.
    expect(
      found('stories', list([1, jan], [2, feb]), list([2, feb], [1, jan]))
    ).toEqual(['order data.stories[]']);
  });

  /** V2 serves these pages where V1 serves [1, 2] and [3]. */
  const pages = (...v2: number[][]): Partial<World> =>
    onV2('/communities/c/stories', (body, query) => {
      const page = Number(query.get('offset')) / 2;
      body.data.stories = v2[page]!.map(story);
    });
  const onStories = (result: Awaited<ReturnType<typeof cli>>) =>
    result.unexplained.filter((r) => r.path.startsWith('data.stories'));

  it('compares the number of rows on each page', async () => {
    const result = await cli(pages([1], [2, 3]));
    expect(onStories(result)).toContainEqual(
      expect.objectContaining({ kind: 'length', path: 'data.stories' })
    );
    expect(result.code).toBe(1);
  });

  it('keeps the content type of a story list', async () => {
    const result = await cli({
      contentType: (side, path) =>
        side === 'v2' && path === '/communities/c/stories'
          ? 'text/html'
          : undefined,
    });
    expect(result.unexplained).toContainEqual(
      expect.objectContaining({ route: 'stories', kind: 'content-type' })
    );
    expect(result.code).toBe(1);
  });

  it('compares rows page by page when pages cannot be joined', async () => {
    const result = await cli(
      onV2('/communities/c/stories', (body, query) => {
        if (query.get('offset') !== '0') body.data.stories = null;
        else for (const row of body.data.stories) row.title = 'other';
      })
    );
    expect(onStories(result)).toContainEqual(
      expect.objectContaining({ path: 'data.stories[].title' })
    );
  });

  it('compares the rows of earlier pages when a later one fails', async () => {
    const result = await cli({
      change: (side, path, body, query) => {
        if (side === 'v2' && path === '/communities/c/stories') {
          if (query.get('offset') !== '0') return 'not an object';
          for (const row of body.data.stories) row.title = 'other';
        }
        return body;
      },
    });
    expect(onStories(result)).toContainEqual(
      expect.objectContaining({ path: 'data.stories[].title' })
    );
  });
});

describe('cleaned descriptions (#428)', () => {
  const verdict = (v1: unknown, v2: unknown, field = 'desc') =>
    compareAnswers(
      'story',
      json({ data: { id: 1, [field]: v1 } }),
      json({ data: { id: 1, [field]: v2 } })
    ).map((d) => d.reason ?? d.verdict);
  const allowed = ['sanitizedHtml'];
  const LINK =
    '<a href="https://example.org/" rel="noopener noreferrer nofollow">x</a>';

  it.each([
    ['<p>a</p><script>alert(1)</script>', '<p>a</p>'],
    ['<h1>Title</h1><img src="x">', '<p>Title</p>'],
    ['<a href="https://example.org/">x</a>', LINK],
    ['a<!-- note -->b', 'ab'],
    ['fish &amp; water', 'fish & water'],
    ['caf&eacute;', 'café'],
    ['caf&#233; &#xe9;', 'café é'],
  ])('allows %j as %j', (v1, v2) => {
    expect(verdict(v1, v2)).toEqual(allowed);
    // Any other text, a cut one included, and any other field.
    expect(verdict(v1, v2 + ' ')).toEqual(['unexplained']);
    expect(verdict(v1, v2.slice(0, -1))).toEqual(['unexplained']);
    expect(verdict(v1, v2, 'title')).toEqual(['unexplained']);
    expect(verdict(v2 + '!', v1)).toEqual(['unexplained']);
  });

  it.each([
    [
      'no markup',
      'https://example.org/?a=1&copy=2',
      'https://example.org/?a=1©=2',
    ],
    ['no markup', 'ends <', 'ends &lt;'],
    ['a tag that is not closed', 'a <b', 'a '],
    ['an address in angle brackets', 'ana <ana@example.org>', 'ana '],
    ['an address that is not closed', 'See <ana@example.org &amp;', 'See '],
    ['an address named like a tag', 'to <b@example.org> &amp;', 'to  &'],
    [
      'an address with an unknown name',
      'https://e.org/?a=1&copycat;=2',
      'https://e.org/?a=1©cat;=2',
    ],
    [
      'an address after a short comment',
      'See <!--> <ana@example.org> -->',
      'See   -->',
    ],
    [
      'one of two signs changed',
      '<b>D</b> &copy &amp;copy',
      '<b>D</b> © &copy',
    ],
    [
      'text after an end tag that is script text',
      'Intro <script><b title="<!--<script>"></script>Keep this text',
      'Intro ',
    ],
    [
      'text that HTML moved out of a table',
      'Entry <table>first<tr><td>second</td></tr>third</table>',
      'Entry firstthird<p>second</p>',
    ],
    [
      'text after an image that is script text',
      'Intro <script><img title="<!--<script>"></script>Keep this text',
      'Intro ',
    ],
    [
      'text after an end tag with another space',
      'Intro <style>example</style\u00a0>Keep this text',
      'Intro ',
    ],
    [
      'text after a comment that is text',
      '<textarea><!--<iframe></textarea><style><!--></b>Keep this text',
      '&lt;!--&lt;iframe>',
    ],
    [
      'text after a quote in the wrong place',
      '<b title="<a href="https://e.org/"><script>">Keep this text',
      '<b></b>',
    ],
    [
      'text after an end tag in a text area',
      'a <video><textarea></video> important',
      'a ',
    ],
    ['text after an open script', 'a <script> important', 'a '],
    ['a quote that is not closed', 'Keep <p title="> important', 'Keep '],
    [
      'a changed address in markup',
      '<b>a</b> https://e.org/?a=1&copy=2',
      '<b>a</b> https://e.org/?a=1©=2',
    ],
    ['such an address in markup', '<b>a</b> <ana@example.org', '<b>a</b> '],
    ['a word in angle brackets', '<b>a</b> <mata>', '<b>a</b> '],
    ['a script V2 kept', 'a<script>b</script>', 'a<script>b</script>x'],
    ['a text that became empty', '<img src="x">', null],
  ])('reports %s: %j', (_name, v1, v2) => {
    expect(verdict(v1, v2)).toEqual(['unexplained']);
  });

  it('names the rule and counts the texts', async () => {
    const result = await cli({
      change: (side, path, body) => {
        const text =
          side === 'v1'
            ? '<p>' + MARK + '</p><script></script>'
            : `<p>${MARK}</p>`;
        if (path === '/communities/c/stories')
          for (const row of body.data.stories) row.desc = text;
        if (/\/stories\/[12]$/.test(path)) body.data.desc = text;
        if (path === '/communities/c/places/50') body.data.description = text;
        return body;
      },
    });
    expect(result.unexplained).toEqual([]);
    const found = result.records.filter((r) => r.reason === 'sanitizedHtml');
    expect(found.length).toBeGreaterThan(3);
    expect(result.lines).toContain(
      `rule sanitizedHtml: ${found.length} differences, in the descriptions of 2 stories, 1 places, 0 communities`
    );
    expect(result.lines.join('\n')).toContain('rule=sanitizedHtml');
  });
});

describe('empty descriptions (#428)', () => {
  const unexplained = (
    route: Parameters<typeof compareAnswers>[0],
    a: unknown,
    b: unknown
  ) =>
    compareAnswers(route, json(a), json(b)).filter(
      (d) => d.verdict === 'unexplained'
    );
  const point = (fields: object) => ({ id: 5, properties: fields });

  /** One answer per description field, with the field's name. */
  const fields: Array<
    [Parameters<typeof compareAnswers>[0], string, (row: object) => object]
  > = [
    [
      'communities',
      'description',
      (row) => ({ data: [{ slug: 'c', ...row }] }),
    ],
    ['community', 'description', (row) => ({ data: row })],
    ['community', 'description', (row) => ({ data: { details: row } })],
    ['community', 'description', (row) => ({ data: { points: [point(row)] } })],
    ['stories', 'description', (row) => ({ data: { points: [point(row)] } })],
    ['stories', 'desc', (row) => ({ data: { stories: [{ id: 1, ...row }] } })],
    ['story', 'desc', (row) => ({ data: { id: 1, ...row } })],
    [
      'story',
      'description',
      (row) => ({ data: { places: [{ id: 5, ...row }] } }),
    ],
    ['story', 'description', (row) => ({ data: { points: [point(row)] } })],
    ['place', 'description', (row) => ({ data: { id: 5, ...row } })],
    ['place', 'description', (row) => ({ data: { points: [point(row)] } })],
  ];

  it.each(fields)(
    'takes V1 "" against V2 null, and nothing else: %s %s',
    (route, name, wrap) => {
      const count = (v1: unknown, v2: unknown, field = name) =>
        unexplained(route, wrap({ [field]: v1 }), wrap({ [field]: v2 })).length;
      expect(count('', null)).toBe(0);
      // The reverse, a lost text, blanks, and another empty value.
      expect(count(null, '')).toBe(1);
      expect(count('x', null)).toBe(1);
      expect(count(' ', null)).toBe(1);
      expect(count('', 'x')).toBe(1);
      expect(count('', false)).toBe(1);
      expect(count(0, null)).toBe(1);
      expect(unexplained(route, wrap({ [name]: '' }), wrap({}))).toHaveLength(
        1
      );
      // Other fields of the same row.
      for (const field of ['region', 'topic', 'name', 'typeOfPlace'])
        expect(count('', null, field)).toBe(1);
    }
  );
});

describe('Windows line ends (#433)', () => {
  const verdict = (v1: unknown, v2: unknown, field = 'desc') =>
    compareAnswers(
      'story',
      json({ data: { id: 1, [field]: v1 } }),
      json({ data: { id: 1, [field]: v2 } })
    ).map((d) => d.reason ?? d.verdict);
  const point = (fields: object) => ({ id: 5, properties: fields });

  /** One answer per description field, with the field's name. */
  const fields: Array<
    [Parameters<typeof compareAnswers>[0], string, (row: object) => object]
  > = [
    [
      'communities',
      'description',
      (row) => ({ data: [{ slug: 'c', ...row }] }),
    ],
    ['community', 'description', (row) => ({ data: row })],
    ['community', 'description', (row) => ({ data: { details: row } })],
    ['community', 'description', (row) => ({ data: { points: [point(row)] } })],
    ['stories', 'description', (row) => ({ data: { points: [point(row)] } })],
    ['stories', 'desc', (row) => ({ data: { stories: [{ id: 1, ...row }] } })],
    ['story', 'desc', (row) => ({ data: { id: 1, ...row } })],
    [
      'story',
      'description',
      (row) => ({ data: { places: [{ id: 5, ...row }] } }),
    ],
    ['story', 'description', (row) => ({ data: { points: [point(row)] } })],
    ['place', 'description', (row) => ({ data: { id: 5, ...row } })],
    ['place', 'description', (row) => ({ data: { points: [point(row)] } })],
  ];

  it('allows Windows line ends to become plain ones', () => {
    // What V2 makes of such a text at migration.
    expect(sanitizeDescriptionForMigration('a\r\nb').html).toBe('a\nb');
    expect(verdict('a\r\nb', 'a\nb')).toEqual(['lineEnds']);
    expect(verdict('a\r\n\r\nb & c\r\n', 'a\n\nb & c\n')).toEqual(['lineEnds']);
  });

  it.each(fields)(
    'allows it in every description field: %s %s',
    (route, name, wrap) => {
      expect(
        compareAnswers(
          route,
          json(wrap({ [name]: 'a\r\nb' })),
          json(wrap({ [name]: 'a\nb' }))
        )
      ).toMatchObject([{ reason: 'lineEnds', verdict: 'allowed' }]);
    }
  );

  it('reports any other change beside the line ends', () => {
    // One changed, missing or extra character in V2.
    for (const v2 of ['a\nc', 'a\n', 'a\nbx'])
      expect(verdict('a\r\nb', v2)).toEqual(['unexplained']);
    // A missing line break.
    expect(verdict('a\r\nb', 'ab')).toEqual(['unexplained']);
    expect(verdict('a\r\nb', 'a b')).toEqual(['unexplained']);
    // Only one of two line ends changed.
    expect(verdict('a\r\nb\r\nc', 'a\nb\r\nc')).toEqual(['unexplained']);
    // A lone carriage return, and the reverse change.
    expect(verdict('a\rb', 'a\nb')).toEqual(['unexplained']);
    expect(verdict('a\r\nb\rc', 'a\nb\nc')).toEqual(['unexplained']);
    expect(verdict('a\r\r\nb', 'a\r\nb')).toEqual(['unexplained']);
    expect(verdict('a\nb', 'a\r\nb')).toEqual(['unexplained']);
    // The same change in a title.
    expect(verdict('a\r\nb', 'a\nb', 'title')).toEqual(['unexplained']);
  });
});

describe('--summary and --filter-samples', () => {
  const runWithSummary = async (
    changes: Partial<World> = {},
    slugs = ['c']
  ) => {
    world = { ...same, ...changes };
    const dir = await mkdtemp(join(tmpdir(), 'shadow-'));
    const out = join(dir, 'records.jsonl');
    const summary = join(dir, 'summary.json');
    const lines: string[] = [];
    const code = await run(
      [
        ...['--v1', origins.v1, '--v2', origins.v2, '--out', out],
        ...['--captured-at', CAPTURED.toISOString()],
        ...['--delay-ms', '0', '--page-size', '2', '--summary', summary],
        ...slugs.flatMap((slug) => ['--community', slug]),
      ],
      (line) => lines.push(line)
    );
    const records = (await readFile(out, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return {
      code,
      lines,
      records,
      summary: JSON.parse(await readFile(summary, 'utf8')),
    };
  };

  it('writes the counts of a finished run', async () => {
    const clean = await runWithSummary();
    expect(clean.code).toBe(0);
    expect(clean.summary).toEqual({ failures: 0, skipped: 0, unexplained: 0 });

    const broken = await runWithSummary(
      onV2('/communities/c', (b) => (b.data.name = 1))
    );
    expect(broken.code).toBe(1);
    expect(broken.summary).toEqual({
      failures: 0,
      skipped: 0,
      unexplained: broken.records.filter((r) => r.verdict === 'unexplained')
        .length,
    });
    expect(broken.summary.unexplained).toBeGreaterThan(0);

    const skipped = await runWithSummary({}, ['c', MARK]);
    expect(skipped.code).toBe(1);
    expect(skipped.summary.skipped).toBe(1);
  });

  it('writes no summary when the run is refused', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'shadow-'));
    const summary = join(dir, 'summary.json');
    const lines: string[] = [];
    const code = await run(
      [
        '--v1',
        'https://our.terrastories.app',
        '--v2',
        origins.v2,
        '--community',
        'c',
        '--captured-at',
        CAPTURED.toISOString(),
        '--out',
        join(dir, 'records.jsonl'),
        '--summary',
        summary,
      ],
      (line) => lines.push(line)
    );
    expect(code).toBe(2);
    expect(lines).toEqual(['refusing to run against the live V1 app']);
    await expect(readFile(summary, 'utf8')).rejects.toThrow();
  });

  /** V2 breaks only the story list of the third topic filter value. */
  const thirdTopicBroken: Partial<World> = {
    change: (side, path, body, query) => {
      if (path === '/communities/c')
        body.data.filters = ['one', 'two', 'three'].map((value) => ({
          category: 'topic',
          value,
          label: value,
        }));
      if (
        side === 'v2' &&
        path === '/communities/c/stories' &&
        query.getAll('topic[]').includes('three')
      )
        body.meta.total += 0.5;
      return body;
    },
  };

  it('keeps two filter values a category by default', async () => {
    const result = await cli(thirdTopicBroken);
    expect(result.code).toBe(0);
    expect(result.unexplained).toEqual([]);
  });

  it('samples as many filter values as --filter-samples gives', async () => {
    const none = await cli(thirdTopicBroken, ['c'], ['--filter-samples', '0']);
    expect(none.unexplained).toEqual([]);

    const sampled = await cli(
      thirdTopicBroken,
      ['c'],
      ['--filter-samples', '3']
    );
    expect(sampled.code).toBe(1);
    expect(
      sampled.unexplained.some(
        (r) => r.path === 'meta.total' && r.query === 'filter=topic'
      )
    ).toBe(true);
  });
});

describe('topics that V2 joins (#433)', () => {
  const spelled = ['Water', 'water', 'water '];
  /** V1 matches a topic exactly; V2 joins capitals and outer spaces. */
  const world = (
    topics: string[],
    fault: (body: Json) => void = () => {},
    key = (topic: string) => topic.trim().toLowerCase()
  ): Partial<World> => ({
    change: (side, path, body, query) => {
      if (path === '/communities/c')
        body.data.filters = topics.map((value) => ({
          category: 'topic',
          value,
          label: value,
        }));
      const asked = query.getAll('topic[]');
      if (path !== '/communities/c/stories' || !asked.length) return body;
      const all = topics.map((topic, i) => ({ ...story(i + 1), topic }));
      const found = all.filter(({ topic }) =>
        side === 'v1'
          ? asked.includes(topic)
          : asked.map(key).includes(key(topic))
      );
      body.data.stories = found;
      body.meta = {
        ...body.meta,
        total: found.length,
        hasNextPage: false,
        nextPageMeta: { ...body.meta.nextPageMeta, topic: asked },
      };
      if (side === 'v2') fault(body);
      return body;
    },
  });
  const sampled = (changes: Partial<World>) =>
    cli(changes, ['c'], ['--filter-samples', '3']);

  it('wants every spelling to list what V1 lists for all of them', async () => {
    const result = await sampled(world(spelled));
    expect(result.unexplained).toEqual([]);
    expect(
      result.records.filter((r) => r.reason === 'joinedTopic')
    ).toHaveLength(3);
  });

  it('reports a lost, a foreign or a miscounted story', async () => {
    const faults: Array<[string, (body: Json) => void]> = [
      ['data.stories', (body) => body.data.stories.pop()],
      ['data.stories', (body) => body.data.stories.push(story(9))],
      ['meta.total', (body) => (body.meta.total += 1)],
      ['data.points', (body) => body.data.points.pop()],
      ['meta.nextPageMeta.topic', (b) => (b.meta.nextPageMeta.topic = ['x'])],
      // V1 was asked for these three and V2 was not.
      [
        'meta.nextPageMeta.topic',
        (body) => (body.meta.nextPageMeta.topic = [...spelled]),
      ],
    ];
    for (const [path, fault] of faults)
      expect(
        (await sampled(world(spelled, fault))).unexplained.map((r) => r.path)
      ).toContain(path);
  });

  it('reports a V2 that joins less than its own code, or a new spelling', async () => {
    // The same word: one letter with its accent, and letter plus accent.
    const forms = ['\u00e1gua', 'a\u0301gua'];
    const nfc = (topic: string) => topic.normalize('NFC');
    // V2 as it should be lists both. The owner allowed no such pair, so only
    // the echo is reported.
    const right = await sampled(world(forms, undefined, nfc));
    expect(new Set(right.unexplained.map((r) => r.path))).toEqual(
      new Set(['meta.nextPageMeta.topic'])
    );
    const wrong = await sampled(world(forms));
    expect(wrong.unexplained.map((r) => r.path)).toContain('data.stories');

    const base = world(spelled);
    const added = await sampled({
      change: (side, path, body, query) => {
        const sent = base.change!(side, path, body, query);
        if (side === 'v2' && path === '/communities/c')
          sent.data.filters.push({
            category: 'topic',
            value: 'WATER',
            label: 'WATER',
          });
        return sent;
      },
    });
    expect(added.unexplained.map((r) => r.path)).toContain('data.filters');
  });

  it('joins no other topics', async () => {
    // V2 would be wrong to join these: an accent, an inner space, a word.
    const other = ['agua', 'água', 'a gua'];
    expect((await sampled(world(other))).unexplained).toEqual([]);
    const joined = await sampled(
      world(other, (body) => {
        body.data.stories = other.map((topic, i) => ({
          ...story(i + 1),
          topic,
        }));
      })
    );
    expect(joined.unexplained.map((r) => r.path)).toContain('data.stories');
  });

  it('allows the shorter echo only when the caller asked for them all', () => {
    const unexplained = (
      route: Parameters<typeof compareAnswers>[0],
      a: unknown,
      b: unknown,
      options: Parameters<typeof compareAnswers>[3]
    ) =>
      compareAnswers(route, json(a), json(b), options).filter(
        (d) => d.verdict === 'unexplained'
      );
    const echo = (topic: string[]) => ({
      meta: { nextPageMeta: { topic } },
    });
    const left = (
      spellings?: string[],
      v1 = spelled,
      v2 = ['water'],
      topicAsked = 'water'
    ) =>
      unexplained('stories', echo(v1), echo(v2), {
        topicSpellings: spellings,
        topicAsked,
      }).length;
    expect(left(spelled)).toBe(0);
    expect(left()).toBe(1);
    // Omega and the ohm sign: one letter in Unicode, both lowercase to omega.
    const ohm = ['\u03a9', '\u2126'];
    expect(left(ohm, ohm, [ohm[0]!], ohm[0])).toBe(1);
    const tabbed = ['Water', 'Water\t'];
    expect(left(tabbed, tabbed, ['Water'], 'Water')).toBe(1);
    const padded = ['\u2126', '\u2126 '];
    expect(left(padded, padded, [padded[0]!], padded[0])).toBe(1);
    // One capital, two small forms.
    const greek = ['\u039f\u03a3', '\u03bf\u03c3', '\u03bf\u03c2'];
    expect(left(greek, greek, [greek[1]!], greek[1])).toBe(0);
    expect(left(['Water', 'fire'], ['Water', 'fire'], ['Water'], 'Water')).toBe(
      1
    );
    expect(left(spelled, spelled, ['WATER'], 'WATER')).toBe(1);
    // Another spelling of the group than the one sent, or two of them.
    expect(left(spelled, spelled, ['Water'])).toBe(1);
    expect(left(spelled, spelled, ['water', 'Water'])).toBe(1);
    expect(left(spelled, ['Water', 'water', 'fire'])).toBe(1);
    expect(left(['water', 'water'], ['water', 'water'])).toBe(1);
    expect(left(spelled, ['Water', 'water'])).toBe(1);
  });
});

describe('stories opened by --story (#433)', () => {
  // Story 4 is served by both sides but returned by no list (1-3 are).
  const otherTitle = onV2('/communities/c/stories/4', (body) => {
    body.data.title = 'other';
  });
  const onStory = (result: Awaited<ReturnType<typeof cli>>, id: number) =>
    result.records.filter((r) => r.route === 'story' && r.request.id === id);

  it('compares a story that no list returns', async () => {
    expect(onStory(await cli(otherTitle), 4)).toEqual([]);
    const opened = await cli(otherTitle, ['c'], ['--story', 'c:4']);
    expect(opened.unexplained).toContainEqual(
      expect.objectContaining({
        route: 'story',
        path: 'data.title',
        request: expect.objectContaining({ id: 4 }),
      })
    );
  });

  it('opens a story that a list returned only once', async () => {
    const changed: Partial<World> = {
      change: (side, path, body) => {
        if (side === 'v2' && /\/stories\/\d+$/.test(path))
          body.data.title = 'other';
        return body;
      },
    };
    const plain = await cli(changed);
    const again = await cli(changed, ['c'], ['--story', 'c:1']);
    expect(onStory(plain, 1)).toHaveLength(1);
    expect(onStory(again, 1)).toHaveLength(1);
  });

  const refuse = async (story: string) => {
    const lines: string[] = [];
    const code = await run(
      [
        ...['--v1', origins.v1, '--v2', origins.v2, '--community', 'c'],
        ...['--captured-at', CAPTURED.toISOString(), '--out', 'unused'],
        ...['--story', story],
      ],
      (line) => lines.push(line)
    );
    return { code, lines };
  };

  it('refuses an unknown slug or a bad id', async () => {
    for (const value of ['d:1', 'c:x', 'c:-1', 'c:0', 'c:1.5', 'c', 'c:1:2'])
      expect((await refuse(value)).code).toBe(2);
    const bad = await refuse('d:' + MARK);
    expect(bad.code).toBe(2);
    expect(bad.lines.join()).not.toContain(MARK);
  });

  it('counts a 404 on both sides as a failure, not a pass', async () => {
    const result = await cli(
      {
        status: (_side, path) =>
          path === '/communities/c/stories/4' ? 404 : undefined,
      },
      ['c'],
      ['--story', 'c:4']
    );
    expect(result.code).toBe(1);
    const failed = result.lines.filter(
      (line) => line.startsWith('failed') && line.endsWith('id=4')
    );
    expect(failed.join('\n')).toContain('failed v1 unexpected-status');
    expect(failed.join('\n')).toContain('failed v2 unexpected-status');
  });

  it('reports a 404 on one side as an unexplained difference', async () => {
    const result = await cli(
      {
        status: (side, path) =>
          side === 'v2' && path === '/communities/c/stories/4'
            ? 404
            : undefined,
      },
      ['c'],
      ['--story', 'c:4']
    );
    expect(onStory(result, 4)).toMatchObject([
      { kind: 'status', verdict: 'unexplained' },
    ]);
  });

  it('no longer counts an opened story in the coverage gap', async () => {
    const more: Partial<World> = {
      change: (_side, path, body) => {
        if (path === '/communities/c') body.data.storiesCount = 5;
        return body;
      },
    };
    expect((await cli(more)).lines).toContain(
      'coverage gap: 2 stories not listed, community#1'
    );
    expect((await cli(more, ['c'], ['--story', 'c:4'])).lines).toContain(
      'coverage gap: 1 stories not listed, community#1'
    );
    // A story that did not open was not compared, so the gap stays.
    const missing: Partial<World> = {
      ...more,
      status: (_side, path) =>
        path === '/communities/c/stories/99' ? 404 : undefined,
    };
    expect((await cli(missing, ['c'], ['--story', 'c:99'])).lines).toContain(
      'coverage gap: 2 stories not listed, community#1'
    );
    const none = await cli(more, ['c'], ['--story', 'c:4', '--story', 'c:5']);
    expect(none.lines.join('\n')).not.toContain('coverage gap');
  });
});
