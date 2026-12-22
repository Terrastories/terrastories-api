/**
 * The PostgreSQL load smoke skips without a PostgreSQL server, so it only
 * proves anything in a CI job that both runs it and provides one. It was once
 * skipped in every CI job because none set QA_POSTGRES_URL, which is why the
 * job that must run it also sets QA_REQUIRE_POSTGRES=true (a missing server
 * then fails the suite instead of skipping it; see
 * `resolvePerfPostgresSuiteGate`). This file pins that wiring into the
 * PostgreSQL database gate. It reads the workflow; the prerequisite policy
 * itself is unit-tested in `load-postgres.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const suite = 'tests/scripts/perf/load-postgres.test.ts';

/** Text of one top-level job (`  <key>:`) of a workflow, up to the next job. */
function workflowJob(workflow: string, jobKey: string): string {
  const marker = `\n  ${jobKey}:\n`;
  const start = workflow.indexOf(marker);
  if (start === -1) return '';
  const rest = workflow.slice(start + marker.length);
  const nextJob = rest.search(/\n  [A-Za-z0-9_-]+:\n/);
  return nextJob === -1 ? rest : rest.slice(0, nextJob);
}

/**
 * `key: value` pairs directly under the `key:` block that is indented
 * `indent` spaces (the workflow files use single-line values only).
 */
function nestedMapping(
  text: string,
  key: string,
  indent: number
): Record<string, string> {
  const pad = ' '.repeat(indent);
  const lines = text.split('\n');
  const start = lines.indexOf(`${pad}${key}:`);
  const pairs: Record<string, string> = {};
  if (start === -1) return pairs;
  const entry = new RegExp(`^${pad}  ([A-Za-z_][A-Za-z0-9_]*): (.*)$`);
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && !line.startsWith(`${pad}  `)) break;
    const match = entry.exec(line);
    if (match) pairs[match[1]!] = match[2]!;
  }
  return pairs;
}

describe('PostgreSQL perf load CI gate', () => {
  const ci = readFileSync(
    resolve(repoRoot, '.github/workflows/ci.yml'),
    'utf8'
  );
  const job = workflowJob(ci, 'database-postgres');
  // One entry per step; the first is everything before the steps (service,
  // job environment). Only a step starts with exactly six spaces and a dash.
  const steps = job.split(/\n(?=      - )/);
  const gateAt = steps.findIndex((step) => step.includes(suite));
  const gate = steps[gateAt] ?? '';
  const gateEnv = nestedMapping(gate, 'env', 8);

  it("runs the suite against the job's PostgreSQL service", () => {
    expect(/^ {8}run: (.*)$/m.exec(gate)?.[1]).toContain(
      `npx vitest run ${suite}`
    );
    // The Vitest environment pins DATABASE_URL to in-memory SQLite for every
    // worker, so the target travels through QA_POSTGRES_URL: the same server
    // and database the migration gate's DATABASE_URL names (the job's own
    // service, published on localhost).
    const jobEnv = nestedMapping(job, 'env', 4);
    expect(jobEnv.DATABASE_URL).toMatch(
      /^postgresql:\/\/.*@localhost:5432\/\w+$/
    );
    expect(gateEnv.QA_POSTGRES_URL).toBe(jobEnv.DATABASE_URL);
  });

  it('requires the server and runs after the migration gate', () => {
    // Without a server the PostgreSQL suites would skip; the require flag
    // turns that into a failure, so the step can never pass on skips alone.
    expect(gateEnv.QA_REQUIRE_POSTGRES).toBe("'true'");
    const migrationGate = steps.findIndex((step) =>
      step.includes('run: npm run test:db:postgres')
    );
    expect(migrationGate).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(migrationGate);
    for (const text of [steps[0] ?? '', gate])
      expect(text).not.toContain('continue-on-error');
  });
});
