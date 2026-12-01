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

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../..');
const tsxBin = resolve(repoRoot, 'node_modules/.bin/tsx');
const cli = resolve(repoRoot, 'scripts/perf/load.ts');

function runCli(args: readonly string[]) {
  return spawnSync(tsxBin, [cli, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 120_000,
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
});
