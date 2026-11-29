# Phase 1 — historical migration plan

**Retired as an active implementation plan (2026-11-29).** Hono V2 is on main. The original thin-foundation instructions describe superseded authentication, media and runtime behavior; do not implement from them. [Original plan at pinned revision](https://github.com/Terrastories/terrastories-api/blob/38a664b0de7f58b4107b8b89ea447b53aa7a9b4d/docs/PHASE-1-PLAN.md).

Use [SPEC-V2](SPEC-V2.md), [route registry](V2-ROUTE-REGISTRY.md), [contract harness](CONTRACTS.md), and [production roadmap](PRODUCTION-READINESS-ROADMAP-2026.md). Outstanding proof remains with #145, #146 and #147 and their related issues. This retirement is not a declaration that the exit gate has passed.

## Hono-specific invariants

- Register static routes such as `/search`, `/stats`, and `/near` before `/:id` routes.
- Parse a request body once and validate the parsed value once.
- Cookie signing/session semantics must be explicit and contract-tested.
- Web `Request`/`Response` and multipart behavior must satisfy the canonical V2 contract.
- Dev/test routes must be impossible to expose unintentionally in production.
- Community identity and authorization must come from explicit actor/tenant context where possible, not repeated caller-supplied tenant identifiers.

## Phase 1 exit gate

Phase 1 is complete only when, on the exact merge candidate:

1. The deterministic baseline owned by #133 is trustworthy.
2. The fail-closed contract harness owned by revised #134 proves canonical V2 behavior and detects deliberate test mismatches.
3. All in-scope Hono route families have a documented disposition against `SPEC-V2.md`; no route is accepted merely because it matches Fastify.
4. Removed V1 scope is absent from the V2 destination and any data-bearing legacy values are handled by the migration contract rather than runtime compatibility fields.
5. Auth/data-sovereignty and file negative paths are covered.
6. Hono real-HTTP startup/request behavior passes.
7. Required type, lint, format, test/coverage, and build gates are green without masked failures.
8. `/api/v1` remains intact for temporary coexistence until an explicitly approved cutover.
9. The merge candidate remains consistent with `SPEC-V2.md` and the production-readiness roadmap.

