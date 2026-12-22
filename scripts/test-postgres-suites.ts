/**
 * CI gate for the PostgreSQL half of the dual-backend Vitest suites
 * (`npm run test:postgres:suites`). Those suites skip without
 * QA_POSTGRES_URL, and the general test jobs do not set it, so this runs every
 * one of them against PostgreSQL and fails if anything was skipped.
 *
 * Suites are discovered, not listed: a test file under SEARCH_DIRS that reads
 * the PostgreSQL target is picked up, unless another step of the CI job
 * already names it.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolvePostgresQaTarget } from './qa/qa-database.js';

const SCRIPT = 'test:postgres:suites';
const CI_JOB = 'database-postgres';
const SEARCH_DIRS = [
  'tests/hono',
  'tests/repositories',
  'tests/services',
  'tests/db',
];
const GATE = /QA_POSTGRES_URL|resolvePostgresQaTarget/;

interface Report {
  testResults: {
    name: string;
    status: string;
    assertionResults: { fullName: string; status: string }[];
  }[];
}

function fail(message: string): never {
  console.error(`${SCRIPT}: ${message}`);
  process.exit(1);
}

/** Test files that other npm scripts of the CI job run by name. */
function coveredElsewhere(): Set<string> {
  const workflow = readFileSync('.github/workflows/ci.yml', 'utf8');
  const job = workflow
    .split(/^ {2}(?=[\w-]+:$)/m)
    .find((block) => block.startsWith(`${CI_JOB}:`));
  if (!job) fail(`ci.yml has no "${CI_JOB}" job`);
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8')) as {
    scripts: Record<string, string>;
  };
  return new Set(
    [...job.matchAll(/npm run ([\w:-]+)/g)]
      .map((match) => match[1]!)
      .filter((name) => name !== SCRIPT)
      .flatMap((name) => scripts[name]?.match(/tests\/\S+\.test\.ts/g) ?? [])
  );
}

function discover(): string[] {
  const covered = coveredElsewhere();
  return SEARCH_DIRS.flatMap((dir) =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.(test|spec)\.[jt]s$/.test(file))
      .map((file) => path.posix.join(dir, file.split(path.sep).join('/')))
  )
    .filter((file) => !covered.has(file))
    .filter((file) => GATE.test(readFileSync(file, 'utf8')))
    .sort();
}

const target = resolvePostgresQaTarget(
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);
if (target.status !== 'ready') fail(target.reason);

const files = discover();
if (files.length === 0) fail('no PostgreSQL-gated test files found');
console.log(`${SCRIPT}: ${files.length} files\n${files.join('\n')}`);

const reportPath = path.join(
  mkdtempSync(path.join(tmpdir(), 'postgres-suites-')),
  'report.json'
);
const run = spawnSync(
  process.execPath,
  [
    'node_modules/vitest/vitest.mjs',
    'run',
    ...files,
    '--maxWorkers=1',
    '--no-file-parallelism',
    // Each suite migrates a fresh schema; slow disks exceed the default.
    '--hookTimeout=300000',
    '--reporter=default',
    '--reporter=json',
    `--outputFile.json=${reportPath}`,
  ],
  { stdio: 'inherit' }
);

const report = JSON.parse(readFileSync(reportPath, 'utf8')) as Report;
const problems: string[] = [];
for (const file of files) {
  const result = report.testResults.find((entry) =>
    entry.name.split(path.sep).join('/').endsWith(`/${file}`)
  );
  if (!result || result.assertionResults.length === 0) {
    problems.push(`did not run: ${file}`);
    continue;
  }
  if (result.status !== 'passed') problems.push(`failed: ${file}`);
  for (const test of result.assertionResults)
    if (test.status !== 'passed')
      problems.push(`${test.status}: ${file} > ${test.fullName}`);
}
if (problems.length > 0) fail(`\n${problems.join('\n')}`);
if (run.status !== 0) fail(`vitest exited with ${run.status}`);
