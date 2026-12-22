/**
 * Username-only accounts (users.email NULL) and the operator
 * `scripts/create-super-admin.ts` command, on SQLite and — when the
 * PostgreSQL gate selects a resettable database — PostgreSQL.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import Sqlite from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { migrate as migrateSqlite } from 'drizzle-orm/better-sqlite3/migrator';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { resolvePostgresQaTarget } from '../../scripts/qa/qa-database.js';
import { createPostgresClient } from '../../src/db/index.js';
import { createSuperAdmin } from '../../src/ops/create-super-admin.js';
import { tablesFor } from '../../src/db/dialect.js';
import { createHonoApp } from '../../src/hono-app.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import {
  ARGON2ID_ALGORITHM,
  ARGON2ID_PARAMS,
} from '../../src/shared/auth-policy.js';
import { sha256Hex, toBase64Url } from '../../src/shared/auth-crypto.js';
import {
  makeDerivedKey,
  makeServerSecret,
  makeVerifierSalt,
} from './auth-test-utils.js';

const ORIGIN = 'https://api.example.test';
const exec = promisify(execFile);
const postgres = resolvePostgresQaTarget(
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);

const password = (derivedKey: string) => ({
  algorithm: ARGON2ID_ALGORITHM,
  salt: makeVerifierSalt(),
  params: { ...ARGON2ID_PARAMS },
  derivedKey,
});

interface Backend {
  db: any;
  url: string;
  close: () => Promise<void>;
}

async function openSqlite(): Promise<Backend> {
  const url = join(await mkdtemp(join(tmpdir(), 'ts-useronly-')), 'db.sqlite');
  const client = new Sqlite(url);
  client.pragma('foreign_keys = ON');
  const db = drizzleSqlite(client);
  migrateSqlite(db, { migrationsFolder: 'src/db/migrations' });
  return { db, url, close: async () => void client.close() };
}

/**
 * A private database per test: other PostgreSQL suites drop and recreate the
 * shared schema, possibly in a parallel worker.
 */
async function openPostgres(): Promise<Backend> {
  if (postgres.status !== 'ready') throw new Error(postgres.reason);
  const options = { onnotice: () => undefined };
  const name = `username_only_${randomBytes(6).toString('hex')}`;
  const admin = createPostgresClient(postgres.url, { ...options, max: 1 });
  await admin.unsafe(`CREATE DATABASE "${name}"`);
  const url = new URL(postgres.url);
  url.pathname = `/${name}`;
  const client = createPostgresClient(url.toString(), { ...options, max: 2 });
  const db = drizzlePostgres(client);
  const close = async () => {
    await client.end();
    await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await admin.end();
  };
  try {
    await migratePostgres(db, {
      migrationsFolder: 'src/db/migrations/postgres',
    });
  } catch (error) {
    // The caller never receives `close`, so clean up here.
    await close();
    throw error;
  }
  return { db, url: url.toString(), close };
}

function runCli(url: string, env: Record<string, string>) {
  return exec(
    process.execPath,
    ['--import', 'tsx', 'scripts/create-super-admin.ts'],
    {
      env: {
        PATH: process.env.PATH ?? '',
        NODE_ENV: 'test',
        DATABASE_URL: url,
        ...env,
      },
    }
  );
}

/** The code is the line after the "Single-use login code" heading. */
const codeFrom = (stdout: string): string => stdout.split('\n')[2]!;

function makeApp(backend: Backend) {
  const app = createHonoApp({
    repository: new HonoFoundationRepository(backend.db),
    storage: { read: async () => null },
    serverSecret: makeServerSecret(),
    bootstrapSecret: 'operator-bootstrap-secret',
    secureCookies: false,
    publicOrigin: ORIGIN,
    trustProxy: true,
    isWorkers: true,
  });
  const send = async (
    method: string,
    path: string,
    body?: unknown,
    cookie?: string
  ) => {
    const response = await app.request(`${ORIGIN}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(cookie === undefined ? {} : { cookie }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: text === '' ? undefined : JSON.parse(text),
      cookie: (response.headers.get('set-cookie') ?? '').split(';')[0]!,
    };
  };
  const login = (identifier: string, derivedKey: string, slug?: string) =>
    send('POST', '/v2/auth/login', {
      identifier,
      derivedKey,
      ...(slug === undefined ? {} : { communitySlug: slug }),
    });
  return { send, login };
}

// Inside a PostgreSQL gate, or with a target that is set but refused, the
// PostgreSQL cases run and fail with the reason; they never skip.
const postgresRequired =
  process.env.QA_PERSONAS_POSTGRES === '1' ||
  process.env.QA_REQUIRE_POSTGRES === 'true';

/** Gives a SQLite handle D1's `batch()`, so the D1-only branches run. */
function emulateD1Batch(db: any): void {
  type Statement = {
    config?: { returning?: unknown };
    all: () => unknown[];
    run: () => unknown;
  };
  db.batch = async (statements: Statement[]) =>
    db.transaction(() =>
      statements.map((statement) =>
        statement.config?.returning !== undefined
          ? statement.all()
          : (statement.run(), [])
      )
    );
}

const backends = [
  { name: 'SQLite', open: openSqlite, enabled: true },
  {
    name: 'PostgreSQL',
    open: openPostgres,
    enabled: postgresRequired || postgres.status !== 'unconfigured',
  },
];

for (const { name, open, enabled } of backends) {
  describe.skipIf(!enabled)(`username-only accounts (${name})`, () => {
    let backend: Backend | undefined;
    afterEach(async () => {
      await backend?.close();
      backend = undefined;
    });

    it('bootstraps, creates, logs in, patches and recovers without an email', async () => {
      backend = await open();
      const { send, login } = makeApp(backend);
      const { users } = tablesFor(backend.db);
      const adminKey = makeDerivedKey();

      const boot = await send('POST', '/v2/bootstrap', {
        bootstrapSecret: 'operator-bootstrap-secret',
        community: { name: 'Awa', slug: 'awa' },
        admin: { username: 'awa_admin', password: password(adminKey) },
      });
      expect(boot.status).toBe(201);
      expect(boot.body.data.user.email).toBeNull();
      const admin = await login('awa_admin', adminKey);
      expect(admin.status).toBe(200);

      // Two email-less accounts (absent and null) must not collide.
      const memberKey = makeDerivedKey();
      const member = await send(
        'POST',
        '/v2/users',
        { username: 'river', role: 'member', password: password(memberKey) },
        admin.cookie
      );
      expect(member.status).toBe(201);
      expect(member.body.data.email).toBeNull();
      const codeOnly = await send(
        'POST',
        '/v2/users',
        { username: 'stone', email: null, role: 'viewer' },
        admin.cookie
      );
      expect(codeOnly.status).toBe(201);
      expect(codeOnly.body.data.email).toBeNull();
      expect((await login('river', memberKey, 'awa')).status).toBe(200);

      // Add an email, then remove it again.
      const path = `/v2/users/${member.body.data.id}`;
      for (const email of ['river@example.test', null]) {
        const patched = await send('PATCH', path, { email }, admin.cookie);
        expect(patched.status).toBe(200);
        expect(patched.body.data.email).toBe(email);
      }
      const renamed = await send(
        'PATCH',
        path,
        { displayName: 'River' },
        admin.cookie
      );
      expect(renamed.body.data.email).toBeNull();
      expect((await login('river@example.test', memberKey)).status).toBe(401);
      expect((await login('river', memberKey)).status).toBe(200);

      // An email-only (migrated) account may not lose its only identifier.
      await backend.db
        .update(users)
        .set({
          email: 'only@example.test',
          emailNormalized: 'only@example.test',
          username: null,
          usernameNormalized: null,
        })
        .where(eq(users.id, codeOnly.body.data.id));
      const stripped = await send(
        'PATCH',
        `/v2/users/${codeOnly.body.data.id}`,
        { email: null },
        admin.cookie
      );
      expect(stripped.status).toBe(400);
      expect(stripped.body.details.fields[0].path).toBe('email');

      // Admin-issued code, then admin password reset.
      const issued = await send(
        'POST',
        `${path}/login-codes`,
        undefined,
        admin.cookie
      );
      expect(issued.status).toBe(201);
      const redeemed = await send('POST', '/v2/auth/recovery/redeem', {
        identifier: 'river',
        communitySlug: 'awa',
        code: issued.body.data.code,
      });
      expect(redeemed.status).toBe(200);
      const resetKey = makeDerivedKey();
      const reset = await send(
        'POST',
        `${path}/password-reset`,
        password(resetKey),
        admin.cookie
      );
      expect(reset.status).toBe(204);
      expect((await login('river', resetKey)).status).toBe(200);

      // The email-less administrator recovers with a bootstrap code.
      const recoveredKey = makeDerivedKey();
      const recovered = await send('POST', '/v2/auth/recovery/redeem', {
        identifier: 'awa_admin',
        code: boot.body.data.recoveryCodes.codes[0],
        password: password(recoveredKey),
      });
      expect(recovered.status).toBe(200);
      expect((await login('awa_admin', recoveredKey)).status).toBe(200);
    }, 600_000);

    it('claims a community without an email', async () => {
      backend = await open();
      const { send, login } = makeApp(backend);
      const { communities, claimTokens } = tablesFor(backend.db);
      const now = new Date();
      const [community] = await backend.db
        .insert(communities)
        .values({
          // A claimable community is untouched: name still equals the slug.
          name: 'claimed',
          slug: 'claimed',
          isActive: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: communities.id });
      const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      await backend.db.insert(claimTokens).values({
        communityId: community.id,
        tokenHash: await sha256Hex(token),
        createdAt: now.getTime(),
        expiresAt: now.getTime() + 3_600_000,
      });
      const key = makeDerivedKey();
      const claimed = await send('POST', '/v2/bootstrap/claim', {
        token,
        username: 'claimer',
        password: password(key),
      });
      expect(claimed.status).toBe(201);
      expect(claimed.body.data.user.email).toBeNull();
      expect((await login('claimer', key)).status).toBe(200);
    }, 600_000);

    it('creates one super_admin from the command line', async () => {
      backend = await open();
      const { users, loginCodes, auditEntries } = tablesFor(backend.db);
      const env = { SUPER_ADMIN_USERNAME: 'operator' };

      const first = await runCli(backend.url, env);
      // A lost code is replaced while nobody has entered the account.
      const second = await runCli(backend.url, env);
      expect(second.stdout).toContain('replacement');
      expect(second.stdout).toContain('were not changed');
      await expect(
        runCli(backend.url, { SUPER_ADMIN_USERNAME: 'intruder' })
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('super_admin already exists'),
      });

      const { send, login } = makeApp(backend);
      expect(
        (
          await send('POST', '/v2/auth/recovery/redeem', {
            code: codeFrom(first.stdout),
          })
        ).status
      ).toBe(401);
      const key = makeDerivedKey();
      const redeemed = await send('POST', '/v2/auth/recovery/redeem', {
        code: codeFrom(second.stdout),
        password: password(key),
      });
      expect(redeemed.status).toBe(200);
      expect((await login('operator', key)).status).toBe(200);
      await expect(runCli(backend.url, env)).rejects.toMatchObject({
        stderr: expect.stringContaining('super_admin already exists'),
      });

      const rows = await backend.db.select().from(users);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        role: 'super_admin',
        communityId: null,
        email: null,
      });
      const codes = await backend.db.select().from(loginCodes);
      expect(codes).toHaveLength(2);
      const audit = await backend.db.select().from(auditEntries);
      const actions = audit.map((row: { action: string }) => row.action);
      expect(actions).toContain('system.super_admin_create');
      expect(actions).toContain('system.super_admin_code_reissue');
      expect(JSON.stringify(audit)).not.toContain(codeFrom(second.stdout));
    }, 600_000);

    if (name === 'PostgreSQL') {
      it('refuses a replacement code while the first one is being redeemed', async () => {
        backend = await open();
        const { users, loginCodes } = tablesFor(backend.db);
        const create = () =>
          backend!.db.transaction((tx: unknown) =>
            createSuperAdmin(tx, {
              username: 'operator',
              email: null,
              displayName: null,
            })
          );
        const { userId } = await create();

        let reissue: Promise<unknown> | undefined;
        // Stands in for redemption: lock the account, then consume the code.
        await backend.db.transaction(async (tx: typeof backend.db) => {
          await tx
            .select()
            .from(users)
            .where(eq(users.id, userId))
            .for('update');
          reissue = create().then(
            () => 'issued',
            (error: Error) => error.message
          );
          await new Promise((resolve) => setTimeout(resolve, 500));
          await tx
            .update(loginCodes)
            .set({ usedAt: Date.now() })
            .where(eq(loginCodes.userId, userId));
        });
        expect(await reissue).toContain('super_admin already exists');
        expect(await backend.db.select().from(loginCodes)).toHaveLength(1);
      }, 600_000);
    }

    it('refuses a username another account already holds', async () => {
      backend = await open();
      const { users } = tablesFor(backend.db);
      await backend.db.insert(users).values({
        username: 'operator',
        usernameNormalized: 'operator',
        passwordHash: 'x',
        firstName: '',
        lastName: '',
        role: 'viewer',
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      await expect(
        runCli(backend.url, { SUPER_ADMIN_USERNAME: 'Operator' })
      ).rejects.toMatchObject({
        stderr: expect.stringContaining('already used'),
      });
    }, 600_000);
  });
}

describe('username-only accounts (D1 batch emulation)', () => {
  it('bootstraps and claims without an email', async () => {
    const backend = await openSqlite();
    try {
      emulateD1Batch(backend.db);
      const { send, login } = makeApp(backend);
      const adminKey = makeDerivedKey();
      const boot = await send('POST', '/v2/bootstrap', {
        bootstrapSecret: 'operator-bootstrap-secret',
        community: { name: 'Awa', slug: 'awa' },
        admin: { username: 'awa_admin', password: password(adminKey) },
      });
      expect(boot.status).toBe(201);
      expect(boot.body.data.user.email).toBeNull();
      expect((await login('awa_admin', adminKey)).status).toBe(200);

      const { communities, claimTokens, users } = tablesFor(backend.db);
      const now = new Date();
      const [community] = await backend.db
        .insert(communities)
        .values({
          name: 'claimed',
          slug: 'claimed',
          isActive: true,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: communities.id });
      const token = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
      await backend.db.insert(claimTokens).values({
        communityId: community.id,
        tokenHash: await sha256Hex(token),
        createdAt: now.getTime(),
        expiresAt: now.getTime() + 3_600_000,
      });
      const key = makeDerivedKey();
      const claimed = await send('POST', '/v2/bootstrap/claim', {
        token,
        username: 'claimer',
        email: null,
        password: password(key),
      });
      expect(claimed.status).toBe(201);
      expect(claimed.body.data.user.email).toBeNull();
      expect((await login('claimer', key)).status).toBe(200);
      const rows = await backend.db.select().from(users);
      expect(rows.map((row: { email: string | null }) => row.email)).toEqual([
        null,
        null,
      ]);
    } finally {
      await backend.close();
    }
  }, 600_000);
});

describe('create-super-admin refusals and D1 procedure', () => {
  it('refuses a database that is missing or not migrated', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ts-useronly-'));
    await expect(
      runCli(join(dir, 'absent.sqlite'), { SUPER_ADMIN_USERNAME: 'operator' })
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('existing SQLite database'),
    });
    const empty = join(dir, 'empty.sqlite');
    new Sqlite(empty).close();
    await expect(
      runCli(empty, { SUPER_ADMIN_USERNAME: 'operator' })
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('run the migrations'),
    });
    const garbage = join(dir, 'garbage.sqlite');
    await writeFile(garbage, 'not a database '.repeat(100));
    await expect(
      runCli(garbage, { SUPER_ADMIN_USERNAME: 'operator' })
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('not a readable SQLite database'),
    });
    await expect(
      runCli('postgresql://nobody:x@127.0.0.1:1/none', {
        SUPER_ADMIN_USERNAME: 'operator',
      })
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('Cannot connect to PostgreSQL'),
    });
  }, 600_000);

  // In process, so coverage sees the decisions the CLI processes make.
  it('creates, replaces and refuses super_admin codes', async () => {
    const backend = await openSqlite();
    try {
      const create = (username: string, email: string | null = null) =>
        createSuperAdmin(backend.db, { username, email, displayName: null });
      const { loginCodes, users } = tablesFor(backend.db);
      await expect(create(' ')).rejects.toThrow('Invalid input: username');
      const now = new Date();
      await backend.db.insert(users).values({
        username: 'taken',
        usernameNormalized: 'taken',
        passwordHash: 'x',
        firstName: '',
        lastName: '',
        role: 'viewer',
        createdAt: now,
        updatedAt: now,
      });
      await expect(create('Taken')).rejects.toThrow('already used');
      const first = await create('operator', 'operator@example.test');
      expect(first.outcome).toBe('created');
      const second = await create('operator');
      expect(second.outcome).toBe('code_reissued');
      expect(second.code).not.toBe(first.code);
      await expect(create('intruder')).rejects.toThrow('already exists');
      // An account this procedure did not create has no setup code.
      const setupCodes = await backend.db.select().from(loginCodes);
      await backend.db.delete(loginCodes);
      await expect(create('operator')).rejects.toThrow('already exists');
      // Nor does a code a user issued, or a recovery code, stand in for one.
      const [setup] = setupCodes;
      for (const other of [
        { createdBy: setup.userId },
        { purpose: 'recovery' as const, expiresAt: null },
      ]) {
        await backend.db.delete(loginCodes);
        await backend.db.insert(loginCodes).values({ ...setup, ...other });
        await expect(create('operator')).rejects.toThrow('already exists');
      }
      await backend.db.delete(loginCodes);
      await backend.db.insert(loginCodes).values(setupCodes);
      await backend.db.update(loginCodes).set({ usedAt: Date.now() });
      await expect(create('operator')).rejects.toThrow('already exists');
    } finally {
      await backend.close();
    }
  }, 600_000);

  it('names invalid configuration instead of blaming the database', async () => {
    await expect(
      runCli('unused.sqlite', {
        NODE_ENV: 'production',
        SUPER_ADMIN_USERNAME: 'operator',
      })
    ).rejects.toMatchObject({
      stderr: expect.stringContaining('Invalid configuration'),
    });
  }, 600_000);

  it('documents D1 SQL that creates, verifies and replaces a code', async () => {
    const backend = await openSqlite();
    try {
      const doc = await readFile('docs/SUPER-ADMIN-SETUP.md', 'utf8');
      const [create, verify, replace] = doc
        .split('```sql\n')
        .slice(1)
        .map((block) => block.split('```')[0]!);
      const newCode = () =>
        toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
      const fill = async (sql: string, code: string) =>
        sql
          .replaceAll('{{USERNAME}}', 'operator')
          .replaceAll('{{CODE_HASH}}', await sha256Hex(code));
      const client = backend.db.$client;
      const stored = async (code: string) =>
        client.prepare(await fill(verify!, code)).get().stored;
      const { users, loginCodes } = tablesFor(backend.db);
      const { send } = makeApp(backend);
      const redeem = async (code: string) =>
        (await send('POST', '/v2/auth/recovery/redeem', { code })).status;

      const first = newCode();
      const audits = () =>
        client.prepare('SELECT count(*) AS n FROM audit_entries').get().n;
      client.exec(await fill(create!, first));
      expect(await stored(first)).toBe(1);
      client.exec(await fill(create!, first));
      expect(audits()).toBe(1);
      const ignored = newCode();
      client.exec(await fill(create!, ignored));
      expect(await stored(ignored)).toBe(0);

      const second = newCode();
      client.exec(await fill(replace!, second));
      client.exec(await fill(replace!, second));
      expect(audits()).toBe(2);
      expect(await stored(first)).toBe(0);
      expect(await stored(second)).toBe(1);
      // Rerunning an older replacement file leaves the newer code alone.
      const newer = newCode();
      client.exec(await fill(replace!, newer));
      client.exec(await fill(replace!, second));
      expect(await stored(newer)).toBe(1);
      expect(await stored(second)).toBe(0);
      expect(audits()).toBe(3);
      expect(await redeem(first)).toBe(401);
      expect(await redeem(newer)).toBe(200);

      // Once entered, the account gets no further replacement.
      const third = newCode();
      client.exec(await fill(replace!, third));
      expect(await stored(third)).toBe(0);
      expect(await backend.db.select().from(users)).toHaveLength(1);
      expect(await backend.db.select().from(loginCodes)).toHaveLength(3);
    } finally {
      await backend.close();
    }
  }, 600_000);

  // Each case breaks exactly one condition of an otherwise replaceable account.
  it.each([
    ['has no setup code', 'DELETE FROM login_codes'],
    ['holds only a user-issued code', 'UPDATE login_codes SET created_by = 1'],
    [
      'holds only a recovery code',
      "UPDATE login_codes SET purpose = 'recovery', expires_at = NULL",
    ],
    ['has already signed in', 'UPDATE login_codes SET used_at = 1'],
    ['has a password', "UPDATE users SET password_verifier = 'x'"],
    [
      'is one of several super_admins',
      `INSERT INTO users (username, username_normalized, password_hash,
         first_name, last_name, role, is_active, created_at, updated_at)
       VALUES ('other', 'other', 'x', '', '', 'super_admin', 1, 0, 0)`,
    ],
  ])(
    'D1 replacement changes nothing when the account %s',
    async (_case, breakIt) => {
      const backend = await openSqlite();
      try {
        const doc = await readFile('docs/SUPER-ADMIN-SETUP.md', 'utf8');
        const blocks = doc
          .split('```sql\n')
          .slice(1)
          .map((block) => block.split('```')[0]!);
        const fill = (sql: string, hash: string) =>
          sql
            .replaceAll('{{USERNAME}}', 'operator')
            .replaceAll('{{CODE_HASH}}', hash);
        const client = backend.db.$client;
        client.exec(fill(blocks[0]!, await sha256Hex('first')));
        client.exec(breakIt);
        const snapshot = () => [
          client.prepare('SELECT * FROM login_codes ORDER BY id').all(),
          client.prepare('SELECT * FROM audit_entries ORDER BY id').all(),
        ];
        const before = snapshot();
        client.exec(fill(blocks[2]!, await sha256Hex('second')));
        expect(snapshot()).toEqual(before);
      } finally {
        await backend.close();
      }
    },
    600_000
  );
});
