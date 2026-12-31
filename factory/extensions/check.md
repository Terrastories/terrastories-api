---
name: The check
does: says whether the project works; every required check must be green before a merge
kind: check
---

# The check

The command the project's instructions name for checking your work runs it here, and CI runs it again from a fresh copy. Red means no merge, whoever asks. A test
that fails now and then is a bug of its own: write it down, never run it again until it passes.

`npm run validate:ci` is that command. It does not cover PostgreSQL or Workers: "Check your work" in `AGENTS.md` says when to run those too, and names the quicker parts. CI is in `.github/workflows/`.
A check hidden behind `|| true` or `continue-on-error` does not count as green.
