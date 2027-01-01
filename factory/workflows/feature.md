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
- Asks: the person, when there is no issue, the issue is labelled `status:blocked` or `status:needs-decision`, the preflight says `SPEC DECISION REQUIRED`, or "Ask first" in `AGENTS.md` applies

Before the task goes on the list, the lead brings the OpenFactory checkout to an up-to-date `main`: the task starts from its `HEAD`. The builder is Claude Code, since Codex can't commit in a worktree.

The work needs a GitHub issue: the scope guard blocks without one ([`AGENTS.md`](../../AGENTS.md) section 4). Read its labels with `gh issue view`. On `status:blocked` or `status:needs-decision`, change nothing and end with `Ask:`, never `No change`, which closes the task as done. A new worktree has no packages, so run `npm ci` first.

Do the preflight in section 2 of `AGENTS.md` before you change anything. Then write a failing test for each acceptance criterion where practical, then the smallest change that passes it ([`AGENTS.md`](../../AGENTS.md) section 5). Run the checks "Check your work" in `AGENTS.md` names, and commit on your branch. Don't push.

## 2. Review

- By: reviewer
- Uses: check
- Next: build, when a finding breaks something
- Next: open the pull request, when nothing is open

A fresh session that did not write the change reads it, as ["Second review"](../../AGENTS.md#second-review) says.

## 3. Open the pull request

- By: lead
- Asks: the person, whether to push and open the pull request

After their yes, work in the task's folder. It must be clean (`git status --short`) and `git rev-parse HEAD` must be the commit the reviewer named. Otherwise the person sends the task back to review: `openfactory answer <id> --next review`.

Check the guard's scope with `npm run scope -- status`. Start one only when there is none; one for another issue means stop. `N` is the issue's number, and the quotes matter:

```bash
npm run scope -- start --issue N --goal "issue N"
npm run scope -- push-feature --ref '#N' --ack "person said yes to push"
npm run scope -- pr-create --ref '#N' --ack "person said yes to the pull request"
```

Push and open the pull request only when the guard allows each. The body needs `Refs #N` or `Closes #N`. Then follow [the PR cycle](../../.agents/skills/pr-cycle/SKILL.md), but change no code here. For a fix, send this same task back: the person runs `openfactory answer <id> --next build "what to fix"`. It keeps the branch and is reviewed again. A new task would not have the pull request's commits.

## 4. Merge

- By: lead
- Asks: the person, whether to merge
- Next: end

Merge as [the lead's page](../roles/lead.md) and sections 6 and 7 of the PR cycle say. The guard and the person's `allow` run in the task's folder, because the scope is per worktree. Only a person runs `allow`, with the line the guard prints, each `#N` in quotes. Never run `gh pr merge` directly. When the guard blocks for another reason, stop and report.
