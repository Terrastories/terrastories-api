---
name: Build a feature
does: from a wish with an issue to a merged, reviewed change
starts: a person wants something new or changed, and there is an issue for it
done: the acceptance criteria are met and tested, a second agent found nothing open, and a person had it merged
---

# Build a feature

## 1. Build

- By: builder
- Uses: check
- Asks: the person, when there is no issue, the spec-drift preflight says `SPEC DECISION REQUIRED`, or something under "Ask first" in `AGENTS.md` comes up

The work needs a GitHub issue: the scope guard blocks without one ([`AGENTS.md`](../../AGENTS.md) section 4). Take no issue labelled `status:blocked` or `status:needs-decision`. A new worktree has no packages, so run `npm ci` first.

Write a failing test for each acceptance criterion where practical, then the smallest change that passes it ([`AGENTS.md`](../../AGENTS.md) section 5). Do the preflight in section 2 of `AGENTS.md`, run the checks "Check your work" there names, and commit on your branch. Don't push.

## 2. Review

- By: reviewer
- Uses: check
- Next: build, when a finding breaks something
- Next: open the pull request, when nothing is open

A fresh session that did not write the change reads it, as ["Second review"](../../AGENTS.md#second-review) says.

## 3. Open the pull request

- By: lead
- Asks: the person, whether to push and open the pull request

After their yes, work in the task's folder. Start the guard's scope there (`npm run scope -- start --issue N --goal "..."`, N being the issue), then ask it for `push-feature` and `pr-create`, each with `--ref N`. Run each command only when it allows. Then follow [the PR cycle](../../.agents/skills/pr-cycle/SKILL.md). A fix it needs goes back to step 1 as a task.

## 4. Merge

- By: lead
- Asks: the person, whether to merge
- Next: end

Merge as [the lead's page](../roles/lead.md) and sections 6 and 7 of the PR cycle say. Never run the guard's `allow`: only a person does. When the guard blocks, stop and report.
