/**
 * Signed-in comparison (#433): two local servers with synthetic answers stand
 * in for the private V1 (HTML) and V2 (JSON). By default both show the same.
 */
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
  type SignedInOptions,
} from '../../../scripts/shadow/signed-in.js';
import {
  ROLES,
  V1Session,
  type Role,
} from '../../../scripts/shadow/signed-in-session.js';
import type { Kind } from '../../../scripts/shadow/v1-pages.js';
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
  /** The two searches return different records for a role. */
  openSearch: boolean;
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
}
const same: World = {
  shows: () => undefined,
  openSearch: false,
  files: () => ({}),
  page: (_role, _path, page) => page,
  json: (_role, _path, body) => body,
  v1: () => undefined,
  extraMedia: [],
};
let world = same;

const AUDIENCE: Record<Role, string[]> = {
  viewer: ['public'],
  member: ['public', 'community'],
  editor: ['public', 'community', 'editors'],
  admin: ['public', 'community', 'editors'],
};
const visible = (side: Side, role: Role, kind: Kind): Row[] =>
  DATA[kind].filter((row) => {
    const forced = world.shows(side, role, kind, row.id);
    if (forced !== undefined) return forced;
    if (kind === 'stories') return AUDIENCE[role].includes(row.visibility!);
    return (
      ['editor', 'admin'].includes(role) ||
      DATA.stories.some(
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
        ? { Location: origins.v1 + replaced.location }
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
  // The token belongs to the form's address. V1 answers a post to any other
  // address like a login that worked, and keeps no session.
  if (path === '/login') return to('');
  if (path === '/en/login') {
    const form = new URLSearchParams(body);
    if (
      form.get('authenticity_token') !== 'form-token' ||
      !cookie.includes('_app_session=new')
    )
      return { status: 422 };
    const account = accounts.find((a) => a.login === form.get('user[login]'));
    // V1 answers an unknown login like a login that worked.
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
        visible('v1', role, 'stories').map((row) => ({
          id: row.id,
          places: row.places!,
          speakers: row.speakers!,
          links: [row.id + 100],
        }))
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
        (world.openSearch ? DATA[kind] : visible('v1', role, kind))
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
        places: row.places,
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
      : html.speaker(one, nested, ['January 1, 1950'])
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
      ...json({ user: { role: account.role } }),
      headers: {
        'Set-Cookie': `ts_session=in-${account.role}; Path=/; HttpOnly; Secure`,
      },
    };
  }
  const role = /(?:^|; )ts_session=in-(\w+)/.exec(cookie)?.[1] as
    Role | undefined;
  if (!role) return json({ error: 'x' }, 401);
  const send = (content: unknown) => {
    const changed = world.json(role, path, content);
    return changed ? json(changed) : json({ error: 'x' }, 404);
  };
  const file = (name: string) => ({ fileId: 'f-' + name });
  const project = (kind: Kind, row: Row): Record<string, unknown> =>
    kind === 'stories'
      ? {
          id: row.id,
          title: row.title,
          visibility: row.visibility,
          places: row.places!.map((id) => ({ id })),
          speakers: row.speakers!.map(person),
          interviewer: null,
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
  const points = [...new Set(stories.flatMap((s) => s.places!))].map((id) => ({
    id,
  }));
  if (path === '/v2/community')
    return send({
      data: {
        name: MARK + ' &  community',
        filters: [
          ...points.map(({ id }) => ({ category: 'place', value: id })),
          ...visible('v2', role, 'speakers').map(({ id }) => ({
            category: 'speaker',
            value: id,
          })),
        ],
      },
    });
  const media = /^\/v2\/media\/f-(.+)$/.exec(path)?.[1];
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
  const all = rows
    .filter((row) => !search || text(row).toLowerCase().includes(search))
    .filter((row) => !place || row.places!.includes(place))
    .filter((row) => !speaker || row.speakers!.includes(speaker));
  const data = all
    .slice(offset, offset + limit)
    .map((row) => project(kind, row));
  return send({
    data: kind === 'stories' ? { stories: data, points } : data,
    meta: { total: all.length, hasNextPage: offset + limit < all.length },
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
      'files: 5 with equal bytes, 0 converted, 20 addresses tried'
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

  it('reports a record only its direct address opens', async () => {
    world = {
      ...same,
      json: (role, path, body) =>
        role === 'editor' && path === '/v2/places/13' ? undefined : body,
    };
    expect(brief(await compare())).toEqual(['editor place status  13']);
  });

  it('reports two searches that return different records for a role', async () => {
    world = { ...same, openSearch: true };
    const found = brief(await compare());
    expect(found).toContain('viewer search stories missing 2,3');
    expect(found).toContain('member search stories missing 3');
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
    expect(found).toContain('admin story people missing 1');
    expect(found).toContain('admin home stories[].speakers missing 20');
    expect(found).toContain('admin speaker birth missing 21');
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
    expect(bytes).toMatchObject({ route: 'story', ids: ['f-film'], count: 1 });
    const lost = report.records.find((r) => r.path === 'photo')!;
    expect(lost).toMatchObject({ route: 'place', direction: 'missing' });
    // V1's id of a file opens it, so only its fingerprint is recorded.
    expect(lost.ids).toEqual([expect.stringMatching(/^[0-9a-f]{12}$/)]);
  });

  it('counts a converted file apart from equal ones', async () => {
    world = {
      ...same,
      files: (side, name) =>
        name !== 'picture'
          ? {}
          : side === 'v1'
            ? { type: 'application/octet-stream', body: '<svg/>' }
            : { type: 'image/png', body: 'png' },
    };
    const report = await compare();
    expect(passed(report)).toBe(true);
    expect(report.files).toMatchObject({ equal: 4, converted: 1 });
    expect(report.records[0]).toMatchObject({
      verdict: 'allowed',
      reason: 'convertedType',
    });
  });

  it('tries each file address with each role', async () => {
    world = {
      ...same,
      extraMedia: ['hidden'],
      files: (side, name, role) =>
        side === 'v2' &&
        name === 'hidden' &&
        (role === 'viewer' || role === 'member')
          ? { status: 404 }
          : {},
    };
    expect(brief(await compare())).toEqual([
      'viewer media status  f-hidden',
      'member media status  f-hidden',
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
      // V1 sends an unknown login to the start page, as if it had worked.
      'member v1 sign-in signed-out',
      'member v2 sign-in sign-in',
    ]);
  });

  it('when an account has another role or community', async () => {
    world = {
      ...same,
      page: (role, path, page) =>
        role === 'viewer' && path === '/home'
          ? page.replace('role&quot;:&quot;viewer', 'role&quot;:&quot;admin')
          : page,
      json: (role, path, body) =>
        role === 'member' && path === '/v2/community'
          ? { data: { ...body.data, name: 'other' } }
          : body,
    };
    expect(codes(await compare())).toEqual([
      'viewer v1 sign-in wrong-role',
      'member sign-in wrong-community',
    ]);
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
