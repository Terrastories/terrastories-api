/**
 * The interview-place matrix (#494) on PostgreSQL: the same cases as
 * tests/hono/interview-place.test.ts, whose database factory selects
 * PostgreSQL while the persona gate is active (`QA_PERSONAS_POSTGRES=1`, set
 * by `npm run qa:personas:postgres`).
 *
 * Gated like the other persona wrappers: it resets the shared test database,
 * so it runs only under the gate against a ready target, and skips with a
 * reason everywhere else (including the plain test suite).
 */
import { describe, it } from 'vitest';
import { decidePostgresPersonaQa } from '../../../scripts/qa/qa-database.js';

// Module scope: resolve before any hook could rewrite the environment, so the
// wrapper always reports what the operator actually configured.
const decision = decidePostgresPersonaQa(
  process.env.QA_PERSONAS_POSTGRES,
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);

if (decision.run) {
  // Imported only inside the gate so the matrix registers once, against
  // PostgreSQL; outside it the SQLite run owns the file.
  await import('../../hono/interview-place.test.js');
} else {
  describe(`Interview place (PostgreSQL) — skipped: ${decision.reason}`, () => {
    it.skip('runs under npm run qa:personas:postgres against a ready target', () => {});
  });
}
