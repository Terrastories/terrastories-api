/**
 * CSRF guard over every mutation route (issue #138, slice S4).
 *
 * The route list is enumerated from `mountedRoutes()` — never hand-listed —
 * so a newly mounted non-GET route is covered automatically. For each such
 * route, with a valid admin session cookie presented (the real forged-request
 * shape):
 *   - a foreign `Origin` is refused by the global Origin/`Sec-Fetch-Site`
 *     guard in `src/hono-app.ts` with 403 and no database write, and
 *   - `Sec-Fetch-Site: cross-site` with no allowed `Origin` is likewise
 *     refused with 403 and no database write.
 * An allowed CORS origin (with `Sec-Fetch-Site: cross-site`) must not be
 * refused by that guard. That sweep runs unauthenticated on purpose: the
 * 401 from the `/v2/*` session gate proves the request passed the guard,
 * without executing handlers whose success would mutate state (logout,
 * revoke, erasure, ...). It also sends a malformed JSON body: the few
 * unsecured mutations then answer their own 400 parse status (secured
 * routes never reach body parsing), which — unlike e.g. bootstrap's
 * fail-closed domain 403 — cannot be confused with the guard's refusal.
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

// The mounted non-GET routes, taken from the app's own route table.
const mutations: MountedRoute[] = mountedRoutes().filter(
  (route) => route.method !== 'GET'
);

let app: ReturnType<typeof createHonoApp>;
let cookie = '';

/** Substitute plausible values for path parameters (the guard runs first). */
function concretePath(path: string): string {
  return path
    .replaceAll(':linkId', '999999')
    .replaceAll(':partNumber', '1')
    .replaceAll(':handle', 'csrf-handle')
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

async function requestMutation(
  route: MountedRoute,
  headers: Record<string, string>,
  body = '{}'
): Promise<{ status: number; json: unknown }> {
  const res = await app.request(`${API_ORIGIN}${concretePath(route.path)}`, {
    method: route.method,
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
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
      displayNameNormalized: derived.displayNameNormalized,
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

  it('enumerates a non-empty set equal to the mounted non-GET routes', () => {
    const all = mountedRoutes();
    expect(mutations.length).toBeGreaterThan(0);
    expect(mutations.length).toBe(
      all.filter((route) => route.method !== 'GET').length
    );
    expect(new Set(mutations.map((route) => route.key)).size).toBe(
      mutations.length
    );
    for (const route of mutations) {
      expect(route.method, route.key).not.toBe('GET');
      expect(['POST', 'PUT', 'PATCH', 'DELETE'], route.key).toContain(
        route.method
      );
    }
  });

  it('refuses a foreign Origin on every mutation route, with no database write', async () => {
    const before = rowCounts();
    const failures: string[] = [];
    let checked = 0;
    for (const route of mutations) {
      checked += 1;
      // Foreign Origin only (no Sec-Fetch-Site): the Origin clause alone
      // must refuse, unmasked by the fetch-metadata clause.
      const { status, json } = await requestMutation(route, {
        origin: FOREIGN_ORIGIN,
        cookie,
      });
      if (!isCsrfRefusal(status, json)) {
        failures.push(
          `${route.method} ${route.path} -> ${status} ${JSON.stringify(json)}`
        );
      }
    }
    expect(checked).toBe(mutations.length);
    expect(failures).toEqual([]);
    expect(rowCounts()).toEqual(before);
    // The forged logout/revoke/etc. attempts must not have ended the session.
    const me = await app.request(`${API_ORIGIN}/v2/auth/me`, {
      headers: { cookie },
    });
    expect(me.status).toBe(200);
  });

  it('refuses Sec-Fetch-Site: cross-site without an allowed origin on every mutation route, with no database write', async () => {
    const before = rowCounts();
    const failures: string[] = [];
    let checked = 0;
    for (const route of mutations) {
      checked += 1;
      // No Origin header at all: the fetch-metadata clause alone must refuse.
      const { status, json } = await requestMutation(route, {
        cookie,
        'sec-fetch-site': 'cross-site',
      });
      if (!isCsrfRefusal(status, json)) {
        failures.push(
          `${route.method} ${route.path} -> ${status} ${JSON.stringify(json)}`
        );
      }
    }
    expect(checked).toBe(mutations.length);
    expect(failures).toEqual([]);
    expect(rowCounts()).toEqual(before);
  });

  it('does not refuse an allowed origin on any mutation route', async () => {
    const failures: string[] = [];
    let checked = 0;
    for (const route of mutations) {
      checked += 1;
      // Unauthenticated on purpose (see file header): secured routes answer
      // 401 from the session gate once past the guard; unsecured routes
      // answer 400 for the malformed JSON body.
      const { status, json } = await requestMutation(
        route,
        {
          origin: CLIENT_ORIGIN,
          'sec-fetch-site': 'cross-site',
        },
        '{invalid-json'
      );
      if (isCsrfRefusal(status, json)) {
        failures.push(
          `${route.method} ${route.path} -> ${status} ${JSON.stringify(json)}`
        );
      }
    }
    expect(checked).toBe(mutations.length);
    expect(failures).toEqual([]);
  });
});
