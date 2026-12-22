/**
 * Community gates on the session-touch request (SPEC-V2 §7): once a minute the
 * session row is touched and the erasure and recovery-code gates are read
 * again, from `users` alone. That read must answer exactly like the joined
 * read every other request uses, on SQLite, PostgreSQL and workerd/D1.
 */
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { migrate as migrateSqlite } from 'drizzle-orm/better-sqlite3/migrator';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator';
import { resolvePostgresQaTarget } from '../../scripts/qa/qa-database.js';
import { createPostgresClient } from '../../src/db/index.js';
import { dialectOf, tablesFor } from '../../src/db/dialect.js';
import { sessionsPg, sessionsSqlite } from '../../src/db/schema/sessions.js';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { sha256Hex } from '../../src/shared/auth-crypto.js';
import {
  applyD1Migrations,
  bundleWorkerModule,
  startWorkerRuntime,
} from '../helpers/worker-runtime.js';
import { makeServerSecret } from './auth-test-utils.js';

const pg = resolvePostgresQaTarget(
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);

const OWN = 1;
const OTHER = 2;
const MEMBER = 1;
const ADMIN = 2;
const OTHER_ADMIN = 3;
const HOUR = 3_600_000;

/** The two gates both answer 403; only the body tells them apart. */
const SERVED = { status: 200 };
const ERASURE_REFUSAL = { status: 403, body: { error: 'Forbidden' } };
const RECOVERY_CODE_REFUSAL = {
  status: 403,
  body: { error: 'Recovery codes required', code: 'recovery_codes_required' },
};

interface Backend {
  /** Drizzle handle; the dialects' overloads are incompatible. */
  db: any;
  request: (
    path: string,
    init: RequestInit
  ) => Promise<{ status: number; json: () => Promise<unknown> }>;
  close: () => Promise<void>;
}

const appRequest = (db: any): Backend['request'] => {
  const app = createHonoApp({
    repository: new HonoFoundationRepository(db),
    storage: { read: async () => null },
    serverSecret: makeServerSecret(),
    secureCookies: false,
    requireRecoveryCodes: true,
  });
  return async (path, init) => app.request('https://api.test' + path, init);
};

async function openSqlite(): Promise<Backend> {
  const sqlite = new Sqlite(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = drizzleSqlite(sqlite);
  migrateSqlite(db, { migrationsFolder: 'src/db/migrations' });
  return {
    db,
    request: appRequest(db),
    close: async () => void sqlite.close(),
  };
}

/** A private database per run: other suites reset the shared schema. */
async function openPostgres(): Promise<Backend> {
  if (pg.status !== 'ready') throw new Error(pg.reason);
  const name = 'session_touch_' + randomBytes(6).toString('hex');
  const options = { max: 2, onnotice: () => undefined };
  const admin = createPostgresClient(pg.url, { ...options, max: 1 });
  const target = new URL(pg.url);
  target.pathname = '/' + name;
  const client = createPostgresClient(target.toString(), options);
  const close = async () => {
    try {
      await client.end();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`);
    } finally {
      await admin.end();
    }
  };
  try {
    await admin.unsafe(`CREATE DATABASE "${name}"`);
    const db = drizzlePostgres(client);
    await migratePostgres(db, {
      migrationsFolder: 'src/db/migrations/postgres',
    });
    return { db, request: appRequest(db), close };
  } catch (error) {
    // The setup error is the one to report, even if the cleanup fails too.
    await close().catch(() => undefined);
    throw error;
  }
}

async function openWorkerd(): Promise<Backend> {
  const mf = startWorkerRuntime(
    await bundleWorkerModule(
      "import worker from './src/worker.js'; export default worker;"
    ),
    { ENVIRONMENT: 'test', AUTH_SERVER_SECRET: randomBytes(24).toString('hex') }
  );
  const close = () => mf.dispose();
  try {
    const d1 = await mf.getD1Database('DB');
    await applyD1Migrations(d1);
    return {
      db: drizzleD1(d1 as any),
      request: (path, init) =>
        mf.dispatchFetch('https://api.test' + path, init as any),
      close,
    };
  } catch (error) {
    // The setup error is the one to report, even if the cleanup fails too.
    await close().catch(() => undefined);
    throw error;
  }
}

function suite(open: () => Promise<Backend>) {
  let backend: Backend;
  let sessions: typeof sessionsSqlite;
  let staleMs: number;
  const tokens = new Map(
    [MEMBER, ADMIN].map((userId) => [userId, randomBytes(32).toString('hex')])
  );

  beforeAll(async () => {
    backend = await open();
    const { db } = backend;
    const { communities, users } = tablesFor(db);
    sessions = (
      dialectOf(db) === 'postgresql' ? sessionsPg : sessionsSqlite
    ) as typeof sessionsSqlite;
    await db.insert(communities).values(
      [OWN, OTHER].map((id) => ({
        id,
        name: `Community ${id}`,
        slug: `community-${id}`,
        publicStories: false,
        isActive: true,
      }))
    );
    await db.insert(users).values(
      (
        [
          [MEMBER, 'member', OWN],
          [ADMIN, 'admin', OWN],
          [OTHER_ADMIN, 'admin', OTHER],
        ] as const
      ).map(([id, role, communityId]) => ({
        id,
        role,
        communityId,
        email: `user-${id}@touch.example.test`,
        username: `touch_${id}`,
        emailNormalized: `user-${id}@touch.example.test`,
        usernameNormalized: `touch_${id}`,
        passwordHash: 'unused',
        firstName: 'Touch',
        lastName: 'Tester',
        isActive: true,
      }))
    );
    const nowMs = Date.now();
    for (const [userId, token] of tokens)
      await db.insert(sessions).values({
        id: `session-${userId}`,
        tokenHash: await sha256Hex(token),
        userId,
        kind: 'standard',
        createdAt: nowMs,
        lastSeenAt: nowMs,
        expiresAt: nowMs + 12 * HOUR,
        idleExpiresAt: nowMs + 12 * HOUR,
        absoluteExpiresAt: nowMs + 24 * HOUR,
      });
  }, 300_000);
  afterAll(async () => backend?.close());

  beforeEach(async () => {
    const { db } = backend;
    const { communitySovereigntyRequests, loginCodes } = tablesFor(db);
    await db.delete(communitySovereigntyRequests);
    await db.delete(loginCodes);
    staleMs = Date.now() - HOUR;
    await db.update(sessions).set({ lastSeenAt: staleMs });
  });

  /** One request on a stale session, proven to have touched the row. */
  const touch = async (userId: number) => {
    const response = await backend.request('/v2/stories', {
      headers: { cookie: `ts_session=${tokens.get(userId)}` },
    });
    const [row] = await backend.db
      .select({ lastSeenAt: sessions.lastSeenAt })
      .from(sessions)
      .where(eq(sessions.userId, userId));
    expect(row.lastSeenAt).toBeGreaterThan(staleMs);
    const { status } = response;
    return status === 200
      ? { status }
      : { status, body: await response.json() };
  };

  const requestErasure = (communityId: number) =>
    backend.db
      .insert(tablesFor(backend.db).communitySovereigntyRequests)
      .values({
        id: `erasure-${communityId}`,
        communityId,
        kind: 'erasure',
        state: 'requested',
        initiatedByRole: 'admin',
        requestedAt: 1,
        updatedAt: 1,
      });

  const addRecoveryCode = (
    id: number,
    userId: number,
    state: { usedAt?: number; supersededAt?: number } = {}
  ) =>
    backend.db.insert(tablesFor(backend.db).loginCodes).values({
      id,
      userId,
      communityId: userId === OTHER_ADMIN ? OTHER : OWN,
      purpose: 'recovery',
      codeHash: `code-${id}`,
      createdBy: userId,
      createdAt: 1,
      ...state,
    });

  it('serves a member while another community is being erased', async () => {
    await requestErasure(OTHER);
    expect(await touch(MEMBER)).toEqual(SERVED);
  });

  it('refuses a member while the own community is being erased', async () => {
    await requestErasure(OWN);
    expect(await touch(MEMBER)).toEqual(ERASURE_REFUSAL);
  });

  it('refuses an admin without codes when another code id equals its user id', async () => {
    await addRecoveryCode(OTHER_ADMIN, OTHER_ADMIN);
    expect(await touch(ADMIN)).toEqual(RECOVERY_CODE_REFUSAL);
  });

  it('refuses an admin whose codes are all used or superseded', async () => {
    await addRecoveryCode(ADMIN, ADMIN, { usedAt: 2 });
    await addRecoveryCode(101, ADMIN, { supersededAt: 2 });
    expect(await touch(ADMIN)).toEqual(RECOVERY_CODE_REFUSAL);
  });

  it('serves an admin with a code when no code id equals its user id', async () => {
    await addRecoveryCode(101, ADMIN);
    expect(await touch(ADMIN)).toEqual(SERVED);
  });
}

describe('session-touch gates (SQLite)', () => suite(openSqlite));

describe.skipIf(pg.status !== 'ready')('session-touch gates (PostgreSQL)', () =>
  suite(openPostgres)
);

describe('session-touch gates (workerd/D1)', () => suite(openWorkerd));
