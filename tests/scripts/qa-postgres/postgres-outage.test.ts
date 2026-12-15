/**
 * #137 (S7): PostgreSQL session-store outage and recovery.
 *
 * On SQLite the fail-closed session-store behaviour is proven by injecting a
 * rejecting `sessionContext` (tests/hono/resilience-dependencies.test.ts) and
 * the PostgreSQL readiness probe only by a mock. This gate proof uses a real
 * PostgreSQL server: the app pool's backends are terminated with
 * `pg_terminate_backend` while the database refuses new connections
 * (`ALTER DATABASE ... ALLOW_CONNECTIONS false`, issued from a maintenance
 * database because PostgreSQL forbids it from the target database itself).
 * Protected routes and `/ready` must answer 503 with no data, `/health`
 * stays 200, and once connections are allowed again the same app instance
 * and pool serve the pre-outage session cookie — no restart.
 *
 * Gated like the other persona wrappers: it resets the shared test database,
 * so it runs only under `npm run qa:personas:postgres` against a ready
 * target and skips cleanly everywhere else.
 */
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { describe, expect, it } from 'vitest';
import { decidePostgresPersonaQa } from '../../../scripts/qa/qa-database.js';
import { createPostgresClient } from '../../../src/db/index.js';
import { createHonoApp } from '../../../src/hono-app.js';
import { HonoFoundationRepository } from '../../../src/repositories/hono-foundation.repository.js';
import { communitiesPg } from '../../../src/db/schema/communities.js';
import { usersPg } from '../../../src/db/schema/users.js';
import {
  argon2Seed,
  makeDerivedKey,
  makeServerSecret,
} from '../../hono/auth-test-utils.js';

const decision = decidePostgresPersonaQa(
  process.env.QA_PERSONAS_POSTGRES,
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);

const ORIGIN = 'https://api.example.test';
const APP_NAME = 'tsapi-s7-outage-app';
const CONTROL_NAME = 'tsapi-s7-outage-control';
const EMAIL = 'outage-editor@outage.example.test';

/**
 * A client on a maintenance database (`postgres`, falling back to
 * `template1`): `ALTER DATABASE ... ALLOW_CONNECTIONS` cannot run against
 * the database it would close to new connections, and this client's existing
 * connection is what re-opens the target database afterwards.
 */
async function openControlClient(url: string) {
  const failures: string[] = [];
  for (const maintenanceDb of ['postgres', 'template1']) {
    const maintenanceUrl = new URL(url);
    maintenanceUrl.pathname = `/${maintenanceDb}`;
    const client = createPostgresClient(maintenanceUrl.href, {
      max: 1,
      connect_timeout: 5,
      connection: { application_name: CONTROL_NAME },
    });
    try {
      await client`select 1 as ok`;
      return client;
    } catch (error) {
      failures.push(
        `${maintenanceDb}: ${error instanceof Error ? error.message : String(error)}`
      );
      await client.end().catch(() => undefined);
    }
  }
  throw new Error(
    `could not open a maintenance-database control connection: ${failures.join('; ')}`
  );
}

describe(
  decision.run
    ? 'PostgreSQL session-store outage and recovery (#137)'
    : `PostgreSQL session-store outage and recovery (#137) — skipped: ${decision.reason}`,
  () => {
    it.skipIf(!decision.run)(
      'fails closed with 503 while the session store is unavailable, then recovers on the same pool',
      async () => {
        if (decision.target.status !== 'ready')
          throw new Error(
            `requires a PostgreSQL target: ${decision.target.reason}`
          );
        const url = decision.target.url;
        const databaseName = decodeURIComponent(
          new URL(url).pathname.replace(/^\//, '')
        );
        const quotedDatabase = `"${databaseName.replaceAll('"', '""')}"`;
        const appClient = createPostgresClient(url, {
          max: 2,
          connect_timeout: 2,
          connection: { application_name: APP_NAME },
        });
        let controlClient: Awaited<
          ReturnType<typeof openControlClient>
        > | null = null;
        let outage = false;
        try {
          controlClient = await openControlClient(url);
          await appClient.unsafe('DROP SCHEMA IF EXISTS drizzle CASCADE');
          await appClient.unsafe('DROP SCHEMA IF EXISTS public CASCADE');
          await appClient.unsafe('CREATE SCHEMA public');
          const db = drizzle(appClient);
          await migrate(db, {
            migrationsFolder: join(process.cwd(), 'src/db/migrations/postgres'),
          });
          const derivedKey = makeDerivedKey();
          const [community] = await db
            .insert(communitiesPg)
            .values({
              name: 'Outage Nation',
              slug: 'outage-nation',
              publicStories: true,
              isActive: true,
            })
            .returning();
          const [user] = await db
            .insert(usersPg)
            .values({
              ...(await argon2Seed(derivedKey)),
              firstName: 'Outage',
              lastName: 'Editor',
              isActive: true,
              role: 'editor',
              email: EMAIL,
              emailNormalized: EMAIL,
              username: 'outage_editor',
              usernameNormalized: 'outage_editor',
              communityId: community!.id,
            })
            .returning();
          const app = createHonoApp({
            repository: new HonoFoundationRepository(db as never),
            storage: { read: async () => null },
            serverSecret: makeServerSecret(),
            secureCookies: false,
            publicOrigin: ORIGIN,
            trustProxy: true,
          });
          const get = (path: string, cookie?: string) =>
            app.request(`${ORIGIN}${path}`, {
              headers: {
                'x-forwarded-for': '203.0.113.77',
                ...(cookie ? { cookie } : {}),
              },
            });
          const postLogin = () =>
            app.request(`${ORIGIN}/v2/auth/login`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'x-forwarded-for': '203.0.113.77',
              },
              body: JSON.stringify({
                identifier: EMAIL,
                derivedKey,
                communitySlug: 'outage-nation',
              }),
            });

          // Baseline: ready, login works, protected reads serve the user.
          expect((await get('/ready')).status).toBe(200);
          const login = await postLogin();
          expect(login.status).toBe(200);
          const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0]!;
          expect(cookie.startsWith('ts_session=')).toBe(true);
          const meBefore = await get('/v2/auth/me', cookie);
          expect(meBefore.status).toBe(200);
          expect(await meBefore.json()).toMatchObject({
            user: { id: user!.id, email: EMAIL, role: 'editor' },
          });
          expect((await get('/v2/places', cookie)).status).toBe(200);

          // Outage: refuse new connections, then terminate every live app
          // backend so no pooled connection can keep serving. The pool
          // reconnects only on demand, so each request below hits the
          // refusal instead of silently recovering.
          outage = true;
          await controlClient.unsafe(
            `ALTER DATABASE ${quotedDatabase} ALLOW_CONNECTIONS false`
          );
          const terminated = await controlClient.unsafe(
            'select pg_terminate_backend(pid) as terminated ' +
              'from pg_stat_activity ' +
              'where datname = $1 and application_name = $2',
            [databaseName, APP_NAME]
          );
          expect(
            terminated.length,
            'at least one live app backend must have been terminated'
          ).toBeGreaterThan(0);

          for (const path of ['/v2/auth/me', '/v2/places']) {
            const res = await get(path, cookie);
            const text = await res.text();
            expect(res.status, `${path} during outage`).toBe(503);
            expect(JSON.parse(text)).toEqual({
              error: 'Service unavailable',
            });
            // Fail closed means no data either: nothing from the account
            // or community may ride along in the refusal.
            expect(text).not.toContain(EMAIL);
            expect(text).not.toContain('outage_editor');
            expect(text).not.toContain('Outage Nation');
            expect(res.headers.get('set-cookie')).toBeNull();
          }
          const ready = await get('/ready');
          expect(ready.status).toBe(503);
          expect(await ready.json()).toEqual({ error: 'Service unavailable' });
          const loginDuringOutage = await postLogin();
          expect(loginDuringOutage.status).toBe(503);
          expect(loginDuringOutage.headers.get('set-cookie')).toBeNull();
          // Liveness is untouched: only readiness and protected work fail.
          const health = await get('/health');
          expect(health.status).toBe(200);
          expect(await health.json()).toEqual({ status: 'ok' });

          // Recovery: the same app instance and pool, the same cookie.
          await controlClient.unsafe(
            `ALTER DATABASE ${quotedDatabase} ALLOW_CONNECTIONS true`
          );
          outage = false;
          expect((await get('/ready')).status).toBe(200);
          const meAfter = await get('/v2/auth/me', cookie);
          expect(meAfter.status).toBe(200);
          expect(await meAfter.json()).toMatchObject({
            user: { id: user!.id, email: EMAIL, role: 'editor' },
          });
          expect((await get('/v2/places', cookie)).status).toBe(200);
        } finally {
          if (outage && controlClient) {
            await controlClient
              .unsafe(`ALTER DATABASE ${quotedDatabase} ALLOW_CONNECTIONS true`)
              .catch(() => undefined);
          }
          await Promise.allSettled([
            appClient.end(),
            controlClient?.end() ?? Promise.resolve(),
          ]);
        }
      },
      120_000
    );
  }
);
