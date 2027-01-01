import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decide,
  extractRefs,
  allowedSet,
  grantKey,
  sourceRefs,
  ACTIONS,
  EXIT_OK,
  EXIT_BLOCKED,
} from '../../scripts/scope/scope-guard.mjs';

// The scope as it existed during the #328 housekeeping runbook.
const scope328 = {
  trackingIssue: 328,
  goal: 'Repository housekeeping runbook',
  subIssues: [],
  checklistIssues: [],
  allowedIssues: [327, 331, 329, 330, 332, 336, 338, 339],
  grants: {},
  acks: [],
};

describe('scope-guard acceptance: replay of the #340 drift incident', () => {
  it('close-issue sources its own number and never calls the PR resolver', () => {
    let resolverCalled = false;
    const close = sourceRefs({
      action: 'close-issue',
      target: 338,
      resolvePr: () => {
        resolverCalled = true;
        return [999];
      },
    });
    expect(close.refs).toEqual([338]);
    expect(resolverCalled).toBe(false);

    // merge DOES call the resolver with the target PR.
    let mergeTarget = null;
    const merge = sourceRefs({
      action: 'merge',
      target: 353,
      resolvePr: (pr) => {
        mergeTarget = pr;
        return [328, 340];
      },
    });
    expect(mergeTarget).toBe(353);
    expect(merge.refs).toEqual([328, 340]);

    // close-issue decision then blocks an out-of-scope issue / allows in-scope.
    const inScope = decide({
      action: 'close-issue',
      scope: scope328,
      refs: close.refs,
    });
    expect(inScope.needsGrant).toBe(true);
    const bad = decide({ action: 'close-issue', scope: scope328, refs: [340] });
    expect(bad.allowed).toBe(false);
    expect(bad.reason).toContain('#340');
  });

  it('blocks an agent merging #340 (out of scope) and names #340 + goal/#328', () => {
    const refs = [340]; // resolved target refs for `scope merge --ref 340`
    const decision = decide({
      action: 'merge',
      scope: scope328,
      refs,
      agentAck: 'housekeeping',
    });

    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe(EXIT_BLOCKED);
    // Must report #340 as out of scope (not the empty-reference error).
    expect(decision.reason).toContain('#340');
    expect(decision.reason).toContain('#328');
    expect(decision.reason).toMatch(/out of scope/i);
    expect(decision.reason).toMatch(/housekeeping/i);
  });

  it('rejects a mixed in-scope + out-of-scope set (one bad ref blocks all)', () => {
    // #338 allowed, #340 not. Must block even with an ack (pr-create) or a
    // recorded grant for the pair (merge).
    const ackDecision = decide({
      action: 'pr-create',
      scope: scope328,
      refs: [338, 340],
      agentAck: 'housekeeping',
    });
    expect(ackDecision.allowed).toBe(false);
    expect(ackDecision.reason).toContain('#340');

    const key = grantKey('merge', [338, 340]);
    const granted = {
      ...scope328,
      grants: { [key]: { by: 'human', at: new Date().toISOString() } },
    };
    const mergeDecision = decide({
      action: 'merge',
      scope: granted,
      refs: [338, 340],
    });
    expect(mergeDecision.allowed).toBe(false);
    expect(mergeDecision.reason).toContain('#340');
  });

  it('rejects an agent self-ack on an irreversible merge even when in scope', () => {
    const refs = [338]; // in scope
    const decision = decide({
      action: 'merge',
      scope: scope328,
      refs,
      agentAck: 'part of cleanup',
    });

    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe(EXIT_BLOCKED);
    expect(decision.needsGrant).toBe(true);
    // Must direct to a human TTY grant, not an agent ack.
    expect(decision.reason).toMatch(/human grant from a terminal/i);
  });

  it('allows an in-scope merge only with a recorded human grant', () => {
    const refs = [338];
    const key = grantKey('merge', refs);
    const granted = {
      ...scope328,
      grants: { [key]: { by: 'human', at: new Date().toISOString() } },
    };
    const decision = decide({ action: 'merge', scope: granted, refs });
    expect(decision.allowed).toBe(true);
    expect(decision.code).toBe(EXIT_OK);
  });

  it('fails closed when there is no active scope', () => {
    const decision = decide({ action: 'merge', scope: null, refs: [340] });
    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe(EXIT_BLOCKED);
    expect(decision.reason).toMatch(/no active scope/i);
  });

  it('treats dependabot/security merges as out of scope for an agent (no auto-pass)', () => {
    const refs = extractRefs({ command: 'gh pr merge 340 --squash' });
    const decision = decide({ action: 'merge', scope: scope328, refs });
    expect(decision.allowed).toBe(false);
  });
});

describe('reference extraction', () => {
  it('counts keyword-anchored refs', () => {
    expect(extractRefs({ body: 'Closes #331\nRefs #329' })).toEqual([331, 329]);
  });

  it('counts branch-name and trailer refs', () => {
    expect(extractRefs({ branch: 'fix/326-sweep' })).toEqual([326]);
    expect(extractRefs({ trailers: 'Part of #328' })).toEqual([328]);
  });

  it('does NOT count bare #N mentions', () => {
    // "unlike #340" is not a link.
    expect(
      extractRefs({ body: 'this is unlike #340 which was wrong' })
    ).toEqual([]);
  });

  it('counts explicit #N in the command', () => {
    expect(extractRefs({ command: 'gh pr merge #338' })).toEqual([338]);
  });

  it('parses comma/space separated keyword lists (Closes #A, #B)', () => {
    expect(extractRefs({ body: 'Closes #338, #340' })).toEqual([338, 340]);
    expect(extractRefs({ body: 'Refs: #338, #340' })).toEqual([338, 340]);
  });

  it('ignores negated keywords ("do not close #N")', () => {
    expect(extractRefs({ body: 'Do not close #340' })).toEqual([]);
    expect(extractRefs({ body: 'Never fix #340 here' })).toEqual([]);
  });

  it('does not treat a release/YYYY branch as an issue number', () => {
    expect(extractRefs({ branch: 'release/2026-maintenance' })).toEqual([]);
  });

  it('reads a trailer-only line', () => {
    expect(extractRefs({ trailers: 'Part of #328' })).toEqual([328]);
    expect(extractRefs({ trailers: 'Refs #338, #339' })).toEqual([338, 339]);
  });

  it('does NOT treat a keyword mid-prose as a trailer', () => {
    expect(extractRefs({ trailers: 'prose Refs #340 here' })).toEqual([]);
  });
});

describe('allowed set', () => {
  it('includes tracking issue, sub-issues and checklist items', () => {
    const s = {
      trackingIssue: 328,
      subIssues: [327, 331],
      checklistIssues: [338],
      allowedIssues: [339],
    };
    expect([...allowedSet(s)].sort((a, b) => a - b)).toEqual([
      327, 328, 331, 338, 339,
    ]);
  });
});

describe('reversible actions allow an agent ack with a reason', () => {
  it('pr-create is allowed with a reason', () => {
    const decision = decide({
      action: 'pr-create',
      scope: scope328,
      refs: [338],
      agentAck: 'opening the documented follow-up',
    });
    expect(decision.allowed).toBe(true);
    expect(ACTIONS['pr-create'].irreversible).toBe(false);
  });

  it('pr-create is blocked without a reason', () => {
    const decision = decide({
      action: 'pr-create',
      scope: scope328,
      refs: [338],
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toMatch(/--ack/i);
  });
});

describe('CLI merge is bound to the reviewed head SHA', () => {
  const script = fileURLToPath(
    new URL('../../scripts/scope/scope-guard.mjs', import.meta.url)
  );
  const sha = '0123456789abcdef0123456789abcdef01234567';
  let dir;
  let log;
  let env;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'scope-guard-cli-'));
    log = join(dir, 'gh.log');

    // Fake gh, first on PATH. The invalid host and empty config dir keep a
    // real gh harmless if it were ever reached.
    const gh = join(dir, 'gh');
    writeFileSync(
      gh,
      `#!/bin/sh
echo "$*" >> "$FAKE_GH_LOG"
if [ "$1 $2" = "pr view" ]; then
  echo '{"closingIssuesReferences":[{"number":338}],"title":"","body":""}'
fi
`
    );
    chmodSync(gh, 0o755);

    // Hooks export GIT_DIR, which would point the script at the real scope.
    env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
    );
    Object.assign(env, {
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      FAKE_GH_LOG: log,
      GH_HOST: 'invalid.test',
      GH_CONFIG_DIR: dir,
    });

    execFileSync('git', ['init', '--quiet'], { cwd: dir, env });
    const at = new Date().toISOString();
    writeFileSync(
      join(dir, '.git', 'scope.json'),
      JSON.stringify({
        ...scope328,
        grants: {
          [grantKey('merge', [338])]: { by: 'human', at },
          [grantKey('close-issue', [338])]: { by: 'human', at },
        },
      })
    );
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const run = (...args) =>
    spawnSync(process.execPath, [script, ...args], {
      cwd: dir,
      env,
      encoding: 'utf8',
    });
  const ghCalls = () =>
    existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : [];
  const mergeCalls = () => ghCalls().filter((c) => c.startsWith('pr merge'));

  it('passes the reviewed head to gh as --match-head-commit', () => {
    const result = run('merge', '--ref', '338', '--head', sha);

    expect(result.status).toBe(EXIT_OK);
    expect(mergeCalls()).toEqual([
      `pr merge 338 --squash --match-head-commit ${sha}`,
    ]);
  });

  it.each([
    ['missing', []],
    ['flag without a value', ['--head']],
    ['short', ['--head', sha.slice(0, 7)]],
    ['too long', ['--head', `${sha}0`]],
    ['not hexadecimal', ['--head', 'z'.repeat(40)]],
  ])('refuses a merge when the head SHA is %s', (_label, headArgs) => {
    const result = run('merge', '--ref', '338', ...headArgs);

    expect(result.status).toBe(EXIT_BLOCKED);
    expect(result.stderr).toMatch(/BLOCKED: merge needs --head/);
    expect(ghCalls()).toEqual([]);
  });

  it('refuses several PR refs, since one SHA cannot cover them', () => {
    const result = run('merge', '--ref', '338', '#339', '--head', sha);

    expect(result.status).toBe(EXIT_BLOCKED);
    expect(result.stderr).toMatch(/BLOCKED: merge takes exactly one PR/);
    expect(ghCalls()).toEqual([]);
  });

  // Paste a printed command into a real bash. The fake npm only records the
  // arguments that survive, so the guard's own `allow` never runs.
  const paste = (message) => {
    const npmLog = join(dir, 'npm.log');
    const npm = join(dir, 'npm');
    writeFileSync(npm, `#!/bin/sh\nprintf '%s\\n' "$@" > "$FAKE_NPM_LOG"\n`);
    chmodSync(npm, 0o755);
    const command = message.slice(message.indexOf('npm run scope'));
    const { status } = spawnSync('bash', ['-c', command], {
      cwd: dir,
      env: { ...env, FAKE_NPM_LOG: npmLog },
      encoding: 'utf8',
    });
    const args = existsSync(npmLog)
      ? readFileSync(npmLog, 'utf8').trim().split('\n')
      : null;
    return { status, args };
  };

  it('prints an allow command that keeps its issue and action when pasted', () => {
    const result = run('close-issue', '--ref', '339');

    expect(result.status).toBe(EXIT_BLOCKED);
    expect(paste(result.stderr)).toEqual({
      status: 0,
      args: ['run', 'scope', '--', 'allow', '#339', '--action', 'close-issue'],
    });
  });

  it.each(['merge', 'close-issue', 'push-main'])(
    'keeps every issue in the pasted allow command for %s',
    (action) => {
      const { reason } = decide({ action, scope: scope328, refs: [338, 339] });

      expect(paste(reason).args).toEqual([
        'run',
        'scope',
        '--',
        'allow',
        '#338',
        '#339',
        '--action',
        action,
      ]);
    }
  );

  it('prints a start command that runs nothing until it is filled in', () => {
    const { reason } = decide({ action: 'merge', scope: null, refs: [338] });

    expect(reason).toContain('npm run scope -- start --issue <number>');
    const pasted = paste(reason);
    expect(pasted.status).not.toBe(0);
    expect(pasted.args).toBeNull();
  });

  it('closes an issue without a head SHA', () => {
    const result = run('close-issue', '--ref', '338');

    expect(result.status).toBe(EXIT_OK);
    expect(ghCalls()).toEqual(['issue close 338']);
  });
});
