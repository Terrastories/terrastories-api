/**
 * CLI-level tests for the offline load runner (#144).
 *
 * These spawn the real CLI (`tsx scripts/perf/load.ts`) and assert EXIT STATUS
 * and emitted output — never timing. They lock down the two senior-review
 * blockers:
 *   1. an unsupported `--profile` must exit non-zero and never emit a report
 *      labelled with a profile that did not actually run;
 *   2. an invalid numeric option (`NaN`, 0, negative) must exit non-zero with a
 *      clear message BEFORE any fixture is built — never a false pass.
 * A valid minimal run must still exit 0 and produce a node-sqlite report.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseArgs } from '../../../scripts/perf/load.js';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const tsxBin = resolve(repoRoot, 'node_modules/.bin/tsx');
const cli = resolve(repoRoot, 'scripts/perf/load.ts');

function runCli(args: readonly string[], env: NodeJS.ProcessEnv = process.env) {
  return spawnSync(tsxBin, [cli, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
    env,
  });
}

describe('perf load CLI', () => {
  it('rejects an unsupported --profile with a non-zero exit and no report', () => {
    const result = runCli(['--profile', 'node-postgresql', '--enforce']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/unsupported --profile "node-postgresql"/);
    // No mislabeled report on stdout.
    expect(result.stdout.trim()).toBe('');
  });

  it('rejects --backend postgres without QA_POSTGRES_URL instead of falling back to SQLite', () => {
    const result = runCli(['--backend', 'postgres', '--iterations', '1'], {
      ...process.env,
      QA_POSTGRES_URL: '',
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/requires QA_POSTGRES_URL/);
    expect(result.stdout.trim()).toBe('');
  });

  it('rejects a --profile that does not match --backend', () => {
    const result = runCli([
      '--backend',
      'postgres',
      '--profile',
      'node-sqlite',
    ]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/unsupported --profile "node-sqlite"/);
    expect(result.stdout.trim()).toBe('');
  });

  it('rejects --concurrency nope (NaN) before building the fixture', () => {
    const result = runCli(['--concurrency', 'nope', '--enforce']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/invalid --concurrency/);
    expect(result.stdout.trim()).toBe('');
  });

  it('rejects --iterations 0', () => {
    const result = runCli(['--iterations', '0']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/invalid --iterations/);
    expect(result.stdout.trim()).toBe('');
  });

  it('rejects --iterations -1', () => {
    const result = runCli(['--iterations', '-1']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/invalid --iterations/);
    expect(result.stdout.trim()).toBe('');
  });

  it('rejects --concurrency 0', () => {
    const result = runCli(['--concurrency', '0']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/invalid --concurrency/);
    expect(result.stdout.trim()).toBe('');
  });

  it('runs a valid minimal load, exits 0, and binds the report to node-sqlite', () => {
    const result = runCli([
      '--profile',
      'node-sqlite',
      '--iterations',
      '3',
      '--concurrency',
      '2',
      '--warmup',
      '0',
    ]);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as {
      profile: string;
      transport: string;
      iterations: number;
      concurrency: number;
      scenarios: Array<{ count: number; duration: unknown }>;
    };
    expect(report.profile).toBe('node-sqlite');
    expect(report.transport).toBe('in-process');
    expect(report.iterations).toBe(3);
    expect(report.concurrency).toBe(2);
    expect(report.scenarios.length).toBeGreaterThan(0);
    for (const scenario of report.scenarios) {
      expect(scenario.count).toBe(3);
      expect(scenario.duration).not.toBeNull();
    }
  });

  // Finding 3: the whole malformed/unknown-argument class must fail CLOSED —
  // non-zero exit, a clear message, and NOTHING on stdout.
  const malformed: Array<{ args: string[]; message: RegExp }> = [
    { args: ['--enforce=bogus'], message: /invalid --enforce value "bogus"/ },
    {
      args: ['--profile=node-postgresql'],
      message: /unsupported --profile "node-postgresql"/,
    },
    { args: ['--profile'], message: /missing value for --profile/ },
    { args: ['--iterations'], message: /missing value for --iterations/ },
    { args: ['--unknown'], message: /unknown argument "--unknown"/ },
    { args: ['--enfore'], message: /unknown argument "--enfore"/ },
    { args: ['--warmup', ''], message: /empty value for --warmup/ },
    { args: ['--iterations', ''], message: /empty value for --iterations/ },
    { args: ['--concurrency', 'nope'], message: /invalid --concurrency/ },
    { args: ['--iterations', '0'], message: /invalid --iterations/ },
    { args: ['--iterations', '-1'], message: /invalid --iterations/ },
    { args: ['--concurrency', '0'], message: /invalid --concurrency/ },
    {
      args: ['--pg-database-name'],
      message: /missing value for --pg-database-name/,
    },
    {
      args: ['--pg-database-name', ''],
      message: /empty value for --pg-database-name/,
    },
    {
      args: ['--backend', 'postgres', '--pg-database-name', 'not_a_perf_name'],
      message: /invalid PostgreSQL database name/,
    },
    {
      args: ['--pg-database-name', 'perf_load_x'],
      message: /--pg-database-name requires --backend postgres/,
    },
  ];

  for (const { args, message } of malformed) {
    it(`fails closed on ${JSON.stringify(args)}`, () => {
      const result = runCli(args);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(message);
      expect(result.stdout.trim()).toBe('');
    });
  }

  it('honors --enforce=true as an explicit boolean (not silently ignored)', () => {
    // A run with an explicit =true must be recognized (no parse error) and
    // must actually enforce: it emits a report and, on a threshold breach,
    // exits non-zero. The key regression is that =true is NOT silently dropped.
    const result = runCli([
      '--enforce=true',
      '--iterations',
      '2',
      '--concurrency',
      '2',
      '--warmup',
      '0',
    ]);
    expect(result.stderr).not.toMatch(/invalid --enforce|unknown argument/);
    const report = JSON.parse(result.stdout) as { profile: string };
    expect(report.profile).toBe('node-sqlite');
  });

  it('honors --profile=node-sqlite and --iterations=2 =value forms', () => {
    const result = runCli([
      '--profile=node-sqlite',
      '--iterations=2',
      '--concurrency=2',
      '--warmup=0',
    ]);
    expect(result.status).toBe(0);
    const report = JSON.parse(result.stdout) as { iterations: number };
    expect(report.iterations).toBe(2);
  });
});

describe('parseArgs', () => {
  it('parses --flag=value and --flag value forms', () => {
    expect(parseArgs(['--profile=node-sqlite', '--iterations=2'])).toEqual({
      profile: 'node-sqlite',
      iterations: 2,
    });
    expect(
      parseArgs(['--profile', 'node-sqlite', '--iterations', '2'])
    ).toEqual({ profile: 'node-sqlite', iterations: 2 });
  });

  it('parses --backend and rejects an unknown backend', () => {
    expect(parseArgs(['--backend', 'postgres'])).toEqual({
      backend: 'postgres',
    });
    expect(parseArgs(['--backend=sqlite'])).toEqual({ backend: 'sqlite' });
    expect(() => parseArgs(['--backend', 'mysql'])).toThrow(
      /invalid --backend "mysql"/
    );
  });

  it('parses --pg-database-name in both forms', () => {
    expect(parseArgs(['--pg-database-name', 'perf_load_ci'])).toEqual({
      databaseName: 'perf_load_ci',
    });
    expect(parseArgs(['--pg-database-name=perf_load_ci'])).toEqual({
      databaseName: 'perf_load_ci',
    });
  });

  it('trims --pg-database-name like the PERF_PG_DATABASE_NAME value', () => {
    expect(parseArgs(['--pg-database-name', '  perf_load_ci  '])).toEqual({
      databaseName: 'perf_load_ci',
    });
    expect(parseArgs(['--pg-database-name=\tperf_load_ci\n'])).toEqual({
      databaseName: 'perf_load_ci',
    });
  });

  it('recognizes --enforce, --enforce=true, and --enforce=false', () => {
    expect(parseArgs(['--enforce']).enforce).toBe(true);
    expect(parseArgs(['--enforce=true']).enforce).toBe(true);
    expect(parseArgs(['--enforce=false']).enforce).toBe(false);
  });

  it('throws on --enforce=bogus', () => {
    expect(() => parseArgs(['--enforce=bogus'])).toThrow(
      /invalid --enforce value "bogus"/
    );
  });

  it('throws on unknown flags and trailing value flags', () => {
    expect(() => parseArgs(['--unknown'])).toThrow(/unknown argument/);
    expect(() => parseArgs(['--enfore'])).toThrow(/unknown argument/);
    expect(() => parseArgs(['--profile'])).toThrow(
      /missing value for --profile/
    );
    expect(() => parseArgs(['--iterations'])).toThrow(
      /missing value for --iterations/
    );
  });

  it('throws on blank/whitespace-only values before numeric coercion', () => {
    expect(() => parseArgs(['--warmup', ''])).toThrow(
      /empty value for --warmup/
    );
    expect(() => parseArgs(['--iterations', '   '])).toThrow(
      /empty value for --iterations/
    );
    // Trimming a value never turns whitespace into a usable database name.
    expect(() => parseArgs(['--pg-database-name', '   '])).toThrow(
      /empty value for --pg-database-name/
    );
  });
});
