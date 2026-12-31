---
name: The check
does: says whether the project works, and is the only way into the main branch
kind: check
---

# The check

The command the project's instructions name for checking your work runs it here, and CI runs it again from a fresh copy. Red means no merge, whoever asks. A test
that fails now and then is a bug of its own: write it down, never run it again until it passes.

`npm run validate:ci` is that command. "Check your work" in `AGENTS.md` names the quicker parts, and the ones for PostgreSQL and Workers. CI is in `.github/workflows/`.
A check hidden behind `|| true` or `continue-on-error` does not count as green.
