#!/usr/bin/env node
// Scope guard: keep an agent's irreversible actions tied to the active goal.
//
// Drift happens when an agent performs an out-of-scope irreversible action
// (merging a PR, closing an issue, pushing to main) while rationalizing it as
// "part of the task". This guard makes "is this action in scope?" a
// deterministic check and requires a human (TTY) grant for the irreversible
// actions an agent must never self-authorize.
//
// Design (see issue #328 / Opus plan):
//   - Scope lives in $(git rev-parse --git-dir)/scope.json (per-worktree).
//   - Allowed set = tracking issue + its sub-issues + "#N" checklist items.
//   - Irreversible actions (merge, close-issue, push-main) need a HUMAN grant
//     recorded via `scope allow` from a real terminal (TTY). Agents have no
//     TTY, so they cannot self-grant.
//   - Reversible actions (pr-create, push-feature) may be agent-acked with a
//     reason, which is recorded in the scope file.
//   - Any error on a gated path fails closed (blocks).
//
// This module is importable (for tests) and runnable as a CLI.

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Exit codes
export const EXIT_OK = 0;
export const EXIT_BLOCKED = 3;
export const EXIT_ERROR = 2;

// Actions and whether an agent may self-acknowledge them.
// Irreversible actions require a human TTY grant; reversible ones allow an
// agent ack carrying a reason.
export const ACTIONS = {
  merge: { irreversible: true, gh: 'merge' },
  'close-issue': { irreversible: true, gh: 'issue-close' },
  'push-main': { irreversible: true, gh: 'push-main' },
  'pr-create': { irreversible: false, gh: 'pr-create' },
  'push-feature': { irreversible: false, gh: 'push-feature' },
};

const KEYWORD_RE =
  /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?\b|part\s+of|scope)\s*:?\s*#(\d+)/gi;
const BRANCH_RE = /\/(\d+)(?:-|$)/g;
const TRAILER_RE = /^(?:refs?|part\s+of|scope)\s*:?\s*#(\d+)$/i;

// --- scope file location -------------------------------------------------

function gitDir(cwd) {
  return execFileSync('git', ['rev-parse', '--git-dir'], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

export function scopePath(cwd = process.cwd()) {
  return join(gitDir(cwd), 'scope.json');
}

export function readScope(cwd = process.cwd()) {
  const p = scopePath(cwd);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, 'utf8'));
}

export function writeScope(scope, cwd = process.cwd()) {
  const p = scopePath(cwd);
  writeFileSync(p, `${JSON.stringify(scope, null, 2)}\n`);
  return p;
}

// --- reference extraction ------------------------------------------------

// Extract issue numbers an action references. Bare "#N" mentions do NOT count
// (e.g. "unlike #340" is not a link). Only keyword-anchored refs, branch
// names, and commit trailers count.
export function extractRefs({
  command = '',
  branch = '',
  body = '',
  trailers = '',
} = {}) {
  const refs = new Set();

  for (const m of body.matchAll(KEYWORD_RE)) refs.add(Number(m[1]));
  for (const m of (branch || '').matchAll(BRANCH_RE)) refs.add(Number(m[1]));
  for (const line of (trailers || '').split('\n')) {
    const m = line.trim().match(TRAILER_RE);
    if (m) refs.add(Number(m[1]));
  }
  // The command itself may carry an explicit "#N" (e.g. `scope ... #328`).
  for (const m of (command || '').matchAll(/#(\d+)/g)) refs.add(Number(m[1]));

  refs.delete(0);
  return [...refs];
}

// --- allowed set ---------------------------------------------------------

// Allowed set = tracking issue + subIssues + checklist "#N" items in the body.
export function allowedSet(scope) {
  const set = new Set();
  if (!scope) return set;
  if (Number.isInteger(scope.trackingIssue)) set.add(scope.trackingIssue);
  for (const n of scope.subIssues || []) if (Number.isInteger(n)) set.add(n);
  for (const n of scope.checklistIssues || [])
    if (Number.isInteger(n)) set.add(n);
  for (const n of scope.allowedIssues || [])
    if (Number.isInteger(n)) set.add(n);
  return set;
}

// --- decision ------------------------------------------------------------

// Decide whether an action is allowed. Returns
// { allowed, reason, code, needsGrant }.
export function decide({ action, scope, refs, agentAck, humanGrant }) {
  const spec = ACTIONS[action];
  if (!spec) {
    return {
      allowed: false,
      code: EXIT_ERROR,
      reason: `unknown action: ${action}`,
    };
  }

  // No scope file => block every gated action (fail closed). Human/CI without
  // a scope file is unaffected because they do not call this guard.
  if (!scope) {
    return {
      allowed: false,
      code: EXIT_BLOCKED,
      reason:
        'no active scope (git scope.json missing). Start a scope from a terminal: npm run scope -- start',
    };
  }

  const allowed = allowedSet(scope);
  const inScope = refs.filter((n) => allowed.has(n));
  const outOfScope = refs.filter((n) => !allowed.has(n));

  if (refs.length === 0) {
    return {
      allowed: false,
      code: EXIT_BLOCKED,
      reason: `no in-scope issue referenced. Goal: "${scope.goal}" (#${scope.trackingIssue}). Reference an allowed issue (Closes/Refs #N).`,
    };
  }

  if (outOfScope.length > 0 && inScope.length === 0) {
    return {
      allowed: false,
      code: EXIT_BLOCKED,
      reason: `out of scope: ${outOfScope.map((n) => `#${n}`).join(', ')} not in goal "${scope.goal}" (#${scope.trackingIssue}).`,
    };
  }

  // At least one in-scope ref. Now the reversibility gate.
  if (spec.irreversible) {
    const grants = scope.grants || {};
    const key = grantKey(action, refs);
    if (humanGrant === true || (grants[key] && grants[key].by === 'human')) {
      return { allowed: true, code: EXIT_OK, reason: 'human grant present' };
    }
    return {
      allowed: false,
      code: EXIT_BLOCKED,
      needsGrant: true,
      reason: `${action} is irreversible; needs a human grant from a terminal: npm run scope -- allow ${refs
        .map((n) => `#${n}`)
        .join(' ')} --action ${action}`,
    };
  }

  // Reversible action: agent may ack with a reason.
  if (agentAck && typeof agentAck === 'string' && agentAck.trim()) {
    return {
      allowed: true,
      code: EXIT_OK,
      reason: `agent ack: ${agentAck.trim()}`,
    };
  }

  return {
    allowed: false,
    code: EXIT_BLOCKED,
    reason: `${action} needs an agent ack with a reason: --ack "why"`,
  };
}

export function grantKey(action, refs) {
  return `${action}:${[...refs].sort((a, b) => a - b).join(',')}`;
}

// --- human grant (TTY only) ---------------------------------------------

export function isTty() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

export function recordGrant(scope, action, refs) {
  const grants = scope.grants || {};
  grants[grantKey(action, refs)] = {
    by: 'human',
    at: new Date().toISOString(),
  };
  scope.grants = grants;
  return scope;
}

// --- CLI -----------------------------------------------------------------

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = { refs: [], action: null, ack: null, goal: null, issue: null };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--action') opts.action = rest[(i += 1)];
    else if (a === '--ack') opts.ack = rest[(i += 1)];
    else if (a === '--goal') opts.goal = rest[(i += 1)];
    else if (a === '--issue') opts.issue = Number(rest[(i += 1)]);
    else if (a === '--ref')
      opts.refs.push(Number(rest[(i += 1)].replace('#', '')));
    else if (/^#\d+$/.test(a)) opts.refs.push(Number(a.slice(1)));
  }
  return { cmd, opts };
}

function runGh(action, refs) {
  // The wrapper performs the actual gh call after a positive decision.
  // Kept thin and explicit so the guard is the single decision point.
  const args = {
    merge: ['pr', 'merge', ...refs, '--squash'],
    'close-issue': ['issue', 'close', ...refs],
  }[action];
  if (!args) throw new Error(`no gh mapping for action ${action}`);
  execFileSync('gh', args, { stdio: 'inherit' });
}

function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  const cwd = process.cwd();

  if (cmd === 'start') {
    if (readScope(cwd) && !isTty()) {
      throw new Error(
        'a scope is already active; switching goals needs a terminal'
      );
    }
    const scope = {
      trackingIssue: opts.issue,
      goal: opts.goal || `issue #${opts.issue}`,
      subIssues: [],
      checklistIssues: [],
      allowedIssues: opts.refs.slice(),
      grants: {},
      acks: [],
      startedAt: new Date().toISOString(),
    };
    const p = writeScope(scope, cwd);
    process.stdout.write(
      `scope started: #${opts.issue} "${scope.goal}" -> ${p}\n`
    );
    return EXIT_OK;
  }

  if (cmd === 'status') {
    const scope = readScope(cwd);
    if (!scope) {
      process.stdout.write('no active scope\n');
      return EXIT_OK;
    }
    process.stdout.write(
      `scope #${scope.trackingIssue} "${scope.goal}" allowed=[${[...allowedSet(scope)].join(',')}]\n`
    );
    return EXIT_OK;
  }

  if (cmd === 'allow') {
    // Human grant: TTY required. Agents cannot call this.
    if (!isTty()) {
      throw new Error(
        'allow requires a terminal (TTY); agents cannot self-grant'
      );
    }
    const scope = readScope(cwd);
    if (!scope) throw new Error('no active scope to grant against');
    recordGrant(scope, opts.action, opts.refs);
    writeScope(scope, cwd);
    process.stdout.write(
      `granted ${opts.action} for ${opts.refs.map((n) => `#${n}`).join(' ')}\n`
    );
    return EXIT_OK;
  }

  // Default: a gated action (merge/close-issue/etc).
  const action = cmd;
  const scope = readScope(cwd);
  const refs = opts.refs.length
    ? opts.refs
    : extractRefs({ command: process.argv.slice(2).join(' ') });
  const decision = decide({
    action,
    scope,
    refs,
    agentAck: opts.ack,
    humanGrant: false,
  });

  if (!decision.allowed) {
    process.stderr.write(`BLOCKED: ${decision.reason}\n`);
    return decision.code;
  }

  // Record reversible acks for auditability.
  if (!ACTIONS[action].irreversible && opts.ack) {
    scope.acks = scope.acks || [];
    scope.acks.push({
      action,
      refs,
      reason: opts.ack,
      at: new Date().toISOString(),
    });
    writeScope(scope, cwd);
  }

  // Perform the action only for actions the wrapper owns. Reversible /
  // decision-only actions (pr-create, push-feature, push-main) return the
  // decision and let the agent run its own gh/git command.
  if (ACTIONS[action].gh === 'merge' || ACTIONS[action].gh === 'issue-close') {
    runGh(action, refs);
  } else {
    process.stdout.write(
      `allowed: ${action} ${refs.map((n) => `#${n}`).join(' ')}\n`
    );
  }
  return EXIT_OK;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    process.exit(main());
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exit(EXIT_ERROR);
  }
}
