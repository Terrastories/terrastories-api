/**
 * CSRF guard over every mutation route (issue #138, slice S4).
 *
 * The route list is enumerated from `mountedRoutes()` — never hand-listed —
 * so a newly mounted non-GET route is covered automatically. For each such
 * route the hostile shapes below are sent with a valid admin session cookie
 * presented (the real forged-request shape) and must be refused by the
 * global Origin/`Sec-Fetch-Site` guard in `src/hono-app.ts` with
 * `403 { error: 'Forbidden' }` and no database write:
 *
 *   - foreign `Origin` (the Origin clause alone),
 *   - `Sec-Fetch-Site: cross-site` with no `Origin` (the fetch-metadata
 *     clause alone),
 *   - foreign `Origin` *and* `Sec-Fetch-Site: cross-site` (the combined
 *     shape a real forged browser request sends; an XOR-shaped guard
 *     combination would pass the two single-clause shapes),
 *   - foreign `Origin` with `Sec-Fetch-Site: same-site` (fetch metadata
 *     must not whitelist a foreign origin),
 *   - the configured `publicOrigin` with `Sec-Fetch-Site: cross-site`
 *     (fetch metadata requires a CORS-allowlisted origin, which the
 *     API's own origin is not).
 *
 * Attribution: the cookie-bearing refusal alone cannot prove the *guard*
 * refused on routes whose own logic answers the identical
 * `403 { error: 'Forbidden' }` before any body read — the four
 * `/v2/admin/*` mutations (super-admin check in `admin.hono.ts`) and
 * `POST /v2/bootstrap` with no `bootstrapSecret` configured. Each refusal
 * sweep therefore repeats its hostile shape with no cookie and a malformed
 * JSON body: past the guard that request can only answer 401 (session
 * gate) or 400/415 (the public mutations, which all parse JSON first), so
 * requiring the guard's 403 there attributes the refusal to the guard on
 * every route. The cookie-bearing pass is kept for the no-write and
 * session-still-valid assertions.
 *
 * Allowed shapes must pass the guard *and* land exactly where expected:
 * secured routes answer the session gate's 401 and the five public
 * mutations answer 400 for the malformed JSON body. That exact-status
 * assertion (not merely "not the guard's 403") proves the request reached
 * the gate/body parsing, so a 404 from a stale path substitution or a
 * future public handler that answers its own 403 before parsing fails
 * loudly. Allowed sweeps run unauthenticated on purpose: they never
 * execute handlers whose success would mutate state (logout, revoke,
 * erasure, ...).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Sqlite from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { tablesFor } from '../../src/db/dialect.js';
import {
  argon2Seed,
  makeDerivedKey,
  makeServerSecret,
} from './auth-test-utils.js';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { deriveUserIdentityColumns } from '../../src/shared/utils/derived-columns.js';
import {
  mountedRoutes,
  type MountedRoute,
} from '../../scripts/openapi/route-table.js';

const sqlite = new Sqlite(':memory:');
sqlite.pragma('foreign_keys = ON');
const db = drizzle(sqlite);
const tables = tablesFor(db);

const KEY = makeDerivedKey();
const API_ORIGIN = 'https://api.example.test';
const CLIENT_ORIGIN = 'https://app.example.test';
const FOREIGN_ORIGIN = 'https://evil.invalid';

// The mounted routes, taken from the app's own route table.
const allRoutes: MountedRoute[] = mountedRoutes();
const mutations: MountedRoute[] = allRoutes.filter(
  (route) => route.method !== 'GET'
);
const reads: MountedRoute[] = allRoutes.filter(
  (route) => route.method === 'GET'
);

let app: ReturnType<typeof createHonoApp>;
/** Second app without a configured `publicOrigin` (dev/field-kit fallback). */
let appWithoutPublicOrigin: ReturnType<typeof createHonoApp>;
let cookie = '';

/** Substitute plausible values for path parameters (the guard runs first). */
function concretePath(path: string): string {
  return path
    .replaceAll(':linkId', '999999')
    .replaceAll(':partNumber', '1')
    .replaceAll(':handle', 'csrf-handle')
    .replaceAll(':slug', 'csrf-nation')
    .replaceAll(':placeId', '999999')
    .replaceAll(':storyId', '999999')
    .replaceAll(':speakerId', '999999')
    .replaceAll(':fileId', '999999')
    .replaceAll(':token', 'unused-token')
    .replaceAll(':id', '999999');
}

/** Row count of every user table, keyed by table name. */
function rowCounts(): Record<string, number> {
  const names = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as Array<{ name: string }>;
  const counts: Record<string, number> = {};
  for (const { name } of names) {
    const row = sqlite.prepare(`SELECT COUNT(*) AS c FROM "${name}"`).get() as {
      c: number;
    };
    counts[name] = row.c;
  }
  return counts;
}

/**
 * SQLite write counter since connection open. Stronger than row counts:
 * also catches UPDATE-only writes (e.g. a session touch) that leave every
 * table's row count unchanged.
 */
function totalChanges(): number {
  const row = sqlite.prepare('SELECT total_changes() AS c').get() as {
    c: number;
  };
  return row.c;
}

async function requestMutation(
  route: MountedRoute,
  headers: Record<string, string>,
  body = '{}',
  target: ReturnType<typeof createHonoApp> = app
): Promise<{ status: number; json: unknown }> {
  const init: RequestInit = {
    method: route.method,
    headers: { 'content-type': 'application/json', ...headers },
  };
  if (route.method !== 'GET' && route.method !== 'HEAD') init.body = body;
  const res = await target.request(
    `${API_ORIGIN}${concretePath(route.path)}`,
    init
  );
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

/** The guard's refusal shape: `403 { error: 'Forbidden' }`. */
function isCsrfRefusal(status: number, json: unknown): boolean {
  return (
    status === 403 &&
    JSON.stringify(json) === JSON.stringify({ error: 'Forbidden' })
  );
}

/**
 * Sweep one hostile shape over every mutation route: the cookie-bearing
 * pass (real forged shape, `{}` body) and the attribution pass (no
 * cookie, malformed JSON) must both get the guard's refusal, with no
 * database write and the session still valid afterwards.
 */
async function sweepRefusals(
  label: string,
  headers: Record<string, string>
): Promise<void> {
  const before = rowCounts();
  const changesBefore = totalChanges();
  const failures: string[] = [];
  let checked = 0;
  for (const route of mutations) {
    checked += 1;
    const cookiePass = await requestMutation(route, { ...headers, cookie });
    if (!isCsrfRefusal(cookiePass.status, cookiePass.json)) {
      failures.push(
        `${label} cookie ${route.method} ${route.path} -> ${cookiePass.status} ${JSON.stringify(cookiePass.json)}`
      );
    }
    const attribution = await requestMutation(route, headers, '{invalid-json');
    if (!isCsrfRefusal(attribution.status, attribution.json)) {
      failures.push(
        `${label} no-cookie ${route.method} ${route.path} -> ${attribution.status} ${JSON.stringify(attribution.json)}`
      );
    }
  }
  expect(checked, label).toBe(mutations.length);
  expect(failures, label).toEqual([]);
  expect(rowCounts(), label).toEqual(before);
  expect(totalChanges(), label).toBe(changesBefore);
  // The forged logout/revoke/etc. attempts must not have ended the session.
  const me = await app.request(`${API_ORIGIN}/v2/auth/me`, {
    headers: { cookie },
  });
  expect(me.status, label).toBe(200);
}

/**
 * Sweep one allowed shape over every mutation route, unauthenticated with
 * a malformed JSON body (see header). Past the guard a secured route
 * answers the session gate's 401 and a public mutation answers 400 for
 * the unparseable body; anything else (a guard refusal under a different
 * shape, a 404 from a stale path, a handler-side 403) fails.
 */
async function sweepAllowed(
  label: string,
  headers: Record<string, string>,
  target: ReturnType<typeof createHonoApp> = app
): Promise<void> {
  const before = rowCounts();
  const changesBefore = totalChanges();
  const failures: string[] = [];
  let checked = 0;
  for (const route of mutations) {
    checked += 1;
    const { status, json } = await requestMutation(
      route,
      headers,
      '{invalid-json',
      target
    );
    const expected = route.secured ? 401 : 400;
    if (status !== expected) {
      failures.push(
        `${label} ${route.method} ${route.path} -> ${status} ${JSON.stringify(json)} (expected ${expected})`
      );
    }
  }
  expect(checked, label).toBe(mutations.length);
  expect(failures, label).toEqual([]);
  expect(rowCounts(), label).toEqual(before);
  expect(totalChanges(), label).toBe(changesBefore);
}

describe('CSRF guard over every mutation route (#138)', () => {
  beforeAll(async () => {
    migrate(db, { migrationsFolder: './src/db/migrations' });
    const now = new Date('2026-06-01T12:00:00.000Z');
    const seed = await argon2Seed(KEY);
    const [community] = await db
      .insert(tables.communities)
      .values({
        name: 'Csrf Nation',
        slug: 'csrf-nation',
        publicStories: true,
        isActive: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: tables.communities.id });
    const derived = deriveUserIdentityColumns({
      email: 'admin@csrf.test',
      firstName: 'Ad',
      lastName: 'Admin',
      communityId: community!.id,
    });
    await db.insert(tables.users).values({
      email: 'admin@csrf.test',
      emailNormalized: derived.emailNormalized,
      ...seed,
      firstName: 'Ad',
      lastName: 'Admin',
      role: 'admin',
      communityId: community!.id,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    });
    app = createHonoApp({
      repository: new HonoFoundationRepository(db),
      serverSecret: makeServerSecret(),
      secureCookies: false,
      publicOrigin: API_ORIGIN,
      corsOrigins: [CLIENT_ORIGIN],
      storage: { read: async () => null },
    });
    // Same app with `publicOrigin` unconfigured: the guard must fall back
    // to the request URL's own origin (dev/field-kit shape).
    appWithoutPublicOrigin = createHonoApp({
      repository: new HonoFoundationRepository(db),
      serverSecret: makeServerSecret(),
      secureCookies: false,
      corsOrigins: [CLIENT_ORIGIN],
      storage: { read: async () => null },
    });
    const login = await app.request(`${API_ORIGIN}/v2/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: 'admin@csrf.test', derivedKey: KEY }),
    });
    expect(login.status).toBe(200);
    cookie = (login.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    expect(cookie).not.toBe('');
  });

  afterAll(() => {
    sqlite.close();
  });

  it('enumerates a non-empty set equal to the mounted routes', () => {
    expect(mutations.length).toBeGreaterThan(0);
    expect(reads.length).toBeGreaterThan(0);
    expect(allRoutes.length).toBe(mutations.length + reads.length);
    expect(new Set(allRoutes.map((route) => route.key)).size).toBe(
      allRoutes.length
    );
    for (const route of mutations) {
      expect(route.method, route.key).not.toBe('GET');
      expect(['POST', 'PUT', 'PATCH', 'DELETE'], route.key).toContain(
        route.method
      );
    }
    for (const route of allRoutes) {
      // A path parameter `concretePath` does not know would silently keep a
      // literal `:name` in the URL; fail loudly so it gets substituted.
      expect(
        concretePath(route.path),
        `${route.key}: unsubstituted path parameter`
      ).not.toMatch(/:[A-Za-z][A-Za-z0-9_]*/);
    }
  });

  it('refuses a foreign Origin on every mutation route, with no database write', async () => {
    await sweepRefusals('foreign-origin', { origin: FOREIGN_ORIGIN });
  });

  it('refuses Sec-Fetch-Site: cross-site without an allowed origin on every mutation route, with no database write', async () => {
    await sweepRefusals('cross-site-no-origin', {
      'sec-fetch-site': 'cross-site',
    });
  });

  it('refuses the combined foreign-Origin + cross-site shape real browsers send', async () => {
    await sweepRefusals('foreign-origin+cross-site', {
      origin: FOREIGN_ORIGIN,
      'sec-fetch-site': 'cross-site',
    });
  });

  it('does not let Sec-Fetch-Site: same-site whitelist a foreign Origin', async () => {
    await sweepRefusals('foreign-origin+same-site', {
      origin: FOREIGN_ORIGIN,
      'sec-fetch-site': 'same-site',
    });
  });

  it('refuses cross-site fetch metadata without a CORS-allowlisted origin, even from publicOrigin', async () => {
    await sweepRefusals('publicOrigin+cross-site', {
      origin: API_ORIGIN,
      'sec-fetch-site': 'cross-site',
    });
  });

  it('does not refuse a CORS-allowlisted origin with cross-site fetch metadata', async () => {
    await sweepAllowed('cors-origin+cross-site', {
      origin: CLIENT_ORIGIN,
      'sec-fetch-site': 'cross-site',
    });
  });

  it('does not refuse the configured publicOrigin (same-origin shape)', async () => {
    await sweepAllowed('publicOrigin+same-origin', {
      origin: API_ORIGIN,
      'sec-fetch-site': 'same-origin',
    });
  });

  it('does not refuse the request-origin fallback when publicOrigin is unconfigured', async () => {
    // `appWithoutPublicOrigin` has no configured origin, so the guard
    // falls back to the request URL's origin — `API_ORIGIN` by
    // construction in `requestMutation`.
    await sweepAllowed(
      'fallback-origin+same-origin',
      {
        origin: API_ORIGIN,
        'sec-fetch-site': 'same-origin',
      },
      appWithoutPublicOrigin
    );
  });

  it('does not refuse header-less non-browser requests', async () => {
    await sweepAllowed('no-origin-headers', {});
  });

  it('does not refuse GET routes carrying hostile headers', async () => {
    // GETs are exempt from the guard. Unauthenticated so secured reads
    // answer the gate's 401 and public reads answer their own status;
    // only the guard's refusal shape fails. (A cookie-bearing sweep
    // cannot assert this: the admin reads answer their own identical
    // 403 Forbidden to a community admin.)
    const failures: string[] = [];
    let checked = 0;
    for (const route of reads) {
      checked += 1;
      const { status, json } = await requestMutation(route, {
        origin: FOREIGN_ORIGIN,
        'sec-fetch-site': 'cross-site',
      });
      if (isCsrfRefusal(status, json)) {
        failures.push(
          `GET ${route.path} -> ${status} ${JSON.stringify(json)}`
        );
      }
    }
    expect(checked).toBe(reads.length);
    expect(failures).toEqual([]);
  });
});
