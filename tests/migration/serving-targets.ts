/**
 * Load a Stage-2 output into each deployment profile and serve it with the real
 * app: Node + SQLite, Node + PostgreSQL, and Workers + D1 + R2 (workerd).
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { createPostgresClient } from '../../src/db/index.js';
import { createHonoApp } from '../../src/hono-app.js';
import { createLocalStorage } from '../../src/node-storage.js';
import { HonoFoundationRepository } from '../../src/repositories/hono-foundation.repository.js';
import { loadTransformOutput } from '../../src/migration/v2/load.js';
import { makeDerivedKey } from '../hono/auth-test-utils.js';
import {
  applyD1Migrations,
  bundleWorkerModule,
  startWorkerRuntime,
} from '../helpers/worker-runtime.js';
import { withIsolatedRailsDatabase } from './pg-test-helper.js';

export const ORIGIN = 'http://localhost';

export interface Target {
  request(path: string, init?: RequestInit): Promise<Response>;
  /** Rows of a read-only statement, straight from the loaded database. */
  query(statement: string): Promise<Array<Record<string, unknown>>>;
  close(): Promise<void>;
}

async function nodeTarget(
  database: unknown,
  storageRoot: string,
  query: Target['query'],
  close: () => Promise<void>
): Promise<Target> {
  const app = createHonoApp({
    repository: new HonoFoundationRepository(database as never),
    secureCookies: false,
    serverSecret: makeDerivedKey(),
    requireRecoveryCodes: true,
    storage: await createLocalStorage(storageRoot),
  });
  return {
    request: async (path, init) => app.request(ORIGIN + path, init),
    query,
    close,
  };
}

export async function sqliteTarget(
  outDir: string,
  work: string
): Promise<Target> {
  const dataDir = join(work, 'sqlite-data');
  const storageRoot = join(work, 'sqlite-media');
  await loadTransformOutput({
    transformDir: outDir,
    target: 'node-sqlite',
    dataDir,
    storageRoot,
  });
  const sqlite = new Database(join(dataDir, 'v2.sqlite'));
  sqlite.pragma('foreign_keys = ON');
  return nodeTarget(
    drizzleSqlite(sqlite),
    storageRoot,
    async (statement) =>
      sqlite.prepare(statement).all() as Array<Record<string, unknown>>,
    async () => {
      sqlite.close();
    }
  );
}

export async function postgresTarget(
  outDir: string,
  work: string
): Promise<Target> {
  const storageRoot = join(work, 'postgres-media');
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  let ready!: (url: string) => void;
  const url = new Promise<string>((resolve) => (ready = resolve));
  // The database lives until close() lets the helper drop it.
  const database = withIsolatedRailsDatabase(
    process.env.RAILS_MIGRATION_TEST_DATABASE_URL!,
    async (dbUrl) => {
      ready(dbUrl);
      await held;
    }
  );
  const dbUrl = await Promise.race([url, database.then(() => url)]);
  let sql: ReturnType<typeof createPostgresClient> | undefined;
  const close = async () => {
    try {
      await sql?.end();
    } finally {
      release();
      await database;
    }
  };
  // afterAll has no target to close when setup throws: clean up here.
  try {
    sql = createPostgresClient(dbUrl, {
      max: 2,
      onnotice: () => undefined,
    });
    await migrate(drizzlePostgres(sql), {
      migrationsFolder: fileURLToPath(
        new URL('../../src/db/migrations/postgres', import.meta.url)
      ),
    });
    await loadTransformOutput({
      transformDir: outDir,
      target: 'postgres',
      storageRoot,
      env: { DATABASE_URL: dbUrl, DATABASE_SSL: 'disable' },
    });
    const client = sql;
    return await nodeTarget(
      drizzlePostgres(client),
      storageRoot,
      async (statement) => [...(await client.unsafe(statement))],
      close
    );
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}

export async function d1Target(outDir: string, work: string): Promise<Target> {
  const sqlOut = join(work, 'd1-sql');
  await loadTransformOutput({ transformDir: outDir, target: 'd1', sqlOut });
  const worker = startWorkerRuntime(
    await bundleWorkerModule("export { default } from './src/worker.js';"),
    { ENVIRONMENT: 'test', AUTH_SERVER_SECRET: makeDerivedKey() }
  );
  try {
    const db = await worker.getD1Database('DB');
    await applyD1Migrations(db);
    const readJson = async (name: string) =>
      JSON.parse(await readFile(join(sqlOut, name), 'utf8'));
    for (const name of (await readJson('d1-import.json')).files as string[]) {
      const statements = (await readFile(join(sqlOut, name), 'utf8'))
        .split(';\n')
        .map((statement) => statement.trim())
        .filter(Boolean);
      await db.batch(statements.map((statement) => db.prepare(statement)));
    }
    const bucket = await worker.getR2Bucket('MEDIA');
    const { objects } = await readJson('r2-upload-manifest.json');
    for (const object of objects as Array<{ key: string }>)
      await bucket.put(
        object.key,
        await readFile(join(outDir, 'v2-media', object.key))
      );
    return {
      request: async (path, init) =>
        (await worker.dispatchFetch(
          ORIGIN + path,
          init as never
        )) as unknown as Response,
      query: async (statement) =>
        (await db.prepare(statement).all<Record<string, unknown>>()).results,
      close: () => worker.dispose(),
    };
  } catch (error) {
    await worker.dispose().catch(() => undefined);
    throw error;
  }
}
