/**
 * Rate-limit store outage at the credential endpoints (issue #138).
 *
 * `docs/OPERATIONS-GOVERNANCE.md` §8 records the stance: credential endpoints
 * keep their database-backed `AuthThrottle`, which *fails closed when the
 * throttle store is unreadable*, while the edge limiter may fail open. This
 * file pins that stance at the real store boundary — the `auth_throttle`
 * table itself, nothing mocked at the repository — for every throttled route
 * §8 names:
 *
 *   POST /v2/auth/login, POST /v2/auth/recovery/redeem,
 *   POST /v2/auth/recovery-codes, POST /v2/auth/password, PATCH /v2/auth/me
 *   (identifier change), POST /v2/community/withdrawal (step-up),
 *   POST /v2/bootstrap and POST /v2/bootstrap/claim.
 *
 * Three failure shapes:
 *
 * 1. **Unreadable** — the table is renamed away. A request that would
 *    succeed answers the content-free `503 { error: 'Service unavailable' }`,
 *    issues no session cookie and writes nothing: no credential is verified,
 *    no session minted and no code or token consumed while the brake cannot
 *    be read. Attribution: while the table is away an authenticated read
 *    (`GET /v2/auth/me`) and a public read (`GET /v2/bootstrap`) still answer
 *    200, so the 503 can only come from the throttle read. Once the table is
 *    back the very same request succeeds — the positive control that it had
 *    reached the brake and nothing else was broken.
 *
 * 2. **Reset refused** — the table reads normally but a trigger rejects every
 *    DELETE. The credential has verified and its write has already committed
 *    when the counters are cleared, so a refused reset is housekeeping: the
 *    response is the ordinary success and the failure is logged content-free.
 *    A 503 there would deny a session, password or code change that is
 *    already durable (and, for claim and redeem, swallow a one-time sheet).
 *
 * 3. **Write refused** — the table reads normally but a trigger rejects every
 *    INSERT, UPDATE and DELETE, so no failure can be counted. A route that
 *    re-verifies a password then answers the same `503` to a wrong and to a
 *    right one, and commits nothing: otherwise the difference would tell a
 *    guesser which password is right while no block can engage.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoAuthRepository } from '../../src/repositories/hono-auth.repository.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { communitiesSqlite } from '../../src/db/schema/communities.js';
import { usersSqlite } from '../../src/db/schema/users.js';
import { authThrottleSqlite } from '../../src/db/schema/sessions.js';
import {
  claimTokensSqlite,
  loginCodesSqlite,
} from '../../src/db/schema/login_codes.js';
import {
  ARGON2ID_ALGORITHM,
  ARGON2ID_PARAMS,
  AUTH_UNKNOWN_CLIENT_IP,
  CLAIM_TOKEN_MAX_TTL_MS,
} from '../../src/shared/auth-policy.js';
import { sha256Hex, toBase64Url } from '../../src/shared/auth-crypto.js';
import { normalizeSearchText } from '../../src/shared/utils/search-normalize.js';
import {
  argon2Seed,
  makeDerivedKey,
  makeServerSecret,
  makeVerifierSalt,
} from './auth-test-utils.js';

const API_ORIGIN = 'https://api.example.test';
const BOOTSTRAP_SECRET = 'outage-operator-secret-0123456789abcdef';
const NOW = new Date('2026-06-01T12:00:00.000Z');
/** `app.request` has no socket peer, so every request shares this bucket. */
const CLIENT_IP = AUTH_UNKNOWN_CLIENT_IP;
const SERVICE_UNAVAILABLE = { error: 'Service unavailable' };

/** A client-stretched verifier exactly as a browser enrols one (§7 step 2). */
const passwordPayload = (derivedKey: string = makeDerivedKey()) => ({
  algorithm: ARGON2ID_ALGORITHM,
  salt: makeVerifierSalt(),
  params: { ...ARGON2ID_PARAMS },
  derivedKey,
});

const totalChanges = (sqlite: Sqlite.Database): number =>
  (sqlite.prepare('SELECT total_changes() AS c').get() as { c: number }).c;

/** Take the throttle store away and put it back, whatever the block answers. */
async function withThrottleStoreAway(
  sqlite: Sqlite.Database,
  run: () => Promise<void>
): Promise<void> {
  sqlite.exec('ALTER TABLE auth_throttle RENAME TO auth_throttle_outage_hold');
  try {
    await run();
  } finally {
    sqlite.exec(
      'ALTER TABLE auth_throttle_outage_hold RENAME TO auth_throttle'
    );
  }
}

/** Leave the throttle store readable, but refuse every write to it. */
function refuseThrottleWrites(sqlite: Sqlite.Database): void {
  for (const event of ['insert', 'update', 'delete'])
    sqlite.exec(
      `CREATE TRIGGER auth_throttle_write_refused_${event} BEFORE ${event.toUpperCase()} ON auth_throttle
         BEGIN SELECT RAISE(ABORT, 'throttle store refuses writes'); END`
    );
}

/** Undo {@link refuseThrottleWrites}. */
function acceptThrottleWrites(sqlite: Sqlite.Database): void {
  for (const event of ['insert', 'update', 'delete'])
    sqlite.exec(`DROP TRIGGER auth_throttle_write_refused_${event}`);
}

const openDbs: Sqlite.Database[] = [];

/** One `auth_throttle` counter row (§6.8). */
interface CounterRow {
  key: string;
  kind: 'account' | 'ip' | 'claim';
  communityId: number | null;
  failures: number;
  windowStartedAt: number;
  blockedUntil: number | null;
}

async function setup(options: { fresh?: boolean } = {}) {
  const sqlite = new Sqlite(':memory:');
  sqlite.pragma('foreign_keys = ON');
  openDbs.push(sqlite);
  const db = drizzle(sqlite);
  migrate(db, { migrationsFolder: 'src/db/migrations' });
  const secret = makeServerSecret();
  const app = createHonoApp({
    repository: new HonoFoundationRepository(db),
    storage: { read: async () => null },
    serverSecret: secret,
    bootstrapSecret: BOOTSTRAP_SECRET,
    secureCookies: false,
    publicOrigin: API_ORIGIN,
    now: () => NOW,
  });

  /** Credential material that must never reach a log line. */
  const secrets: string[] = [];

  // `POST /v2/bootstrap` only opens on an installation that holds no row at
  // all, so that route gets an empty database and dummies for the rest.
  let admin = { id: 0, email: '', key: makeDerivedKey(), communityId: 0 };
  let claim = { id: 0, token: '', communityId: 0 };
  if (options.fresh !== true) {
    const [root] = await db
      .insert(usersSqlite)
      .values({
        email: 'root@outage.example.test',
        username: 'outage_root',
        emailNormalized: normalizeSearchText('root@outage.example.test'),
        usernameNormalized: normalizeSearchText('outage_root'),
        ...(await argon2Seed(makeDerivedKey())),
        firstName: '',
        lastName: '',
        role: 'super_admin',
        communityId: null,
        isActive: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .returning({ id: usersSqlite.id });
    const [alpha] = await db
      .insert(communitiesSqlite)
      .values({
        name: 'Outage Alpha',
        slug: 'outage-alpha',
        locale: 'en',
        publicStories: false,
        isActive: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .returning({ id: communitiesSqlite.id });
    const email = 'admin@outage.example.test';
    const key = makeDerivedKey();
    const [user] = await db
      .insert(usersSqlite)
      .values({
        email,
        username: 'outage_admin',
        emailNormalized: normalizeSearchText(email),
        usernameNormalized: normalizeSearchText('outage_admin'),
        ...(await argon2Seed(key)),
        firstName: 'Ad',
        lastName: 'Min',
        role: 'admin',
        communityId: alpha!.id,
        isActive: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .returning({ id: usersSqlite.id });
    admin = { id: user!.id, email, key, communityId: alpha!.id };
    secrets.push(email, key);

    // An empty, never-administered community with an outstanding claim token.
    // Claimable only while it keeps its provisioning defaults (`name = slug`).
    const [hosted] = await db
      .insert(communitiesSqlite)
      .values({
        name: 'outage-hosted',
        slug: 'outage-hosted',
        locale: 'en',
        publicStories: false,
        isActive: true,
        createdAt: NOW,
        updatedAt: NOW,
      })
      .returning({ id: communitiesSqlite.id });
    const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
    const [claimRow] = await db
      .insert(claimTokensSqlite)
      .values({
        communityId: hosted!.id,
        tokenHash: await sha256Hex(token),
        issuedBy: root!.id,
        createdAt: NOW.getTime(),
        expiresAt: NOW.getTime() + CLAIM_TOKEN_MAX_TTL_MS,
      })
      .returning({ id: claimTokensSqlite.id });
    claim = { id: claimRow!.id, token, communityId: hosted!.id };
    secrets.push(token);
  }

  const request = async (
    method: 'GET' | 'POST' | 'PATCH',
    path: string,
    body?: unknown,
    headers: Record<string, string> = {}
  ): Promise<Response> =>
    app.request(`${API_ORIGIN}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  return {
    sqlite,
    db,
    secret,
    admin,
    claim,
    secrets,
    request,
    /** A live admin session cookie. */
    async session(): Promise<string> {
      const res = await request('POST', '/v2/auth/login', {
        identifier: admin.email,
        derivedKey: admin.key,
      });
      expect(res.status).toBe(200);
      const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      secrets.push(cookie.slice('ts_session='.length));
      return cookie;
    },
    /** One unused `recovery` code of the admin. */
    async recoveryCode(): Promise<string> {
      const code = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      await db.insert(loginCodesSqlite).values({
        userId: admin.id,
        communityId: admin.communityId,
        purpose: 'recovery',
        codeHash: await sha256Hex(code),
        createdBy: admin.id,
        createdAt: NOW.getTime(),
        expiresAt: null,
      });
      return code;
    },
    /**
     * Failure counters below the block threshold, keyed exactly as the app
     * keys them, so a successful request has rows to clear. Returns how many.
     */
    async seedThrottle(counters: { account?: boolean; claim?: boolean }) {
      const authRepo = new HonoAuthRepository(db);
      const spent = {
        failures: 1,
        windowStartedAt: NOW.getTime(),
        blockedUntil: null,
      };
      const rows: CounterRow[] = [
        {
          key: await authRepo.ipThrottleKey(CLIENT_IP, secret),
          kind: 'ip',
          communityId: null,
          ...spent,
        },
      ];
      if (counters.account === true)
        rows.push({
          key: await authRepo.accountThrottleKey(admin.id, secret),
          kind: 'account',
          communityId: admin.communityId,
          ...spent,
        });
      if (counters.claim === true)
        rows.push({
          key: await authRepo.claimThrottleKey(claim.id, secret),
          kind: 'claim',
          communityId: claim.communityId,
          ...spent,
        });
      await db.insert(authThrottleSqlite).values(rows);
      return rows.length;
    },
    throttleRows: (): number =>
      (
        sqlite.prepare('SELECT COUNT(*) AS c FROM auth_throttle').get() as {
          c: number;
        }
      ).c,
    /** Key and failure count of every counter row, to compare. */
    counters: () =>
      sqlite
        .prepare('SELECT key, failures FROM auth_throttle ORDER BY key')
        .all() as Array<{ key: string; failures: number }>,
  };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

/** One throttled credential route and the request that would succeed on it. */
interface Endpoint {
  /** `METHOD /path`, for the test name. */
  route: string;
  /** Status of the same request once the throttle store answers normally. */
  success: number;
  build: (f: Fixture) => Promise<{
    request: () => Promise<Response>;
    /** A read that never consults the throttle. */
    control: () => Promise<Response>;
  }>;
}

/** A route whose success also clears its counters. */
interface ResettingEndpoint extends Endpoint {
  /** Which per-subject counter the success clears, besides the per-IP one. */
  counters: 'account' | 'claim';
  /** The content-free log marker of a refused reset. */
  marker: string;
}

const authenticated = async (
  f: Fixture,
  build: (cookie: string) => () => Promise<Response>
): Promise<Awaited<ReturnType<Endpoint['build']>>> => {
  const cookie = await f.session();
  return {
    request: build(cookie),
    control: () => f.request('GET', '/v2/auth/me', undefined, { cookie }),
  };
};

const publicRead = (f: Fixture) => () => f.request('GET', '/v2/bootstrap');

const resetting: ResettingEndpoint[] = [
  {
    route: 'POST /v2/auth/login',
    success: 200,
    counters: 'account',
    marker: 'auth.login.throttle_reset',
    build: async (f) => ({
      request: () =>
        f.request('POST', '/v2/auth/login', {
          identifier: f.admin.email,
          derivedKey: f.admin.key,
        }),
      control: publicRead(f),
    }),
  },
  {
    route: 'POST /v2/auth/recovery/redeem',
    success: 200,
    counters: 'account',
    marker: 'auth.recovery.redeem.throttle_reset',
    build: async (f) => {
      const body = {
        code: await f.recoveryCode(),
        password: passwordPayload(),
      };
      f.secrets.push(body.code, body.password.derivedKey);
      return {
        request: () => f.request('POST', '/v2/auth/recovery/redeem', body),
        control: publicRead(f),
      };
    },
  },
  {
    route: 'POST /v2/bootstrap/claim',
    success: 201,
    counters: 'claim',
    marker: 'claim_token.throttle_reset',
    build: async (f) => {
      const body = {
        token: f.claim.token,
        username: 'outage_claimant',
        password: passwordPayload(),
      };
      f.secrets.push(body.password.derivedKey);
      return {
        request: () => f.request('POST', '/v2/bootstrap/claim', body),
        control: publicRead(f),
      };
    },
  },
  {
    route: 'POST /v2/auth/recovery-codes',
    success: 201,
    counters: 'account',
    marker: 'auth.recovery_codes.throttle_reset',
    build: (f) =>
      authenticated(
        f,
        (cookie) => () =>
          f.request(
            'POST',
            '/v2/auth/recovery-codes',
            { currentDerivedKey: f.admin.key },
            { cookie }
          )
      ),
  },
  {
    route: 'POST /v2/auth/password',
    success: 200,
    counters: 'account',
    marker: 'auth.password.change.throttle_reset',
    build: (f) => {
      const material = passwordPayload();
      f.secrets.push(material.derivedKey);
      const body = { currentDerivedKey: f.admin.key, ...material };
      return authenticated(
        f,
        (cookie) => () =>
          f.request('POST', '/v2/auth/password', body, { cookie })
      );
    },
  },
  {
    route: 'PATCH /v2/auth/me',
    success: 200,
    counters: 'account',
    marker: 'auth.identifier.change.throttle_reset',
    build: (f) =>
      authenticated(
        f,
        (cookie) => () =>
          f.request(
            'PATCH',
            '/v2/auth/me',
            { username: 'outage_renamed', currentDerivedKey: f.admin.key },
            { cookie }
          )
      ),
  },
  {
    route: 'POST /v2/community/withdrawal',
    success: 200,
    counters: 'account',
    marker: 'community.sovereignty.throttle_reset',
    build: (f) =>
      authenticated(
        f,
        (cookie) => () =>
          f.request(
            'POST',
            '/v2/community/withdrawal',
            { currentDerivedKey: f.admin.key },
            { cookie }
          )
      ),
  },
];

const endpoints: Array<Endpoint & { fresh?: boolean }> = [
  ...resetting,
  {
    route: 'POST /v2/bootstrap',
    success: 201,
    fresh: true,
    build: async (f) => ({
      request: () =>
        f.request('POST', '/v2/bootstrap', {
          bootstrapSecret: BOOTSTRAP_SECRET,
          community: { name: 'Outage Nation', slug: 'outage-nation' },
          admin: { username: 'outage_owner', password: passwordPayload() },
        }),
      control: publicRead(f),
    }),
  },
];

/**
 * The routes that re-verify a password. Each takes the credential that
 * verifies (`hit`) and one that does not (`miss`) in the same request shape.
 */
const passwordRoutes: Array<{
  /** `METHOD /path`, for the test name. */
  route: string;
  /** Status of the miss once the throttle store takes writes. */
  refusal: number;
  /** Status of the hit once the throttle store takes writes. */
  success: number;
  build: (f: Fixture) => Promise<{
    miss: () => Promise<Response>;
    hit: () => Promise<Response>;
  }>;
}> = [
  {
    route: 'POST /v2/auth/login',
    refusal: 401,
    success: 200,
    build: async (f) => {
      const login = (derivedKey: string) => () =>
        f.request('POST', '/v2/auth/login', {
          identifier: f.admin.email,
          derivedKey,
        });
      return { miss: login(makeDerivedKey()), hit: login(f.admin.key) };
    },
  },
  {
    route: 'POST /v2/auth/password',
    refusal: 401,
    success: 200,
    build: async (f) => {
      const cookie = await f.session();
      const material = passwordPayload();
      const change = (currentDerivedKey: string) => () =>
        f.request(
          'POST',
          '/v2/auth/password',
          { currentDerivedKey, ...material },
          { cookie }
        );
      return { miss: change(makeDerivedKey()), hit: change(f.admin.key) };
    },
  },
  {
    route: 'PATCH /v2/auth/me',
    refusal: 403,
    success: 200,
    build: async (f) => {
      const cookie = await f.session();
      const rename = (currentDerivedKey: string) => () =>
        f.request(
          'PATCH',
          '/v2/auth/me',
          { username: 'outage_renamed', currentDerivedKey },
          { cookie }
        );
      return { miss: rename(makeDerivedKey()), hit: rename(f.admin.key) };
    },
  },
  ...(
    [
      ['/v2/auth/recovery-codes', 201],
      ['/v2/community/withdrawal', 200],
    ] as const
  ).map(([path, success]) => ({
    route: `POST ${path}`,
    refusal: 401,
    success,
    build: async (f: Fixture) => {
      const cookie = await f.session();
      const stepUp = (currentDerivedKey: string) => () =>
        f.request('POST', path, { currentDerivedKey }, { cookie });
      return { miss: stepUp(makeDerivedKey()), hit: stepUp(f.admin.key) };
    },
  })),
];

describe('Rate-limit store outage at the credential endpoints (#138)', () => {
  afterEach(() => {
    while (openDbs.length > 0) openDbs.pop()?.close();
  });

  it.each(endpoints)(
    'fails closed while the throttle store is unreadable: $route',
    async (endpoint) => {
      const f = await setup({ fresh: endpoint.fresh });
      const { request, control } = await endpoint.build(f);

      await withThrottleStoreAway(f.sqlite, async () => {
        // Attribution: only the brake is away. The session store and the rest
        // of the database keep answering, so the 503 below can come from
        // nothing but the throttle read.
        const read = await control();
        expect(read.status).toBe(200);
        await read.text();
        const writes = totalChanges(f.sqlite);

        const res = await request();
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual(SERVICE_UNAVAILABLE);
        expect(res.headers.get('set-cookie')).toBeNull();
        expect(totalChanges(f.sqlite)).toBe(writes);
      });

      // Positive control: the store is back and the very same request now
      // passes the brake and succeeds, so the 503 was the outage alone.
      const recovered = await request();
      expect(recovered.status).toBe(endpoint.success);
    }
  );

  it.each(resetting)(
    'keeps the committed success when the counter reset is refused: $route',
    async (endpoint) => {
      const f = await setup();
      const { request } = await endpoint.build(f);
      const seeded = await f.seedThrottle({
        [endpoint.counters]: true,
      });
      // The store still reads; it refuses every DELETE.
      f.sqlite.exec(
        `CREATE TRIGGER auth_throttle_reset_refused BEFORE DELETE ON auth_throttle
           BEGIN SELECT RAISE(ABORT, 'throttle store refuses deletes'); END`
      );
      const logged = vi
        .spyOn(console, 'error')
        .mockImplementation(() => undefined);
      // Read before the spy is restored: restoring also clears its history.
      let lines = '';
      let status = 0;
      try {
        const res = await request();
        status = res.status;
        lines = JSON.stringify(logged.mock.calls);
      } finally {
        logged.mockRestore();
      }

      expect(status).toBe(endpoint.success);
      // The refusal really reached the store: the stale counters survive.
      expect(f.throttleRows()).toBe(seeded);
      expect(lines).toContain(endpoint.marker);
      for (const value of f.secrets) expect(lines).not.toContain(value);
    }
  );

  it.each(passwordRoutes)(
    'answers a right and a wrong password alike while the throttle store refuses every write: $route',
    async (endpoint) => {
      const f = await setup();
      const { miss, hit } = await endpoint.build(f);
      await f.seedThrottle({ account: true });

      // Control: on a store that takes writes the same miss is refused in
      // the ordinary way and counted on both of the caller's counters.
      const counted = await miss();
      expect(counted.status).toBe(endpoint.refusal);
      const healthy = f.counters();
      expect(healthy.map((row) => row.failures)).toEqual([2, 2]);

      // The store still reads; it refuses every write.
      refuseThrottleWrites(f.sqlite);
      const writes = totalChanges(f.sqlite);
      for (const attempt of [miss, hit]) {
        const res = await attempt();
        expect(res.status).toBe(503);
        expect(await res.json()).toEqual(SERVICE_UNAVAILABLE);
        expect(res.headers.get('set-cookie')).toBeNull();
      }
      // Nothing was committed, and no counter moved.
      expect(totalChanges(f.sqlite)).toBe(writes);
      expect(f.counters()).toEqual(healthy);

      // Positive control: the same right password succeeds once writes return.
      acceptThrottleWrites(f.sqlite);
      expect((await hit()).status).toBe(endpoint.success);
      expect(f.counters()).toEqual([]);
    }
  );

  it('does not start the failure window of a password that verified', async () => {
    const f = await setup();
    const authRepo = new HonoAuthRepository(f.db);
    const account = { id: f.admin.id, communityId: f.admin.communityId };
    // A verified request whose counters were not reset, as after a conflict.
    await authRepo.assertThrottleWritable(account, f.secret);
    const minute = 60_000;
    const fail = (at: number) =>
      authRepo.recordLoginFailure(
        { account, clientIp: CLIENT_IP, now: NOW.getTime() + at * minute },
        f.secret
      );
    // The window is 15 minutes from the first failure, not from the request.
    await fail(14);
    await fail(16);
    expect(f.counters().map((row) => row.failures)).toEqual([2, 2]);
    // The write check leaves a counter that is there as it is.
    await authRepo.assertThrottleWritable(account, f.secret);
    expect(f.counters().map((row) => row.failures)).toEqual([2, 2]);
  });
});
