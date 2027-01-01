/**
 * scripts/walkthrough/real-user.ts: one real account uses V2 as a person
 * would. An agent reads the output of that command, so every test of a run
 * also checks that the whole output holds none of the names, titles, login
 * names, search words or secrets of the stand-in community.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { RequestHandler } from '../../../src/hono-app.js';
import {
  startLocalApp,
  type LocalApp,
} from '../../../scripts/walkthrough/local-app.js';
import {
  RouteRefused,
  SafeClient,
  allowedRoute,
  ROUTES,
} from '../../../scripts/walkthrough/real-user-client.js';
import {
  Report,
  knownCode,
  knownType,
  type Step,
} from '../../../scripts/walkthrough/real-user-report.js';
import {
  runRealUser,
  type Role,
  type RunOptions,
  type RunResult,
} from '../../../scripts/walkthrough/real-user-run.js';
import {
  askOnTerminal,
  assertTarget,
  main,
  parseArgs,
  terminalOf,
} from '../../../scripts/walkthrough/real-user.js';
import {
  ADDRESS,
  statusAnswer,
  viewAnswer,
  writeCopy,
} from '../staging-served-copy.fixtures.js';
import {
  expectNothingPrivate,
  seedRealUser,
  type RealUserFixture,
} from './real-user-fixture.js';

const ROOT = resolve(__dirname, '../../..');
const DAY = '20270115';
const ACCOUNT = 'a'.repeat(32);

/** A fetch stand-in that records every call and answers 500. */
function spyFetch() {
  const calls: string[] = [];
  const impl: typeof fetch = async (input) => {
    calls.push(String(input));
    return new Response(null, { status: 500 });
  };
  return { calls, impl };
}

describe('the route allowlist of walkthrough:user', () => {
  it('allows the routes the run uses and names each one with ":id"', async () => {
    for (const [method, path, route] of [
      ['GET', '/health', '/health'],
      ['POST', '/v2/auth/prelogin', '/v2/auth/prelogin'],
      ['POST', '/v2/auth/login', '/v2/auth/login'],
      ['GET', '/v2/auth/me', '/v2/auth/me'],
      ['POST', '/v2/auth/password', '/v2/auth/password'],
      ['POST', '/v2/auth/recovery-codes', '/v2/auth/recovery-codes'],
      ['POST', '/v2/auth/logout', '/v2/auth/logout'],
      ['GET', '/v2/community', '/v2/community'],
      ['GET', '/v2/community/map-config', '/v2/community/map-config'],
      ['PUT', '/v2/community/map-config', '/v2/community/map-config'],
      [
        'GET',
        '/v2/stories?limit=100&offset=100&search=a%20b&sort=title_desc',
        '/v2/stories',
      ],
      ['GET', '/v2/stories/12', '/v2/stories/:id'],
      ['POST', '/v2/stories', '/v2/stories'],
      ['PATCH', '/v2/stories/12', '/v2/stories/:id'],
      ['DELETE', '/v2/stories/12', '/v2/stories/:id'],
      ['PUT', '/v2/stories/12/places', '/v2/stories/:id/places'],
      ['PUT', '/v2/stories/12/speakers', '/v2/stories/:id/speakers'],
      [
        'POST',
        '/v2/stories/12/external-links',
        '/v2/stories/:id/external-links',
      ],
      [
        'DELETE',
        '/v2/stories/12/external-links/7',
        '/v2/stories/:id/external-links/:id',
      ],
      ['GET', '/v2/places?near=1.5,2.5,5', '/v2/places'],
      ['POST', '/v2/places', '/v2/places'],
      ['PATCH', '/v2/places/3', '/v2/places/:id'],
      ['DELETE', '/v2/places/3', '/v2/places/:id'],
      ['GET', '/v2/speakers', '/v2/speakers'],
      ['POST', '/v2/speakers', '/v2/speakers'],
      ['DELETE', '/v2/speakers/4', '/v2/speakers/:id'],
      ['POST', '/v2/media?filename=a.png&role=place_photo', '/v2/media'],
      [
        'GET',
        '/v2/media/6f1c7b2e-1234-4abc-8def-0123456789ab',
        '/v2/media/:id',
      ],
      [
        'GET',
        '/v2/media/6f1c7b2e-1234-4abc-8def-0123456789ab/metadata',
        '/v2/media/:id/metadata',
      ],
      [
        'DELETE',
        '/v2/media/6f1c7b2e-1234-4abc-8def-0123456789ab',
        '/v2/media/:id',
      ],
      ['POST', '/v2/attachments', '/v2/attachments'],
      ['DELETE', '/v2/attachments/9', '/v2/attachments/:id'],
      ['POST', '/v2/imports/preview', '/v2/imports/preview'],
      ['GET', '/v2/imports', '/v2/imports'],
      ['GET', '/v2/imports/5', '/v2/imports/:id'],
      ['POST', '/v2/imports/5/commit', '/v2/imports/:id/commit'],
      ['DELETE', '/v2/imports/5', '/v2/imports/:id'],
      ['GET', '/v2/users?limit=100&offset=100', '/v2/users'],
      ['POST', '/v2/users', '/v2/users'],
      ['POST', '/v2/users/8/login-codes', '/v2/users/:id/login-codes'],
      ['GET', '/v2/users/8/sessions', '/v2/users/:id/sessions'],
      [
        'GET',
        '/v2/community/audit-entries?limit=10&offset=10',
        '/v2/community/audit-entries',
      ],
    ] as const) {
      expect(allowedRoute(method, path), `${method} ${path}`).toBe(route);
      // The client sends it: only the address and the route reach the fetch.
      const { calls, impl } = spyFetch();
      await new SafeClient('http://127.0.0.1:9', { fetchImpl: impl }).request(
        method,
        path
      );
      expect(calls[0]).toMatch(/^http:\/\/127\.0\.0\.1:9/);
      expect(decodeURIComponent(calls[0]!.split('?')[0]!)).toBe(
        `http://127.0.0.1:9${path.split('?')[0]}`
      );
    }
  });

  it('refuses, before any request, the routes the run must never call', async () => {
    for (const [method, path] of [
      ['POST', '/v2/community/withdrawal'],
      ['POST', '/v2/community/erasure'],
      ['PUT', '/v2/community/steward'],
      ['POST', '/v2/community/sovereignty/cancel'],
      ['GET', '/v2/community/sovereignty'],
      ['POST', '/v2/community/export'],
      ['GET', '/v2/community/export/download/abc'],
      ['PATCH', '/v2/admin/communities/1/status'],
      ['DELETE', '/v2/admin/communities/1'],
      ['GET', '/v2/admin/communities'],
      ['POST', '/v2/bootstrap'],
      ['POST', '/v2/bootstrap/claim'],
      ['POST', '/v2/auth/revoke'],
      ['POST', '/v2/auth/recovery/redeem'],
      ['POST', '/v2/auth/password-reset/request'],
      ['POST', '/v2/users/1/password-reset'],
      ['DELETE', '/v2/users/1/sessions/AAAAAAAAAAAAAAAAAAAAAA'],
      ['POST', '/v2/media/uploads'],
      ['POST', '/v2/media/6f1c7b2e-1234-4abc-8def-0123456789ab/copy'],
      ['PATCH', '/v2/attachments/reorder'],
      ['PATCH', '/v2/stories/1/external-links/reorder'],
      ['GET', '/v2/public/communities'],
      ['GET', '/explore/communities'],
      ['GET', '/ready'],
      ['PUT', '/v2/stories'],
      ['HEAD', '/v2/stories/1'],
      ['OPTIONS', '/v2/stories'],
      ['GET', '/v2/stories/1/extra'],
      ['GET', '/v2//stories'],
      ['GET', 'https://other.example/v2/stories'],
    ] as const) {
      const { calls, impl } = spyFetch();
      const c = new SafeClient('http://127.0.0.1:9', { fetchImpl: impl });
      let refused: unknown;
      await c.request(method, path).catch((error: unknown) => {
        refused = error;
      });
      await c
        .stream(method, path, { atMostBytes: 1 })
        .catch((error: unknown) => {
          refused = error;
        });
      expect(refused, `${method} ${path}`).toBeInstanceOf(RouteRefused);
      // The refusal names the method and never the path (it may hold a name).
      expect(String((refused as Error).message)).toBe(
        `refused by the route allowlist (${method})`
      );
      expect(calls, `${method} ${path}`).toEqual([]);
    }
  });

  it('holds no route of the sovereignty, export, admin, bootstrap or explore families', () => {
    const never = [
      /^\/v2\/community\/(withdrawal|erasure|steward|sovereignty|export)(\/|$)/,
      /^\/v2\/admin\//,
      /^\/v2\/bootstrap/,
      /^\/explore\//,
      /^\/v2\/public\//,
    ];
    const listed = ROUTES.map((rule) => rule.route);
    for (const route of listed)
      for (const pattern of never)
        expect(pattern.test(route), route).toBe(false);
    // Every route ends in a static segment or in ":id": no other parameter.
    for (const route of listed)
      expect(route.match(/:[a-z]+/g) ?? [], route).toEqual(
        (route.match(/:[a-z]+/g) ?? []).filter((part) => part === ':id')
      );
  });

  it('refuses bodies that would change what the run must leave alone', async () => {
    const { calls, impl } = spyFetch();
    const c = new SafeClient('http://127.0.0.1:9', { fetchImpl: impl });
    for (const [method, path, json] of [
      ['PATCH', '/v2/community', { visibility: 'private' }],
      ['PATCH', '/v2/community', { name: 'x', visibility: 'public' }],
      ['PATCH', '/v2/auth/me', { username: 'someone-else' }],
      ['PATCH', '/v2/auth/me', { email: 'a@b.c' }],
      ['PATCH', '/v2/auth/me', { displayName: 'x', currentDerivedKey: 'ab' }],
      ['PATCH', '/v2/users/1', { displayName: 'x' }],
      ['PATCH', '/v2/users/1', { role: 'admin', username: 'x' }],
      ['PATCH', '/v2/speakers/1', { status: 'inactive' }],
      ['PATCH', '/v2/speakers/1', { name: 'x', status: 'active' }],
      // A password reset goes out with an empty body only.
      [
        'POST',
        '/v2/users/1/password-reset',
        { algorithm: 'client-argon2id+sha256' },
      ],
    ] as const) {
      await expect(c.request(method, path, { json })).rejects.toBeInstanceOf(
        RouteRefused
      );
    }
    // ... and with no body at all.
    await expect(
      c.request('POST', '/v2/users/1/password-reset')
    ).rejects.toBeInstanceOf(RouteRefused);
    expect(calls).toEqual([]);
    // What the run does send: the settings without the visibility, a display
    // name, a role or a status, a speaker without their consent state, and
    // the one try of a password reset with nothing in it.
    for (const [method, path, json] of [
      ['PATCH', '/v2/community', {}],
      ['PATCH', '/v2/community', { name: 'x', description: null }],
      ['PATCH', '/v2/auth/me', { displayName: 'x' }],
      ['PATCH', '/v2/auth/me', { displayName: null }],
      ['PATCH', '/v2/users/1', { role: 'viewer' }],
      ['PATCH', '/v2/users/1', { status: 'disabled' }],
      ['PATCH', '/v2/speakers/1', { name: 'x' }],
      ['POST', '/v2/users/1/password-reset', {}],
    ] as const)
      await c.request(method, path, { json });
    expect(calls).toHaveLength(8);
  });

  it('refuses a route that is allowed with another method only', () => {
    expect(() => allowedRoute('DELETE', '/v2/community')).toThrow(RouteRefused);
    expect(() => allowedRoute('POST', '/v2/stories/1')).toThrow(RouteRefused);
    expect(() => allowedRoute('get', '/v2/stories')).toThrow(RouteRefused);
    const keys = ROUTES.map((rule) => `${rule.method} ${rule.route}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('the target guard of walkthrough:user', () => {
  const wrangler =
    (serves = DAY) =>
    (args: string[]) =>
      args[0] === 'whoami'
        ? `Account ${ACCOUNT}`
        : args[0] === 'deployments'
          ? statusAnswer()
          : viewAnswer(serves);
  type GuardCall = [
    url: string | undefined,
    day: string | undefined,
    env?: Record<string, string>,
    root?: string,
    serves?: string,
  ];
  /** What the guard answered: the origin, or the error. */
  const guard = (
    ...[url, day, env = {}, root = ROOT, serves = DAY]: GuardCall
  ) => {
    try {
      return assertTarget({ url, day, env, root, wrangler: wrangler(serves) });
    } catch (caught) {
      return caught as Error;
    }
  };
  /** The sentence of a refusal (a test fails when the guard accepted). */
  const refusal = (...call: GuardCall): string => {
    const answer = guard(...call);
    return typeof answer === 'string' ? `accepted ${answer}` : answer.message;
  };
  /** The origin the guard accepted, or undefined. */
  const accepted = (...call: GuardCall): string | undefined =>
    typeof guard(...call) === 'string' ? (guard(...call) as string) : undefined;

  it('accepts an address on this machine over plain http, and asks wrangler nothing', () => {
    let asked = 0;
    const counting = (args: string[]) => {
      asked += 1;
      return wrangler()(args);
    };
    for (const url of [
      'http://127.0.0.1:8787',
      'http://127.0.0.1:8787/',
      'http://localhost:3000',
      'http://[::1]:8080',
    ]) {
      const origin = new URL(url).origin;
      expect(
        assertTarget({
          url,
          day: undefined,
          env: {},
          root: ROOT,
          wrangler: counting,
        }),
        url
      ).toBe(origin);
    }
    expect(asked).toBe(0);
  });

  it('refuses everything else before a password is asked for, naming no address', () => {
    for (const url of [
      'https://our.terrastories.app',
      'https://terrastories.herokuapp.com',
      'https://api.example.org',
      'http://api.example.org',
      'https://terrastories-staging-api.example.workers.dev',
      'https://localhost:8787',
      'http://127.0.0.1.example.org',
      'http://127.0.0.1.evil.example',
      'not a url',
      '',
      undefined,
    ]) {
      const answer = refusal(url, undefined, {}, ROOT, DAY);
      expect(answer, url).toMatch(/^refused: /);
      // The refusal names no address and no login name ("localhost" alone is
      // a word of the fixed sentence that says where a password may go).
      if (url) {
        expect(answer).not.toContain(url);
        let host: string | undefined;
        try {
          host = new URL(url).host;
        } catch {
          host = undefined;
        }
        if (host) expect(answer).not.toContain(host);
      }
    }
  });

  it('accepts a staging Worker only with the day, the right address and the copy', () => {
    const root = mkdtempSync(join(tmpdir(), 'real-user-copy-'));
    writeCopy(root, DAY);
    const env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT };
    expect(accepted(`${ADDRESS}/`, DAY, env, root)).toBe(ADDRESS);

    // The Worker at the address serves another copy.
    expect(refusal(ADDRESS, DAY, env, root, '20270122')).toMatch(
      /^refused: the Worker does not serve the copy of refresh /
    );
    // The deploy of the day named another address.
    expect(
      refusal(
        'https://terrastories-staging-api.other.workers.dev',
        DAY,
        env,
        root
      )
    ).toMatch(
      /^refused: --base-url is not the address that the deploy of refresh/
    );
    // No account, no record of the copy: nothing is trusted.
    expect(refusal(ADDRESS, DAY, {}, root)).toMatch(/^refused: /);
    expect(
      refusal(ADDRESS, DAY, env, mkdtempSync(join(tmpdir(), 'empty-')))
    ).toMatch(/^refused: /);
    // Without the day a remote address is refused, whatever it is.
    expect(refusal(ADDRESS, undefined, env, root)).toMatch(
      /^refused: without --refresh YYYYMMDD /
    );
  });

  it('refuses the day for an address on this machine, and a day that is not one', () => {
    expect(refusal('http://127.0.0.1:8787', DAY)).toMatch(
      /^refused: --refresh is not for an address on this machine/
    );
    expect(
      refusal(ADDRESS, 'yesterday', { CLOUDFLARE_ACCOUNT_ID: ACCOUNT })
    ).toMatch(/^refused: /);
  });
});

describe('the arguments of walkthrough:user', () => {
  it('takes the base URL, the community, the day, the codes file and read-only', () => {
    expect(
      parseArgs([
        '--base-url',
        'http://127.0.0.1:9',
        '--community',
        'demo',
        '--refresh',
        DAY,
        '--codes-file',
        '/tmp/codes.txt',
        '--read-only',
      ])
    ).toEqual({
      baseUrl: 'http://127.0.0.1:9',
      community: 'demo',
      refresh: DAY,
      codesFile: '/tmp/codes.txt',
      readOnly: true,
      help: false,
    });
    expect(parseArgs(['--base-url', 'http://127.0.0.1:9']).community).toBe(
      'barbara'
    );
    expect(parseArgs(['--help']).help).toBe(true);
  });

  it('never takes a login name or a password as arguments, and does not echo them', () => {
    const SECRET = 'ZZ-the-password-on-the-command-line';
    for (const argv of [
      ['--base-url', 'http://127.0.0.1:9', '--password', SECRET],
      ['--base-url', 'http://127.0.0.1:9', '--user', SECRET],
      [
        '--base-url',
        'http://127.0.0.1:9',
        '--identifier',
        SECRET,
        '--wt-user-password',
        SECRET,
      ],
      ['http://127.0.0.1:9', SECRET],
      ['--base-url', 'http://127.0.0.1:9', '--community'],
      ['--base-url', '--read-only'],
    ]) {
      let error: unknown;
      try {
        parseArgs(argv);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(Error);
      expect(String((error as Error).message)).toMatch(
        /^usage: npm run walkthrough:user /
      );
      expect(String((error as Error).message)).not.toContain(SECRET);
    }
  });
});

describe('the line writer of walkthrough:user', () => {
  const lines: string[] = [];
  const report = new Report((line) => lines.push(line));
  const call = (
    method: string,
    route: string,
    status?: number,
    code?: string
  ) => ({
    method,
    route,
    status,
    code,
  });

  it('prints one line per step from ids, fixed text, routes, statuses, codes and counts only', async () => {
    await report.step('B09', 'filter stories by place', async (s) => {
      s.saw(call('GET', '/v2/stories', 200));
      s.count(3, 4);
    });
    await report.step('C02', 'create a story', async (s) => {
      s.saw(call('POST', '/v2/stories', 403));
      s.end.notAllowed();
    });
    await report.step('C10', 'create a place', async (s) => {
      s.end.notPossible('a viewer cannot write');
    });
    await report.step('B10', 'open every story page', async (s) => {
      s.saw(call('GET', '/v2/stories/:id', 404));
      s.count(104);
      s.end.failed(2);
    });
    await report.step(
      'V08',
      'the gate for an admin without recovery codes',
      async (s) => {
        s.saw(call('GET', '/v2/community', 403, 'recovery_codes_required'));
      }
    );
    await report.step('M09', 'read a media file', async (s) => {
      s.saw(call('GET', '/v2/media/:id', 429, 'a-code-nobody-knows'));
      s.end.failed();
    });
    await report.step('C11', 'read the place back', async (s) => {
      s.saw(call('GET', '/v2/places/:id', 200));
      s.end.failed();
    });
    expect(lines).toEqual([
      'B09 filter stories by place: ok (3 of 4; GET /v2/stories 200)',
      'C02 create a story: not allowed for this role (POST /v2/stories 403)',
      'C10 create a place: not possible here (a viewer cannot write)',
      'B10 open every story page: failed (2 of 104; GET /v2/stories/:id 404)',
      'V08 the gate for an admin without recovery codes: ok (GET /v2/community 403 recovery_codes_required)',
      'M09 read a media file: failed (GET /v2/media/:id 429 code)',
      // A wrong answer names the step; the request answered 200.
      'C11 read the place back: failed (answer does not match)',
    ]);
    expect(report.totals).toEqual({
      ok: 2,
      failed: 3,
      notAllowed: 1,
      notPossible: 1,
    });
  });

  it('accepts an interaction id of the handoff and lower-case fixed text only', async () => {
    for (const [id, say] of [
      ['ZZ99', 'made up'],
      ['B09', 'Zephyrholm'],
      ['B09', 'read the story of Ana'],
      ['C10', ''],
    ] as const) {
      const before = lines.length;
      await expect(
        report.step(id, say, async () => {
          throw new Error('must not run');
        })
      ).rejects.toThrow();
      expect(lines).toHaveLength(before);
    }
  });

  it('prints nothing of a count, a reason or a route that is not of the writer', async () => {
    const before = lines.length;
    const SECRET = 'Zephyrholm';
    const bodies: Array<(s: Step) => Promise<void>> = [
      async (s) => s.count(SECRET as never),
      async (s) => s.count(NaN),
      async (s) => s.count(Infinity),
      async (s) => s.end.notPossible(SECRET as never),
      async (s) => s.saw({ method: 'GET', route: `/v2/stories/${SECRET}` }),
      async (s) =>
        s.saw({
          method: 'GET',
          route: '/v2/stories/1',
          status: SECRET as never,
        }),
    ];
    for (const body of bodies) {
      const result = await report.step('C06', 'delete the stories', body);
      // The step failed, as a broken step must, and its line holds none of it.
      expect(result.outcome).toBe('failed');
      expect(result.line).toBe(
        'C06 delete the stories: failed (internal error)'
      );
    }
    // An error of the command itself: its class is a fixed name and is
    // printed; its message may hold anything and is not.
    const broken = await report.step('C06', 'delete the stories', async () => {
      throw new TypeError(`cannot read ${SECRET}`);
    });
    expect(broken.line).toBe(
      'C06 delete the stories: failed (internal error (TypeError))'
    );
    expect(report.lines.slice(before).join('\n')).not.toContain(SECRET);
  });

  it('prints a known code or content type only', () => {
    expect(knownCode('d1_daily_import_limit')).toBe('d1_daily_import_limit');
    expect(knownCode('validation_error')).toBe('validation_error');
    expect(knownCode(undefined)).toBe('');
    expect(knownCode('Zeta Zephyrholm')).toBe('code');
    expect(knownType('image/png; charset=utf-8')).toBe('image/png');
    expect(knownType('audio/wav')).toBe('audio/wav');
    expect(knownType('text/x-zephyrholm')).toBe('other');
    expect(knownType('')).toBe('');
    expect(knownType(undefined)).toBe('');
  });

  it('starts no step once an interrupt is pending', async () => {
    const stopping = new Report(() => undefined);
    stopping.stopping = true;
    await expect(
      stopping.step('B09', 'read the story list', async () => {
        throw new Error('must not run');
      })
    ).rejects.toThrow(/interrupted/);
  });
});

describe('the terminal prompt of walkthrough:user', () => {
  const fakeInput = () => {
    const input = new PassThrough() as PassThrough & {
      isTTY: boolean;
      setRawMode(mode: boolean): unknown;
    };
    input.isTTY = true;
    input.setRawMode = () => undefined;
    return input;
  };
  const tick = (ms: number) => new Promise((done) => setTimeout(done, ms));

  it('asks for the login name and then the password, and never echoes the password', async () => {
    const input = fakeInput();
    const written: string[] = [];
    const terminal = terminalOf(input, { write: (text) => written.push(text) });
    const asked = askOnTerminal(terminal);
    await tick(50);
    input.write('zeta-login');
    await tick(20);
    input.write('\r');
    await tick(20);
    input.write('ZZ-password-1');
    await tick(20);
    input.write('\u007f');
    input.write('2\n');
    expect(await asked).toEqual({
      identifier: 'zeta-login',
      password: 'ZZ-password-2',
    });
    const shown = written.join('');
    expect(shown).toContain('Login name');
    expect(shown).toContain('Password');
    // The login name is echoed; of the password nothing is, not one character
    // and not its length.
    expect(shown).toBe('Login name: zeta-login\nPassword: \n');
    expect(input.isPaused()).toBe(true);
  });

  it('stops on Ctrl+C during the password', async () => {
    const input = fakeInput();
    const terminal = terminalOf(input, { write: () => undefined });
    const asked = askOnTerminal(terminal);
    await tick(50);
    input.write('zeta\n');
    await tick(20);
    input.write('ZZ-password\u0003');
    await expect(asked).rejects.toThrow(/interrupted/);
  });
});

// ---- whole runs ---------------------------------------------------------

type StandIn = LocalApp & { extra: RealUserFixture };

/** The stand-in community with an account of each role. */
async function standIn(
  options: {
    adminRecoveryCode?: boolean;
    /** A planted server failure. */
    plant?: (method: string, path: string) => boolean;
    seen?: (method: string, path: string) => void;
  } = {}
): Promise<StandIn> {
  return startLocalApp({
    adminRecoveryCode: options.adminRecoveryCode,
    seedExtra: (db, put, seeded) => seedRealUser(db, put, seeded),
    wrapFetch: (handle: RequestHandler) => async (request) => {
      const method = request.method;
      const path = new URL(request.url).pathname;
      options.seen?.(method, path);
      if (options.plant?.(method, path))
        return Response.json({ error: 'Service unavailable' }, { status: 500 });
      return handle(request);
    },
  });
}

const CONTENT_TABLES = [
  'stories',
  'places',
  'speakers',
  'files',
  'attachments',
  'storyPlaces',
  'storySpeakers',
  'externalMediaLinks',
] as const;

async function runAs(
  app: StandIn,
  role: Role,
  more: Partial<RunOptions> = {}
): Promise<RunResult & { output: string }> {
  const lines: string[] = [];
  const account = app.extra.accounts[role];
  const result = await runRealUser({
    baseUrl: app.baseUrl,
    community: app.community,
    identifier: account.identifier,
    password: account.password,
    readOnly: false,
    onLine: (line) => lines.push(line),
    ...more,
  });
  return { ...result, output: lines.join('\n') };
}

const READ_LINES = [
  'M02 read the map settings: ok (GET /v2/community/map-config 200)',
  'M01 load the map points: ok (',
  'M06 sort by newest: ok (',
  'M06 sort from a to z: ok (',
  'M06 sort from z to a: ok (',
  'M05 filter stories by place: ok (',
  'M05 filter stories by region: ok (',
  'M05 filter stories by type of place: ok (',
  'M05 filter stories by speaker: ok (',
  'M05 filter stories by topic: ok (',
  'M05 filter stories by language: ok (',
  'M05 filter stories by speaker community: ok (',
  'B06 search stories: ok (',
  'B06 search places: ok (',
  'B06 search speakers: ok (',
  'B12 open every place page: ok (',
  'B12 read the stories of every place: ok (',
  'B14 open every speaker page: ok (',
  'B14 read the stories of every speaker: ok (',
  'V19 find the places near a place: ok (',
  'V19 find the places inside a box: ok (',
  'V18 read the record of every media file: ok (',
  'M09 read every media file in full: ok (',
  'M09 read the first bytes of every media file: ok (',
  'B02 change the display name: ok (PATCH /v2/auth/me 200)',
  'B02 read the profile back: ok (GET /v2/auth/me 200)',
  'B02 put the display name back: ok (PATCH /v2/auth/me 200)',
  'B04 change the password: ok (POST /v2/auth/password 200)',
  'A06 sign in with the new password: ok (POST /v2/auth/login 200)',
  'B04 put the password back: ok (POST /v2/auth/password 200)',
  'A06 sign in with the typed password: ok (POST /v2/auth/login 200)',
  'cleanup delete what this run created: ok (stories 0, places 0, speakers 0, files 0)',
  'cleanup sign out: ok (POST /v2/auth/logout 204)',
];

const WRITE_LINES = [
  'C10 create a place: ok (POST /v2/places 201)',
  'C10 add a photo and a name audio to the place: ok (POST /v2/attachments 201)',
  'C11 edit the place: ok (PATCH /v2/places/:id 200)',
  'C11 read the place back: ok (GET /v2/places/:id 200)',
  'C20 create a speaker: ok (POST /v2/speakers 201)',
  'C20 add a photo to the speaker: ok (POST /v2/attachments 201)',
  'C20 edit the speaker: ok (PATCH /v2/speakers/:id 200)',
  'C20 read the speaker back: ok (GET /v2/speakers/:id 200)',
  'C02 create a story: ok (POST /v2/stories 201)',
  'C02 add two media files to the story: ok (POST /v2/attachments 201)',
  'V16 add an external link to the story: ok (POST /v2/stories/:id/external-links 201)',
  'C03 change every field of the story: ok (PATCH /v2/stories/:id 200)',
  'C03 replace the places and speakers of the story: ok (PUT /v2/stories/:id/speakers 200)',
  'C03 read the story back: ok (GET /v2/stories/:id 200)',
  'C03 change the audience to members: ok (PATCH /v2/stories/:id 200)',
  'C03 change the audience to public: ok (PATCH /v2/stories/:id 200)',
  'C04 remove one medium: ok (DELETE /v2/attachments/:id 204)',
  'C04 read the story back again: ok (GET /v2/stories/:id 200)',
  'C06 delete the story: ok (DELETE /v2/stories/:id 204)',
  'C22 delete the speaker: ok (DELETE /v2/speakers/:id 204)',
  'C14 delete the place: ok (DELETE /v2/places/:id 204)',
  // A file is gone (404) already when its record was removed with its owner.
  'V18 clear the files of this run out of storage: ok (5 of 5; DELETE /v2/media/:id ',
  'C30 import places from a csv file: ok (POST /v2/imports/preview 201)',
  'C32 read the preview: ok (GET /v2/imports/:id 200)',
  'C31 commit the places import: ok (POST /v2/imports/:id/commit 20',
  'C31 find the imported places: ok (2 of 2; GET /v2/places 200)',
  'C14 delete the imported places: ok (2 of 2; DELETE /v2/places/:id 204)',
  'C32 read the list of imports: ok (',
];

const ADMIN_LINES = [
  'V11 list the own sessions: ok (1 session; GET /v2/users/:id/sessions 200)',
  'D01 read every users page: ok (',
  'V12 read every audit log page: ok (',
  'D02 create a user: ok (POST /v2/users 201)',
  'V10 issue a one-time code for the user: ok (POST /v2/users/:id/login-codes 201)',
  'D03 read the user back: ok (GET /v2/users/:id 200)',
  'D04 change the role of the user: ok (PATCH /v2/users/:id 200)',
  'D05 disable the user: ok (PATCH /v2/users/:id 200)',
  'D06 save the map settings: ok (PUT /v2/community/map-config 200)',
  'D06 read the map settings back: ok (GET /v2/community/map-config 200)',
  'D08 save the community settings: ok (PATCH /v2/community 200)',
  'D08 read the community settings back: ok (GET /v2/community 200)',
  'cleanup disable the users this run created: ok (1 of 1; PATCH /v2/users/:id 200)',
];

/** "1 speaker, 1 page" or "104 stories, 2 pages". */
const rows = (n: number, noun: string, pages?: number) =>
  `${n} ${n === 1 ? noun : noun === 'story' ? 'stories' : `${noun}s`}${
    pages === undefined ? '' : `, ${pages} ${pages === 1 ? 'page' : 'pages'}`
  }`;

const VISIBLE = {
  // The viewer does not see the members-only story, so not its speaker.
  viewer: { stories: 104, places: 2, speakers: 1 },
  member: { stories: 105, places: 2, speakers: 2 },
  editor: { stories: 106, places: 3, speakers: 3 },
  admin: { stories: 106, places: 3, speakers: 3 },
} as const;

describe.each(['viewer', 'member', 'editor', 'admin'] as const)(
  'a run as %s',
  (role) => {
    const seen = VISIBLE[role];
    const writer = role === 'editor' || role === 'admin';
    const reader = role === 'viewer' || role === 'member';
    // One try of each kind of thing the role may not do.
    const refusals: Array<[string, string]> = [];
    if (reader)
      refusals.push(
        ['C02 try to create a story', 'POST /v2/stories 403'],
        ['C10 try to create a place', 'POST /v2/places 403'],
        ['C20 try to create a speaker', 'POST /v2/speakers 403'],
        ['C02 try to upload story media', 'POST /v2/media 403'],
        ['C30 try to open the import page', 'GET /v2/imports 403']
      );
    if (role !== 'admin')
      refusals.push(
        ['D01 try to open the users page', 'GET /v2/users 403'],
        ['D08 try to change the community settings', 'PATCH /v2/community 403'],
        [
          'D06 try to change the map settings',
          'PUT /v2/community/map-config 403',
        ],
        ['V07 try to make recovery codes', 'POST /v2/auth/recovery-codes 403'],
        ['V12 try to read the audit log', 'GET /v2/community/audit-entries 403']
      );
    else
      refusals.push(
        [
          'V10 try to issue a one-time code for the own account',
          'POST /v2/users/:id/login-codes 403',
        ],
        [
          'D04 try to reset the own password through the user form',
          'POST /v2/users/:id/password-reset 403',
        ]
      );
    const cannotWrite = [
      'C10 create a place',
      'C20 create a speaker',
      'C02 create a story',
      'C30 import places from a csv file',
    ];
    const adminOnly = [
      'D02 create a user',
      'D06 save the map settings',
      'D08 save the community settings',
    ];
    // The rows a run cannot remove: a user is disabled, an import record
    // has no delete.
    const leftBehind = [
      ...(writer
        ? ['left behind: import ', ' (an import record cannot be deleted)']
        : []),
      ...(role === 'admin'
        ? ['user ', ' (disabled; a user cannot be deleted)']
        : []),
    ];

    it('does all the role may, prints nothing private and leaves nothing behind', async () => {
      const logins: string[] = [];
      const app = await standIn({
        adminRecoveryCode: role === 'admin',
        seen: (method, path) => {
          if (method === 'POST' && path === '/v2/auth/login') logins.push(path);
        },
      });
      try {
        const before = await app.extra.counts();
        const run = await runAs(app, role);
        expect(run.exitCode, run.output).toBe(0);
        expect(run.failed).toBe(0);
        expect(run.interrupted).toBe(false);
        expect(run.role).toBe(role);
        for (const line of [
          'role: ' + role,
          'migrated V1 password accepted: yes',
          'upgraded: yes',
          'password put back: yes',
          'steps ok: ',
          'failed: 0',
          `not allowed for this role: ${refusals.length}`,
          `not possible here: ${reader ? 8 : role === 'editor' ? 4 : 0}`,
          ...leftBehind,
          'result: done',
        ])
          expect(run.output, line).toContain(line);
        expect(run.output).toMatch(/\nresult: done\n?$/);
        if (!writer) expect(run.output).toContain('left behind: nothing');
        expectNothingPrivate(run.output, app.extra, [
          app.admin.password,
          app.superAdmin.password,
          app.bootstrapSecret,
        ]);

        // Wrong once, in, out, in again, in with the new password, in with
        // the typed one: one deliberate failure and no more.
        expect(logins).toHaveLength(5);
        expect(run.output).toContain(
          'A06 submit a wrong password once: ok (POST /v2/auth/login 401)'
        );
        for (const line of [
          'A05 open the login page: ok (POST /v2/auth/prelogin 200)',
          'A06 sign in with the v1 password: ok (POST /v2/auth/login 200)',
          'B05 sign out: ok (POST /v2/auth/logout 204)',
          'A06 sign in again: ok (POST /v2/auth/login 200)',
          'B01 read the own profile: ok (GET /v2/auth/me 200)',
          'M01 open the community page: ok (GET /v2/community 200)',
          `B09 read every story list page: ok (${rows(seen.stories, 'story', 2)}; GET /v2/stories 200)`,
          `B11 read every places page: ok (${rows(seen.places, 'place', 1)}; GET /v2/places 200)`,
          `B13 read every speakers page: ok (${rows(seen.speakers, 'speaker', 1)}; GET /v2/speakers 200)`,
          `B10 open every story page: ok (${seen.stories} of ${seen.stories}; GET /v2/stories/:id 200)`,
          `cleanup compare the counts: ok (stories ${seen.stories} of ${seen.stories}, places ${seen.places} of ${seen.places}, speakers ${seen.speakers} of ${seen.speakers})`,
          ...READ_LINES,
          ...(writer ? WRITE_LINES : []),
          ...(role === 'admin' ? ADMIN_LINES : []),
        ])
          expect(run.output, line).toContain(line);
        for (const [say, refused] of refusals)
          expect(run.output, say).toContain(
            `${say}: not allowed for this role (${refused})`
          );
        if (reader)
          for (const group of cannotWrite)
            expect(run.output).toContain(
              `${group}: not possible here (a ${role} cannot write)`
            );
        if (role !== 'admin') {
          for (const group of adminOnly)
            expect(run.output).toContain(
              `${group}: not possible here (only an admin may)`
            );
          expect(run.output).toContain(
            'V11 list the own sessions: not possible here (only an admin may)'
          );
        }
        // What the role may not do changed nothing (checked by the counts).

        // Nothing is left of what the run wrote. The disabled user and the
        // import record (with its CSV file) are the rows it cannot remove.
        const after = await app.extra.counts();
        for (const table of CONTENT_TABLES)
          expect(after[table], table).toBe(
            before[table] + (table === 'files' && writer ? 1 : 0)
          );
        expect(after.users).toBe(before.users + (role === 'admin' ? 1 : 0));
        expect(after.importManifests ?? 0).toBe(
          (before.importManifests ?? 0) + (writer ? 1 : 0)
        );

        // A second run finds the password already upgraded and passes again.
        const again = await runAs(app, role);
        expect(again.exitCode, again.output).toBe(0);
        expect(again.output).toContain('upgraded: already');
        if (writer) expect(again.output).toContain('left behind: import ');
        expectNothingPrivate(again.output, app.extra);
      } finally {
        await app.close();
      }
    }, 240_000);

    it('reads only with --read-only and changes no row of the community', async () => {
      const logins: string[] = [];
      const writes: string[] = [];
      const app = await standIn({
        adminRecoveryCode: role === 'admin',
        seen: (method, path) => {
          if (method === 'POST' && path === '/v2/auth/login') logins.push(path);
          if (method !== 'GET' && path !== '/v2/auth/prelogin')
            writes.push(`${method} ${path}`);
        },
      });
      try {
        const before = await app.extra.counts();
        const run = await runAs(app, role, { readOnly: true });
        expect(run.exitCode, run.output).toBe(0);
        expect(run.output).toContain('upgraded: yes');
        expect(run.output).toContain(
          `not possible here: ${role === 'admin' ? 9 : 10}`
        );
        expect(run.output).toContain(
          'B02 change the display name: not possible here (--read-only)'
        );
        expect(run.output).toContain(
          'B04 change the password: not possible here (--read-only)'
        );
        expect(run.output).not.toContain('C10 create a place: ok');
        expect(run.output).toContain('password put back: not changed');
        expectNothingPrivate(run.output, app.extra);
        // Wrong once, in, out, in again, out at the end: every write, with the
        // first sign-in that upgrades the stored password.
        expect(logins).toHaveLength(3);
        expect(writes).toEqual([
          'POST /v2/auth/login',
          'POST /v2/auth/login',
          'POST /v2/auth/logout',
          'POST /v2/auth/login',
          'POST /v2/auth/logout',
        ]);
        const after = await app.extra.counts();
        for (const table of [...CONTENT_TABLES, 'users', 'importManifests'])
          expect(after[table], table).toBe(before[table]);
      } finally {
        await app.close();
      }
    }, 120_000);
  }
);

describe('an admin without recovery codes', () => {
  it('stops with exit 2 and makes no code when no codes file is given', async () => {
    const app = await standIn();
    try {
      const before = await app.extra.counts();
      const run = await runAs(app, 'admin');
      expect(run.exitCode, run.output).toBe(2);
      expect(run.output).toContain(
        'V08 the gate for an admin without recovery codes: ok (GET /v2/community 403 recovery_codes_required)'
      );
      expect(run.output).toMatch(/^refused: .*--codes-file /m);
      expect(run.output).not.toContain('V07 make recovery codes');
      expect(run.output).not.toContain('B09 read every story list page');
      expect(run.output).toMatch(/\nresult: could not run\n?$/);
      expectNothingPrivate(run.output, app.extra);
      expect((await app.extra.counts()).loginCodes).toBe(before.loginCodes);
    } finally {
      await app.close();
    }
  }, 120_000);

  it('makes the codes once and writes them only to a new file with mode 0600', async () => {
    const app = await standIn();
    try {
      const dir = await mkdtemp(join(tmpdir(), 'real-user-codes-'));
      const codesFile = join(dir, 'recovery-codes.txt');
      const run = await runAs(app, 'admin', { codesFile });
      expect(run.exitCode, run.output).toBe(0);
      expect(run.output).toContain(
        'V07 make recovery codes: ok (POST /v2/auth/recovery-codes 201)'
      );
      expect(run.output).toContain(
        `recovery codes written to: ${codesFile}; keep this file, it is the only copy`
      );
      const info = await stat(codesFile);
      expect(info.mode & 0o777).toBe(0o600);
      const codes = (await readFile(codesFile, 'utf8')).trim().split('\n');
      expect(codes).toHaveLength(10);
      for (const code of codes) expect(code.length).toBeGreaterThanOrEqual(20);
      expectNothingPrivate(run.output, app.extra, codes);
      expect(await readdir(dir)).toEqual(['recovery-codes.txt']);

      // The account now holds its codes: a second run needs no file.
      const again = await runAs(app, 'admin');
      expect(again.exitCode, again.output).toBe(0);
      expect(again.output).not.toContain('V07 make recovery codes');
      expect(again.output).toContain(
        'M01 open the community page: ok (GET /v2/community 200)'
      );
    } finally {
      await app.close();
    }
  }, 240_000);

  it('refuses a codes file that is already there, before it makes any code', async () => {
    const app = await standIn();
    try {
      const dir = await mkdtemp(join(tmpdir(), 'real-user-codes-'));
      const codesFile = join(dir, 'kept.txt');
      await writeFile(codesFile, 'do not touch\n');
      const before = await app.extra.counts();
      const run = await runAs(app, 'admin', { codesFile });
      expect(run.exitCode, run.output).toBe(2);
      expect(run.output).toMatch(/^refused: .*codes file already exists/m);
      expect(run.output).not.toContain('V07 make recovery codes');
      expect(await readFile(codesFile, 'utf8')).toBe('do not touch\n');
      expect((await app.extra.counts()).loginCodes).toBe(before.loginCodes);
    } finally {
      await app.close();
    }
  }, 120_000);

  it('with --read-only it makes no code, changes nothing and says why', async () => {
    const app = await standIn();
    try {
      const dir = await mkdtemp(join(tmpdir(), 'real-user-codes-'));
      const before = await app.extra.counts();
      const run = await runAs(app, 'admin', {
        readOnly: true,
        codesFile: join(dir, 'codes.txt'),
      });
      expect(run.exitCode, run.output).toBe(2);
      expect(run.output).toContain(
        'V07 make recovery codes: not possible here (--read-only)'
      );
      expect(run.output).toMatch(/^refused: .*--read-only/m);
      expect((await app.extra.counts()).loginCodes).toBe(before.loginCodes);
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await app.close();
    }
  }, 120_000);
});

describe('a run that does not end well', () => {
  it('a planted failure gives exit 1 and the run still cleans up and puts the password back', async () => {
    // The story edit answers 500: the steps after it in the story group do
    // not run, so the cleanup has to remove the story, the speaker, the
    // place and the files, and restore the display name and the password.
    const app = await standIn({
      adminRecoveryCode: true,
      plant: (method, path) =>
        method === 'PATCH' && /^\/v2\/stories\/\d+$/.test(path),
    });
    try {
      const before = await app.extra.counts();
      const run = await runAs(app, 'admin');
      expect(run.exitCode, run.output).toBe(1);
      expect(run.output).toContain(
        'C03 change every field of the story: failed (PATCH /v2/stories/:id 500)'
      );
      expect(run.output).not.toContain(
        'C03 change the audience to members: ok'
      );
      expect(run.output).toContain(
        'C03 change the audience to members: not possible here (an earlier step failed)'
      );
      expect(run.output).not.toContain('C06 delete the story: ok');
      expect(run.output).toMatch(
        /cleanup delete what this run created: ok \(stories 1, places 1, speakers 1, files 5\)/
      );
      expect(run.output).toContain('password put back: yes');
      expect(run.output).toMatch(/^failed: 1$/m);
      expect(run.output).toMatch(/\nresult: failed\n?$/);
      expectNothingPrivate(run.output, app.extra);
      const after = await app.extra.counts();
      // The import group still ran: its record (with its CSV file) stays.
      for (const table of CONTENT_TABLES)
        expect(after[table], table).toBe(
          before[table] + (table === 'files' ? 1 : 0)
        );
    } finally {
      await app.close();
    }
  }, 240_000);

  it('puts the password back when the sign-in with the new password fails', async () => {
    let logins = 0;
    // The fourth sign-in is the one with the new password.
    const app = await standIn({
      adminRecoveryCode: true,
      plant: (method, path) => {
        if (method !== 'POST' || path !== '/v2/auth/login') return false;
        logins += 1;
        return logins === 4;
      },
    });
    try {
      const run = await runAs(app, 'editor');
      expect(run.exitCode, run.output).toBe(1);
      expect(run.output).toContain(
        'A06 sign in with the new password: failed (POST /v2/auth/login 500)'
      );
      expect(run.output).not.toContain('B04 put the password back: ok');
      expect(run.output).toContain(
        'cleanup put the password back: ok (POST /v2/auth/password 200)'
      );
      expect(run.output).toContain(
        'cleanup check the typed password: ok (POST /v2/auth/login 200)'
      );
      expect(run.output).toContain('password put back: yes');
      expectNothingPrivate(run.output, app.extra);
    } finally {
      await app.close();
    }
  }, 240_000);

  it('says it clearly when the password could not be put back', async () => {
    let changes = 0;
    // Every change after the first (so also the one of the cleanup) answers 500.
    const app = await standIn({
      adminRecoveryCode: true,
      plant: (method, path) => {
        if (method !== 'POST' || path !== '/v2/auth/password') return false;
        changes += 1;
        return changes >= 2;
      },
    });
    try {
      const run = await runAs(app, 'editor');
      expect(run.exitCode, run.output).toBe(1);
      expect(run.output).toContain(
        'PASSWORD NOT RESTORED: this account now has a password that was not kept'
      );
      expect(run.output).toContain('password put back: NO');
      // The run then still removes what it created in its own steps.
      expect(run.output).toMatch(
        /cleanup delete what this run created: ok \(stories 0, places 0, speakers 0, files 0\)/
      );
      expectNothingPrivate(run.output, app.extra);
      // The step and the cleanup both failed to put it back.
      expect(run.output).toMatch(/^failed: 2$/m);
      expect(run.output).toMatch(/\nresult: failed\n?$/);
    } finally {
      await app.close();
    }
  }, 240_000);

  it('an interrupt stops the run, the cleanup still runs and the exit code is 2', async () => {
    const app = await standIn({ adminRecoveryCode: true });
    try {
      const before = await app.extra.counts();
      const control = { stopping: false };
      const lines: string[] = [];
      const run = await runAs(app, 'editor', {
        control,
        onLine: (line) => {
          lines.push(line);
          // Ctrl+C right after the story has its media.
          if (line.startsWith('C02 add two media files to the story: ok'))
            control.stopping = true;
        },
      });
      const output = lines.join('\n');
      expect(run.exitCode, output).toBe(2);
      expect(run.interrupted).toBe(true);
      expect(output).toContain('stopped: interrupted');
      expect(output).not.toContain('V16 add an external link');
      expect(output).toMatch(
        /cleanup delete what this run created: ok \(stories 1, places 1, speakers 1, files 5\)/
      );
      expect(output).toContain('password put back: not changed');
      const after = await app.extra.counts();
      for (const table of CONTENT_TABLES)
        expect(after[table], table).toBe(before[table]);
      expectNothingPrivate(output, app.extra);
    } finally {
      await app.close();
    }
  }, 240_000);

  it('leaves nothing behind when the server refuses a delete, and says what', async () => {
    const app = await standIn({
      adminRecoveryCode: true,
      plant: (method, path) =>
        method === 'DELETE' && /^\/v2\/speakers\/\d+$/.test(path),
    });
    try {
      const run = await runAs(app, 'editor');
      expect(run.exitCode, run.output).toBe(1);
      expect(run.output).toContain(
        'C22 delete the speaker: failed (DELETE /v2/speakers/:id 500)'
      );
      // The speaker stays, and with it the file that is its photo (the API
      // refuses to delete a file that is still attached: 409).
      expect(run.output).toContain(
        'cleanup delete what this run created: failed (speakers 1 of 1, files 1 of 5; 500 x1, 409 x1; DELETE /v2/speakers/:id 500)'
      );
      expect(run.output).toMatch(
        /left behind: speaker \d+, 1 file of this run \(a file has an id that is not a number, so it is not printed\), import \d+ /
      );
      expect(run.output).toMatch(
        /cleanup compare the counts: failed \(stories 106 of 106, places 3 of 3, speakers 4 of 3\)/
      );
      expectNothingPrivate(run.output, app.extra);
    } finally {
      await app.close();
    }
  }, 240_000);

  it('says no and stops when the password is not accepted', async () => {
    const app = await standIn();
    try {
      const lines: string[] = [];
      const run = await runRealUser({
        baseUrl: app.baseUrl,
        community: app.community,
        identifier: app.extra.accounts.viewer.identifier,
        password: 'not-the-password-of-the-account',
        readOnly: true,
        onLine: (line) => lines.push(line),
      });
      const output = lines.join('\n');
      expect(run.exitCode).toBe(2);
      expect(output).toContain('migrated V1 password accepted: no');
      expect(output).not.toContain('upgraded: yes');
      expect(output).toContain(
        'A06 sign in with the v1 password: failed (POST /v2/auth/login 401)'
      );
      expect(output).toMatch(/\nresult: could not run\n?$/);
      expectNothingPrivate(output, app.extra, ['not-the-password']);
    } finally {
      await app.close();
    }
  }, 120_000);
});

describe('the command without a terminal', () => {
  type Deps = Partial<Parameters<typeof main>[2]>;
  const cli = async (
    argv: string[],
    env: Record<string, string | undefined>,
    deps: Deps = {}
  ) => {
    const printed: string[] = [];
    const code = await main(argv, env, {
      tty: false,
      out: (line) => printed.push(line),
      err: (line) => printed.push(line),
      ...deps,
    });
    return { code, text: printed.join('\n') };
  };
  const mustNotFetch = async (): Promise<Response> => {
    throw new Error('must not fetch');
  };

  it('refuses the target before it asks for a password or sends anything', async () => {
    const fetchSpy = vi.fn(mustNotFetch);
    for (const url of [
      'https://our.terrastories.app',
      'https://terrastories-staging-api.example.workers.dev',
      'http://example.org',
      undefined,
    ]) {
      const r = await cli(
        url ? ['--base-url', url] : [],
        { WT_USER_IDENTIFIER: 'zz-login', WT_USER_PASSWORD: 'ZZ-password' },
        { fetch: fetchSpy }
      );
      expect(r.code).toBe(2);
      expect(r.text).toMatch(/^(refused: |usage: )/);
      if (url) expect(r.text).not.toContain(url);
      expect(r.text).not.toContain('ZZ-password');
      expect(r.text).not.toContain('zz-login');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('exits 2 without the two variables, naming them and nothing else', async () => {
    for (const env of [
      {},
      { WT_USER_IDENTIFIER: 'zz-login' },
      { WT_USER_PASSWORD: 'ZZ-password' },
    ]) {
      const r = await cli(['--base-url', 'http://127.0.0.1:9'], env, {
        fetch: mustNotFetch,
      });
      expect(r.code, JSON.stringify(env)).toBe(2);
      expect(r.text).toBe(
        'no terminal: set WT_USER_IDENTIFIER and WT_USER_PASSWORD (a login name and a password are never arguments)'
      );
    }
  });

  it('takes the login name and the password from the environment and exits 0', async () => {
    const app = await standIn({ adminRecoveryCode: true });
    try {
      const r = await cli(
        ['--base-url', app.baseUrl, '--community', app.community],
        {
          WT_USER_IDENTIFIER: app.extra.accounts.viewer.identifier,
          WT_USER_PASSWORD: app.extra.accounts.viewer.password,
        }
      );
      expect(r.code, r.text).toBe(0);
      expect(r.text).toMatch(/\nresult: done\n?$/);
      expectNothingPrivate(r.text, app.extra);
    } finally {
      await app.close();
    }
  }, 120_000);

  it('the process exits 2 for a refused target, with the refusal on stderr', () => {
    const run = spawnSync(
      join(ROOT, 'node_modules/.bin/tsx'),
      [
        'scripts/walkthrough/real-user.ts',
        '--base-url',
        'https://api.example.org',
        '--community',
        'demo',
      ],
      {
        cwd: ROOT,
        encoding: 'utf8',
        input: '',
        env: {
          ...process.env,
          WT_USER_IDENTIFIER: 'zz-login',
          WT_USER_PASSWORD: 'ZZ-password-of-the-test',
        },
      }
    );
    expect(
      run.status,
      `signal ${run.signal} error ${run.error} stderr ${run.stderr}`
    ).toBe(2);
    expect(run.stderr).toMatch(/^refused: /);
    expect(run.stdout).toBe('');
    expect(run.stderr).not.toContain('ZZ-password');
    expect(run.stderr).not.toContain('api.example.org');
  });
});
