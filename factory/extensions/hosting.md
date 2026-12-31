---
name: Where it runs
does: is what communities use, so a mistake here reaches them
kind: service
---

# Where it runs

One codebase runs three ways: Cloudflare Workers with D1 and R2, Node.js with PostgreSQL or SQLite, and the offline field kit on Node.js with SQLite
(`docs/SPEC-V2.md` section 5).

- **Staging** is on Cloudflare: `docs/CLOUDFLARE-STAGING.md`.
- **Production** is still the Rails app on Heroku. The move to V2, and the way back, are in `docs/CUTOVER-RUNBOOK.md` (rollback: section 9).
- Rolling back the Worker's code does not undo database writes.

Putting anything live, on staging too, is for a person to decide.
