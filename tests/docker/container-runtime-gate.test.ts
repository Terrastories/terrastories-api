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

// The block of one Compose service: from its two-space `name:` key until
// the next service key at the same indent (commented-out services do not
// terminate the block), so limits are pinned to the `api` service itself
// rather than merely appearing somewhere in the file.
function serviceBlock(compose: string, serviceName: string) {
  const marker = `\n  ${serviceName}:\n`;
  const start = compose.indexOf(marker);
  expect(
    start,
    `compose must define service ${serviceName}`
  ).toBeGreaterThanOrEqual(0);
  const rest = compose.slice(start + marker.length);
  const next = rest.search(/\n  [A-Za-z0-9_-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next);
}

function sectionBetween(text: string, startMarker: string, endMarker: string) {
  const start = text.indexOf(startMarker);
  expect(start, `script must contain ${startMarker}`).toBeGreaterThanOrEqual(0);
  const end = text.indexOf(endMarker, start + startMarker.length);
  expect(
    end,
    `script must contain ${endMarker} after ${startMarker}`
  ).toBeGreaterThan(start);
  return text.slice(start, end);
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

    // curl's fail-on-error flag alone accepts any status below 400 (for
    // example 201), so the script must capture the HTTP status and require
    // exactly 200 for /ready, /health and /v2/bootstrap; no fail-on-error
    // curl may remain anywhere in the script.
    expect(script).not.toContain('--fail');
    expect(script).toContain("--write-out '%{http_code}'");
    expect(script).toContain('answered HTTP ${code}, expected 200');
    expect(script).toContain('fetch_exact_200 "/ready"');
    expect(script).toContain('fetch_exact_200 "/health"');
    expect(script).toContain('fetch_exact_200 "/v2/bootstrap"');
    expect(script).toContain('[ "$ready_code" = "200" ]');

    // Loopback fetches are deadline-bounded so a stalled response cannot
    // outlast the retry window, and the shutdown probe counts only an
    // explicit ECONNREFUSED (probe exit 2), never any other failure.
    expect(script.match(/AbortSignal\.timeout\(5_000\)/g)).toHaveLength(5);
    expect(script).toContain('ECONNREFUSED');
    expect(script).toContain('process.exit(refused ? 2 : 1)');
    expect(script).toContain('[ "$probe_status" -eq 2 ]');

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
    // The held body is released only after shutdown has begun (loopback
    // probe refused twice), never on a fixed timer that could false-pass
    // on a slow runner before SIGTERM lands.
    expect(script).not.toContain('HOLDER_HOLD_MS');
    expect(script).toContain('shutdown_begun=true');
    expect(script).toContain('probe_failures');
    expect(script).toContain('touch "$WORK_DIR/release-holder"');
    expect(script).toContain('existsSync(releaseFile)');
    const stopStart = script.indexOf('STOP_PID=$!');
    const releaseAt = script.indexOf('touch "$WORK_DIR/release-holder"');
    expect(stopStart).toBeGreaterThanOrEqual(0);
    expect(releaseAt).toBeGreaterThan(stopStart);

    // Cleanup must not abort early when the holder has already exited:
    // errexit is disabled before the kill so container/temp removal runs.
    const cleanupBlock = sectionBetween(
      script,
      'cleanup() {',
      'trap cleanup EXIT'
    );
    const errexitOff = cleanupBlock.indexOf('set +e');
    const killAt = cleanupBlock.indexOf('kill "$HOLDER_PID"');
    expect(errexitOff).toBeGreaterThanOrEqual(0);
    expect(killAt).toBeGreaterThan(errexitOff);

    // Each mode runs under its Compose api limits, not unlimited.
    const productionSection = sectionBetween(
      script,
      'if [ "$MODE" = "production" ]; then\n  docker run',
      '# MODE=field-kit:'
    );
    expect(productionSection).toContain('--cpus=1.0');
    expect(productionSection).toContain('--memory=512m');
    const fieldKitSection = script.slice(script.indexOf('# MODE=field-kit:'));
    expect(fieldKitSection).toContain('--cpus=0.5');
    expect(fieldKitSection).toContain('--memory=256m');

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
    // Limits are asserted inside the api service block of each file, so a
    // sidecar carrying the same value cannot satisfy the check.
    const prodApi = serviceBlock(read('docker-compose.prod.yml'), 'api');
    const fieldKitApi = serviceBlock(
      read('docker-compose.field-kit.yml'),
      'api'
    );
    for (const api of [prodApi, fieldKitApi]) {
      expect(api).toContain('stop_grace_period: 20s');
    }
    expect(prodApi).toContain("cpus: '1.0'");
    expect(prodApi).toContain('memory: 512M');
    expect(fieldKitApi).toContain("cpus: '0.5'");
    expect(fieldKitApi).toContain('memory: 256M');

    const docs = read('docs/OPERATIONS-GOVERNANCE.md');
    expect(docs).toContain('512M / 256M');
    expect(docs).toContain('256M / 128M');
    expect(docs).toContain('stop_grace_period: 20s');
    expect(docs).toContain('--network none');
    expect(docs).toContain('scripts/ci/container-runtime-gate.sh');
    expect(docs).toContain('10 s by default');
    // Restart delays differ per service in docker-compose.prod.yml.
    expect(docs).toContain('`db` policy declares unless-stopped, 10 s delay');
    // Memory failure wording is not 137-only: heap exhaustion aborts too.
    expect(docs).toContain('exit 137');
    expect(docs).toContain('exit 134');
    // The gate applies the Compose api limits and confirms shutdown
    // began before completing the held request.
    expect(docs).toContain('--cpus=1.0 --memory=512m');
    expect(docs).toContain('--cpus=0.5 --memory=256m');
    expect(docs).toContain('begun refusing new connections');

    // The merged field-kit profile inherits the base `db` service: the
    // commented-out `db:` block does not remove it, it has no limits, and
    // `api` waits for it healthy even though the app uses SQLite. The
    // docs must say so, and the CI-gate paragraph must list every extra
    // container the field-kit Compose profile runs.
    expect(docs).not.toContain('there is no database service');
    expect(docs).toContain(
      'inherits the base `db` service (`postgis/postgis:13-master`'
    );
    expect(docs).toContain('does not remove the merged base service');
    expect(docs).toContain(
      'no CPU or memory limits and the base `5432:5432` port mapping'
    );
    expect(docs).toContain('does not start until PostgreSQL is healthy');
    expect(docs).toContain('`condition: service_healthy`');
    expect(docs).toContain('Field kit inherited `db`');
    const ciGateParagraph = sectionBetween(
      docs,
      '**CI gate.**',
      '## 2. Secrets inventory'
    );
    expect(ciGateParagraph).toContain('inherited `db`');
    expect(ciGateParagraph).toContain('`field-backup`');
    expect(ciGateParagraph).toContain('`tileserver`');
    expect(ciGateParagraph).toContain('`nginx`');
  });
});
