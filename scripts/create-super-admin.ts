/**
 * Create the first null-community `super_admin` on SQLite or PostgreSQL.
 * See docs/SUPER-ADMIN-SETUP.md (includes the D1 procedure).
 *
 * Usage (DATABASE_URL set and migrated):
 *   SUPER_ADMIN_USERNAME=... npx tsx scripts/create-super-admin.ts
 *
 * Optional: SUPER_ADMIN_EMAIL, SUPER_ADMIN_DISPLAY_NAME. On a terminal, a
 * missing username (and then the optional fields) is prompted for. The only
 * secret produced is a single-use login code, printed once to stdout.
 */
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { tablesFor } from '../src/db/dialect.js';
import { createPostgresClient, resolvePostgresSsl } from '../src/db/index.js';
import { getMigrationPlan } from '../src/db/migrate.js';
import {
  createSuperAdmin,
  SuperAdminRefusal,
  type CreateSuperAdminResult,
  type SuperAdminInput,
} from '../src/ops/create-super-admin.js';
import { getConfig } from '../src/shared/config/index.js';

async function readInput(): Promise<SuperAdminInput> {
  let username = process.env.SUPER_ADMIN_USERNAME?.trim();
  let email = process.env.SUPER_ADMIN_EMAIL?.trim();
  let displayName = process.env.SUPER_ADMIN_DISPLAY_NAME?.trim();
  if (!username) {
    if (!process.stdin.isTTY) {
      throw new SuperAdminRefusal('Set SUPER_ADMIN_USERNAME');
    }
    const prompt = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    try {
      username = (await prompt.question('Username: ')).trim();
      email ||= (await prompt.question('Email (optional): ')).trim();
      displayName ||= (
        await prompt.question('Display name (optional): ')
      ).trim();
    } finally {
      prompt.close();
    }
  }
  return {
    username,
    email: email || null,
    displayName: displayName || null,
  };
}

const SCHEMA_REFUSAL =
  'The database schema is missing or out of date; run the migrations first';

/** Whether the driver error (or its cause) names a missing table or column. */
function isMissingSchema(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    const { code } = current as Error & { code?: unknown };
    if (code === '42P01' || code === '42703') return true;
    if (/no such (table|column)/.test(current.message)) return true;
  }
  return false;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function assertMigrated(database: any): Promise<void> {
  const { users, loginCodes, auditEntries } = tablesFor(database);
  try {
    await database.select().from(users).limit(1);
    await database.select().from(loginCodes).limit(1);
    await database.select().from(auditEntries).limit(1);
  } catch (error) {
    if (isMissingSchema(error)) throw new SuperAdminRefusal(SCHEMA_REFUSAL);
    throw error;
  }
}

async function run(): Promise<CreateSuperAdminResult> {
  let config: ReturnType<typeof getConfig>;
  try {
    config = getConfig();
  } catch {
    // The underlying message is not echoed: it can quote configured values.
    throw new SuperAdminRefusal(
      "Invalid configuration; run with the server's environment (with NODE_ENV unset or production, JWT_SECRET and SESSION_SECRET are required too)"
    );
  }
  // Never fall back to the default ./data.db: that could be the wrong store.
  if (!process.env.DATABASE_URL) {
    throw new SuperAdminRefusal('Set DATABASE_URL');
  }
  const url = config.database.url;
  const { dialect } = getMigrationPlan(url);

  if (dialect === 'postgresql') {
    const client = createPostgresClient(url, {
      max: 1,
      ssl: resolvePostgresSsl(config.database),
    });
    try {
      try {
        await client`select 1`;
      } catch {
        throw new SuperAdminRefusal(
          'Cannot connect to PostgreSQL; check DATABASE_URL, the credentials and that the server is running'
        );
      }
      const database = drizzlePostgres(client);
      await assertMigrated(database);
      const input = await readInput();
      return await database.transaction((tx) => createSuperAdmin(tx, input));
    } finally {
      await client.end();
    }
  }

  if (url === ':memory:' || !existsSync(url)) {
    throw new SuperAdminRefusal(
      'DATABASE_URL does not name an existing SQLite database file'
    );
  }
  let client: Database.Database;
  try {
    client = new Database(url, { fileMustExist: true });
    // Reads the header, which opening alone does not.
    client.pragma('schema_version');
  } catch {
    throw new SuperAdminRefusal(
      'DATABASE_URL is not a readable SQLite database'
    );
  }
  try {
    client.pragma('foreign_keys = ON');
    const database = drizzleSqlite(client);
    await assertMigrated(database);
    const input = await readInput();
    // One connection, so the awaited statements all join this transaction.
    client.exec('BEGIN IMMEDIATE');
    try {
      const result = await createSuperAdmin(database, input);
      client.exec('COMMIT');
      return result;
    } catch (error) {
      client.exec('ROLLBACK');
      throw error;
    }
  } finally {
    client.close();
  }
}

run()
  .then((result) => {
    process.stdout.write(
      [
        result.outcome === 'created'
          ? `Created super_admin (user id ${result.userId}).`
          : `Issued a replacement login code (user id ${result.userId}).`,
        `Single-use login code (shown once, expires ${result.expiresAt.toISOString()}):`,
        result.code,
        ...(result.outcome === 'created'
          ? []
          : ["The account's email and display name were not changed."]),
        '',
      ].join('\n')
    );
  })
  .catch((error: unknown) => {
    // Driver errors can carry the connection string or row values.
    process.stderr.write(
      error instanceof SuperAdminRefusal
        ? `Refused: ${error.message}\n`
        : 'Failed: the database operation did not complete\n'
    );
    process.exitCode = 1;
  });
