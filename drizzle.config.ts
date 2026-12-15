import { defineConfig } from 'drizzle-kit';
import * as fs from 'node:fs';
import * as dotenv from 'dotenv';
import { loadEnvFile } from './src/shared/config/env-file.js';

// Load `.env` by reading and parsing the fixed path directly (see
// `loadEnvFile` in src/shared/config/env-file.ts) instead of
// `dotenv.config()`: a bare config() takes its path from shell
// DOTENV_PATH and its override behaviour from shell DOTENV_OVERRIDE.
loadEnvFile('.env', fs.readFileSync, dotenv.parse, process.env);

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
