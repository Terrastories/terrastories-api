# Terrastories API — Agent Guidelines

This file is the repository-wide execution contract for coding agents. Provider-specific entrypoints such as `CLAUDE.md` must point here rather than duplicate these rules.

## 1. Read the source of truth first

**Current milestone:** Milestone 1, shadow the live Rails app with the V2 API. Its goal, open work and safety rules are in issue [#426](https://github.com/Terrastories/terrastories-api/issues/426).

Before planning, editing, reviewing, or implementing an issue:

1. Read `docs/SOURCE-OF-TRUTH.md`.
2. Read the governing sections of `docs/SPEC-V2.md`.
3. For Hono contract work, consult the relevant routes in `docs/V2-ROUTE-REGISTRY.md` and gates in `docs/CONTRACTS.md`.
4. For production-hardening/release work, read the relevant part of `docs/PRODUCTION-READINESS-ROADMAP-2026.md`.
5. Read the complete GitHub issue/PR and current code/tests.

The canonical product/architecture specification outranks roadmaps, issues, code, tests, Fastify V1, and legacy Rails behavior. If they conflict, do not silently normalize the conflict: resolve the spec relationship before implementation.

### Non-negotiable V2 invariants

- Hono is the target HTTP framework for Cloudflare Workers and Node.js.
- The same application must support three first-class deployment modes:
  - Cloudflare Workers + D1 + R2;
  - Node.js + PostgreSQL + local/self-hosted storage;
  - Node.js + SQLite + local filesystem for offline field kits.
- D1/SQLite and PostgreSQL are equal first-class database targets for shared behavior.
- V2 has one canonical logical relational schema/behavior contract. Dialect-specific definitions/migrations are allowed when tooling requires them, but product semantics may not drift between SQLite/D1 and PostgreSQL.
- Shared schema/query behavior must remain SQLite-compatible. PostgreSQL-specific behavior must not become the product contract.
- PostGIS/database-specific spatial extensions are a V2 non-goal. Spatial behavior uses portable latitude/longitude logic unless the canonical spec is explicitly amended.
- V2 preserves established user-visible Terrastories capabilities and community data; it does **not** target Rails/Fastify wire, route, response-shape, schema, or implementation compatibility.
- When legacy/V1 behavior or data is encountered, classify it as RETAIN, IMPROVE, ARCHIVE, DROP, or DEFER according to `SPEC-V2.md`. Data-bearing source fields may never be silently dropped.
- Legacy migration from Rails or a deployed Fastify V1 installation must achieve zero unintended data loss: every source row, relationship, attachment, field, and stored byte payload is mapped/transformed or retained in the restricted migration archive with machine-readable disposition evidence. Rails is the launch migration source; the Fastify V1 source profile is DEFER until a named deployed installation holding community data is identified (`docs/SPEC-V2.md` Section 10).
- V1 scope creep removed by V2 must not be reintroduced indirectly: no elder role/elder-only restrictions, elder speaker status, cultural-significance metadata, community cultural settings, story-place cultural context, or removed cultural-restriction schema unless the spec is deliberately amended.
- Community data isolation and Indigenous data sovereignty are mandatory. Super admins may manage system-level users/communities but cannot gain access to protected community content merely because they are privileged administrators.
- Field-kit functionality must remain fully usable offline without runtime cloud dependencies.
- Released V2 contracts, not Rails/Fastify contracts, are the backward-compatibility baseline for future V2 changes.

## 2. Spec-drift preflight

For every non-trivial task, record:

1. Governing spec section(s).
2. Whether the issue/plan/code conflicts with them.
3. Impact on D1/SQLite, PostgreSQL, and field-kit portability.
4. If legacy/V1 behavior or data is involved, its RETAIN/IMPROVE/ARCHIVE/DROP/DEFER disposition and user/data impact.
5. The observable tests/evidence required to prove completion.

Use `.agents/skills/spec-guard/SKILL.md` when the task touches architecture, deployment, database behavior, sovereignty, scope, migration/data preservation, or when any conflict is suspected.

Verdicts are:

- `ALIGNED — READY`
- `ALIGNED — BLOCKED`
- `SPEC DECISION REQUIRED`

Do not implement source changes under `SPEC DECISION REQUIRED`.

## 3. Repository structure

- `src/routes/`: Hono V2 route handlers and retained Fastify V1 legacy handlers. Fastify-only feature work is frozen; Fastify is not a supported production writer of a V2 database.
- `src/hono-app.ts` and `src/hono-server.ts`: V2 application and Node production runtime; `src/server.ts` is the legacy Fastify development entrypoint. Workers use the V2 application with platform adapters.
- `src/services/`: business logic.
- `src/repositories/`: data access.
- `src/db/`: Drizzle database setup, schemas, migrations, seeds.
- `src/shared/`: middleware, schemas, session/config utilities, types.
- `tests/`: unit, integration, comparison/contract, security, production, and DB tests.
- `.agents/skills/`: repository-owned repeatable agent workflows.
- `docs/`: only canonical/current project context and active plans.

Keep Route → Service → Repository → Database separation. Avoid business logic in transport handlers and direct ad-hoc DB access from routes.

## 4. Work safely in a multi-agent repository

- Inspect the current branch/worktree and existing changes before editing.
- Never overwrite, reset, stash, clean, stage, commit, or delete unrelated user/agent work.
- Prefer an isolated worktree/branch for each implementation issue.
- Respect issue readiness labels:
  - `status:ready`: safe to start from its documented base;
  - `status:blocked`: prerequisite/base dependency must be satisfied first;
  - `status:needs-decision`: no implementation until the decision is resolved.
- Hono work builds on the current V2 implementation on `main`; do not revive closed PR #132. Check merged PRs and existing tests before implementing any open roadmap issue; an open issue or old blocked label alone does not establish missing work. Preserve outstanding acceptance criteria and distinguish implementation from profile-specific release proof.
- Stage intentional files explicitly. Do not use broad staging that captures unrelated work.
- Perform irreversible actions through the scope guard: `npm run scope -- merge --ref N --head <reviewed-sha>` or `npm run scope -- close-issue --ref N`. For `merge` the guard resolves the target PR's real linked issues (closing refs + body); for `close-issue` the issue's own number is the reference. It blocks if any reference is outside the active goal's allowed set. Merge/close need a human terminal grant, and the guard performs the `gh` call itself. For `pr-create`/`push-feature`/`push-main` the guard only returns an allow/deny decision — you still run the command. If the guard blocks, stop and report; do not look for a workaround. The TTY grant is a guardrail against accidental drift, not a hard boundary against an agent sharing your OS account. See "Scope guard" below.

### Ask first

These wait for a person's explicit yes:

- merging a PR, closing an issue or pushing to `main`. After a yes, only a person runs the scope guard's `allow`, never an agent;
- deploying to or changing staging or production, including DNS, bindings and secrets;
- deleting data, buckets, databases or backups, and any destructive migration;
- reading from or writing to a real community's data outside an approved rehearsal;
- spending money or moving to a paid plan;
- changing who has access, required CI checks, or a product decision in `docs/SPEC-V2.md`.

Goes without asking: reading, terminating tests, builds, and edits on your own branch.

### Scope guard

The scope guard keeps an agent's irreversible actions tied to the active goal. Scope lives in `$(git rev-parse --git-dir)/scope.json` (per-worktree) and holds the tracking issue, goal, allowed issues, human grants, and agent acks.

```bash
npm run scope -- start --issue 328 --goal "housekeeping runbook" --ref 338 --ref 339
npm run scope -- status
# merge resolves the real refs of the PR, needs a human grant, and gh merges only if the head still matches
npm run scope -- merge --ref 338 --head <reviewed-40-char-sha>
# allow is a human-only speed bump that needs a TTY, not a hard boundary
npm run scope -- allow --action merge --ref 338
# pr-create is reversible: decision only, agent runs gh
npm run scope -- pr-create --ref '#338' --ack "reason"
```

In a shell, always quote `'#338'`: an unquoted `#` starts a comment and drops the rest of the line.

Allowed set = tracking issue + its sub-issues + `#N` checklist items + explicit `--ref`s. References are keyword-anchored (`Closes/Refs/Part of/Scope: #N`), branch-name (`type/326-slug`), or commit trailers; bare `#N` mentions do not count. Any error or missing scope fails closed (blocks). The guard is deterministic by design; do not replace its decision with an LLM judgment.

## 5. Development loop

For non-trivial code changes use TDD where practical:

1. Reproduce/encode the expected behavior in a focused failing test.
2. Implement the smallest correct change.
3. Run the focused test in terminating mode.
4. Refactor without changing behavior.
5. Run broader relevant gates.
6. Re-read the issue/spec acceptance criteria before declaring completion.

Do not weaken, skip, exclude, or convert a production-relevant failing test into retries just to obtain green CI. Temporary quarantine requires a tracked issue, owner, rationale, and expiry.

## 6. Validation commands

Autonomous/CI work must use terminating test commands, not Vitest watch mode.

Typical gates:

```bash
npm run validate:ci
npm run test:coverage
npm run test:compatibility
```

Run the smallest affected terminating test set first, then the broader required suite. Issue #133 landed in PR #152: `npm run validate:ci` is the canonical terminating aggregate gate, `npm run validate` is its alias, and `npm run test:ci` executes the bounded deterministic full-suite shards. Coverage and API comparison remain separate gates so neither can hide full-suite failures. Do not treat a configured script as proof unless it actually completes successfully on the revision being reviewed.

### Check your work

Always run `npm run validate:ci` before you call a change done. Two parts of it use the V2 app with throwaway SQLite data and take a few minutes each, so you can run them while you work:

- `npm run walkthrough:sqlite` starts the Hono app on a free loopback port and walks every persona through it, refusals included ([`docs/WALKTHROUGHS.md`](docs/WALKTHROUGHS.md)).
- `npm run qa:personas:sqlite` reaches every registered Hono endpoint and holds the cross-community denials. It also runs the legacy Fastify journeys, so read which stack failed.

Working means: every test passes and the command exits 0. `validate:ci` does not cover everything:

- a change to shared database behavior, or to PostgreSQL migrations or its driver, also needs `test:db:postgres`, `test:postgres:suites` and `qa:personas:postgres`;
- a change that reaches Workers, D1 or R2 also needs `walkthrough:workers` and `qa:personas:workers`.

A new or changed V2 route gets its own step in the walkthrough and the persona QA. When a check fails, fix the cause; never skip, delete or loosen it.

### API migration/contracts

- Hono smoke tests are necessary but not sufficient.
- The canonical fail-closed V2 contract suite is the destination oracle.
- During Fastify/Hono coexistence, shared assertions may execute against both transports to expose regressions or unclassified behavior, but Fastify output is not normative merely because it exists.
- Every material legacy/V1 behavior encountered must be classified under `SPEC-V2.md`; do not preserve stale behavior simply because an old test expects it.
- Unexpected divergence from the **approved V2 contract** in status/body/error/header/cookie/pagination/content-type behavior must fail.
- Once V2 is released, OpenAPI/contract compatibility checks protect released V2 clients; intentional breaking V2 changes require explicit versioning/deprecation/migration documentation.

### Database/schema/migrations

For shared DB behavior, evidence from only one backend is insufficient.

Require appropriate D1/SQLite-compatible **and** PostgreSQL evidence for:

- shared repository/query semantics;
- fresh/upgrade migrations;
- constraints, indexes, defaults, foreign keys, transactions, timestamps, ordering/pagination, null/unique behavior;
- data preservation;
- portable spatial behavior.

Never add PostGIS to satisfy an old test or historical document. Risky/destructive migrations require expand-contract or an explicit tested backup/restore/forward-fix strategy.

For legacy-to-V2 migration tooling, use the actual source-profile contract: Rails schema/ActiveStorage relationships for Rails, or the pinned Fastify V1 Drizzle schema/migrations and configured PostgreSQL-or-SQLite/File-storage semantics for Fastify (the Fastify profile is DEFER per `docs/SPEC-V2.md` Section 10 until a named deployed installation is identified). FactoryBot values and conversion through another source dialect are insufficient. Prove every source row/column/relation/attachment/stored object is mapped, transformed, or archived; never make a stricter V2 constraint pass by inventing historical provenance.

### High-risk surfaces

Auth, sessions, files/media, imports, migrations, community isolation, public/private visibility, exports, and super-admin boundaries require negative/adversarial tests as well as success paths.

At minimum consider:

- unauthenticated/unauthorized requests;
- cross-community access and indirect leaks via lists/counts/metadata/files;
- session expiry/revocation/tampering/restart behavior;
- file MIME/size/path/content hazards and ownership;
- migration truncation, nullability, orphan relations, duplicate identifiers, attachment/checksum mismatch, interrupted writes, and reruns;
- secrets/session IDs/protected content absent from logs/errors;
- dependency outage/failure behavior where relevant.

## 7. CI and PR evidence

Required gates fail closed. A check masked by `continue-on-error`, `|| true`, `|| echo`, retries-only behavior, or a diagnostic that merely prints mismatches is not green evidence.

Dependency-audit baselines are inventories of explicitly accepted debt, not a place to absorb newly published advisories for convenience. A new advisory must fail closed. Trace the exact dependency path and prefer, in order: removing an unused dependency, applying a compatible fixed version, or performing a justified upgrade. Do not widen the baseline for a fixable advisory merely to restore green CI.

For a full PR lifecycle use `.agents/skills/pr-cycle/SKILL.md`.

Merge readiness is bound to an exact PR head SHA and current base-tip SHA. Any new push or base movement invalidates prior review/readiness evidence.

Never merge unless the user explicitly authorizes merge. A request for a PR cycle authorizes fixes/reviews/pushes, not merge by itself.

An authorized merge is not the end of validation when the target branch runs post-merge checks. Verify the exact resulting target-branch commit and its required workflows. If `main` becomes red, pause the merge queue and repair the failure before advancing another PR; first determine whether the failure is a code regression or a newly changed external condition such as a dependency advisory.

### Second review

A second agent, in a fresh session that did not write the change, reviews every change before it merges, small fixes included. End your last message with `Reviewed by: ...` or `Not reviewed`. The mechanics are in the PR-cycle skill.

Most worth catching: community data leaking through lists, counts, metadata or files; super admins reaching protected content; SQLite and PostgreSQL drifting apart; data lost in migration; secrets or session IDs in logs; gates that do not fail closed. Do not report formatting that Prettier and ESLint own.

### Operator notifications

Important autonomous PR lifecycle transitions must be surfaced out of band through the configured Terrastories Hermes/Signal profile, not only reported inside the coding session. The PR-cycle skill owns the exact destination, invocation, message, deduplication, and failure-handling mechanics.

Notify on merge readiness, confirmed authorized merge, genuine human intervention that blocks autonomous progress, and important regressions that invalidate readiness or make the target branch red. Ordinary merge authorization already represented by a `MERGE-READY` alert is not a second human-action event.

Notification transport failure does not change the engineering truth of CI, review, or merge readiness and must never be hidden by weakening those gates. Record failures visibly and never claim delivery without a successful Hermes result.

## 8. Documentation/change control

Keep durable context small and single-owned:

- `docs/SPEC-V2.md`: canonical product/architecture contract.
- `docs/SOURCE-OF-TRUTH.md`: authority/navigation/change-control rules.
- `docs/V2-ROUTE-REGISTRY.md` and `docs/CONTRACTS.md`: route inventory and contract gates.
- `docs/PRODUCTION-READINESS-ROADMAP-2026.md`: current hardening/release plan.
- `AGENTS.md`: repository execution rules.
- repository skills: narrow repeatable workflows.
- `factory/`: the roles and notes [OpenFactory](https://github.com/AgentlyLabs/openfactory) reads. This file wins where they differ.
- `README.md` / `CONTRIBUTING.md`: human-facing orientation only.

Do not add completion reports, session diaries, duplicate roadmaps, provider-specific instruction copies, or historical review summaries to the repository. Git history and GitHub issues/PRs already preserve that history.

Feature-specific operator documentation may live beside a migration/deployment tool when required to run it safely and does not duplicate the canonical product contract.

If a canonical product decision changes, update `SPEC-V2.md` (or an explicitly accepted amendment/ADR) and downstream active plans/issues in the same change. An issue alone is not a spec amendment.

### Principles

`docs/SPEC-V2.md` owns these. Read the section before a change that touches it.

#### Product

Sections 1, 2 and 4. Geostorytelling for Indigenous and local communities. Keep what people can do today and lose none of their data.

#### Design

Section 9. The API contract is the interface; this repository has no UI. Keep it small, explicit and versioned.

#### Security

Section 7. Community isolation and data sovereignty come first, also against privileged administrators. Fail closed.

## 9. Learning capture

At the end of substantial implementation/PR work, run an explicit self-improvement checkpoint and capture only durable recurring lessons in the smallest appropriate owner:

- architecture/product intent → canonical spec/approved ADR;
- repository-wide execution invariant → `AGENTS.md`;
- repeatable workflow → narrow `.agents/skills/*` skill;
- deterministic mechanics → script/test/config;
- feature-specific context → issue/PR, not permanent project instructions.

When a person corrects you, a review finds a real problem, or a check fails for a reason you should have known, add the missing fact to the file that owns it, in the same PR unless that PR is already verified.

Do not destabilize an already verified implementation PR merely to record meta-process learning. The exact reviewer-evidence, merge-state, follow-up-change, and cleanup mechanics are single-owned by `.agents/skills/pr-cycle/SKILL.md`; keep repository-wide guidance here at the invariant level. A checkpoint may legitimately produce no change when there is no reusable lesson.

Configured mechanisms prove only that they exist. Claim a guardrail is effective only when task-linked evidence shows it ran and passed.
