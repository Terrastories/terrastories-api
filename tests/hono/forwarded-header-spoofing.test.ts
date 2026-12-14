/**
 * End-to-end forwarded-header spoofing tests for the login throttles
 * (issue #138, SPEC-V2 §6.8).
 *
 * The unit tests pin `clientIpOf`; these drive the real login route and
 * prove the throttle outcomes: with `trustProxy` off a rotating
 * `X-Forwarded-For` stays in one per-IP bucket, with it on only the
 * rightmost (proxy-appended) entry decides, on Workers only
 * `cf-connecting-ip` decides, and the per-account counter blocks across
 * addresses. A throttled login answers the same uniform 401 as a wrong
 * key, so "blocked" is proven by the correct key being refused (and by
 * the throttle row state), never by a distinct status.
 */
import { afterEach, describe, expect, it } from 'vitest';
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
      isWorkers?: boolean;
      socketPeer?: string;
    } = {}
  ) {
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
      now: () => NOW,
      ...(options.trustProxy === undefined
        ? {}
        : { trustProxy: options.trustProxy }),
      ...(options.isWorkers === undefined
        ? {}
        : { isWorkers: options.isWorkers }),
      ...(options.socketPeer === undefined
        ? {}
        : { clientAddress: () => options.socketPeer as string }),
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
        NOW.getTime()
      );
    const accountState = async (email: string) => {
      const [account] = await db
        .select({ id: usersSqlite.id })
        .from(usersSqlite)
        .where(eq(usersSqlite.email, email));
      return repository.throttleState(
        await repository.accountThrottleKey(account!.id, secret),
        NOW.getTime()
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
    const socketPeer = '198.51.100.24';
    const { postLogin, stretchedKey, ipState, throttleRows, sessionCount } =
      await setup({ trustProxy: false, socketPeer });
    const rotated = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `203.0.113.${10 + i}`
    );
    await failUnknownTenTimes(postLogin, (attempt) => ({
      'x-forwarded-for': rotated[attempt] as string,
      'x-real-ip': rotated[attempt] as string,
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
    for (const spoofed of rotated) {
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
        }
      )
    );
    expect(await sessionCount()).toBe(0);
    expect(await throttleRows()).toHaveLength(1);
  });

  it('ignores a stuffed leftmost X-Forwarded-For chain when trustProxy is on', async () => {
    const { postLogin, stretchedKey, ipState, throttleRows, sessionCount } =
      await setup({ trustProxy: true });
    const trustedHop = '198.51.100.77';
    const leftmost = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `203.0.113.${20 + i}`
    );
    const middle = Array.from(
      { length: AUTH_THROTTLE_MAX_FAILURES },
      (_, i) => `192.0.2.${10 + i}`
    );
    await failUnknownTenTimes(postLogin, (attempt) => ({
      'x-forwarded-for': `${leftmost[attempt]}, ${middle[attempt]}, ${trustedHop}`,
    }));

    const rows = await throttleRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe('ip');
    const hopState = await ipState(trustedHop);
    expect(hopState.failures).toBe(AUTH_THROTTLE_MAX_FAILURES);
    expect(hopState.blocked).toBe(true);
    for (const spoofed of [...leftmost, ...middle]) {
      const state = await ipState(spoofed);
      expect(state.failures).toBe(0);
      expect(state.blocked).toBe(false);
    }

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
    expect(await sessionCount()).toBe(0);

    // Control: the same stuffed left side behind a different rightmost
    // hop is a different bucket and the correct key succeeds, proving
    // the rightmost entry — not the left side — decided above.
    const control = await postLogin(
      { identifier: VICTIM_EMAIL, derivedKey: stretchedKey },
      { 'x-forwarded-for': '203.0.113.250, 198.51.100.88' }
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

  it('blocks the per-account counter across different client addresses', async () => {
    const {
      postLogin,
      stretchedKey,
      ipState,
      accountState,
      throttleRows,
      sessionCount,
    } = await setup({ trustProxy: true });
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
});
