/**
 * scripts/staging/redeem-super-admin.ts: the one-time code of the system
 * administrator sets a password. Driven by an injected fetch, by a local
 * node:http stand-in, and once through the real routes with the SQL of
 * docs/SUPER-ADMIN-SETUP.md; nothing reaches the network.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { createJsonLogger } from '../../src/shared/observability/log.js';
import {
  ARGON2ID_ALGORITHM,
  POLICY_PARAMS,
  argonDerivedKey,
  loginMaterial,
  type PreloginAnswer,
} from '../../scripts/walkthrough/kdf.js';
import {
  main,
  setSuperAdminPassword,
  type FetchLike,
} from '../../scripts/staging/redeem-super-admin.js';
import {
  ADDRESS as DEPLOYED,
  statusAnswer,
  viewAnswer,
  writeCopy,
} from './staging-served-copy.fixtures.js';

const ROOT = resolve(__dirname, '../..');
const BASE = DEPLOYED;
const DAY = '20270115';
const ACCOUNT = 'a'.repeat(32);
const REFRESH = ['--refresh', DAY];
const REDEEM = '/v2/auth/recovery/redeem';
const LOGOUT = '/v2/auth/logout';
/** The shape of a code, and values that must never be printed. */
const CODE = 'AbC_dEf0123456789GhIjKl';
const PASSWORD = 'ZZPASSWORD of the super admin';
const COOKIE = 'ts_session=ZZCOOKIE-value';
const ENV = {
  STAGING_URL: BASE,
  WT_SUPER_PASSWORD: PASSWORD,
  WT_SUPER_CODE: CODE,
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
};
const MAY_BE_SET =
  'the password may be set; try to sign in before you make a new code';
const DONE =
  '-- password set for the super admin; the session of the code is ended\n';

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  redirect?: string;
}

/** A fetch stand-in that records every call and answers from a route fn. */
function fakeFetch(
  route: (call: Call) => Response | Promise<Response> | undefined
) {
  const calls: Call[] = [];
  const impl: FetchLike = async (url, init = {}) => {
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const call: Call = {
      method: init.method ?? 'GET',
      url,
      redirect: init.redirect,
      headers,
      body: typeof init.body === 'string' ? init.body : undefined,
    };
    calls.push(call);
    const res = await route(call);
    if (!res) throw new Error(`unexpected request: ${call.method} ${url}`);
    return res;
  };
  return { calls, impl };
}

/** The answer of a redeemed code: a session is open. */
const redeemed = () =>
  Response.json(
    { user: { id: 1, username: 'operator', role: 'super_admin' } },
    {
      status: 200,
      headers: { 'set-cookie': `${COOKIE}; Path=/; HttpOnly; Secure` },
    }
  );
const signedOut = () => new Response(null, { status: 204 });
/** A server that refuses the code with `status`, or accepts it with 200. */
const world = (status = 200, logout: () => Response = signedOut) =>
  fakeFetch((call) =>
    call.url.endsWith(REDEEM)
      ? status === 200
        ? redeemed()
        : Response.json({ error: 'Unauthorized' }, { status })
      : logout()
  );
const callsOf = (calls: Call[]) => calls.map((c) => `${c.method} ${c.url}`);
const REDEEMED = [`POST ${BASE}${REDEEM}`];
const BOTH = [...REDEEMED, `POST ${BASE}${LOGOUT}`];

describe('setSuperAdminPassword', () => {
  it('sends the code and a verifier stretched from the password, then ends the session', async () => {
    const { calls, impl } = world();
    await setSuperAdminPassword(impl, BASE, PASSWORD, CODE);
    expect(callsOf(calls)).toEqual(BOTH);
    for (const call of calls) expect(call.redirect).toBe('error');

    const [redeem, logout] = calls as [Call, Call];
    expect(redeem.headers['content-type']).toBe('application/json');
    const body = JSON.parse(String(redeem.body));
    // A code alone names an account that belongs to no community: no
    // identifier and no community go with it.
    expect(Object.keys(body).sort()).toEqual(['code', 'password']);
    expect(body.code).toBe(CODE);
    const { salt } = body.password;
    expect(Buffer.from(salt, 'base64')).toHaveLength(16);
    expect(body.password).toEqual({
      algorithm: ARGON2ID_ALGORITHM,
      salt,
      params: POLICY_PARAMS,
      derivedKey: await argonDerivedKey(PASSWORD, salt, POLICY_PARAMS),
    });
    expect(String(redeem.body)).not.toContain(PASSWORD);

    expect(logout.headers.cookie).toBe(COOKIE);
    expect(logout.body).toBeUndefined();
  });

  it('stops at a refused code, with the status only, and ends nothing', async () => {
    for (const status of [400, 401, 503]) {
      const { calls, impl } = world(status);
      await expect(
        setSuperAdminPassword(impl, BASE, PASSWORD, CODE)
      ).rejects.toThrow(
        new RegExp(
          `^POST ${REDEEM} answered ${status}${status >= 500 ? `; ${MAY_BE_SET}` : ''}$`
        )
      );
      expect(callsOf(calls)).toEqual(REDEEMED);
    }
  });

  it('says that the password is set when the session could not be ended', async () => {
    const NOT_ENDED =
      'the password is set, but the session of the code was not ended: ';
    const refused = world(200, () => Response.json({}, { status: 500 }));
    await expect(
      setSuperAdminPassword(refused.impl, BASE, PASSWORD, CODE)
    ).rejects.toThrow(`${NOT_ENDED}POST ${LOGOUT} answered 500 (expected 204)`);
    expect(callsOf(refused.calls)).toEqual(BOTH);

    const gone = fakeFetch((call) => {
      if (!call.url.endsWith(REDEEM)) return Promise.reject(new TypeError('x'));
      return redeemed();
    });
    await expect(
      setSuperAdminPassword(gone.impl, BASE, PASSWORD, CODE)
    ).rejects.toThrow(
      `${NOT_ENDED}POST ${LOGOUT}: no answer (a redirect, a network error or a timeout)`
    );
    expect(callsOf(gone.calls)).toEqual(BOTH);

    const silent = fakeFetch((call) =>
      call.url.endsWith(REDEEM)
        ? Response.json({ user: { id: 1 } })
        : signedOut()
    );
    await expect(
      setSuperAdminPassword(silent.impl, BASE, PASSWORD, CODE)
    ).rejects.toThrow(`${NOT_ENDED}POST ${REDEEM} set no ts_session cookie`);
    expect(callsOf(silent.calls)).toEqual(REDEEMED);
  });
});

describe('the real fetch, against a local server', () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((done) => server?.close(() => done()));
    server = undefined;
  });
  /** Starts a server that this block closes after the test. */
  const listen = async (
    handler: (req: IncomingMessage, res: ServerResponse) => void
  ) => {
    server = createServer(handler);
    await new Promise<void>((done) => server!.listen(0, '127.0.0.1', done));
    const { port } = server.address() as { port: number };
    return `http://127.0.0.1:${port}`;
  };

  type Seen = {
    method: string;
    url: string;
    type: string | undefined;
    cookie: string | undefined;
    body: string;
  };
  /** Answers redeem with a session and logout with 204, and keeps every request. */
  const standIn = async () => {
    const seen: Seen[] = [];
    const base = await listen((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        seen.push({
          method: req.method!,
          url: req.url!,
          type: req.headers['content-type'],
          cookie: req.headers.cookie,
          body,
        });
        if (req.url === REDEEM) {
          res.writeHead(200, {
            'content-type': 'application/json',
            'set-cookie': `${COOKIE}; Path=/; HttpOnly; Secure`,
          });
          res.end('{"user":{"id":1,"role":"super_admin"}}');
        } else if (req.url === LOGOUT) {
          res.writeHead(204);
          res.end();
        } else {
          res.writeHead(404);
          res.end();
        }
      });
    });
    return { seen, base };
  };

  it('carries the same body and cookie over HTTP', async () => {
    const { seen, base } = await standIn();
    await setSuperAdminPassword(fetch, base, PASSWORD, CODE);
    expect(seen.map((s) => `${s.method} ${s.url}`)).toEqual([
      `POST ${REDEEM}`,
      `POST ${LOGOUT}`,
    ]);
    expect(seen[0]!.type).toBe('application/json');
    expect(Object.keys(JSON.parse(seen[0]!.body)).sort()).toEqual([
      'code',
      'password',
    ]);
    expect(JSON.parse(seen[0]!.body).code).toBe(CODE);
    expect(seen[1]!.cookie).toBe(COOKIE);
  });

  it('follows no redirect: the page it points at gets nothing', async () => {
    const landed: string[] = [];
    const other = createServer((req, res) => {
      landed.push(`${req.method} ${req.url}`);
      res.writeHead(200);
      res.end();
    });
    await new Promise<void>((done) => other.listen(0, '127.0.0.1', done));
    try {
      const { port } = other.address() as { port: number };
      const base = await listen((req, res) => {
        req.resume();
        res.writeHead(307, {
          location: `http://127.0.0.1:${port}/elsewhere`,
        });
        res.end();
      });
      await expect(
        setSuperAdminPassword(fetch, base, PASSWORD, CODE)
      ).rejects.toThrow(
        `POST ${REDEEM}: no answer (a redirect, a network error or a timeout)`
      );
      expect(landed).toEqual([]);
    } finally {
      other.closeAllConnections();
      await new Promise<void>((done) => other.close(() => done()));
    }
  });
});

describe('redeem-super-admin CLI', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  /** Runs the CLI as it runs for an operator, on a stubbed fetch: its exit code and everything it printed. */
  const cli = async (
    argv: string[],
    env: Record<string, string | undefined>,
    impl: FetchLike = world().impl,
    served = DAY
  ) => {
    const root = mkdtempSync(join(tmpdir(), 'redeem-'));
    writeCopy(root, DAY);
    const wrangler = (args: string[]) =>
      args[0] === 'whoami'
        ? `Account ${ACCOUNT}`
        : args[0] === 'deployments'
          ? statusAnswer()
          : viewAnswer(served);
    const printed: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      printed.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      printed.push(String(chunk));
      return true;
    });
    const code = await main(argv, env, impl, { root, wrangler });
    return { code, text: printed.join('') };
  };
  const mustNotFetch = () =>
    vi.fn((): Promise<Response> => {
      throw new Error('must not fetch');
    });

  it('takes the day as its only argument, and the rest from the environment', async () => {
    const { calls, impl } = world();
    expect(await cli(REFRESH, ENV, impl)).toEqual({ code: 0, text: DONE });
    expect(calls).toHaveLength(2);

    const fetchSpy = mustNotFetch();
    const argument = await cli(['--code', CODE], ENV, fetchSpy);
    expect(argument.code).toBe(1);
    expect(argument.text).toMatch(/^usage: /);
    for (const env of [
      { ...ENV, STAGING_URL: '' },
      { ...ENV, WT_SUPER_PASSWORD: '' },
      { ...ENV, WT_SUPER_CODE: undefined },
      {},
    ]) {
      const missing = await cli(REFRESH, env, fetchSpy);
      expect(missing.code, JSON.stringify(env)).toBe(1);
      expect(missing.text).toBe(
        'STAGING_URL, WT_SUPER_PASSWORD and WT_SUPER_CODE are required (environment only)\n'
      );
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('takes the day from STAGING_REFRESH_DAY too', async () => {
    const { calls, impl } = world();
    expect(await cli([], { ...ENV, STAGING_REFRESH_DAY: DAY }, impl)).toEqual({
      code: 0,
      text: DONE,
    });
    expect(calls).toHaveLength(2);
  });

  it('sends nothing when the Worker serves another copy', async () => {
    const fetchSpy = mustNotFetch();
    const r = await cli(REFRESH, ENV, fetchSpy, '20270122');
    expect(r.code).toBe(1);
    expect(r.text).toBe(
      `refused: the Worker does not serve the copy of refresh ${DAY}\n`
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('sends nothing to a staging-like host that is not our deployed Worker', async () => {
    const fetchSpy = mustNotFetch();
    const r = await cli(
      REFRESH,
      { ...ENV, STAGING_URL: 'https://terrastories-staging-api.x.workers.dev' },
      fetchSpy
    );
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/^refused: STAGING_URL /);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('without a day, sends only to a rehearsal on this machine', async () => {
    const fetchSpy = mustNotFetch();
    const refused = await cli([], ENV, fetchSpy);
    expect(refused.code).toBe(1);
    expect(refused.text).toMatch(/^refused: without --refresh YYYYMMDD/);
    expect(fetchSpy).not.toHaveBeenCalled();
    const { calls, impl } = world();
    expect(
      await cli([], { ...ENV, STAGING_URL: 'http://127.0.0.1:9' }, impl)
    ).toEqual({ code: 0, text: DONE });
    expect(calls).toHaveLength(2);
  });

  it('refuses a URL that is not a staging one before any request', async () => {
    for (const url of [
      'https://our.terrastories.app',
      'https://terrastories.herokuapp.com',
      'http://127.0.0.1:9',
      'https://api.example.org',
      'not a url',
    ]) {
      const fetchSpy = mustNotFetch();
      const r = await cli(REFRESH, { ...ENV, STAGING_URL: url }, fetchSpy);
      expect(r.code, url).toBe(1);
      expect(r.text, url).toMatch(/^refused: STAGING_URL /);
      expect(r.text, url).not.toContain(url);
      expect(fetchSpy, url).not.toHaveBeenCalled();
    }
  });

  it('does not send to a custom host that the deploy does not name', async () => {
    const fetchSpy = mustNotFetch();
    const r = await cli(
      REFRESH,
      {
        ...ENV,
        STAGING_URL: 'https://staging-api.example.org',
        STAGING_ALLOW_HOST: 'staging-api.example.org',
      },
      fetchSpy
    );
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/^refused: STAGING_URL /);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('exits 1 when the server refuses the code, or does not answer', async () => {
    for (const status of [400, 401, 503]) {
      const r = await cli(REFRESH, ENV, world(status).impl);
      expect(r.code).toBe(1);
      // After a 5xx the password may have been stored; after a 4xx it was not.
      expect(r.text).toBe(
        `POST ${REDEEM} answered ${status}${status >= 500 ? `; ${MAY_BE_SET}` : ''}\n`
      );
    }
    // The text of a network error may hold anything: none of it is printed.
    const down = await cli(REFRESH, ENV, async () => {
      throw new TypeError(`fetch failed; ${PASSWORD}; ${COOKIE}`);
    });
    expect(down.code).toBe(1);
    expect(down.text).toBe(
      `POST ${REDEEM}: no answer (a redirect, a network error or a timeout); ${MAY_BE_SET}\n`
    );
  });

  it('never prints the code, the password, the verifier or the cookie', async () => {
    const runs = [world(), world(401)];
    const secrets = [
      CODE,
      PASSWORD,
      COOKIE,
      COOKIE.slice('ts_session='.length),
    ];
    const codes: number[] = [];
    for (const { calls, impl } of runs) {
      const { code, text } = await cli(REFRESH, ENV, impl);
      codes.push(code);
      for (const call of calls) {
        if (!call.body) continue;
        const { password } = JSON.parse(call.body);
        secrets.push(password.salt, password.derivedKey);
      }
      for (const secret of secrets) expect(text).not.toContain(secret);
    }
    // One run set the password, the other was refused: each sent a verifier.
    expect(codes).toEqual([0, 1]);
    expect(runs.map(({ calls }) => calls.length)).toEqual([2, 1]);
    expect(new Set(secrets).size).toBe(secrets.length);
  });

  it('the process exits 1 when a variable is missing, or the address is refused', () => {
    // Both stop before any request, so this needs no network.
    const run = (env: Record<string, string>) =>
      spawnSync(
        join(ROOT, 'node_modules/.bin/tsx'),
        ['scripts/staging/redeem-super-admin.ts', ...REFRESH],
        {
          cwd: ROOT,
          encoding: 'utf8',
          input: '',
          env: { ...process.env, STAGING_ALLOW_HOST: '', ...env },
        }
      );
    const missing = run({ WT_SUPER_PASSWORD: PASSWORD, WT_SUPER_CODE: CODE });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toMatch(
      /STAGING_URL, WT_SUPER_PASSWORD and WT_SUPER_CODE are required \(environment only\)/
    );
    const refused = run({ ...ENV, STAGING_URL: 'https://api.example.org' });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/^refused: STAGING_URL /);
    for (const r of [missing, refused]) {
      expect(r.stdout).toBe('');
      for (const secret of [CODE, PASSWORD])
        expect(r.stderr).not.toContain(secret);
    }
  });
});

describe('step 7 of the guide, on the real routes', () => {
  const ORIGIN = 'https://terrastories-staging-api.example.workers.dev';
  const USERNAME = 'operator';

  it("gives the account of super-admin.sql a password, and the walkthrough's sign-in works with it", async () => {
    const sqlite = new Sqlite(':memory:');
    sqlite.pragma('foreign_keys = ON');
    try {
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: 'src/db/migrations' });
      // The first two SQL blocks of the page, run as the operator runs them:
      // the account, then the check that the code is stored.
      const page = readFileSync(
        join(ROOT, 'docs/SUPER-ADMIN-SETUP.md'),
        'utf8'
      );
      const [account, check] = [...page.matchAll(/```sql\n([\s\S]*?)```/g)].map(
        (m) => m[1]!
      );
      const codeHash = createHash('sha256').update(CODE).digest('hex');
      sqlite.exec(
        account
          .replaceAll('{{USERNAME}}', USERNAME)
          .replaceAll('{{CODE_HASH}}', codeHash)
      );
      const stored = sqlite
        .prepare(check.replace("'{{CODE_HASH}}'", '?'))
        .get(codeHash) as { stored: number };
      expect(stored.stored).toBe(1);

      // Built at runtime, as tests/hono does: never a committed literal. The
      // request log of the app is dropped here.
      const app = createHonoApp({
        repository: new HonoFoundationRepository(db),
        storage: { read: async () => null },
        logger: createJsonLogger({ sink: () => undefined }),
        serverSecret: randomBytes(32).toString('hex'),
        secureCookies: false,
        publicOrigin: ORIGIN,
        trustProxy: true,
      });
      const post = (path: string, body: unknown) =>
        app.request(ORIGIN + path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      /** The sign-in of the walkthrough: prelogin, stretch, login. */
      const signIn = async () => {
        const pre = await post('/v2/auth/prelogin', { identifier: USERNAME });
        const { derivedKey } = await loginMaterial(
          PASSWORD,
          (await pre.json()) as PreloginAnswer
        );
        return post('/v2/auth/login', { identifier: USERNAME, derivedKey });
      };
      const cookieOf = (res: Response) =>
        res.headers.get('set-cookie')!.split(';')[0];
      const whoIs = (cookie: string) =>
        app.request(ORIGIN + '/v2/auth/me', { headers: { cookie } });

      // The account has the code and no password.
      expect((await signIn()).status).toBe(401);

      let opened = '';
      await setSuperAdminPassword(
        async (url, init) => {
          const res = await app.request(url, init);
          opened ||= cookieOf(res);
          return res;
        },
        ORIGIN,
        PASSWORD,
        CODE
      );

      const signedIn = await signIn();
      expect(signedIn.status).toBe(200);
      expect(await (await whoIs(cookieOf(signedIn))).json()).toMatchObject({
        user: { username: USERNAME, role: 'super_admin', communityId: null },
      });
      // The session of the code is ended, and the code is spent: the route
      // answers that the way it answers a wrong code.
      expect((await whoIs(opened)).status).toBe(401);
      await expect(
        setSuperAdminPassword(
          async (url, init) => app.request(url, init),
          ORIGIN,
          PASSWORD,
          CODE
        )
      ).rejects.toThrow(`POST ${REDEEM} answered 401`);
    } finally {
      sqlite.close();
    }
  }, 30_000);
});
