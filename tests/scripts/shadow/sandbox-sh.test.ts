/** sandbox.sh with a stand-in for Docker (#433): nothing is started. */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = resolve('scripts/shadow/sandbox/sandbox.sh');

/** Answers every call with success, except the calls that hold failOn. */
function docker(
  options: { context?: string; driver?: string; failOn?: string } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-sh-'));
  const log = join(dir, 'log');
  writeFileSync(log, '');
  writeFileSync(
    join(dir, 'docker'),
    `#!/bin/sh
echo "$*" | tr '\\n' ' ' >>'${log}'; echo >>'${log}'
if [ "$1 $2" = 'context show' ]; then echo here; exit; fi
if [ "$1" = buildx ]; then echo 'Driver: ${options.driver ?? 'docker'}'; exit; fi
if [ "$1" = context ]; then echo '${options.context ?? 'unix:///var/run/docker.sock'}'; exit; fi
[ -t 0 ] || cat >/dev/null
[ -z '${options.failOn ?? ''}' ] || case "$*" in *'${options.failOn}'*) exit 1 ;; esac
`
  );
  chmodSync(join(dir, 'docker'), 0o755);
  const run = (args: string[], env: Record<string, string> = {}) => {
    const {
      DOCKER_HOST: _host,
      DOCKER_CONTEXT: _context,
      ...own
    } = process.env;
    const { status, stdout, stderr } = spawnSync('bash', args, {
      encoding: 'utf8',
      input: '',
      env: { ...own, PATH: dir + ':' + own.PATH, ...env },
    });
    return {
      status,
      output: stdout + stderr,
      calls: readFileSync(log, 'utf8'),
    };
  };
  return {
    command: (name: string, env?: Record<string, string>) =>
      run([script, name], env),
    call: (code: string) => run(['-c', `source '${script}'; ${code}`]),
  };
}

const COMMANDS = [
  'up',
  'check',
  'compare',
  'prove',
  'signed-in',
  'prove-signed-in',
  'writes',
  'prove-writes',
  'down',
];

describe('a Docker that is not on this machine', () => {
  it.each(COMMANDS)('is refused by "%s" before anything is changed', (name) => {
    for (const { status, output, calls } of [
      docker().command(name, { DOCKER_HOST: 'tcp://192.0.2.1:2375' }),
      docker().command(name, { DOCKER_HOST: 'ssh://host' }),
      docker({ context: 'ssh://host' }).command(name),
      docker({ context: '' }).command(name),
    ]) {
      expect(status).toBe(1);
      expect(output).toContain('refused');
      expect(calls).not.toContain('compose');
    }
  });

  it('is not the local socket', () => {
    const { status, calls } = docker().command('down', {
      DOCKER_HOST: 'unix:///run/docker.sock',
    });
    expect(status).toBe(0);
    expect(calls).toContain('compose');
  });
});

describe('the builder of the images', () => {
  const remote = { BUILDX_BUILDER: 'elsewhere' };

  it('is the one of the checked Docker, whatever is selected', () => {
    const { calls } = docker().command('up', remote);
    expect(calls).toMatch(/^compose .* build --builder here *$/m);
    // "up" must not build with another one what is still missing.
    expect(calls).toMatch(/^compose .* up --no-build /m);
    expect(calls).not.toContain('elsewhere');
  });

  it('is refused when it is not that Docker itself', () => {
    const { status, output, calls } = docker({ driver: 'remote' }).command(
      'writes',
      remote
    );
    expect(status).toBe(1);
    expect(output).toContain('refused');
    expect(calls).not.toMatch(/ build| up /);
  });

  it('is not needed without a build', () => {
    const { calls } = docker({ driver: 'remote' }).command('up', {
      SANDBOX_NO_BUILD: '1',
    });
    expect(calls).toMatch(/^compose .* up --no-build /m);
    expect(calls).not.toMatch(/ build /);
  });
});

describe('a writes run without differences', () => {
  it('is accepted when its records file is empty', () => {
    const { status, output } = docker().call(
      'out=$(mktemp -d); : >"$out/v2-after.jsonl"; prove_fault() { :; }; prove_writes'
    );
    expect(status).toBe(0);
    expect(output).toContain('proved:');
  });

  it('is still refused when there is no records file', () => {
    const { status, output } = docker().call(
      'out=$(mktemp -d); prove_fault() { :; }; prove_writes'
    );
    expect(status).toBe(1);
    expect(output).toContain('no records of a normal run');
  });
});

describe('the proof of a planted fault', () => {
  // A comparison that ends with `status` and writes no record.
  const equal = (status: number) => `
    out=$(mktemp -d)
    : >"$out/v2-after.jsonl"
    settle() { :; }
    snapshot() { :; }
    compose() { :; }
    compare_writes() { : >"$out/v2-fault.jsonl"; return ${status}; }
  `;

  it('accepts an equal comparison for "none"', () => {
    const { status, output } = docker().call(
      equal(0) + "prove_fault none ''; echo went-on"
    );
    expect(status).toBe(0);
    expect(output).toContain('went-on');
  });

  it('still wants exit 1 for a planted fault', () => {
    const { status, output } = docker().call(equal(0) + "prove_fault field ''");
    expect(status).toBe(1);
    expect(output).toContain('not 1');
  });
});

describe('a copy that fails', () => {
  it.each([
    ['v1', 'tar -C /media'],
    ['v1', 'tar -C ./tmp/writes'.replace('./', "'/")],
    ['v1', 'migrate-rails.ts'],
    ['v2', 'cp -r /tmp/data/uploads'],
    ['v2', 'better-sqlite3'],
  ])('stops the run: %s, %s', (side, failOn) => {
    // In a condition bash ignores "set -e", so this is the hard case.
    const { status, output } = docker({ failOn }).call(
      `snapshot ${side} after || true; echo went on`
    );
    expect(status).toBe(1);
    expect(output).toContain(`cannot copy ${side} after`);
    expect(output).not.toContain('went on');
  });

  it('is not seen when every step works', () => {
    const { status, output } = docker().call(
      'snapshot v1 after; snapshot v2 after; echo went on'
    );
    expect(status).toBe(0);
    expect(output).toContain('went on');
  });
});
