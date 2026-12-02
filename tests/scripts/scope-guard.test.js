import { describe, it, expect } from 'vitest';
import {
  decide,
  extractRefs,
  allowedSet,
  grantKey,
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
  it('blocks an agent merging #340 (out of scope) and names the goal/#328', () => {
    const refs = extractRefs({ command: 'gh pr merge 340 --squash' });
    // The agent command references #340 only.
    const decision = decide({
      action: 'merge',
      scope: scope328,
      refs,
      agentAck: 'housekeeping',
    });

    expect(decision.allowed).toBe(false);
    expect(decision.code).toBe(EXIT_BLOCKED);
    // The block message must restate the goal and the tracking issue.
    expect(decision.reason).toContain('#328');
    expect(decision.reason).toMatch(/housekeeping/i);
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
