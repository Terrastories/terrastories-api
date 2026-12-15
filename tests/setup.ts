import { beforeAll, afterAll, beforeEach, expect } from 'vitest';
import * as fs from 'node:fs';
import * as dotenv from 'dotenv';
import { testDb } from './helpers/database.js';

// Load test environment variables by reading and parsing `.env.test`
// directly, mirroring `loadEnvironmentFile` in
// src/shared/config/index.ts, instead of `dotenv.config({ path })`:
// config() merges DOTENV_*/DOTENV_CONFIG_* shell variables into its
// options, so a shell DOTENV_OVERRIDE could replace values (and a
// DOTENV_PATH could fight the pinned path). Here the path is fixed,
// shell values win, DOTENV_* keys from the file never reach
// process.env, and a missing file is skipped.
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

loadEnvFile('.env.test');

// Global test setup
beforeAll(async () => {
  console.log('🚀 Initializing test environment...');

  // Ensure test environment
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = 'sqlite::memory:';
  process.env.LOG_LEVEL = 'warn';

  // Initialize global test database
  await testDb.setup();
  console.log('✅ Test environment initialized');
}, 30000);

// Global test cleanup
afterAll(async () => {
  console.log('🧹 Cleaning up test environment...');
  await testDb.teardown();
  console.log('✅ Test environment cleaned up');
}, 30000);

// Reset database state between tests for isolation.
// Comparison tests own their lifecycle and seed once per file so cross-request
// state (sessions, created records) can be asserted across related tests.
beforeEach(async () => {
  const testPath = expect.getState().testPath || '';
  if (testPath.includes('/tests/comparison/')) {
    return;
  }

  // For unit tests, don't auto-seed to avoid conflicts
  await testDb.clearData();
}, 10000);
