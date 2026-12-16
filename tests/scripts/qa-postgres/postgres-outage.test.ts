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
 * A second phase then breaks only the session store (the `sessions` table
 * is renamed away while the rest of the database stays up): the global
 * sovereignty middleware passes and the public communities route stays
 * 200, so the protected routes' 503s can only come from the session
 * lookup (`sessionContext`) itself — not from the earlier middleware.
 * `/ready` also answers 503 in that phase because its probe reads the
 * `sessions` table. Renaming the table back restores the same cookie.
 *
 * Cleanup re-enables connections and restores the table name in a
 * `finally`, logging (not swallowing) any failure. If the process is
 * killed mid-outage that `finally` never runs; recover manually from a
 * maintenance database (e.g. `postgres`):
 * `ALTER DATABASE "<test-db>" ALLOW_CONNECTIONS true;` and, if the
 * sessions phase was interrupted, `ALTER TABLE sessions_tsapi_outage_hold
 * RENAME TO sessions;`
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
const SESSIONS_HOLD_NAME = 'sessions_tsapi_outage_hold';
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
        let sessionsRenamed = false;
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
          // Fail closed means the exact generic body and no data either:
          // nothing from the account or community may ride along.
          const expect503NoLeak = async (res: Response, label: string) => {
            const text = await res.text();
            expect(res.status, `${label} during outage`).toBe(503);
            expect(JSON.parse(text), label).toEqual({
              error: 'Service unavailable',
            });
            expect(text, label).not.toContain(EMAIL);
            expect(text, label).not.toContain('outage_editor');
            expect(text, label).not.toContain('Outage Nation');
            expect(res.headers.get('set-cookie'), label).toBeNull();
          };
          // Recovery is a reconnect, not an instant: poll briefly instead
          // of asserting the first response after the outage. The last
          // response is returned unconsumed so callers assert on it (and
          // fail) if the deadline passes without a 200.
          const getOkEventually = async (path: string, cookie?: string) => {
            const deadline = Date.now() + 15_000;
            let last = await get(path, cookie);
            while (last.status !== 200 && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 200));
              last = await get(path, cookie);
            }
            return last;
          };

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
          const terminatedRows = (await controlClient.unsafe(
            'select pg_terminate_backend(pid) as terminated ' +
              'from pg_stat_activity ' +
              'where datname = $1 and application_name = $2',
            [databaseName, APP_NAME]
          )) as unknown as Array<{ terminated?: unknown }>;
          // Count only backends PostgreSQL confirms it terminated, not
          // merely rows the query returned.
          const terminatedCount = terminatedRows.filter(
            (row) => row.terminated === true
          ).length;
          expect(
            terminatedCount,
            'at least one live app backend must have been terminated (pg_terminate_backend returned true)'
          ).toBeGreaterThan(0);

          for (const path of ['/v2/auth/me', '/v2/places']) {
            await expect503NoLeak(await get(path, cookie), path);
          }
          await expect503NoLeak(await get('/ready'), '/ready');
          await expect503NoLeak(await postLogin(), 'POST /v2/auth/login');
          // Liveness is untouched: only readiness and protected work fail.
          const health = await get('/health');
          expect(health.status).toBe(200);
          expect(await health.json()).toEqual({ status: 'ok' });

          // Recovery: the same app instance and pool, the same cookie.
          await controlClient.unsafe(
            `ALTER DATABASE ${quotedDatabase} ALLOW_CONNECTIONS true`
          );
          outage = false;
          const readyAfter = await getOkEventually('/ready');
          expect(
            readyAfter.status,
            '/ready must recover to 200 on the same pool after the outage'
          ).toBe(200);
          const meAfter = await get('/v2/auth/me', cookie);
          expect(meAfter.status).toBe(200);
          expect(await meAfter.json()).toMatchObject({
            user: { id: user!.id, email: EMAIL, role: 'editor' },
          });
          expect((await get('/v2/places', cookie)).status).toBe(200);

          // Session-store-only outage: the database stays up, so the
          // global sovereignty middleware passes and this public route
          // (registered before the session gate) stays 200. The 503s
          // below can therefore only come from the session lookup.
          sessionsRenamed = true;
          await appClient.unsafe(
            `ALTER TABLE sessions RENAME TO ${SESSIONS_HOLD_NAME}`
          );
          const publicCommunities = await get('/v2/public/communities');
          expect(
            publicCommunities.status,
            'public communities must stay 200 while only sessions is down (database and sovereignty middleware are up)'
          ).toBe(200);
          for (const path of ['/v2/auth/me', '/v2/places']) {
            await expect503NoLeak(await get(path, cookie), path);
          }
          // /ready probes the sessions table, so it fails here too even
          // though the rest of the database is serving.
          await expect503NoLeak(await get('/ready'), '/ready');
          await expect503NoLeak(await postLogin(), 'POST /v2/auth/login');
          const healthDuringSessionOutage = await get('/health');
          expect(healthDuringSessionOutage.status).toBe(200);
          expect(await healthDuringSessionOutage.json()).toEqual({
            status: 'ok',
          });

          // Recovery: rename back, same app/pool/cookie, 200 again.
          await appClient.unsafe(
            `ALTER TABLE ${SESSIONS_HOLD_NAME} RENAME TO sessions`
          );
          sessionsRenamed = false;
          const meAfterSessionOutage = await getOkEventually(
            '/v2/auth/me',
            cookie
          );
          expect(
            meAfterSessionOutage.status,
            '/v2/auth/me must recover to 200 once sessions is restored'
          ).toBe(200);
          expect(await meAfterSessionOutage.json()).toMatchObject({
            user: { id: user!.id, email: EMAIL, role: 'editor' },
          });
          expect((await get('/v2/places', cookie)).status).toBe(200);
          const readyAfterSessionOutage = await getOkEventually('/ready');
          expect(readyAfterSessionOutage.status).toBe(200);
        } finally {
          // Restore in connection order: the database must accept the
          // app client's connection before the table can be renamed back.
          // Failures are logged with the manual recovery command, never
          // swallowed: a silently closed database fails later files
          // confusingly.
          if (outage && controlClient) {
            try {
              await controlClient.unsafe(
                `ALTER DATABASE ${quotedDatabase} ALLOW_CONNECTIONS true`
              );
            } catch (error) {
              console.error(
                `[postgres-outage] failed to re-enable connections on database ${quotedDatabase}; ` +
                  `manual recovery from a maintenance database (e.g. postgres): ` +
                  `ALTER DATABASE ${quotedDatabase} ALLOW_CONNECTIONS true;`,
                error
              );
            }
          }
          if (sessionsRenamed) {
            try {
              await appClient.unsafe(
                `ALTER TABLE ${SESSIONS_HOLD_NAME} RENAME TO sessions`
              );
            } catch (error) {
              console.error(
                `[postgres-outage] failed to restore the sessions table; ` +
                  `manual recovery: ALTER TABLE ${SESSIONS_HOLD_NAME} RENAME TO sessions;`,
                error
              );
            }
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
