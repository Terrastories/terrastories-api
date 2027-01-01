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
//
// Usage (npm run scope -- <command>):
//   start --issue N --goal "text" [--ref N ...]
//   status
//   allow --action <action> --ref N            (human only, needs a TTY)
//   merge --ref N --head <40-character sha>    (exactly one PR; the reviewed head)
//   close-issue --ref N
//   pr-create|push-feature --ref '#N' --ack "why"
//   push-main --ref '#N'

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

// Accepted reference grammar (deterministic, documented):
//  - Keyword-anchored lists: a keyword (close/fix/resolve/refs/part of/scope)
//    followed by one or more #N, comma/space separated. Negated keywords
//    ("do not close #N", "never fix #N") are ignored.
//  - Branch name: <type>/<issue>-<slug> where <type> is a known prefix.
//  - Commit trailers: a line that is only "Refs|Part of|Scope: #N".
//  - Explicit #N in the command.
// Bare #N mentions in prose (e.g. "unlike #340") do NOT count.
const KEYWORD_LIST_RE =
  /\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|part\s+of|scope)\b\s*:?\s*((?:#\d+[\s,]+)*#\d+)/gi;
const NEGATION_RE = /\b(?:not|never|don't|do\s+not|doesn't|didn't|no)\s+$/i;
const BRANCH_RE =
  /\b(?:fix|feat|chore|perf|docs|test|ci|refactor|build|style)\/(\d+)(?:-|$)/g;
const ANY_REF_RE = /#(\d+)/g;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;

const TRAILER_LINE_RE =
  /^\s*(?:refs?|part\s+of|scope)\s*:?\s*((?:#\d+[\s,]+)*#\d+)\s*$/i;

function addKeywordRefs(text, refs) {
  for (const m of text.matchAll(KEYWORD_LIST_RE)) {
    const before = text.slice(Math.max(0, m.index - 20), m.index);
    if (NEGATION_RE.test(before)) continue; // "do not close #N" is not a link
    for (const n of m[2].matchAll(ANY_REF_RE)) refs.add(Number(n[1]));
  }
}

// Trailers are whole lines only ("Refs #N", "Part of #N"); a keyword appearing
// mid-prose ("prose Refs #340 here") is NOT a trailer.
function addTrailerRefs(text, refs) {
  for (const line of (text || '').split('\n')) {
    const m = line.match(TRAILER_LINE_RE);
    if (!m) continue;
    for (const n of m[1].matchAll(ANY_REF_RE)) refs.add(Number(n[1]));
  }
}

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

  addKeywordRefs(body || '', refs);
  addTrailerRefs(trailers || '', refs);
  for (const m of (branch || '').matchAll(BRANCH_RE)) refs.add(Number(m[1]));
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
        'no active scope (git scope.json missing). Start a scope from a terminal: npm run scope -- start --issue <number> --goal "<text>"',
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

  // Reject ANY out-of-scope reference before considering acks or grants.
  // A single out-of-scope ref (e.g. a PR that also closes #340) must block the
  // whole action even if another ref is in scope.
  if (outOfScope.length > 0) {
    return {
      allowed: false,
      code: EXIT_BLOCKED,
      reason: `out of scope: ${outOfScope.map((n) => `#${n}`).join(', ')} not in goal "${scope.goal}" (#${scope.trackingIssue}).`,
    };
  }

  // All refs are in scope. Now the reversibility gate.
  if (spec.irreversible) {
    const grants = scope.grants || {};
    const key = grantKey(action, refs);
    if (humanGrant === true || (grants[key] && grants[key].by === 'human')) {
      return { allowed: true, code: EXIT_OK, reason: 'human grant present' };
    }
    // A person pastes this command: an unquoted #N would start a comment.
    return {
      allowed: false,
      code: EXIT_BLOCKED,
      needsGrant: true,
      reason: `${action} is irreversible; needs a human grant from a terminal: npm run scope -- allow ${refs
        .map((n) => `'#${n}'`)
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

// isTty is a guardrail against ACCIDENTAL agent self-grant, not a hard
// security boundary: an agent that shares the human's OS account and has PTY
// access can still satisfy it and write the scope file. Real enforcement
// against a determined agent requires the deferred layer (a separate GitHub
// identity with no merge rights). Document this limit; do not overstate.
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

// Decide which references an action is evaluated against. Pure and testable:
// merge resolves the target PR via `resolvePr`; close-issue uses its own number;
// others use explicit refs or the command text. `resolvePr` is injected so tests
// can prove close-issue never calls it.
export function sourceRefs({ action, target, command = '', resolvePr }) {
  const spec = ACTIONS[action];
  if (spec && spec.gh === 'merge') {
    if (!Number.isInteger(target)) {
      return { error: `${action} needs exactly one target PR (#N)` };
    }
    return { refs: resolvePr(target) };
  }
  if (spec && spec.gh === 'issue-close') {
    if (!Number.isInteger(target)) {
      return { error: `${action} needs exactly one target issue (#N)` };
    }
    return { refs: [target] };
  }
  return { refs: extractRefs({ command }) };
}

// --- CLI -----------------------------------------------------------------

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const opts = {
    refs: [],
    action: null,
    ack: null,
    goal: null,
    issue: null,
    head: null,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--action') opts.action = rest[(i += 1)];
    else if (a === '--ack') opts.ack = rest[(i += 1)];
    else if (a === '--goal') opts.goal = rest[(i += 1)];
    else if (a === '--head') opts.head = rest[(i += 1)];
    else if (a === '--issue') opts.issue = Number(rest[(i += 1)]);
    else if (a === '--ref')
      opts.refs.push(Number(rest[(i += 1)].replace('#', '')));
    else if (/^#\d+$/.test(a)) opts.refs.push(Number(a.slice(1)));
  }
  return { cmd, opts };
}

// A merge must be bound to the one head that was reviewed, so a later push
// cannot be merged unreviewed. Returns the refusal reason, or null.
function mergeTargetError({ refs, head }) {
  if (refs.length !== 1) {
    return 'merge takes exactly one PR (--ref N); one head SHA cannot cover several';
  }
  if (!FULL_SHA_RE.test(head || '')) {
    return 'merge needs --head <40-character sha>: the reviewed PR head commit';
  }
  return null;
}

function runGh(action, refs, head) {
  // The wrapper performs the actual gh call after a positive decision.
  // Kept thin and explicit so the guard is the single decision point.
  const args = {
    merge: ['pr', 'merge', ...refs, '--squash', '--match-head-commit', head],
    'close-issue': ['issue', 'close', ...refs],
  }[action];
  if (!args) throw new Error(`no gh mapping for action ${action}`);
  execFileSync('gh', args, { stdio: 'inherit' });
}

// Resolve the issues a target PR will actually affect, so the guard evaluates
// the PR's real references (closingIssuesReferences + keyword refs in title/
// body) rather than trusting the number the agent typed. Returns the union of
// the supplied refs and the PR's own references.
export function resolvePrRefs(pr, supplied = []) {
  const refs = new Set(supplied.filter(Number.isInteger));
  let data;
  try {
    data = JSON.parse(
      execFileSync(
        'gh',
        [
          'pr',
          'view',
          String(pr),
          '--json',
          'closingIssuesReferences,title,body',
        ],
        {
          encoding: 'utf8',
        }
      )
    );
  } catch (error) {
    throw new Error(
      `could not read PR #${pr} references from gh: ${error.message}. Refusing to merge unverified.`
    );
  }
  for (const r of data.closingIssuesReferences || []) {
    const n = Number(r.number);
    if (Number.isInteger(n)) refs.add(n);
  }
  for (const n of extractRefs({
    body: `${data.title || ''}\n${data.body || ''}`,
  })) {
    refs.add(n);
  }
  refs.delete(0);
  return [...refs];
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
    // Human grant: TTY required (a guardrail, not a hard boundary).
    if (!isTty()) {
      throw new Error(
        'allow requires a terminal (TTY); this is a guardrail, not a hard boundary'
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

  if (action === 'merge') {
    const error = mergeTargetError(opts);
    if (error) {
      process.stderr.write(`BLOCKED: ${error}\n`);
      return EXIT_BLOCKED;
    }
  }

  // merge resolves the TARGET PR's real references (its closing issues / body
  // refs via gh), not just the typed number, so a PR whose body says
  // "Closes #340" can't be merged under an in-scope number. close-issue has no
  // PR to resolve: the issue being closed IS the reference.
  const sourced = sourceRefs({
    action,
    target: opts.refs[0],
    command: process.argv.slice(2).join(' '),
    resolvePr: (pr) => resolvePrRefs(pr, []),
  });
  if (sourced.error) {
    process.stderr.write(`BLOCKED: ${sourced.error}\n`);
    return EXIT_BLOCKED;
  }
  const refs = sourced.refs;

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
    runGh(action, opts.refs, opts.head);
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
