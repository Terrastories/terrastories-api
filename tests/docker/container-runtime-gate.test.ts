import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

// Pins the #142 S11 container gate together: the workflow must run the
// script in both modes, the script must fail closed on readiness, stop
// exit code and offline start, and the Compose limits the gate relies on
// (stop_grace_period past the 10s drain deadline) plus the documented
// per-profile limits must not drift apart.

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

describe('container runtime gate (#142 S11)', () => {
  const workflow = read('.github/workflows/docker-ci.yml');
  const buildJob = jobText(workflow, 'docker-build', 'docker-compose-test');
  const scriptPath = 'scripts/ci/container-runtime-gate.sh';
  const script = read(scriptPath);

  it('runs the gate script for production and field-kit modes', () => {
    expect(buildJob).toContain(
      'MODE=production IMAGE="terrastories-api:${{ matrix.target }}-test" ' +
        'bash scripts/ci/container-runtime-gate.sh'
    );
    expect(buildJob).toContain(
      'MODE=field-kit IMAGE="terrastories-api:${{ matrix.target }}-test" ' +
        'bash scripts/ci/container-runtime-gate.sh'
    );
    // The previous unchecked inline stop must not come back.
    expect(buildJob).not.toContain('docker stop test-container');
    // No failure masking anywhere in the gate job, cleanup included.
    expect(buildJob).not.toContain('|| true');
    expect(buildJob).not.toContain('continue-on-error');
  });

  it('fails closed in the script: readiness, stop exit code, offline start', () => {
    expect(
      fs.statSync(path.join(projectRoot, scriptPath)).mode & 0o111
    ).not.toBe(0);
    expect(script).not.toContain('|| true');

    // /ready must answer 200; the wait loop retires into an explicit fail.
    expect(script).toContain('GET /ready did not answer 200');
    expect(script).toContain("ready.status !== 'ready'");

    // docker stop is bounded, and both its exit status and the
    // container's own exit code (0 = drained, 137 = SIGKILL) are checked.
    expect(script).toMatch(
      /STOP_TIMEOUT_SECONDS="\$\{STOP_TIMEOUT_SECONDS:-20\}"/
    );
    expect(script).toContain('docker stop --time "$STOP_TIMEOUT_SECONDS"');
    expect(script).toContain('{{.State.ExitCode}}');
    expect(script).toContain('after docker stop, expected 0');
    expect(script).toContain('shutdown: database closed');

    // The drain proof holds a real request in flight across the stop.
    expect(script).toContain('POST /v2/auth/prelogin');
    expect(script).toContain('Connection: close');
    expect(script).toContain('in-flight request did not complete');

    // Offline field-kit start: no network, asserted, probed via exec.
    expect(script).toContain('--network none');
    expect(script).toContain('{{.HostConfig.NetworkMode}}');
    expect(script).toContain('offline field-kit container did not answer');
  });

  it('rejects a bad mode or missing image before touching Docker', () => {
    const scriptFile = path.join(projectRoot, scriptPath);
    const badMode = spawnSync('bash', [scriptFile], {
      encoding: 'utf-8',
      env: { ...process.env, MODE: 'bogus', IMAGE: 'example:test' },
    });
    expect(badMode.status).toBe(1);
    expect(badMode.stderr).toContain(
      "MODE must be 'production' or 'field-kit'"
    );

    const noImage = spawnSync('bash', [scriptFile], {
      encoding: 'utf-8',
      env: { ...process.env, MODE: 'production', IMAGE: '' },
    });
    expect(noImage.status).toBe(1);
    expect(noImage.stderr).toContain('IMAGE must name a built image');
  });

  it('keeps Compose stop grace past the drain deadline and docs in sync', () => {
    const prodCompose = read('docker-compose.prod.yml');
    const fieldKitCompose = read('docker-compose.field-kit.yml');
    for (const compose of [prodCompose, fieldKitCompose]) {
      expect(compose).toContain('stop_grace_period: 20s');
    }
    expect(prodCompose).toContain("cpus: '1.0'");
    expect(prodCompose).toContain('memory: 512M');
    expect(fieldKitCompose).toContain("cpus: '0.5'");
    expect(fieldKitCompose).toContain('memory: 256M');

    const docs = read('docs/OPERATIONS-GOVERNANCE.md');
    expect(docs).toContain('512M / 256M');
    expect(docs).toContain('256M / 128M');
    expect(docs).toContain('stop_grace_period: 20s');
    expect(docs).toContain('--network none');
    expect(docs).toContain('scripts/ci/container-runtime-gate.sh');
    expect(docs).toContain('10 s by default');
  });
});
