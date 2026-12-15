/**
 * End-to-end forwarded-header spoofing tests for the login throttles
 * (issue #138, SPEC-V2 §6.8).
 *
 * The unit tests pin `clientIpOf`; these drive the real login route and
 * prove the throttle outcomes: with `trustProxy` off a rotating
 * `X-Forwarded-For` stays in one per-IP bucket, with it on only the
 * rightmost (proxy-appended) entry decides (a usable forwarded entry
 * beats the socket peer the Node entrypoint also supplies; an unusable
 * rightmost entry falls back to that peer, and rotating addresses
 * inside one IPv6 /64 — or switching between an IPv4 address and its
 * IPv4-mapped form — stays in one bucket), on Workers
 * only `cf-connecting-ip` decides — proven both through the app flags
 * and through the real `src/worker.ts` entrypoint on workerd/D1, where
 * an unusable cf value with a rotating chain still collapses to the
 * single `unknown` bucket — while on Node a forged `cf-connecting-ip`
 * is ignored in both trust modes, a rotating `x-real-ip` is ignored
 * unless the operator explicitly names it as the trusted-proxy header,
 * the per-account counter blocks across addresses, and the correct key
 * is admitted again once `blockedUntil` has passed. A throttled login
 * answers the same uniform 401 as a wrong
 * key, so "blocked" is proven by the correct key being refused (and by
 * the throttle row state), never by a distinct status.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { count, eq } from 'drizzle-orm';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoAuthRepository } from '../../src/repositories/hono-auth.repository.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import {
  authThrottleSqlite,
  sessionsSqlite,
} from '../../src/db/schema/sessions.js';
import { communitiesSqlite } from '../../src/db/schema/communities.js';
import { usersSqlite } from '../../src/db/schema/users.js';
import {
  AUTH_THROTTLE_MAX_FAILURES,
  authThrottleBackoffMs,
} from '../../src/shared/auth-policy.js';
import { normalizeSearchText } from '../../src/shared/utils/search-normalize.js';
import { argon2Seed, makeDerivedKey } from './auth-test-utils.js';
import {
  applyD1Migrations,
  bundleWorkerModule,
  startWorkerRuntime,
} from '../helpers/worker-runtime.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const VICTIM_EMAIL = 'victim@spoof.example.test';
const OTHER_EMAIL = 'other@spoof.example.test';

describe('forwarded-header spoofing against the login throttles (#138)', () => {
  const openDbs: Sqlite.Database[] = [];

  afterEach(() => {
    while (openDbs.length > 0) openDbs.pop()?.close();
  });

  async function setup(
    options: {
      trustProxy?: boolean;
      trustedProxyHeader?: 'x-real-ip';
      isWorkers?: boolean;
      // A constant peer, or a getter for tests that move the socket peer
      // (the positive control in the trustProxy-off test).
      socketPeer?: string | (() => string);
    } = {}
  ) {
    let nowMs = NOW.getTime();
    const sqlite = new Sqlite(':memory:');
    sqlite.pragma('foreign_keys = ON');
    openDbs.push(sqlite);
    const db = drizzle(sqlite);
    migrate(db, { migrationsFolder: 'src/db/migrations' });

    const [alpha] = await db
      .insert(communitiesSqlite)
      .values({
        name: 'Spoof Alpha',
        slug: 'spoof-alpha',
        publicStories: true,
        isActive: true,
      })
      .returning();
    const stretchedKey = makeDerivedKey();
    const seed = await argon2Seed(stretchedKey);
    const base = {
      firstName: 'Spoof',
      lastName: 'Target',
      isActive: true as const,
      role: 'member',
      communityId: alpha!.id,
    };
    await db.insert(usersSqlite).values([
      {
        ...base,
        ...seed,
        email: VICTIM_EMAIL,
        username: 'spoof_victim',
        emailNormalized: normalizeSearchText(VICTIM_EMAIL),
        usernameNormalized: normalizeSearchText('spoof_victim'),
      },
      {
        ...base,
        ...seed,
        email: OTHER_EMAIL,
        username: 'spoof_other',
        emailNormalized: normalizeSearchText(OTHER_EMAIL),
        usernameNormalized: normalizeSearchText('spoof_other'),
      },
    ]);

    const secret = makeDerivedKey();
    const app = createHonoApp({
      repository: new HonoFoundationRepository(db),
      storage: { read: async () => null },
      serverSecret: secret,
      secureCookies: false,
      now: () => new Date(nowMs),
      ...(options.trustProxy === undefined
        ? {}
        : { trustProxy: options.trustProxy }),
      ...(options.trustedProxyHeader === undefined
        ? {}
        : { trustedProxyHeader: options.trustedProxyHeader }),
      ...(options.isWorkers === undefined
        ? {}
        : { isWorkers: options.isWorkers }),
      ...(options.socketPeer === undefined
        ? {}
        : {
            clientAddress: () =>
              typeof options.socketPeer === 'function'
                ? (options.socketPeer as () => string)()
                : (options.socketPeer as string),
          }),
    });
    const postLogin = (body: unknown, headers: Record<string, string> = {}) =>
      app.request('http://test/v2/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
      });
    const repository = new HonoAuthRepository(db);
    const ipState = async (ip: string) =>
      repository.throttleState(
        await repository.ipThrottleKey(ip, secret),
        nowMs
      );
    const accountState = async (email: string) => {
      const [account] = await db
        .select({ id: usersSqlite.id })
        .from(usersSqlite)
        .where(eq(usersSqlite.email, email));
      return repository.throttleState(
        await repository.accountThrottleKey(account!.id, secret),
        nowMs
      );
    };
    const throttleRows = () => db.select().from(authThrottleSqlite);
    const sessionCount = async () =>
      (await db.select({ value: count() }).from(sessionsSqlite))[0]?.value;
    return {
      stretchedKey,
      postLogin,
      ipState,
      accountState,
      throttleRows,
      sessionCount,
      setNow: (ms: number) => {
        nowMs = ms;
      },
    };
  }

  const expectUniform401 = async (response: Response) => {
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'Invalid credentials' });
  };

  type PostLogin = (
    body: unknown,
    headers?: Record<string, string>
  ) => Promise<Response>;

  // Ten failures for identifiers that resolve to no account: only the
  // per-IP row may be written, so any block that follows is the per-IP
  // throttle's doing.
  const failUnknownTenTimes = async (
    postLogin: PostLogin,
    headersFor: (attempt: number) => Record<string, string>
  ) => {
    for (let attempt = 0; attempt < AUTH_THROTTLE_MAX_FAILURES; attempt += 1) {
      const response = await postLogin(
        {
          identifier: `nobody-${attempt}@spoof.example.test`,
          derivedKey: makeDerivedKey(),
        },
        headersFor(attempt)
      );
      expect(response.status).toBe(401);
    }
  };

  it('keeps one per-IP bucket when trustProxy is off and X-Forwarded-For rotates', async () => {
    // The Node entrypoint supplies the socket peer via `clientAddress`;
    // a constant peer stands in for one direct client. The forwarded
    // headers are caller noise and must never mint a fresh bucket.
    let socketPeer = '198.51.100.24';
    const { postLogin, stretchedKey, ipState, throttleRows, sessionCount } =
      await setup({ trustProxy: false, socketPeer: () => socketPeer });
    const rotated = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `203.0.113.${10 + i}`
    );
    // A forged cf-connecting-ip is just as caller-controlled on Node as
    // the forwarded headers: it must be ignored here too (only the
    // Workers entrypoint may honour it).
    const forgedCf = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `198.51.100.${100 + i}`
    );
    await failUnknownTenTimes(postLogin, (attempt) => ({
      'x-forwarded-for': rotated[attempt] as string,
      'x-real-ip': rotated[attempt] as string,
      'cf-connecting-ip': forgedCf[attempt] as string,
    }));

    const rows = await throttleRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('ip');
    const peerState = await ipState(socketPeer);
    expect(peerState.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
    expect(peerState.blocked).toBe(true);
    expect(peerState.blockedUntil).toBe(
      NOW.getTime() + authThrottleBackoffMs(AUTH_THROTTLE_MAX_FAILURES)
    );
    for (const spoofed of [...rotated, ...forgedCf]) {
      const state = await ipState(spoofed);
      expect(state.failures).toBe(0);
      expect(state.blocked).toBe(false);
    }

    // A fresh rotated header with the correct key is still refused: had
    // either header been honoured, this address would be a clean bucket
    // and the login would succeed.
    await expectUniform401(
      await postLogin(
        { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
        {
          'x-forwarded-for': '203.0.113.250',
          'x-real-ip': '203.0.113.250',
          'cf-connecting-ip': '198.51.100.250',
        }
      )
    );
    expect(await sessionCount()).toBe(0);
    expect(await throttleRows()).toHaveLength(1);

    // Positive control: the same headers from a clean socket peer log
    // in, proving the refusal above was the peer's bucket, not the
    // credentials or the account.
    socketPeer = '198.51.100.25';
    const control = await postLogin(
      { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
      {
        'x-forwarded-for': '203.0.113.250',
        'x-real-ip': '203.0.113.250',
        'cf-connecting-ip': '198.51.100.250',
      }
    );
    expect(control.status).toBe(200);
    const body = (await control.json()) as { user: { email: string } };
    expect(body.user.email).toBe(VICTIM_EMAIL);
    expect((await ipState(socketPeer)).failures).toBe(0);
  });

  it('ignores a stuffed leftmost X-Forwarded-For chain when trustProxy is on', async () => {
    // The Node entrypoint always supplies the socket peer (here the
    // trusted proxy itself); a usable forwarded entry must beat it, so
    // the peer never accumulates failures in this test.
    const socketPeer = '203.0.113.99';
    const { postLogin, stretchedKey, ipState, throttleRows, sessionCount } =
      await setup({ trustProxy: true, socketPeer });
    const trustedHop = '198.51.100.77';
    const leftmost = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `203.0.113.${20 + i}`
    );
    const middle = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `192.0.2.${10 + i}`
    );
    // On Node a forged cf-connecting-ip must not outrank the trusted
    // hop either: it rotates alongside the stuffed chain.
    const forgedCf = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `203.0.113.${100 + i}`
    );
    await failUnknownTenTimes(postLogin, (attempt) => ({
      'x-forwarded-for': `${leftmost[attempt]}, ${middle[attempt]}, ${trustedHop}`,
      'cf-connecting-ip': forgedCf[attempt] as string,
    }));

    const rows = await throttleRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('ip');
    const hopState = await ipState(trustedHop);
    expect(hopState.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
    expect(hopState.blocked).toBe(true);
    for (const spoofed of [...leftmost, ...middle, ...forgedCf]) {
      const state = await ipState(spoofed);
      expect(state.failures).toBe(0);
      expect(state.blocked).toBe(false);
    }
    const peerState = await ipState(socketPeer);
    expect(peerState.failures).toBe(0);
    expect(peerState.blocked).toBe(false);

    // Stuffing a brand-new left side behind the same trusted hop cannot
    // escape the hop's bucket.
    await expectUniform401(
      await postLogin(
        { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
        {
          'x-forwarded-for': `203.0.113.250, 192.0.2.250, ${trustedHop}`,
        }
      )
    );
    // Rewriting the same hop in IPv4-mapped form is the same bucket:
    // had the notation minted a fresh key, this login would succeed.
    await expectUniform401(
      await postLogin(
        { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
        {
          'x-forwarded-for': `203.0.113.250, 192.0.2.250, ::ffff:${trustedHop}`,
        }
      )
    );
    expect(await sessionCount()).toBe(0);

    // Control: the same stuffed left side (same chain length) behind a
    // different rightmost hop is a different bucket and the correct key
    // succeeds, proving the rightmost entry — not the left side or the
    // socket peer — decided above.
    const control = await postLogin(
      { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
      { 'x-forwarded-for': '203.0.113.250, 192.0.2.250, 198.51.100.88' }
    );
    expect(control.status).toBe(200);
    const body = (await control.json()) as {
      user: { email: string };
    };
    expect(body.user.email).toBe(VICTIM_EMAIL);
  });

  it('keys on cf-connecting-ip only on Workers, ignoring X-Forwarded-For', async () => {
    // Mirrors the Workers entrypoint wiring: `isWorkers: true` and no
    // trusted-proxy setting, so the platform-set header alone decides.
    const cfIp = '203.0.113.60';
    const { postLogin, stretchedKey, ipState, throttleRows, sessionCount } =
      await setup({ isWorkers: true });
    const rotated = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `198.51.100.${40 + i}`
    );
    await failUnknownTenTimes(postLogin, (attempt) => ({
      'cf-connecting-ip': cfIp,
      'x-forwarded-for': rotated[attempt] as string,
    }));

    const rows = await throttleRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('ip');
    const cfState = await ipState(cfIp);
    expect(cfState.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
    expect(cfState.blocked).toBe(true);
    for (const spoofed of rotated) {
      const state = await ipState(spoofed);
      expect(state.failures).toBe(0);
      expect(state.blocked).toBe(false);
    }

    await expectUniform401(
      await postLogin(
        { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
        {
          'cf-connecting-ip': cfIp,
          'x-forwarded-for': '198.51.100.250',
        }
      )
    );
    expect(await sessionCount()).toBe(0);

    // Control: the identical X-Forwarded-For behind a different
    // cf-connecting-ip succeeds, proving the cf header — not the
    // forwarded chain — decided above.
    const control = await postLogin(
      { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
      {
        'cf-connecting-ip': '203.0.113.61',
        'x-forwarded-for': '198.51.100.250',
      }
    );
    expect(control.status).toBe(200);
    const body = (await control.json()) as {
      user: { email: string };
    };
    expect(body.user.email).toBe(VICTIM_EMAIL);
  });

  it('keys on cf-connecting-ip only through the real Workers entrypoint', async () => {
    // The flag-level test above mirrors src/worker.ts by hand; this one
    // executes it: bundle src/worker.ts into workerd, migrate D1, and
    // drive logins through the D1 batch path. cf-connecting-ip is the
    // platform-set header, so dispatchFetch carries the value we send.
    const authSecret = randomBytes(24).toString('hex');
    const stretchedKey = randomBytes(32).toString('hex');
    const sha256 = (value: string) =>
      createHash('sha256').update(value).digest('hex');
    // ipThrottleKey is a pure keyed hash; a throwaway connection only
    // satisfies the repository constructor.
    const sqlite = new Sqlite(':memory:');
    openDbs.push(sqlite);
    const keyRepository = new HonoAuthRepository(drizzle(sqlite));
    const mf = startWorkerRuntime(
      await bundleWorkerModule(
        `import worker from './src/worker.js'; export default worker;`
      ),
      { ENVIRONMENT: 'test', AUTH_SERVER_SECRET: authSecret }
    );
    try {
      const db = await mf.getD1Database('DB');
      await applyD1Migrations(db);
      await db
        .prepare(
          "INSERT INTO communities(id,name,slug,created_at,updated_at) VALUES(1,'Own','own',0,0)"
        )
        .run();
      await db
        .prepare(
          "INSERT INTO users(id,email,password_hash,first_name,last_name,role,community_id,created_at,updated_at,password_algorithm,password_salt,password_params,password_verifier) VALUES(1,'victim@spoof.example.test','source-hash','Spoof','Target','member',1,0,0,?,?,?,?)"
        )
        .bind(
          'client-argon2id+sha256',
          randomBytes(16).toString('base64'),
          JSON.stringify({
            memoryKiB: 19 * 1024,
            iterations: 2,
            parallelism: 1,
          }),
          sha256(stretchedKey)
        )
        .run();
      const login = (
        identifier: string,
        derivedKey: string,
        headers: Record<string, string>
      ) =>
        mf.dispatchFetch('https://worker.test/v2/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ identifier, derivedKey }),
        });
      type ThrottleRow = {
        key: string;
        kind: string;
        failures: number;
        window_started_at: number;
        blocked_until: number | null;
      };
      const allThrottleRows = async (): Promise<ThrottleRow[]> => {
        const { results } = await db
          .prepare(
            'SELECT key, kind, failures, window_started_at, blocked_until FROM auth_throttle'
          )
          .all();
        return results as unknown as ThrottleRow[];
      };
      const cfIp = '203.0.113.60';
      const rotated = Array.from(
        { length: AUTH_THROTTLE_MAX_FAILURES },
        (_, i) => `198.51.100.${40 + i}`
      );
      // First: an unusable cf-connecting-ip must not let the rotating
      // chain decide — the entrypoint sets no trustProxy, so every
      // attempt collapses into the single `unknown` bucket. (Sending no
      // cf header at all would not discriminate: workerd fills in its
      // own constant value, which would win either way.)
      for (const [attempt, forwardedFor] of rotated.entries()) {
        const response = await login(
          `nobody-${attempt}@spoof.example.test`,
          randomBytes(32).toString('hex'),
          { 'cf-connecting-ip': 'not-an-ip', 'x-forwarded-for': forwardedFor }
        );
        expect(response.status).toBe(401);
      }
      const unknownKey = await keyRepository.ipThrottleKey(
        'unknown',
        authSecret
      );
      const unknownRows = await allThrottleRows();
      expect(unknownRows).toHaveLength(1);
      expect(unknownRows[0]?.kind).toBe('ip');
      expect(unknownRows[0]?.key).toBe(unknownKey);
      expect(unknownRows[0]?.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
      expect(unknownRows[0]?.blocked_until).not.toBeNull();
      for (const spoofed of rotated) {
        expect(unknownKey).not.toBe(
          await keyRepository.ipThrottleKey(spoofed, authSecret)
        );
      }
      const unknownRefused = await login(VICTIM_EMAIL, stretchedKey, {
        'cf-connecting-ip': 'not-an-ip',
        'x-forwarded-for': '198.51.100.250',
      });
      expect(unknownRefused.status).toBe(401);
      expect(await unknownRefused.json()).toEqual({
        error: 'Invalid credentials',
      });
      // Control: a usable cf address is a clean bucket and succeeds.
      const unknownControl = await login(VICTIM_EMAIL, stretchedKey, {
        'cf-connecting-ip': '203.0.113.61',
        'x-forwarded-for': '198.51.100.250',
      });
      expect(unknownControl.status).toBe(200);

      for (const [attempt, forwardedFor] of rotated.entries()) {
        const response = await login(
          `nobody-${attempt}@spoof.example.test`,
          randomBytes(32).toString('hex'),
          { 'cf-connecting-ip': cfIp, 'x-forwarded-for': forwardedFor }
        );
        expect(response.status).toBe(401);
      }
      const rows = await allThrottleRows();
      expect(rows).toHaveLength(2);
      const cfKey = await keyRepository.ipThrottleKey(cfIp, authSecret);
      expect(rows.map((entry) => entry.key).sort()).toEqual(
        [unknownKey, cfKey].sort()
      );
      const row = rows.find((entry) => entry.key === cfKey) as ThrottleRow;
      expect(row.kind).toBe('ip');
      expect(row.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
      expect(row.blocked_until).not.toBeNull();
      // blocked_until is the 10th failure's instant plus the ladder
      // backoff, so it sits at least one backoff past the window start
      // (and the ten attempts cannot stray a minute beyond it).
      const backoffMs = authThrottleBackoffMs(AUTH_THROTTLE_MAX_FAILURES);
      expect(row.blocked_until! - row.window_started_at).toBeGreaterThanOrEqual(
        backoffMs
      );
      expect(row.blocked_until! - row.window_started_at).toBeLessThan(
        backoffMs + 60_000
      );
      for (const spoofed of rotated) {
        expect(row.key).not.toBe(
          await keyRepository.ipThrottleKey(spoofed, authSecret)
        );
      }
      // The correct key behind the same cf address is refused; behind a
      // different cf address (same X-Forwarded-For) it succeeds.
      const refused = await login(VICTIM_EMAIL, stretchedKey, {
        'cf-connecting-ip': cfIp,
        'x-forwarded-for': '198.51.100.250',
      });
      expect(refused.status).toBe(401);
      expect(await refused.json()).toEqual({ error: 'Invalid credentials' });
      const sessions = await db.prepare('SELECT id FROM sessions').all();
      // Only the unusable-cf control above has logged in.
      expect(sessions.results).toHaveLength(1);
      const control = await login(VICTIM_EMAIL, stretchedKey, {
        'cf-connecting-ip': '203.0.113.61',
        'x-forwarded-for': '198.51.100.250',
      });
      expect(control.status).toBe(200);
      const body = (await control.json()) as { user: { email: string } };
      expect(body.user.email).toBe(VICTIM_EMAIL);
    } finally {
      await mf.dispose();
    }
  });

  it('blocks the per-account counter across different client addresses', async () => {
    // As in the stuffed-chain test, the socket peer the Node entrypoint
    // supplies must stay failure-free: the forwarded entries decide.
    const socketPeer = '203.0.113.99';
    const {
      postLogin,
      stretchedKey,
      ipState,
      accountState,
      throttleRows,
      sessionCount,
    } = await setup({ trustProxy: true, socketPeer });
    // Every failed attempt arrives from a new address (a new rightmost
    // hop), so no per-IP bucket ever nears the threshold: only the
    // per-account counter can block.
    const addresses = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `198.51.100.${30 + i}`
    );
    for (const ip of addresses) {
      const response = await postLogin(
        { identifier: VICTIM_EMAIL, derivedKey: makeDerivedKey() },
        { 'x-forwarded-for': ip }
      );
      expect(response.status).toBe(401);
    }

    const rows = await throttleRows();
    expect(rows.filter((row) => row.kind === 'account')).toHaveLength(1);
    expect(rows.filter((row) => row.kind === 'ip')).toHaveLength(
      AUTH_THROTTLE_MAX_FAILURES
    );
    const blocked = await accountState(VICTIM_EMAIL);
    expect(blocked.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
    expect(blocked.blocked).toBe(true);
    expect(blocked.blockedUntil).toBe(
      NOW.getTime() + authThrottleBackoffMs(AUTH_THROTTLE_MAX_FAILURES)
    );
    for (const ip of addresses) {
      const state = await ipState(ip);
      expect(state.failures).toBe(1);
      expect(state.blocked).toBe(false);
    }
    const peerState = await ipState(socketPeer);
    expect(peerState.failures).toBe(0);
    expect(peerState.blocked).toBe(false);

    // The correct key from a brand-new address is still refused.
    await expectUniform401(
      await postLogin(
        { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
        { 'x-forwarded-for': '198.51.100.250' }
      )
    );
    expect(await sessionCount()).toBe(0);

    // Control: a different account from another new address succeeds,
    // proving the block is the victim account's, not a global one.
    const control = await postLogin(
      { identifier: OTHER_EMAIL, derivedKey: stretchedKey },
      { 'x-forwarded-for': '198.51.100.251' }
    );
    expect(control.status).toBe(200);
    const body = (await control.json()) as {
      user: { email: string };
    };
    expect(body.user.email).toBe(OTHER_EMAIL);
  });

  it('ignores a rotating x-real-ip unless the operator explicitly names it', async () => {
    const socketPeer = '203.0.113.99';
    // Default world: trustProxy on but no explicit trusted-proxy header,
    // so a caller-set x-real-ip is noise and the rightmost
    // x-forwarded-for entry decides.
    const hop = '198.51.100.77';
    const first = await setup({ trustProxy: true, socketPeer });
    const rotatedRealIp = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `203.0.113.${30 + i}`
    );
    await failUnknownTenTimes(first.postLogin, (attempt) => ({
      'x-forwarded-for': hop,
      'x-real-ip': rotatedRealIp[attempt] as string,
    }));
    expect(await first.throttleRows()).toHaveLength(1);
    const hopState = await first.ipState(hop);
    expect(hopState.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
    expect(hopState.blocked).toBe(true);
    for (const spoofed of rotatedRealIp) {
      const state = await first.ipState(spoofed);
      expect(state.failures).toBe(0);
      expect(state.blocked).toBe(false);
    }
    expect((await first.ipState(socketPeer)).failures).toBe(0);
    await expectUniform401(
      await first.postLogin(
        { identifier: VICTIM_EMAIL, derivedKey: first.stretchedKey },
        { 'x-forwarded-for': hop, 'x-real-ip': '203.0.113.250' }
      )
    );
    expect(await first.sessionCount()).toBe(0);
    // Control: an x-real-ip value that already failed behind the hop
    // logs in behind a different hop — the chain, not x-real-ip, decided.
    const firstControl = await first.postLogin(
      { identifier: VICTIM_EMAIL, derivedKey: first.stretchedKey },
      {
        'x-forwarded-for': '198.51.100.88',
        'x-real-ip': rotatedRealIp[0] as string,
      }
    );
    expect(firstControl.status).toBe(200);

    // Explicit world: the operator named x-real-ip as the header the
    // proxy overwrites, so a constant x-real-ip decides and a rotating
    // x-forwarded-for cannot escape its bucket.
    const second = await setup({
      trustProxy: true,
      trustedProxyHeader: 'x-real-ip',
      socketPeer,
    });
    const realIp = '203.0.113.60';
    const rotatedForwardedFor = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `198.51.100.${40 + i}`
    );
    await failUnknownTenTimes(second.postLogin, (attempt) => ({
      'x-forwarded-for': rotatedForwardedFor[attempt] as string,
      'x-real-ip': realIp,
    }));
    expect(await second.throttleRows()).toHaveLength(1);
    const realIpState = await second.ipState(realIp);
    expect(realIpState.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
    expect(realIpState.blocked).toBe(true);
    for (const spoofed of rotatedForwardedFor) {
      const state = await second.ipState(spoofed);
      expect(state.failures).toBe(0);
      expect(state.blocked).toBe(false);
    }
    expect((await second.ipState(socketPeer)).failures).toBe(0);
    await expectUniform401(
      await second.postLogin(
        { identifier: VICTIM_EMAIL, derivedKey: second.stretchedKey },
        {
          'x-forwarded-for': '198.51.100.250',
          'x-real-ip': realIp,
        }
      )
    );
    expect(await second.sessionCount()).toBe(0);
    const secondControl = await second.postLogin(
      { identifier: VICTIM_EMAIL, derivedKey: second.stretchedKey },
      {
        'x-forwarded-for': '198.51.100.250',
        'x-real-ip': '203.0.113.61',
      }
    );
    expect(secondControl.status).toBe(200);
    const body = (await secondControl.json()) as {
      user: { email: string };
    };
    expect(body.user.email).toBe(VICTIM_EMAIL);
  });

  it('falls back to the socket peer when the rightmost forwarded entry is unusable', async () => {
    // A rotating garbage tail behind a valid-looking left side must not
    // mint a bucket per attempt: unusable entries are discarded and the
    // transport's socket peer decides, so the attempts stay together.
    let socketPeer = '198.51.100.24';
    const { postLogin, stretchedKey, ipState, throttleRows, sessionCount } =
      await setup({ trustProxy: true, socketPeer: () => socketPeer });
    const unusable = [
      'not-an-ip',
      '256.1.1.1',
      '1.2.3',
      '999.1.1.1',
      'fe80::1%eth0',
      'garbage',
      '1.2.3.256',
      'x'.repeat(65),
      '1.2.3.4.5',
      'gg::1',
    ];
    expect(unusable).toHaveLength(AUTH_THROTTLE_MAX_FAILURES);
    await failUnknownTenTimes(postLogin, (attempt) => ({
      'x-forwarded-for': `203.0.113.${10 + attempt}, ${unusable[attempt]}`,
    }));

    const rows = await throttleRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('ip');
    const peerState = await ipState(socketPeer);
    expect(peerState.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
    expect(peerState.blocked).toBe(true);
    for (const spoofed of unusable) {
      const state = await ipState(spoofed);
      expect(state.failures).toBe(0);
      expect(state.blocked).toBe(false);
    }

    await expectUniform401(
      await postLogin(
        { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
        { 'x-forwarded-for': '203.0.113.250, still-not-an-ip' }
      )
    );
    expect(await sessionCount()).toBe(0);

    // Control: the same garbage tail from a clean socket peer logs in,
    // proving the peer's bucket — not the forwarded tail — decided.
    socketPeer = '198.51.100.25';
    const control = await postLogin(
      { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
      { 'x-forwarded-for': '203.0.113.250, still-not-an-ip' }
    );
    expect(control.status).toBe(200);
    const body = (await control.json()) as { user: { email: string } };
    expect(body.user.email).toBe(VICTIM_EMAIL);
  });

  it('keeps one per-IP bucket when the trusted hop rotates inside one IPv6 /64', async () => {
    // Rotating the low 64 bits inside the subscriber span the trusted
    // proxy appends must not mint fresh buckets (§6.8).
    const socketPeer = '203.0.113.99';
    const { postLogin, stretchedKey, ipState, throttleRows, sessionCount } =
      await setup({ trustProxy: true, socketPeer });
    const rotated = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `2001:db8:abcd:1234::${(i + 1).toString(16)}`
    );
    await failUnknownTenTimes(postLogin, (attempt) => ({
      'x-forwarded-for': `203.0.113.250, ${rotated[attempt]}`,
    }));

    const rows = await throttleRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('ip');
    const spanState = await ipState(rotated[0] as string);
    expect(spanState.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
    expect(spanState.blocked).toBe(true);
    // Any other address in the same /64 reads the same blocked bucket.
    const siblingState = await ipState('2001:db8:abcd:1234:ffff::1');
    expect(siblingState.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
    expect(siblingState.blocked).toBe(true);
    const otherSpan = await ipState('2001:db8:abcd:9999::1');
    expect(otherSpan.failures).toBe(0);
    expect(otherSpan.blocked).toBe(false);
    expect((await ipState(socketPeer)).failures).toBe(0);

    await expectUniform401(
      await postLogin(
        { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
        { 'x-forwarded-for': '203.0.113.250, 2001:db8:abcd:1234::beef' }
      )
    );
    expect(await sessionCount()).toBe(0);

    // Control: a neighbouring /64 is a different bucket and logs in.
    const control = await postLogin(
      { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
      { 'x-forwarded-for': '203.0.113.250, 2001:db8:abcd:9999::1' }
    );
    expect(control.status).toBe(200);
    const body = (await control.json()) as { user: { email: string } };
    expect(body.user.email).toBe(VICTIM_EMAIL);
  });

  it('admits the correct key again once blockedUntil has passed', async () => {
    const socketPeer = '198.51.100.24';
    const { postLogin, stretchedKey, ipState, sessionCount, setNow } =
      await setup({ trustProxy: false, socketPeer });
    await failUnknownTenTimes(postLogin, (attempt) => ({
      'x-forwarded-for': `203.0.113.${10 + attempt}`,
    }));
    const blocked = await ipState(socketPeer);
    expect(blocked.blocked).toBe(true);
    expect(blocked.blockedUntil).toBe(
      NOW.getTime() + authThrottleBackoffMs(AUTH_THROTTLE_MAX_FAILURES)
    );
    await expectUniform401(
      await postLogin(
        { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
        { 'x-forwarded-for': '203.0.113.250' }
      )
    );
    expect(await sessionCount()).toBe(0);

    // Just past the block the same peer and correct key are admitted:
    // the refusal above was the active block, not a permanent ban.
    setNow(blocked.blockedUntil! + 1);
    expect((await ipState(socketPeer)).blocked).toBe(false);
    const afterExpiry = await postLogin(
      { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
      { 'x-forwarded-for': '203.0.113.250' }
    );
    expect(afterExpiry.status).toBe(200);
    const body = (await afterExpiry.json()) as { user: { email: string } };
    expect(body.user.email).toBe(VICTIM_EMAIL);
    expect(await sessionCount()).toBe(1);
  });
});
