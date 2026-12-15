import { beforeAll, afterAll, beforeEach, expect } from 'vitest';
import * as fs from 'node:fs';
import * as dotenv from 'dotenv';
import { loadEnvFile } from '../src/shared/config/env-file.js';
import { testDb } from './helpers/database.js';

// Load `.env.test` by reading and parsing the fixed path directly (see
// `loadEnvFile` in src/shared/config/env-file.ts) instead of
// `dotenv.config({ path })`: in the installed dotenv 18.0.10 an explicit
// `path` already wins over shell DOTENV_PATH, but config() still merges
// shell DOTENV_OVERRIDE/DOTENV_CONFIG_OVERRIDE into its options, so a
// shell override could replace explicit values.
loadEnvFile('.env.test', fs.readFileSync, dotenv.parse, process.env);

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
