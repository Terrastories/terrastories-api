/** sandbox.sh with a stand-in for Docker (#433): nothing is started. */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = resolve('scripts/shadow/sandbox/sandbox.sh');

/** Answers every call with success, except the calls that hold failOn. */
function docker(
  options: {
    context?: string;
    contextName?: string;
    driver?: string;
    failOn?: string;
  } = {}
) {
  const dir = mkdtempSync(join(tmpdir(), 'sandbox-sh-'));
  const log = join(dir, 'log');
  writeFileSync(log, '');
  const name = options.contextName ?? 'here';
  writeFileSync(
    join(dir, 'docker'),
    `#!/bin/sh
echo "$*" | tr '\\n' ' ' >>'${log}'; echo >>'${log}'
if [ "$1 $2" = 'context show' ]; then echo '${name}'; exit 0; fi
if [ "$1" = context ]; then echo '${options.context ?? 'unix:///var/run/docker.sock'}'; exit 0; fi
# A set context selects its own builders, wherever DOCKER_HOST points.
building=0
if [ "$1" = buildx ]; then building=1; fi
if [ "$1" = compose ]; then case "$*" in *' build '*) building=1 ;; esac; fi
if [ "$building" = 1 ] && [ -n "$DOCKER_CONTEXT" ]; then
  echo "use docker --context=$DOCKER_CONTEXT buildx to switch to context" >&2; exit 1
fi
if [ "$1" = buildx ]; then echo 'Driver: ${options.driver ?? 'docker'}'; exit 0; fi
if [ "$building" = 1 ] && [ -z "$DOCKER_HOST" ]; then
  echo "use docker --context=${name} buildx to switch to context" >&2; exit 1
fi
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

  it('stays the checked one for the whole run', () => {
    const { status, output } = docker({
      contextName: 'rootless',
      context: 'unix:///run/user/1000/docker.sock',
    }).call(
      'export DOCKER_CONTEXT=rootless; require_local_docker; printenv DOCKER_HOST; echo "context ${DOCKER_CONTEXT-unset}"'
    );
    expect(status).toBe(0);
    expect(output).toContain('unix:///run/user/1000/docker.sock');
    expect(output).toContain('context unset');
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
    expect(calls).toMatch(/^compose .* build --builder default *$/m);
    // "up" must not build with another one what is still missing.
    expect(calls).toMatch(/^compose .* up --no-build /m);
    expect(calls).not.toContain('elsewhere');
  });

  it('is reached through the socket of a named context', () => {
    const { calls } = docker({
      contextName: 'rootless',
      context: 'unix:///run/user/1000/docker.sock',
    }).command('up', { DOCKER_CONTEXT: 'rootless' });
    expect(calls).toMatch(/^compose .* build --builder default *$/m);
    expect(calls).not.toContain('--builder rootless');
  });

  it('is refused when it is not that Docker itself', () => {
    const { status, output, calls } = docker({ driver: 'remote' }).command(
      'writes',
      remote
    );
    expect(status).toBe(1);
    expect(output).toContain('the builder is not the local Docker Engine');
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

describe('a start without a build', () => {
  it('does not inherit an exported source stamp', () => {
    const { status, output } = docker().call(
      'SANDBOX_SOURCE_REVISION=old SANDBOX_NO_BUILD=1; compose() { :; }; check() { :; }; up; printenv SANDBOX_SOURCE_REVISION'
    );
    expect(status).toBe(0);
    expect(output).toContain('unstamped');
  });
});

describe('the records of a writes comparison', () => {
  it('are copied only for exit 0 and 1', () => {
    const { output } = docker().call(`
      for code in 0 1 2 3; do
        out=$(mktemp -d)
        n=0
        compose() { n=$((n + 1)); [ $n -eq 1 ] && return $code; return 0; }
        compare_writes v2-after >/dev/null || true
        if [ -f "$out/v2-after.jsonl" ]; then echo "$code copied"; else echo "$code not copied"; fi
      done
    `);
    expect(output).toContain('0 copied');
    expect(output).toContain('1 copied');
    expect(output).toContain('2 not copied');
    expect(output).toContain('3 not copied');
  });
});

describe('the proof of the signed-in comparison', () => {
  const setup = `
    out=$(mktemp -d)
    check_source() { :; }
    current_identity() { echo 'v1=a'; }
    set_story_audience() { :; }
  `;

  it('refuses a baseline with failed requests', () => {
    const { status, output } = docker().call(
      setup +
        `
      echo '{"kind":"x"}' > "$out/signed-in.jsonl"
      echo '{"failures":2,"unexplained":0}' > "$out/signed-in-summary.json"
      echo 'v1=a' > "$out/signed-in-meta.txt"
      run_signed_in() { :; }
      prove_signed_in
    `
    );
    expect(status).toBe(1);
    expect(output).toContain('request failures');
  });

  it('refuses a baseline from another sandbox', () => {
    const { status, output } = docker().call(
      setup +
        `
      echo '{"kind":"x"}' > "$out/signed-in.jsonl"
      echo '{"failures":0,"unexplained":0}' > "$out/signed-in-summary.json"
      echo 'v1=b' > "$out/signed-in-meta.txt"
      run_signed_in() { :; }
      prove_signed_in
    `
    );
    expect(status).toBe(1);
    expect(output).toContain('another sandbox');
  });

  it('counts a record twice when it appears twice', () => {
    const record = JSON.stringify({
      role: 'member',
      route: 'stories',
      request: { id: 1206 },
      path: 'id',
      kind: 'rows',
      direction: 'missing',
      ids: [1206],
    });
    const script = (before: number, after: number) =>
      setup +
      `
      for n in $(seq ${before}); do echo '${record}'; done > "$out/signed-in.jsonl"
      echo '{"failures":0}' > "$out/signed-in-summary.json"
      echo 'v1=a' > "$out/signed-in-meta.txt"
      run_signed_in() {
        for n in $(seq ${after}); do echo '${record}'; done > "$out/signed-in-fault.jsonl"
        echo '{"failures":0}' > "$out/signed-in-fault-summary.json"
        return 1
      }
      prove_signed_in
    `;
    const more = docker().call(script(1, 2));
    expect(more.status).toBe(0);
    expect(more.output).toContain('added by the fault');
    const fewer = docker().call(script(2, 1));
    expect(fewer.status).toBe(1);
    expect(fewer.output).toContain('gone with the fault');
  });
});

describe('a writes run without differences', () => {
  it('is accepted when its records file is empty', () => {
    const { status, output } = docker().call(
      'out=$(mktemp -d); : >"$out/v2-after.jsonl"; echo same >"$out/writes-meta.txt"; check_source() { :; }; current_identity() { echo same; }; prove_fault() { :; }; prove_writes'
    );
    expect(status).toBe(0);
    expect(output).toContain('proved:');
  });

  it('is refused when another sandbox or code made its records', () => {
    for (const meta of ['other', '']) {
      const { status, output } = docker().call(
        `out=$(mktemp -d); : >"$out/v2-after.jsonl"; printf '${meta}' >"$out/writes-meta.txt"; check_source() { :; }; current_identity() { echo same; }; prove_fault() { :; }; prove_writes`
      );
      expect(status).toBe(1);
      expect(output).toContain('another sandbox or code');
    }
  });

  it('is still refused when there is no records file', () => {
    const { status, output } = docker().call(
      'out=$(mktemp -d); prove_fault() { :; }; prove_writes'
    );
    expect(status).toBe(1);
    expect(output).toContain('no records of a normal run');
  });
});

describe('the proof of the writes', () => {
  const setup = `
    out=$(mktemp -d)
    : >"$out/v2-after.jsonl"
    echo same >"$out/writes-meta.txt"
    check_source() { :; }
    current_identity() { echo same; }
  `;

  it('puts V2 back when a fault step fails, and keeps its status', () => {
    const { status, output } = docker().call(
      setup +
        `
      steps=0
      prove_fault() {
        steps=$((steps + 1))
        if [ $steps -eq 2 ]; then echo 'first error' >&2; return 1; fi
        return 0
      }
      compose() { echo "compose $*"; }
      prove_writes
    `
    );
    expect(status).toBe(1);
    expect(output).toContain('first error');
    expect(output).toContain('writes.ts fault /tmp/writes/plan.json none');
  });

  it('finishes putting V2 back when a signal comes meanwhile', () => {
    const { status, output } = docker().call(
      setup +
        `
      prove_fault() { return 7; }
      compose() { kill -TERM $$; kill -INT $$; echo 'V2 is back'; }
      prove_writes
    `
    );
    expect(status).toBe(7);
    expect(output).toContain('V2 is back');
  });

  it('says so when V2 cannot be put back', () => {
    const { status, output } = docker().call(
      setup +
        `
      prove_fault() { echo 'first error' >&2; return 1; }
      compose() { return 1; }
      prove_writes
    `
    );
    expect(status).toBe(1);
    expect(output).toContain('first error');
    expect(output).toContain('V2 was not put back');
  });

  it.each([
    ['INT', 130],
    ['TERM', 143],
  ])('puts V2 back when it is interrupted with %s', (signal, code) => {
    const { status, output } = docker().call(
      setup +
        `
      prove_fault() { kill -${signal} $$; }
      compose() { echo "compose $*"; }
      prove_writes
    `
    );
    expect(status).toBe(code);
    expect(output).toContain('writes.ts fault /tmp/writes/plan.json none');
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
