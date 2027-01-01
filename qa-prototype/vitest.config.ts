import { defineConfig } from 'vitest/config';

// The QA prototype has its own run, `npm run test:prototype`. Nothing here is
// part of the normal CI test run: the page test needs Chrome and a server.
export default defineConfig({
  test: {
    environment: 'node',
    globals: true,
    include: ['qa-prototype/test/**/*.test.ts'],
    fileParallelism: false,
    maxWorkers: 1,
    testTimeout: 180_000,
    hookTimeout: 180_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: 'sqlite::memory:',
      LOG_LEVEL: 'warn',
    },
    // The synthetic API logs each request on the console: only a failed one shows.
    onConsoleLog(log) {
      return (
        !/"msg":"http\.request"/.test(log) || /"status":[45]\d\d/.test(log)
      );
    },
  },
});
