import { defineConfig } from 'drizzle-kit';
import * as fs from 'node:fs';
import * as dotenv from 'dotenv';

// Load `.env` by reading and parsing it directly, mirroring
// `loadEnvironmentFile` in src/shared/config/index.ts, instead of
// `dotenv.config()`: config() merges DOTENV_*/DOTENV_CONFIG_* shell
// variables into its options, so DOTENV_PATH could redirect this load to
// another file and DOTENV_OVERRIDE could replace a shell DATABASE_URL.
// Here the path is fixed, shell values win, DOTENV_* keys from the file
// never reach process.env, and a missing file is skipped.
function loadEnvFile(filePath: string): void {
  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as { code?: unknown })?.code === 'ENOENT') return;
    throw error;
  }
  const parsed = dotenv.parse(content);
  for (const [key, value] of Object.entries(parsed)) {
    if (key.startsWith('DOTENV_')) continue;
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadEnvFile('.env');

// Determine database type from URL
const databaseUrl = process.env.DATABASE_URL || './data.db';
const isPostgres =
  databaseUrl.startsWith('postgresql://') ||
  databaseUrl.startsWith('postgres://');

export default defineConfig({
  dialect: isPostgres ? 'postgresql' : 'sqlite',
  schema: './src/db/schema/*.ts',
  // Keep dialect-specific migration histories separate. SQLite/D1 is the
  // existing baseline; PostgreSQL migrations live under their own folder so
  // Drizzle can never overwrite or execute SQLite SQL for PostgreSQL.
  out: isPostgres ? './src/db/migrations/postgres' : './src/db/migrations',
  dbCredentials: isPostgres
    ? {
        url: databaseUrl,
      }
    : {
        url: databaseUrl,
      },
  verbose: true,
  strict: true,
});
