import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

// Pins the #149 S18 full-disk gate together: the docker-build job must run
// the script without failure masking, the script must fail closed on every
// unexpected outcome, and the documented disk-full semantics must not drift
// away from what the gate proves.

const projectRoot = process.cwd();
const read = (relative: string) =>
  fs.readFileSync(path.join(projectRoot, relative), 'utf-8');

function jobText(workflow: string, jobKey: string, nextJobKey: string) {
  const start = workflow.indexOf(`  ${jobKey}:`);
  const end = workflow.indexOf(`  ${nextJobKey}:`, start);
  expect(start, `workflow must define job ${jobKey}`).toBeGreaterThanOrEqual(0);
  expect(end, `workflow must define job ${nextJobKey}`).toBeGreaterThan(start);
  return workflow.slice(start, end);
}

describe('full-disk gate (#149 S18)', () => {
  const workflow = read('.github/workflows/docker-ci.yml');
  const buildJob = jobText(workflow, 'docker-build', 'docker-compose-test');
  const scriptPath = 'scripts/ci/full-disk-check.sh';
  const script = read(scriptPath);

  it('runs the gate from the docker-build production job without masking', () => {
    expect(buildJob).toContain(
      'IMAGE="terrastories-api:${{ matrix.target }}-test" ' +
        'bash scripts/ci/full-disk-check.sh'
    );
    // No failure masking anywhere in the gate job, cleanup included.
    expect(buildJob).not.toContain('|| true');
    expect(buildJob).not.toContain('continue-on-error');
    // The job's cleanup knows the gate's container name.
    expect(buildJob).toContain('terrastories-full-disk');
  });

  it('fails closed in the script: status, row, bytes, reads and recovery', () => {
    expect(
      fs.statSync(path.join(projectRoot, scriptPath)).mode & 0o111
    ).not.toBe(0);
    expect(script.startsWith('#!/usr/bin/env bash')).toBe(true);
    expect(script).toContain('set -euo pipefail');
    expect(script).not.toContain('|| true');
    expect(script).not.toContain('--fail');

    // A bounded tmpfs media root is what makes the disk genuinely full.
    expect(script).toContain(
      '--tmpfs "${MEDIA_ROOT}:rw,size=${TMPFS_SIZE},mode=1777"'
    );
    expect(script).toContain('KiB free after filling');

    // The upload must be a 5xx (500 today, 507 accepted), never a 4xx or 2xx.
    expect(script).toContain('expected 500 or 507');
    expect(script).toContain('left a File row');
    expect(script).toContain('left partial bytes');
    expect(script).toContain('is not a plain error response');

    // Reads during the full disk: liveness, documented readiness, media.
    expect(script).toContain('GET /health');
    expect(script).toContain('expected the documented 503');
    expect(script).toContain('GET of existing media');
    expect(script).toContain('returned different bytes');

    // Recovery is asserted, not assumed.
    expect(script).toContain('did not recover to 200');
    expect(script).toContain('retried upload after freeing space');
  });

  it('refuses to run without an image before touching Docker', () => {
    const result = spawnSync('bash', [path.join(projectRoot, scriptPath)], {
      encoding: 'utf-8',
      env: { ...process.env, IMAGE: '' },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('IMAGE must name a built image');
  });

  it('documents the gate and its disk-full semantics', () => {
    const docs = read('docs/OPERATIONS-GOVERNANCE.md');
    expect(docs).toContain('scripts/ci/full-disk-check.sh');
    expect(docs).toContain('Media disk full (`ENOSPC`)');
    expect(docs).toContain('tests/docker/full-disk-check.test.ts');
  });
});
