/**
 * Signed-in comparison (#433): two local servers with synthetic answers stand
 * in for the private V1 (HTML) and V2 (JSON). By default both show the same.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  compareSignedIn,
  passed,
  run,
  searchWords,
  summarize,
  type SignedInOptions,
} from '../../../scripts/shadow/signed-in.js';
import {
  ROLES,
  readAccounts,
  V1Session,
  V2Session,
  type Role,
} from '../../../scripts/shadow/signed-in-session.js';
import { v2Story } from '../../../scripts/shadow/v2-rows.js';
import type { HomeStory, Kind } from '../../../scripts/shadow/v1-pages.js';
import * as html from './v1-templates.js';

/** Everything that must never appear in output holds this marker. */
const MARK = 'ZZSECRET';
const SALT = 'abcdefghijklmnopqrstuu';
const password = (role: string) => MARK + '-pass-' + role;
const accounts = ROLES.map((role) => ({
  role,
  login: MARK + '-' + role,
  password: password(role),
}));

interface Row {
  id: number;
  title?: string;
  name?: string;
  visibility?: string;
  places?: number[];
  speakers?: number[];
  interviewer?: number;
  interviewedAt?: number;
  media?: string[];
  photo?: string;
  audio?: string;
}
const DATA: Record<Kind, Row[]> = {
  stories: [
    {
      id: 1,
      title: MARK + ' river "one"',
      visibility: 'public',
      places: [10],
      speakers: [20],
      media: ['picture', 'film'],
    },
    {
      id: 2,
      title: MARK + ' forest two',
      visibility: 'community',
      places: [11],
      speakers: [21],
    },
    {
      id: 3,
      title: MARK + " o'three",
      visibility: 'editors',
      places: [12],
      speakers: [20],
    },
  ],
  places: [
    { id: 10, name: MARK + ' river bend', photo: 'bend', audio: 'said' },
    { id: 11, name: MARK + ' hill' },
    { id: 12, name: MARK + ' cave' },
    { id: 13, name: MARK + ' storyless' },
  ],
  speakers: [
    { id: 20, name: MARK + ' Ana <A> & "B"', photo: 'ana' },
    { id: 21, name: MARK + ' Bia' },
  ],
};
const KINDS = Object.keys(DATA) as Kind[];
type Side = 'v1' | 'v2';

/** What a test changes. A filter returns false to hide a row on one side. */
interface World {
  shows: (
    side: Side,
    role: Role,
    kind: Kind,
    id: number
  ) => boolean | undefined;
  /** Makes the search answers of the two sides differ. */
  searchDiffers: boolean;
  files: (
    side: Side,
    name: string,
    role?: Role
  ) => { status?: number; type?: string; body?: string };
  page: (role: Role, path: string, page: string) => string;
  json: (role: Role, path: string, body: any) => any;
  /** Replaces a whole answer of V1. */
  v1: (
    path: string,
    role?: Role
  ) => { status: number; location?: string; body?: string } | undefined;
  extraMedia: string[];
  extraStories: Row[];
  /** Places without coordinates. */
  unmapped: number[];
  /** The map screen's stories in V1. */
  home: (stories: HomeStory[]) => HomeStory[];
  communityId: (role: Role) => number;
  /** Whether V2's admin has recovery codes. */
  recoveryCodes: boolean;
}
const same: World = {
  shows: () => undefined,
  searchDiffers: false,
  files: () => ({}),
  page: (_role, _path, page) => page,
  json: (_role, _path, body) => body,
  v1: () => undefined,
  extraMedia: [],
  extraStories: [],
  unmapped: [],
  home: (stories) => stories,
  communityId: () => 1,
  recoveryCodes: true,
};
let world = same;

const AUDIENCE: Record<Role, string[]> = {
  viewer: ['public'],
  member: ['public', 'community'],
  editor: ['public', 'community', 'editors'],
  admin: ['public', 'community', 'editors'],
};
const rowsOf = (kind: Kind) =>
  kind === 'stories' ? [...DATA.stories, ...world.extraStories] : DATA[kind];
const isMapped = (place: number) => !world.unmapped.includes(place);
const visible = (side: Side, role: Role, kind: Kind): Row[] =>
  rowsOf(kind).filter((row) => {
    const forced = world.shows(side, role, kind, row.id);
    if (forced !== undefined) return forced;
    if (kind === 'stories') return AUDIENCE[role].includes(row.visibility!);
    return (
      ['editor', 'admin'].includes(role) ||
      rowsOf('stories').some(
        (story) =>
          AUDIENCE[role].includes(story.visibility!) &&
          story[kind]!.includes(row.id)
      )
    );
  });
const text = (row: Row) => (row.title ?? row.name)!;
const person = (id: number) => {
  const { name, photo } = DATA.speakers.find((row) => row.id === id)!;
  return { id, name: name!, photo };
};
/** V2's id of a file, by its name here. */
const fileIds = new Map<string, string>();
const fileId = (name: string) => {
  const hex = createHash('sha256').update(name).digest('hex');
  const id = hex.replace(
    /^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/,
    '$1-$2-$3-$4-$5'
  );
  fileIds.set(id, name);
  return id;
};
const mediaOf = (row: Row) => [
  ...(row.media ?? []),
  ...(row.id === 3 ? world.extraMedia : []),
];

const seen: Array<{
  side: Side;
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}> = [];
const origins = {} as Record<Side, string>;
const servers: Server[] = [];
interface Reply {
  status: number;
  body?: string;
  type?: string;
  headers?: Record<string, string>;
}

function v1(url: URL, method: string, body: string, cookie: string): Reply {
  const page = (content: string): Reply => ({
    status: 200,
    body: content,
    type: 'text/html; charset=utf-8',
  });
  const to = (path: string): Reply => ({
    status: 302,
    headers: { Location: origins.v1 + '/en' + path },
  });
  const path = url.pathname;
  const role = /(?:^|; )_app_session=in-(\w+)/.exec(cookie)?.[1] as
    Role | undefined;
  const replaced = world.v1(method + ' ' + path, role);
  if (replaced)
    return {
      status: replaced.status,
      body: replaced.body,
      type: 'text/html',
      headers: replaced.location
        ? { Location: new URL(replaced.location, origins.v1).href }
        : {},
    };

  const file = /^\/rails\/active_storage\/blobs\/redirect\/([^/]+)\//.exec(
    path
  );
  if (file) return { status: 302, headers: { Location: '/disk/' + file[1] } };
  if (path.startsWith('/disk/')) {
    const name = path.slice(6);
    const {
      status = 200,
      type = 'image/png',
      body = name,
    } = world.files('v1', name, role);
    return { status, type, body };
  }
  if (path === '/login' && method === 'GET')
    return {
      ...page(html.login()),
      headers: { 'Set-Cookie': '_app_session=new; path=/; HttpOnly' },
    };
  // The token belongs to the form's address.
  if (path === '/login') return to('');
  if (path === '/en/login') {
    const form = new URLSearchParams(body);
    if (
      form.get('authenticity_token') !== 'form-token' ||
      !cookie.includes('_app_session=new')
    )
      return { status: 422 };
    const account = accounts.find((a) => a.login === form.get('user[login]'));
    if (!account) return to('');
    if (account.password !== form.get('user[password]'))
      return page(html.login());
    return {
      ...to(''),
      headers: {
        ...to('').headers,
        'Set-Cookie': `_app_session=in-${account.role}; path=/; HttpOnly`,
      },
    };
  }
  if (!role) return path.startsWith('/member') ? { status: 404 } : to('/login');
  const show = (content: string) => page(world.page(role, path, content));
  if (path === '/home')
    return show(
      html.home(
        role,
        world.home(
          visible('v1', role, 'stories')
            .map((row) => ({
              id: row.id,
              places: row.places!.filter(isMapped),
              speakers: row.speakers!,
              links: [row.id + 100],
            }))
            .filter((row) => row.places.length > 0 && row.speakers.length > 0)
        )
      )
    );
  const limit = Number(url.searchParams.get('limit'));
  const offset = Number(url.searchParams.get('offset') ?? 0);
  const listed = (name: Kind | 'search', paths: string[]) =>
    show(
      html.list(name, paths.slice(offset, offset + limit), {
        limit,
        ...(offset + limit < paths.length ? { next: offset + limit } : {}),
        places: visible('v1', role, 'places')
          .filter(
            (row) => row.id !== 13 && (row.id !== 12 || role !== 'member')
          )
          .map((row) => row.id),
        speakers: visible('v1', role, 'speakers').map((row) => row.id),
      })
    );
  if (path === '/member/search') {
    const term = url.searchParams.get('search')!;
    return listed(
      'search',
      KINDS.flatMap((kind) =>
        visible('v1', role, kind)
          .filter((row) => text(row).toLowerCase().includes(term.toLowerCase()))
          .map((row) => kind + '/' + row.id)
      )
    );
  }
  const [, , kind, id] = path.split('/') as [string, string, Kind, string?];
  const stories = visible('v1', role, 'stories');
  if (!id) {
    const place = Number(url.searchParams.get('place'));
    const speaker = Number(url.searchParams.get('speaker'));
    return listed(
      kind,
      visible('v1', role, kind)
        .filter((row) => !place || row.places!.includes(place))
        .filter((row) => !speaker || row.speakers!.includes(speaker))
        .map((row) => kind + '/' + row.id)
    );
  }
  const row = visible('v1', role, kind).find((r) => r.id === Number(id));
  if (!row) return to('/member');
  if (kind === 'stories')
    return show(
      html.story(row.id, {
        places: row.places!.filter(isMapped),
        interviewer: row.interviewer ? person(row.interviewer) : undefined,
        people: row.speakers!.map(person),
        media: mediaOf(row).map((name) =>
          name === 'film' ? html.video(name) : html.picture(name, name + '.svg')
        ),
      })
    );
  const nested = stories
    .filter((s) => s[kind]!.includes(row.id))
    .map((s) => s.id);
  const one = { id: row.id, name: row.name!, photo: row.photo };
  return show(
    kind === 'places'
      ? html.place(one, nested, row.audio)
      : html.speaker(one, nested, ['January 01, 1950'])
  );
}

function v2(url: URL, method: string, body: string, cookie: string): Reply {
  const json = (content: unknown, status = 200): Reply => ({
    status,
    type: 'application/json',
    body: JSON.stringify(content),
  });
  const path = url.pathname;
  if (method === 'POST') {
    const sent = JSON.parse(body) as Record<string, string>;
    if (path === '/v2/auth/prelogin')
      return json({
        algorithm: 'client-bcrypt-rails+sha256',
        salt: SALT,
        params: { cost: 4 },
      });
    const account = accounts.find((a) => a.login === sent.identifier);
    if (
      !account ||
      !sent.upgrade ||
      !bcrypt.compareSync(account.password, sent.derivedKey!)
    )
      return json({ error: 'x' }, 401);
    return {
      ...json({
        user: {
          role: account.role,
          communityId: world.communityId(account.role),
        },
      }),
      headers: {
        'Set-Cookie': `ts_session=in-${account.role}; Path=/; HttpOnly; Secure`,
      },
    };
  }
  const role = /(?:^|; )ts_session=in-(\w+)/.exec(cookie)?.[1] as
    Role | undefined;
  if (!role) return json({ error: 'x' }, 401);
  if (role === 'admin' && !world.recoveryCodes)
    return json({ error: 'x', code: 'recovery_codes_required' }, 403);
  const send = (content: unknown) => {
    const changed = world.json(role, path, content);
    return changed ? json(changed) : json({ error: 'x' }, 404);
  };
  const file = (name: string) => ({
    fileId: fileId(name),
    originalName: name === 'film' ? 'v.mp4' : name + '.png',
  });
  // V2 maps story places only: the place of an interview is on no map (#494).
  const pointsOf = (shown: Row[]) =>
    [...new Set(shown.flatMap((s) => s.places!))]
      .filter(isMapped)
      .map((id) => ({ id }));
  // An editor or an admin may open the interview place and gets its id; a
  // viewer and a member get its name only (#494).
  const interviewLocation = (row: Row) => {
    if (!row.interviewedAt) return null;
    return ['editor', 'admin'].includes(role)
      ? { id: row.interviewedAt }
      : { name: DATA.places.find(({ id }) => id === row.interviewedAt)!.name };
  };
  const project = (kind: Kind, row: Row): Record<string, unknown> =>
    kind === 'stories'
      ? {
          id: row.id,
          title: row.title,
          visibility: row.visibility,
          places: row.places!.map((id) => ({
            id,
            latitude: isMapped(id) ? 1 : null,
            longitude: isMapped(id) ? 2 : null,
          })),
          speakers: row.speakers!.map(person),
          interviewer: row.interviewer ? person(row.interviewer) : null,
          interviewLocation: interviewLocation(row),
          points: pointsOf([row]),
          attachments: mediaOf(row).map(file),
          externalMediaLinks: [{ id: row.id + 100 }],
        }
      : {
          id: row.id,
          name: row.name,
          ...(kind === 'places'
            ? {
                photos: row.photo ? [file(row.photo)] : [],
                placenameAudio: row.audio ? file(row.audio) : null,
              }
            : {
                photo: row.photo ? file(row.photo) : null,
                birthDate: '1950-01-01',
                birthplace: null,
              }),
        };
  const stories = visible('v2', role, 'stories');
  const points = pointsOf(stories);
  if (path === '/v2/community')
    return send({
      data: {
        name: MARK + ' &  community',
        filters: [
          ...pointsOf(stories).map(({ id }) => ({
            category: 'place',
            value: id,
          })),
          ...visible('v2', role, 'speakers').map(({ id }) => ({
            category: 'speaker',
            value: id,
          })),
        ],
      },
    });
  const media = fileIds.get(path.replace('/v2/media/', ''));
  if (media) {
    const {
      status = 200,
      type = 'image/png',
      body = media,
    } = world.files('v2', media, role);
    return { status, type, body };
  }
  const [, , kind, id] = path.split('/') as [string, string, Kind, string?];
  const rows = visible('v2', role, kind);
  if (id) {
    const row = rows.find((r) => r.id === Number(id));
    return row ? send({ data: project(kind, row) }) : json({ error: 'x' }, 404);
  }
  const limit = Number(url.searchParams.get('limit'));
  const offset = Number(url.searchParams.get('offset'));
  const search = url.searchParams.get('search')?.toLowerCase();
  const place = Number(url.searchParams.get('place'));
  const speaker = Number(url.searchParams.get('speaker'));
  const all = (search && world.searchDiffers ? rowsOf(kind) : rows)
    .filter((row) => !search || text(row).toLowerCase().includes(search))
    .filter((row) => !place || row.places!.includes(place))
    .filter((row) => !speaker || row.speakers!.includes(speaker));
  const data = all
    .slice(offset, offset + limit)
    .map((row) => project(kind, row));
  return send({
    data: kind === 'stories' ? { stories: data, points } : data,
    meta: {
      total: all.length,
      limit,
      offset,
      hasNextPage: offset + data.length < all.length,
    },
  });
}

beforeAll(async () => {
  for (const [side, answer] of [
    ['v1', v1],
    ['v2', v2],
  ] as const) {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        seen.push({
          side,
          method: req.method!,
          url: req.url!,
          headers: req.headers,
          body,
        });
        const reply = answer(
          new URL(req.url!, origins[side]),
          req.method!,
          body,
          req.headers.cookie ?? ''
        );
        res.writeHead(reply.status, {
          ...(reply.type ? { 'Content-Type': reply.type } : {}),
          ...reply.headers,
        });
        res.end(reply.body);
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    origins[side] =
      `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    servers.push(server);
  }
});
afterAll(() => servers.forEach((server) => server.close()));
beforeEach(() => {
  world = same;
  seen.length = 0;
});

const compare = (options: Partial<SignedInOptions> = {}) =>
  compareSignedIn({ ...origins, accounts, delayMs: 0, ...options });
type Report = Awaited<ReturnType<typeof compare>>;
const brief = ({ records }: Report) =>
  records.map((r) =>
    [
      r.role,
      r.route,
      r.path || r.kind,
      r.direction ?? '',
      r.ids.join(','),
    ].join(' ')
  );
const codes = ({ failures }: Report) =>
  failures.map((f) =>
    [f.role, f.side, f.route, f.code].filter(Boolean).join(' ')
  );

describe('signed-in comparison', () => {
  it('passes equal sides, only reads, and prints nothing private', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'signed-in-'));
    const out = join(dir, 'records.jsonl');
    const lines: string[] = [];
    const code = await run(
      ['--v1', origins.v1, '--v2', origins.v2, '--out', out, '--delay-ms', '0'],
      (line) => lines.push(line),
      { SHADOW_ACCOUNTS: JSON.stringify(accounts) }
    );
    expect(lines.filter((line) => line.startsWith('failed'))).toEqual([]);
    expect(code).toBe(0);
    expect(await readFile(out, 'utf8')).toBe('');
    expect(lines).toContain('viewer stories id: V1 1, V2 1, both 1');
    expect(lines).toContain('admin stories id: V1 3, V2 3, both 3');
    // Stories 2 and 3 were asked for as viewer, and refused by both.
    expect(lines).toContain(
      'viewer stories by address: both serve 1, both refuse 2'
    );
    expect(lines).toContain(
      'files: 5 with equal bytes, 0 converted (bytes not proven), 20 addresses tried'
    );
    expect(lines.join('\n')).not.toMatch(/ZZSECRET|in-viewer|form-token/);

    for (const { side, method, url, headers } of seen) {
      if (method !== 'GET')
        expect([method, url]).toEqual([
          'POST',
          side === 'v1'
            ? '/en/login'
            : expect.stringMatching(/^\/v2\/auth\/(pre)?login$/),
        ]);
      expect(headers.cookie ?? '').not.toContain(
        side === 'v1' ? 'ts_session' : '_app_session'
      );
      expect(url).not.toContain('pass');
    }
  });

  it('reports a planted fault: one story missing for one role', async () => {
    world = {
      ...same,
      shows: (side, role, kind, id) =>
        side === 'v2' && role === 'member' && kind === 'stories' && id === 2
          ? false
          : undefined,
    };
    const report = await compare();
    expect(passed(report)).toBe(false);
    expect(report.records.every((r) => r.role === 'member')).toBe(true);
    expect(brief(report)).toContain('member stories id missing 2');
    expect(brief(report)).toContain('member story status  2');
    expect(report.records[0]).toMatchObject({
      verdict: 'unexplained',
      kind: 'rows',
      count: 1,
      v1: { type: 'ids', length: 2 },
      v2: { type: 'ids', length: 1 },
      fingerprint: expect.stringMatching(/^[0-9a-f]{12}$/),
    });
    expect(JSON.stringify(report)).not.toContain(MARK);
    // The same finding for another role is another finding.
    const first = report.records[0]!.fingerprint;
    world = {
      ...same,
      shows: (side, role, kind, id) =>
        side === 'v2' && role === 'admin' && kind === 'stories' && id === 2
          ? false
          : undefined,
    };
    expect((await compare()).records[0]!.fingerprint).not.toBe(first);
  });

  it('reports a story V2 shows to a role that must not see it', async () => {
    world = {
      ...same,
      shows: (side, role, kind, id) =>
        side === 'v2' && role === 'viewer' && kind === 'stories' && id === 3
          ? true
          : undefined,
    };
    const found = brief(await compare());
    expect(found).toContain('viewer stories id extra 3');
    expect(found).toContain('viewer story status  3');
  });

  it('reports a record that one side serves and the other refuses', async () => {
    world = {
      ...same,
      json: (role, path, body) =>
        role === 'editor' && path === '/v2/places/13' ? undefined : body,
    };
    expect(brief(await compare())).toEqual(['editor place status  13']);
  });

  describe('when a role saw a record that both sides then refuse', () => {
    it('reports one from the lists', async () => {
      world = {
        ...same,
        v1: (path, role) =>
          role === 'viewer' && path === 'GET /member/stories/1'
            ? { status: 302, location: '/en/member' }
            : undefined,
        json: (role, path, body) =>
          role === 'viewer' && path === '/v2/stories/1' ? undefined : body,
      };
      const report = await compare();
      expect(brief(report)).toEqual(['viewer story listed  1']);
      expect(report.records[0]).toMatchObject({
        v1: { type: 'seen', status: 302 },
        v2: { type: 'seen', status: 404 },
      });
      expect(passed(report)).toBe(false);
    });

    it('reports one from a search', async () => {
      world = { ...same, searchDiffers: true };
      const report = await compare();
      expect(brief(report)).toContain('viewer story listed  3');
      expect(report.records.find((r) => r.path === 'listed')).toMatchObject({
        v1: { type: 'not seen' },
        v2: { type: 'seen' },
      });
    });

    it('reports one that only a relation names', async () => {
      world = {
        ...same,
        json: (role, path, body) => {
          if (role === 'viewer' && path === '/v2/stories/1')
            body.data.places.push({ id: 99, latitude: null, longitude: null });
          return body;
        },
      };
      expect(brief(await compare())).toEqual(['viewer place listed  99']);
    });
  });

  it('reports lost points of a story whose places are intact', async () => {
    world = {
      ...same,
      json: (role, path, body) =>
        role === 'admin' && path === '/v2/stories/1'
          ? { data: { ...body.data, points: [] } }
          : body,
    };
    expect(brief(await compare())).toEqual(['admin story points missing 10']);
  });

  it('reports a point that V2 repeats', async () => {
    world = {
      ...same,
      json: (role, path, body) =>
        role === 'admin' && path === '/v2/stories/1'
          ? {
              data: {
                ...body.data,
                points: [...body.data.points, ...body.data.points],
              },
            }
          : body,
    };
    expect(brief(await compare())).toEqual(['admin story points extra 10']);
  });

  it('reports a difference between searches', async () => {
    world = { ...same, searchDiffers: true };
    const found = brief(await compare());
    expect(found).toContain('viewer search stories extra 2,3');
    expect(found).toContain('member search stories extra 3');
    expect(found.some((line) => /^(editor|admin)/.test(line))).toBe(false);
    for (const { url } of seen)
      expect(
        new URL(url, origins.v1).searchParams.get('search') ?? 'x'
      ).toMatch(/^[\p{L}\p{N}]+$/u);
  });

  it('reports lost relations, people and birth fields', async () => {
    world = {
      ...same,
      json: (role, path, body) => {
        if (role !== 'admin') return body;
        const copy = structuredClone(body);
        if (path === '/v2/stories/1') {
          copy.data.places = [];
          copy.data.speakers = [];
        }
        if (path === '/v2/stories')
          for (const row of copy.data.stories) row.speakers = [];
        if (path === '/v2/speakers/21') copy.data.birthDate = null;
        return copy;
      },
    };
    const found = brief(await compare());
    expect(found).toContain('admin story places missing 10');
    expect(found).toContain('admin story speakers missing 1');
    expect(found).toContain('admin home stories[].speakers missing 20');
    expect(found).toContain('admin speaker birthDate missing 21');
  });

  it('compares birth date and birthplace apart, and their values', async () => {
    const born = (data: object) => ({
      ...same,
      json: (role: Role, path: string, body: any) =>
        role === 'admin' && path === '/v2/speakers/21'
          ? { data: { ...body.data, ...data } }
          : body,
    });
    const birthplace = { id: 10, name: MARK };
    world = born({ birthDate: null, birthplace });
    expect(brief(await compare())).toEqual([
      'admin speaker birthDate missing 21',
      'admin speaker birthplace extra 21',
    ]);
    world = born({ birthDate: '1950-01-02' });
    expect(brief(await compare())).toEqual(['admin speaker birthDate  21']);
  });

  it('fails when a birth date could be the name of a birthplace', async () => {
    const name = 'January 01, 1950';
    world = {
      ...same,
      json: (role, path, body) =>
        role === 'admin' && path === '/v2/speakers/21'
          ? {
              data: {
                ...body.data,
                birthDate: null,
                birthplace: { id: 13, name },
              },
            }
          : body,
    };
    const one = await compare();
    expect(codes(one)).toEqual(['admin v1 speaker ambiguous-birth']);
    expect(JSON.stringify(one)).not.toContain(name);
    // V2 holds it as a date, and a place has that name.
    world = {
      ...same,
      json: (_role, path, body) => {
        if (path === '/v2/places')
          for (const row of body.data) if (row.id === 13) row.name = name;
        return body;
      },
    };
    expect(codes(await compare())).toContain(
      'viewer v1 speaker ambiguous-birth'
    );
  });

  it('reports a lost interviewer who is also a speaker', async () => {
    const story = {
      id: 4,
      title: MARK,
      visibility: 'public',
      places: [10],
      speakers: [20, 21],
      interviewer: 20,
    };
    world = { ...same, extraStories: [story] };
    expect(brief(await compare())).toEqual([]);
    world = {
      ...world,
      json: (role, path, body) =>
        role === 'admin' && path === '/v2/stories/4'
          ? { data: { ...body.data, interviewer: null } }
          : body,
    };
    expect(brief(await compare())).toEqual([
      'admin story interviewer missing 4',
    ]);
  });

  it('compares how often a relation is repeated', async () => {
    const story = {
      id: 4,
      title: MARK,
      visibility: 'public',
      places: [10, 10],
      speakers: [20, 20],
    };
    world = { ...same, extraStories: [story] };
    expect(brief(await compare())).toEqual([]);
    world = {
      ...world,
      json: (role, path, body) =>
        role === 'admin' && path === '/v2/stories/4'
          ? {
              data: {
                ...body.data,
                places: body.data.places.slice(1),
                speakers: body.data.speakers.slice(1),
              },
            }
          : body,
    };
    const { records } = await compare();
    expect(
      records.map((r) => [r.path, r.direction, r.query, r.count, r.ids])
    ).toEqual([
      ['places', 'missing', 'repeated', 1, [10]],
      ['speakers', 'missing', 'repeated', 1, [4]],
    ]);
  });

  describe('on the map screen', () => {
    const noSpeaker: Row = {
      id: 4,
      title: MARK,
      visibility: 'public',
      places: [11],
      speakers: [],
    };
    const noCoordinates: Row = {
      id: 5,
      title: MARK,
      visibility: 'public',
      places: [13],
      speakers: [20],
    };
    const partly: Row = { ...noCoordinates, id: 6, places: [10, 13] };
    const rule = {
      ...same,
      extraStories: [noSpeaker, noCoordinates, partly],
      unmapped: [13],
    };

    it('names the cause when V1 leaves a story or place out', async () => {
      world = rule;
      const report = await compare();
      expect(brief(report)).toEqual([]);
      expect(passed(report)).toBe(true);
      expect(report.mapRule.filter(({ role }) => role === 'viewer')).toEqual([
        { role: 'viewer', cause: 'story-without-speaker', ids: [4] },
        { role: 'viewer', cause: 'story-without-mapped-place', ids: [5] },
        { role: 'viewer', cause: 'place-of-such-a-story', ids: [11] },
        { role: 'viewer', cause: 'place-without-coordinates', ids: [13] },
      ]);
      const lines = summarize(report);
      expect(lines).toContain(
        'viewer map rule: story-without-speaker 1 (ids 4)'
      );
    });

    it('accepts an interview place by name, which is not a place the caller saw', async () => {
      world = {
        ...same,
        extraStories: [
          { ...noSpeaker, speakers: [20], places: [10], interviewedAt: 13 },
        ],
      };
      const report = await compare();
      // A viewer and a member get the name only (#494): the run does not
      // take it for a place they saw. An editor and an admin get the place.
      expect(brief(report)).toEqual([]);
      expect(passed(report)).toBe(true);
      // With an id it is a place the viewer saw, and both sides refuse it.
      world = {
        ...world,
        json: (role, path, body) =>
          role === 'viewer' && path === '/v2/stories/4'
            ? {
                ...body,
                data: { ...body.data, interviewLocation: { id: 13 } },
              }
            : body,
      };
      expect(brief(await compare())).toEqual(['viewer place listed  13']);
    });

    it('reports a point that is only the place of an interview', async () => {
      const at: Row = {
        ...noSpeaker,
        visibility: 'editors',
        speakers: [20],
        places: [10],
        interviewedAt: 13,
      };
      world = {
        ...same,
        extraStories: [at],
        json: (role, path, body) =>
          role === 'editor' && path === '/v2/stories'
            ? {
                ...body,
                data: {
                  ...body.data,
                  points: [...body.data.points, { id: 13 }],
                },
              }
            : body,
      };
      const report = await compare();
      // Neither side maps the place of an interview (#494). A V2 answer that
      // carries such a point is a difference, not a rule of V1's map.
      expect(report.mapRule).toEqual([]);
      expect(brief(report)).toContain('editor home points extra 13');
    });

    it('still reports a story that only one side shows', async () => {
      world = {
        ...rule,
        home: (stories) => stories.filter(({ id }) => id !== 1),
      };
      expect(brief(await compare())).toContain('viewer home stories extra 1');
      world = {
        ...rule,
        json: (_role, path, body) =>
          path === '/v2/stories'
            ? {
                data: {
                  ...body.data,
                  stories: body.data.stories.filter((s: Row) => s.id !== 1),
                },
                meta: { ...body.meta, total: body.meta.total - 1 },
              }
            : body,
      };
      expect(brief(await compare())).toContain('viewer home stories missing 1');
    });

    it('reports a story V1 shows when V2 has no coordinates for it', async () => {
      world = {
        ...rule,
        home: (stories) => [
          ...stories,
          { id: 5, places: [13], speakers: [20], links: [105] },
        ],
      };
      const { records } = await compare();
      expect(records.find((r) => r.route === 'home')).toMatchObject({
        path: 'stories',
        direction: 'missing',
        query: 'rule',
        ids: [5],
      });
    });
  });

  it('prints and records nothing private when sides differ', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'signed-in-'));
    const out = join(dir, 'records.jsonl');
    const lines: string[] = [];
    const start = () =>
      run(
        [
          '--v1',
          origins.v1,
          '--v2',
          origins.v2,
          '--out',
          out,
          '--delay-ms',
          '0',
        ],
        (line) => lines.push(line),
        { SHADOW_ACCOUNTS: JSON.stringify(accounts) }
      );
    const secret =
      /ZZSECRET|https?:|in-(viewer|admin)|form-token|active_storage/;
    world = {
      ...same,
      searchDiffers: true,
      files: (side, name) =>
        side === 'v2' && name === 'film' ? { body: MARK } : {},
      json: (role, path, body) => {
        if (path === '/v2/speakers/20')
          return { data: { ...body.data, birthDate: null, photo: null } };
        if (path === '/v2/stories/1')
          return { data: { ...body.data, speakers: [], places: [] } };
        return role === 'viewer' && path === '/v2/places/10' ? undefined : body;
      },
    };
    expect(await start()).toBe(1);
    const records = await readFile(out, 'utf8');
    expect(records.split('\n').length).toBeGreaterThan(10);
    expect(records).not.toMatch(secret);
    expect(lines.join('\n')).not.toMatch(secret);

    // Values of another format than their field has.
    const address = 'https://files.test/' + MARK + '?token=form-token';
    for (const change of [
      (data: any) => (data.attachments[0].fileId = address),
      (data: any) => (data.places[0].id = address),
      (data: any) => (data.externalMediaLinks[0].id = address),
      (data: any) => (data.speakers[0].name = { address }),
    ]) {
      world = {
        ...same,
        json: (_role, path, body) => {
          if (path === '/v2/stories/1') change(body.data);
          return body;
        },
      };
      lines.length = 0;
      expect(await start()).toBe(1);
      expect(lines).toContain('failed v2 layout story viewer id=1');
      expect(lines.join('\n')).not.toMatch(secret);
      expect(await readFile(out, 'utf8')).not.toMatch(secret);
    }
  });
});

describe('files', () => {
  it('reports other bytes, and a lost file', async () => {
    world = {
      ...same,
      files: (side, name) =>
        side === 'v2' && name === 'film' ? { body: 'other' } : {},
      json: (_role, path, body) => {
        if (path !== '/v2/places/10') return body;
        return { data: { ...body.data, photos: [] } };
      },
    };
    const report = await compare();
    const bytes = report.records.find((r) => r.kind === 'bytes')!;
    expect(bytes).toMatchObject({
      route: 'story',
      ids: [fileId('film')],
      count: 1,
    });
    const lost = report.records.find((r) => r.path === 'photo')!;
    expect(lost).toMatchObject({ route: 'place', direction: 'missing' });
    // Only a fingerprint of V1's file id is recorded.
    expect(lost.ids).toEqual([expect.stringMatching(/^[0-9a-f]{12}$/)]);
  });

  /** V1 has these files as SVG, V2 as PNG. */
  const converted = (...names: string[]): World => ({
    ...same,
    files: (side, name) =>
      !names.includes(name)
        ? {}
        : side === 'v1'
          ? { type: 'image/svg+xml', body: '<svg/>' }
          : { type: 'image/png', body: 'png' },
  });

  it('counts a converted file apart from equal ones', async () => {
    world = converted('picture', 'ana');
    const report = await compare();
    expect(passed(report)).toBe(true);
    expect(report.files).toMatchObject({ equal: 3, converted: 2 });
    expect(report.records[0]).toMatchObject({
      verdict: 'allowed',
      reason: 'convertedType',
    });
    expect(summarize(report).join('\n')).toContain(
      '2 converted (bytes not proven)'
    );
  });

  it('pairs a converted story file by its name only', async () => {
    world = {
      ...converted('picture'),
      json: (_role, path, body) => {
        if (path === '/v2/stories/1')
          body.data.attachments[0].originalName = 'unrelated.png';
        return body;
      },
    };
    const report = await compare();
    expect(passed(report)).toBe(false);
    expect(report.files.converted).toBe(0);
    expect(report.records[0]).toMatchObject({ route: 'story', kind: 'bytes' });
  });

  it('pairs no converted file when V2 has two candidates', async () => {
    const other = { fileId: fileId('other'), originalName: 'picture.png' };
    for (const [file, path, list] of [
      ['picture', '/v2/stories/1', 'attachments'],
      ['bend', '/v2/places/10', 'photos'],
    ] as const) {
      const convert = converted(file, 'other');
      world = {
        ...convert,
        json: (_role, at, body) => {
          if (at === path) body.data[list].push(other);
          return body;
        },
      };
      const report = await compare();
      expect(report.files.converted).toBe(0);
      expect(passed(report)).toBe(false);
    }
  });

  it('pairs no converted file by a name that an equal file also has', async () => {
    const convert = converted('drawing');
    world = {
      ...convert,
      extraMedia: ['drawing', 'photo'],
      json: (_role, path, body) => {
        if (path === '/v2/stories/3')
          for (const file of body.data.attachments)
            if (file.originalName === 'photo.png')
              file.originalName = 'drawing.png';
        return body;
      },
    };
    const report = await compare();
    expect(report.files.converted).toBe(0);
    expect(passed(report)).toBe(false);
  });

  it('reports a file that V2 had to convert and did not', async () => {
    world = {
      ...same,
      files: (_side, name) =>
        name === 'picture' ? { type: 'image/svg+xml', body: '<svg/>' } : {},
    };
    const report = await compare();
    expect(passed(report)).toBe(false);
    expect(report.records[0]).toMatchObject({
      kind: 'content-type',
      verdict: 'unexplained',
    });
  });

  it('compares the bytes that each role gets', async () => {
    world = {
      ...same,
      files: (side, name, role) =>
        side === 'v2' && name === 'picture' && role === 'member'
          ? { body: 'placeholder' }
          : {},
    };
    expect(brief(await compare())).toEqual([
      'member story media  ' + fileId('picture'),
      'member media bytes  ' + fileId('picture'),
    ]);
    // The file of a record that the role may not open, by its address only.
    world = {
      ...same,
      extraMedia: ['later'],
      files: (side, name, role) =>
        side === 'v2' && name === 'later' && role === 'viewer'
          ? { body: 'placeholder' }
          : {},
    };
    expect(brief(await compare())).toEqual([
      'viewer media bytes  ' + fileId('later'),
    ]);
  });

  it('tries each file address with each role', async () => {
    world = {
      ...same,
      extraMedia: ['hidden'],
      files: (side, name, role) =>
        side === 'v1' &&
        name === 'hidden' &&
        (role === 'viewer' || role === 'member')
          ? { status: 404 }
          : {},
    };
    expect(brief(await compare())).toEqual([
      'viewer media status  ' + fileId('hidden'),
      'member media status  ' + fileId('hidden'),
    ]);
  });

  it('fails when a file cannot be read or has no address', async () => {
    world = {
      ...same,
      files: (_side, name) => (name === 'film' ? { status: 404 } : {}),
      page: (_role, path, page) =>
        path === '/member/stories/1'
          ? page.replace(/<img src="[^"]*picture[^>]*>/, 'picture.pdf')
          : page,
    };
    const found = codes(await compare());
    expect(found).toContain('viewer v1 story media-unavailable');
    expect(found).toContain('viewer v2 story media-unavailable');
    expect(found).toContain('viewer v1 story media-unidentified');
  });
});

describe('fails closed', () => {
  it('when a sign-in does not work', async () => {
    const wrong = accounts.map((a) => ({
      ...a,
      ...(a.role === 'viewer' ? { password: 'no' } : {}),
      ...(a.role === 'member' ? { login: 'nobody' } : {}),
    }));
    const report = await compare({ accounts: wrong });
    expect(passed(report)).toBe(false);
    expect(codes(report)).toEqual([
      'viewer v1 sign-in sign-in',
      'viewer v2 sign-in sign-in',
      'member v1 sign-in signed-out',
      'member v2 sign-in sign-in',
    ]);
  });

  it('when an account has another role', async () => {
    world = {
      ...same,
      page: (role, path, page) =>
        role === 'viewer' && path === '/home'
          ? page.replace('role&quot;:&quot;viewer', 'role&quot;:&quot;admin')
          : page,
    };
    expect(codes(await compare())).toEqual(['viewer v1 sign-in wrong-role']);
  });

  it('when the accounts do not all belong to one community', async () => {
    const named = (name: string, sides: Side[]): Partial<World> => ({
      page: (role, _path, page) =>
        role === 'viewer' && sides.includes('v1')
          ? page.replace('ZZSECRET &amp; community', name)
          : page,
      json: (role, path, body) =>
        role === 'viewer' && path === '/v2/community' && sides.includes('v2')
          ? { data: { ...body.data, name } }
          : body,
    });
    for (const change of [
      named('other', ['v1', 'v2']),
      named('other', ['v2']),
      { communityId: (role: Role) => (role === 'viewer' ? 2 : 1) },
    ]) {
      world = { ...same, ...change };
      seen.length = 0;
      await expect(compare()).rejects.toThrow('one community');
      expect(seen.some(({ url }) => /places|speakers/.test(url))).toBe(false);
    }
  });

  it('when a role shares no record between the sides', async () => {
    world = {
      ...same,
      shows: (_side, role) => (role === 'viewer' ? false : undefined),
    };
    expect(codes(await compare())).toEqual(['viewer sign-in nothing-compared']);
  });

  it('when the V2 admin has no recovery codes', async () => {
    world = { ...same, recoveryCodes: false };
    const report = await compare();
    expect(codes(report)).toEqual(['admin v2 sign-in recovery-codes-required']);
    expect(summarize(report).join('\n')).toContain('docs/CONTRACTS.md');
    expect(seen.some(({ url }) => url.includes('recovery'))).toBe(false);
  });

  it.each([
    ['the login page', { status: 200, body: html.login() }, 'signed-out'],
    [
      'a redirect to login',
      { status: 302, location: '/en/login' },
      'signed-out',
    ],
    ['a missing route', { status: 404 }, 'signed-out'],
    ['another redirect', { status: 302, location: '/en/other' }, 'redirect'],
    [
      'a redirect to another server',
      { status: 302, location: 'http://other.test/en/member' },
      'redirect',
    ],
    ['an unknown page', { status: 200, body: '<html></html>' }, 'layout'],
    ['an error', { status: 500 }, 'server-error'],
  ])('when V1 answers with %s', async (_name, answer, code) => {
    world = {
      ...same,
      v1: (path, role) =>
        role === 'viewer' &&
        ['GET /member/places', 'GET /member/stories/3'].includes(path)
          ? answer
          : undefined,
    };
    const report = await compare();
    expect(codes(report)).toEqual([
      'viewer v1 places ' + code,
      'viewer v1 story ' + code,
    ]);
    expect(passed(report)).toBe(false);
  });

  it('when a list is empty on one side, or on both', async () => {
    world = {
      ...same,
      shows: (side, _role, kind) =>
        side === 'v1' && kind === 'speakers' ? false : undefined,
    };
    const one = await compare();
    expect(brief(one)).toContain('viewer speakers id extra 20');
    expect(codes(one)).toContain('speakers nothing-compared');
    world = {
      ...same,
      shows: (_s, _r, kind) => (kind === 'places' ? false : undefined),
    };
    expect(codes(await compare())).toContain('places nothing-compared');
  });

  it('when pages are missing', async () => {
    // V1 links next pages: the list is read again until it is whole.
    expect(brief(await compare({ v1PageSize: 1 }))).toEqual([]);
    expect(seen.some(({ url }) => /places\?limit=4$/.test(url))).toBe(true);
    world = {
      ...same,
      page: (_role, path, page) =>
        path === '/member/places'
          ? page.replace(
              /(data-infinite-scroll="pagination">)/,
              '$1<a rel="next" href="/en/member/places?offset=9">Next</a>'
            )
          : page,
      json: (_role, path, body) =>
        path === '/v2/speakers'
          ? { ...body, meta: { ...body.meta, total: 99 } }
          : body,
    };
    const found = codes(await compare());
    expect(found).toContain('viewer v1 places paging');
    expect(found).toContain('viewer v2 speakers paging');
  });

  const rows = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({ id: from + i, name: MARK }));
  const meta = { total: 150, limit: 100, offset: 100, hasNextPage: false };
  it.each([
    ['whole', rows(101, 50), meta, true],
    ['with a changed total', [], { ...meta, total: 100 }, false],
    ['empty too early', [], meta, false],
    ['with the wrong offset', rows(101, 50), { ...meta, offset: 0 }, false],
    ['with the wrong limit', rows(101, 50), { ...meta, limit: 50 }, false],
    ['with repeated rows', rows(100, 50), meta, false],
    ['cut short', rows(101, 49), meta, false],
  ])('when V2 sends a second page %s', async (_name, data, last, whole) => {
    world = {
      ...same,
      json: (_role, path, body) => {
        if (path !== '/v2/speakers') return body;
        return body.meta.offset === 0
          ? {
              data: rows(1, 100),
              meta: { ...meta, offset: 0, hasNextPage: true },
            }
          : { data, meta: last };
      },
    };
    const session = new V2Session(accounts[0]!, {
      base: origins.v2,
      timeoutMs: 10_000,
    });
    await session.signIn();
    const list = session.list('speakers');
    if (whole) expect(await list).toMatchObject({ refused: false });
    else await expect(list).rejects.toThrow('paging');
  });
});

describe('accounts and addresses', () => {
  const start = async (args: string[], env: Record<string, string> = {}) => {
    const lines: string[] = [];
    const base = ['--v1', origins.v1, '--v2', origins.v2, '--out', '/dev/null'];
    return {
      code: await run([...base, ...args], (l) => lines.push(l), env),
      lines,
    };
  };

  it('come from a mode 600 file or the environment only', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'signed-in-'));
    const path = join(dir, 'accounts.json');
    await writeFile(path, JSON.stringify(accounts), { mode: 0o600 });
    expect(
      (await start(['--accounts-file', path, '--delay-ms', '0'])).code
    ).toBe(0);
    seen.length = 0;
    await chmod(path, 0o644);
    expect(await start(['--accounts-file', path])).toEqual({
      code: 2,
      lines: ['the accounts file must have mode 600'],
    });
    for (const env of [
      {},
      { SHADOW_ACCOUNTS: MARK },
      { SHADOW_ACCOUNTS: JSON.stringify(accounts.slice(1)) },
    ]) {
      const { code, lines } = await start([], env as Record<string, string>);
      expect(code).toBe(2);
      expect(lines.join()).not.toContain(MARK);
    }
    const typed = await start(['--password', MARK]);
    expect(typed.code).toBe(2);
    expect(typed.lines.join()).not.toContain(MARK);
    expect(seen).toEqual([]);
  });

  it('writes its counts only when the run finished', async () => {
    const summary = join(await mkdtemp(join(tmpdir(), 'signed-in-')), 's.json');
    await writeFile(summary, 'old');
    const env = { SHADOW_ACCOUNTS: JSON.stringify(accounts) };
    // A refused run leaves the file as it was.
    expect(
      (await start(['--summary', summary, '--timeout-ms', '0'], env)).code
    ).toBe(2);
    expect(await readFile(summary, 'utf8')).toBe('old');
    expect(
      (await start(['--summary', summary, '--delay-ms', '0'], env)).code
    ).toBe(0);
    expect(JSON.parse(await readFile(summary, 'utf8'))).toEqual({
      failures: 0,
      unexplained: 0,
    });
  });

  it('refuse a pipe without waiting for it', async () => {
    const path = join(await mkdtemp(join(tmpdir(), 'signed-in-')), 'pipe');
    execFileSync('mkfifo', ['-m', '600', path]);
    await expect(readAccounts(path, undefined)).rejects.toThrow('mode 600');
  }, 5_000);

  it('sends nothing outside the origin it was given', async () => {
    for (const rest of ['//other-host/', '/path', '/?a=b', '/#a', '?', '#']) {
      const base = origins.v1 + rest;
      expect(() => new V1Session(accounts[0]!, { base, timeoutMs: 1 })).toThrow(
        'only an origin'
      );
      expect(
        (
          await start(['--v1', base], {
            SHADOW_ACCOUNTS: JSON.stringify(accounts),
          })
        ).code
      ).toBe(2);
    }
    expect(seen).toEqual([]);
    const session = new V1Session(accounts[0]!, {
      base: origins.v1 + '/',
      timeoutMs: 5_000,
      mediaOrigins: [origins.v2],
    }) as unknown as {
      send: (address: string | URL, init?: object) => Promise<Response>;
    };
    await session.send('//other-host/');
    expect(seen.map(({ side, url }) => [side, url])).toEqual([
      ['v1', '//other-host/'],
    ]);
    // Files may come from another origin, a sign-in may not.
    await expect(
      session.send(new URL(origins.v2), { method: 'POST', body: MARK })
    ).rejects.toThrow('wrong-origin');
    await expect(session.send(new URL('http://127.0.0.1:1/'))).rejects.toThrow(
      'wrong-origin'
    );
    expect(seen).toHaveLength(1);
  });

  it('never signs in to the live app or without https elsewhere', () => {
    const open = (base: string) => () =>
      new V1Session(accounts[0]!, { base, timeoutMs: 1 });
    expect(open('https://our.terrastories.app')).toThrow('live V1');
    expect(open('http://v1.example.org')).toThrow('https');
    expect(open('https://v1.example.org')).not.toThrow();
  });

  it('searches with whole words of letters and digits', () => {
    expect(searchWords(["o'three 100% a_b (x) río 東京都 ab"], 9)).toEqual([
      'río',
      '東京都',
    ]);
    expect(searchWords(['aaa bbb ccc ddd'], 2)).toEqual(['aaa', 'ccc']);
  });
});

describe('the interview place of a V2 story (#494)', () => {
  const read = (interviewLocation: unknown) =>
    v2Story({
      id: 1,
      places: [],
      speakers: [],
      interviewer: null,
      interviewLocation,
      attachments: [],
      externalMediaLinks: [],
    }).interviewLocation;

  it('is a place with an id, or exactly a name', () => {
    expect(read(null)).toBeNull();
    expect(read({ id: 13, name: 'Porch' })).toBe(13);
    expect(read({ name: 'Porch' })).toBeNull();
    for (const wrong of [{}, { name: 1 }, { name: 'Porch', latitude: 1 }])
      expect(() => read(wrong)).toThrow();
  });
});
