# Terrastories API Production Readiness Roadmap (2026)

## Current milestone

**Milestone 1: shadow V1 with the V2 API.** Replay the public requests that the live Rails app receives against V2 and a private Rails instance, both loaded from one copy of its data, and compare the answers. Signed-in reads and writes are compared in a sandbox. V1 stays the only system communities use. This comes before the cutover in Phase 9 and does not replace any gate there. The definition, open work and exit criteria are in the tracking issue [#426](https://github.com/Terrastories/terrastories-api/issues/426). In that issue "V1" means the Rails app, not the Fastify V1 code in this repository.

## Status

**Current assessment: active migration / pre-production.**

Historical 2025 documents describe the Fastify TypeScript API as production-ready, but V2 introduces a Fastify-to-Hono migration and therefore needs a new production-readiness proof. Production readiness is a property of a specific revision and deployment configuration, not a permanent repository label.

Current baseline as of 2026-11-29:

- Hono V2 domain routes are on main; production and field-kit images use Hono (#285). Fastify is frozen legacy/development evidence, not a supported production writer. PR #132 is superseded.
- Launch profiles remain as specified in SPEC-V2 §5: Workers Free default/staging, Paid approved production option, Node self-hosted SQLite/PostgreSQL, and offline SQLite field kit. No profile is declared production-ready here.
- Merged implementation evidence: #307 OpenAPI/drift, #308 readiness/shutdown, #309 security headers, #312/#316 role/route coverage, #313 adversarial media, #314 sessions, #315 restore drills, #323 resilience, #324 observability. Remaining acceptance criteria are tracked in the reconciled issues; implementation evidence is not exact-profile release proof.
- Outstanding work includes the shadow run (#426), capacity/abuse evidence (#144/#295), a restore drill on deployed D1 and R2 (#136), and final release integration (#147). Staged CSV media (#282), orphan sweep wiring (#326) and PostgreSQL restore replay (#325) have since landed. This is not an exhaustive replacement for the gates below.
- #194 measured Workers Free authentication limits; client stretching passed. Preserve the approved protocol and profile-specific evidence.

Historical 2026-08-22 baseline:

- Issue #133 landed in PR #152 on 2026-08-21, restoring `validate:ci` as a terminating fail-closed aggregate gate, bounded deterministic test shards, zero-warning lint, separate source coverage, repaired compatibility scripts, and an expiring fail-closed dependency-audit baseline.
- PR #152's final candidate passed five consecutive complete CI workflows on one SHA without retries; the latest three satisfied #133's deterministic-baseline exit criterion. Its local evidence included 1,682/1,682 Vitest tests plus 18/18 workflow shell contracts.
- On that same candidate, API comparison passed 203/203 plus report generation, and Docker development/production builds, Compose base/dev/prod/field-kit validation, Docker integration, and user-workflow/data-sovereignty scenarios were green.
- PostgreSQL fresh/upgrade migration parity remains separately owned by #135. V2 does not depend on PostGIS, and SQLite migrations must not be run against PostgreSQL.
- Existing dependency debt remains tracked by #141; the audit baseline is explicitly expiring rather than silently accepting new advisories.

## Production definition of done

A Terrastories API revision is production-ready only when all of the following are simultaneously true:

1. The intended production transport is explicit and all public API contracts are tested against it.
2. All required tests are deterministic and green on the exact release revision.
3. Both first-class database targets — SQLite/D1-compatible behavior and PostgreSQL — prove shared schema, migration, repository, and portable spatial behavior. PostGIS is not a V2 dependency.
4. Authentication, authorization, community isolation, file isolation, and data sovereignty have comprehensive negative tests without reintroducing V1 scope that `SPEC-V2.md` explicitly removed.
5. Production sessions use durable database authority, survive restart, and work across instances where supported. Single-instance deployment does not permit in-memory or cookie-only authorization authority.
6. CI fails closed: no security, startup, canonical-contract, migration, or required test failure can be hidden by `continue-on-error`, `|| true`, or equivalent logic.
7. Production images start, become ready, serve real requests, and shut down gracefully in an automated test.
8. Backups and restores are tested from production-like data; schema changes have an explicit rollback/restore or expand-contract strategy.
9. Logs, metrics, traces, and alerts are sufficient to diagnose failures without exposing secrets or sensitive cultural data.
10. A staged/canary deployment passes automated smoke, migration, security, and rollback checks before broad rollout.

## Phase 0 — Stabilize the deterministic validation baseline (P0) — complete

**Goal:** make the canonical format/type/lint/test/build validation signal trustworthy before adding more migration surface.

**Status:** Completed by issue #133 / PR #152 on 2026-08-21 for the canonical deterministic validation baseline. Other CI hardening remains owned by later phases; in particular, Phase 6 still owns removing soft-fail masking from production-container startup and other required deployment/security checks.

### Work

- Fix or explicitly quarantine with tracked issues every reproducible full-suite failure. Do not silently exclude failing production-relevant tests.
- Repair/remove stale package scripts (`test:ci`, `test:compatibility`, `compatibility:report`) so every advertised command is executable.
- Add a single terminating `validate:ci` command that runs format check, type-check, lint, required test shards, and build.
- Make lint warnings actionable: fail on new warnings immediately; drive existing warnings to zero before production cutover.
- Replace noisy/debug logging in tests and production paths with structured logger calls and safe redaction.
- Split the long suite into deterministic CI shards by domain so each job has bounded runtime and useful failure output.
- Add a flaky-test policy: no retries as a substitute for fixing nondeterminism; record and track any temporary quarantine with owner and expiry.

### Exit gate

- Three consecutive canonical validation workflow runs on the same revision are green without retries.
- No stale/broken validation scripts.
- No unowned quarantined production tests.

## Phase 1 — Make canonical V2 behavior executable (P0)

**Goal:** prove the Hono migration rather than infer it from smoke tests.

### Work

- Build transport-neutral assertions from the approved V2 contract and the launch continuity scenarios in `SPEC-V2.md` Section 4. Issue #134 owns the harness and #145/#146 the domain cases.
- Execute canonical assertions against Hono. Fastify/Rails comparisons are optional discovery evidence; classify differences explicitly before they become V2 requirements.
- Map temporary/coexistence routes to approved V2 namespaces without making old route names or response shapes authoritative.
- Make unexpected V2 status, response-body, error-envelope, pagination, header/cookie, and content-type differences fail tests.
- Deliberately introduce a V2 mismatch to prove the harness fails closed.
- Add contract coverage for the thin Hono slice domains first — health, login, durable sessions, revocation, and the protected media read — then for each domain as it moves to Hono; Fastify-only route work is frozen (#193).
- Test route ordering for static routes vs `/:id` across every affected resource.
- Add real HTTP smoke tests against `@hono/node-server`, not only in-process `app.request()` calls.

### Exit gate

- Canonical V2 contracts pass against Hono for every migrated domain.
- Material legacy differences have explicit RETAIN/IMPROVE/ARCHIVE/DROP/DEFER dispositions; no required V2 outcome is omitted.
- Hono real-HTTP smoke tests pass.

## Phase 2 — Database and migration safety (P0)

**Goal:** prove production data can evolve without corruption or sovereignty violations.

### Work

- Add required PostgreSQL CI and a D1/SQLite-compatible CI path; shared database behavior must pass on both first-class targets.
- Run schema/repository/portable-spatial integration tests against both backends. Remove the legacy PostGIS bootstrap/verification/query branch and its dedicated test (`src/db/migrate.ts`, `src/db/index.ts`, `src/repositories/place.repository.ts`, `tests/db/postgis.test.ts`); V2 spatial behavior must remain portable application-level latitude/longitude logic.
- Establish the single logical relational schema/behavior contract in `SPEC-V2.md` Sections 6/8 on both targets. Dialect-specific Drizzle definitions/migrations are allowed; equivalent product semantics are mandatory.
- Replace Worker-incompatible dependencies on shared paths. Auth uses client-side password stretching (#184, measured by #194): no server-side password KDF on any profile. The browser stretches the password — Argon2id in WebAssembly for new passwords; recomputed bcrypt for legacy Rails `has_secure_password` hashes, wrapped and upgraded on login — and the server only computes SHA-256 and compares. Stretching thresholds live in `SPEC-V2.md` Section 7.
- Add migration tests for:
  - empty database -> latest;
  - previous release -> latest;
  - production-like fixture/snapshot -> latest;
  - idempotency where applicable;
  - constraints, indexes, foreign keys, defaults, timestamps, and portable latitude/longitude spatial behavior.
- Add data invariants for community IDs, ownership, file ownership, join tables, and canonical fields and retained legacy relationships.
- Implement the lossless Stage-1 Rails PostgreSQL/ActiveStorage source adapter emitting the portable bundle contract and accounting for every source row and stored byte payload. The Fastify V1 PostgreSQL-or-SQLite adapter is DEFER per `SPEC-V2.md` Section 10 until a named deployed installation holding community data is identified; its mapping contracts remain specified there.
- Drill the final cutover boundary as a maintenance-window read-only cutover only (#197); there is no low-downtime change-journal path.
- Imports must fit D1 batch and daily write limits on Workers Free (#194).
- Require expand-contract migrations for risky changes: add/backfill/read-switch/remove rather than destructive one-step changes.
- Build automated backup + restore verification with checksums/counts and selected semantic invariants.
- Define RPO/RTO targets and prove them in a restoration drill.

### Exit gate

- PostgreSQL and D1/SQLite-compatible migration suites are mandatory and green for shared schema behavior.
- The Rails source-profile capture plus its canonical destination transform passes losslessness, checksum, archive, and cutover-boundary gates. The deferred Fastify V1 profile passes the same gates when re-activated.
- Restore drill succeeds from a production-like backup with documented timing and integrity checks.
- Every pending schema change has a reviewed migration and rollback/restore plan.

## Phase 3 — Authentication and session productionization (P0)

**Goal:** make auth safe across restarts, replicas, hostile inputs, and real browser behavior.

### Work

- Replace Hono `MemorySessionStore` with opaque cookie identifiers backed by authoritative D1, PostgreSQL, or local SQLite state under `SPEC-V2.md` Section 7. Memory is dev/test-only; KV may cache but cannot authorize. Prove current authorization after revocation, disablement, and role/community changes, including D1 replication/session-read behavior.
- Add tests for process restart, multi-instance access where applicable, concurrent sessions, logout-one-session, expiry, tampered cookies, key rotation, disabled users, and role/community changes during an active session. Explicitly prove field-kit database-backed session behavior, local recovery/revocation semantics, and restart behavior while fully offline.
- Define session-secret rotation with overlap and emergency revocation procedures.
- Review cookie flags for production (`Secure`, `HttpOnly`, `SameSite`, domain/path, lifetime).
- Replace wildcard CORS with an environment-validated allowlist. Never combine permissive wildcard behavior with credentialed production requests.
- Enforce the V2 session model (#184): sessions re-read the user on every request; 12-hour idle expiry by default with opt-in 60-day device sessions; admin-issued one-time codes and first-admin recovery codes (#188).
- Add mandatory durable rate limits (D1 on Workers) to login, registration, password reset/recovery, uploads, and expensive spatial/search endpoints.
- Add CSRF protection or prove why the chosen cookie/API architecture does not require it for each state-changing browser flow.
- Ensure auth errors are consistent and do not leak user existence or sensitive internals.

### Exit gate

- Restart/multi-instance session tests pass.
- Security review has no open high/critical auth findings.
- Production CORS/cookie/CSRF/rate-limit configuration is explicit and tested.

## Phase 4 — Indigenous data sovereignty and cultural-protocol guardrails (P0)

**Goal:** make sovereignty protections invariants, not route-by-route conventions.

### Work

- Build a reusable authorization matrix covering the V2 roles defined by the canonical spec (anonymous/public behavior plus viewer, member, editor, admin, and super-admin) across communities, driven by the `SPEC-V2.md` Section 6.4a place/speaker decision table (#190) and running behind a transport-neutral Request→Response adapter (#162).
- For every protected community-data endpoint, add cross-community negative tests and super-admin data-sovereignty restriction tests. Include private-community viewer access, story audiences, disabled communities, and indirect administrative privilege escalation under `SPEC-V2.md` Sections 6.2/7.
- Test list/search/stats/export/file endpoints for indirect leaks, not only direct `GET /:id` routes.
- Add property/invariant tests asserting a principal from community A cannot observe community B data unless the contract explicitly permits public data.
- Validate V2 public/private and community-ownership behavior consistently in nested relations, search, public API, files, and metadata; do not reintroduce elder-only/cultural-metadata scope removed by the V2 spec.
- Ensure audit logs capture security-relevant administrative actions under the content-free audit contract in `SPEC-V2.md` Section 7 (actor/community/action/resource IDs and outcome; network metadata only on authentication and security events with bounded retention).
- Keep export always available to community admins, including while the community is disabled, and complete erasure including backups within the per-profile bound of SPEC-V2 Section 7: 30 days from the request on Workers Free and self-hosted/field kit, 30 days from live-deletion completion (31 days worst case) on Workers Paid (#187).
- Add a release-blocking sovereignty suite independent from general unit coverage.

### Exit gate

- 100% of cultural-data route families are represented in the authorization matrix.
- No cross-community or super-admin cultural-data leak in automated adversarial tests.

## Phase 5 — File and media hardening (P0/P1)

**Goal:** safely handle the highest-risk untrusted input surface.

### Work

- Enforce upload size, MIME sniffing, extension/content agreement, allowed media types, filename normalization, and path traversal prevention.
- Add malformed multipart, oversized request, decompression/image-bomb, corrupted image, and unsupported media tests.
- Ensure community ownership is checked on metadata, download, transformed variants, and deletion.
- Test interrupted writes and cleanup of partial/orphan files.
- Define production storage durability, backup, retention, and migration semantics. Storage topology (#195): R2 free tier for the hosted profile — 100 MB per request, multipart/presigned uploads above that — and local filesystem for Node profiles.
- Keep local filesystem storage mandatory for the offline field-kit profile and supported for the canonical self-hosted Node.js profile; document its single-host constraints, durability expectations, and restore procedures. Any separately approved multi-instance self-hosted topology must use shared/durable storage without weakening field-kit local-filesystem support.

### Exit gate

- File security suite is mandatory and green.
- Production storage topology and backup/restore behavior are proven.

## Phase 6 — CI/CD and supply-chain guardrails (P0/P1)

**Goal:** ensure a green check really means a releasable revision.

### Work

- Remove soft-fail logic from required security and container startup checks.
- Make dependency audit blocking at an agreed severity; use an explicit reviewed allowlist with expiry for exceptions.
- Add secret scanning to CI and pre-commit/pre-push where practical.
- Add dependency review for PRs and automated update policy.
- Pin critical GitHub Actions to immutable commit SHAs where appropriate.
- Generate an SBOM and provenance/attestation for release images.
- Scan the built production image for known vulnerabilities.
- Make production container tests assert process liveness and `/health`/readiness rather than merely invoking `docker run`.
- Add branch protection requirements for the production gates.

### Exit gate

- No required check can pass after its underlying command failed.
- Release artifact has vulnerability scan, SBOM, and traceable source revision.

## Phase 7 — Runtime reliability and observability (P1)

**Goal:** make failures detectable, diagnosable, and recoverable in low-connectivity deployments.

### Work

- Separate liveness and readiness endpoints. Readiness must fail when required DB/storage dependencies are unavailable.
- Capture the Hono server handle and close it during graceful shutdown; test SIGTERM behavior and in-flight request draining.
- Add structured JSON logging with request IDs and redaction.
- Name the observability sink (#193): Node profiles (self-hosted VM image and field kit) write structured JSON logs to local rotated files plus a local metrics endpoint — no external service; the hosted profile uses Cloudflare's built-in Workers logs on the Free plan (quota to be verified at release). No sensitive community data leaves the deployment.
- Define metrics for request rate/error/latency, auth failures, DB pool, migration status, file operations, session store, and resource saturation.
- Add alert thresholds and runbooks for DB unavailable, storage unavailable, elevated 5xx, backup failure, disk pressure, and migration failure.
- Ensure monitoring can operate locally/offline for field-kit deployments and does not require exporting sensitive community data.
- Add disk-full, DB-restart, storage-error, and process-restart resilience tests.

### Exit gate

- Operators can identify and recover from defined failure scenarios using documented runbooks.
- Graceful shutdown and dependency-failure tests pass.

## Phase 8 — Performance, capacity, and abuse testing (P1)

**Goal:** replace historical performance claims with reproducible release benchmarks.

### Work

- Create versioned load scenarios for reads, writes, auth, search, spatial queries, and uploads.
- Benchmark both PostgreSQL and D1/SQLite-compatible paths with production-like indexes and data volume; spatial scenarios must use the portable V2 implementation.
- Track p50/p95/p99 latency, throughput, error rate, CPU, memory, DB connections, and disk/storage behavior.
- Add large-dataset tests for pagination and spatial bounding/near queries.
- Test rate-limit behavior and resource exhaustion under abusive patterns.
- Define separate capacity profiles for server deployments and constrained field kits.

### Exit gate

- SLOs and capacity limits are documented and reproducible from CI/staging scripts.
- No unbounded query/upload path can trivially exhaust the deployment.

## Phase 9 — Staging, canary, rollback, and release evidence (P0 for launch)

**Goal:** make production deployment reversible and evidence-based.

### Work

- Staging per #147 (#193): ephemeral docker-compose in GitHub Actions on the exact image digest (Node + PostgreSQL and network-blocked Node + SQLite), plus a Workers Free staging deployment for the hosted profile; one VM image serves self-hosted and field kit. Cloudflare Containers staging is off the table because it needs Workers Paid (#184). SQLite-compatible query tests do not replace actual Workers/D1/R2 adapter evidence.
- Seed anonymized/representative data, including multilingual, public/private, and cross-community isolation cases within V2 scope.
- Run migration, contract, sovereignty, file-security, load-smoke, and backup/restore suites against each applicable profile.
- Deploy immutable, traceable artifacts: image digest for containerized Node deployments and an immutable Worker deployment/version identity for Cloudflare.
- Add canary/pilot rollout with health/error/latency gates and a documented abort threshold where the deployment platform supports it.
- Rehearse application rollback and database restore/forward-fix paths appropriate to D1, PostgreSQL, and field-kit SQLite.
- Generate a release evidence bundle: commit SHA, artifact/deployment identity, migration version, test results, security scan, SBOM/provenance where applicable, backup verification, reviewer sign-off, and known accepted risks.

### Exit gate

- Staging passes the complete production gate on the exact release artifact.
- The #199 persona-based QA script passes on every launch profile as a release gate (#199, #147).
- Rollback/restore rehearsal succeeds.
- Every launch continuity scenario in `SPEC-V2.md` Section 4 passes against named API/frontend/public-client revisions and migrated representative data. #147 owns the evidence, frontend-owner assignments, and community approval.
- Cold-start browser/server tests with internet blocked prove local maps/assets/media, login, editing/import, recovery, and restart; external links have the documented offline state.
- Pilot/community deployment has explicit human approval of workflow/runtime/archive dispositions before wider rollout. Successful archive checks alone do not approve loss of a usable capability.

## Recommended execution order

1. **Baseline trust:** Phase 0.
2. **Hono foundation and three-profile gate (#193):** the thin Hono slice (health, login, durable session, revocation, one protected media read) has landed on `main` (PR #132 closed and superseded); subsequent V2 domain slices are on `main`. The remaining gate is the SPEC-V2 Section 13 three-profile feasibility proof on real Workers Free + D1 + R2, Node, and disconnected Node+SQLite. Fastify freeze: no new Fastify-only route work (#162, #177, #160 merged).
3. **Contract harness:** #134, then #145/#146 domain cases with Rails-parity schema normalization (Phase 1).
4. **Data safety:** Phase 2 — #137/#140, Rails Stage-1 capture (#164) and Stage-2 transform, then #136. Stage-1 capture is schema-independent and may land whenever ready, but it is not ahead of the transport on the critical path.
5. **Auth/session + sovereignty:** Phases 3 and 4 in parallel where independent.
6. **Files + CI supply chain:** Phases 5 and 6.
7. **Operations + performance:** Phases 7 and 8.
8. **API-readiness gate and release:** #199 persona QA, then #147 with frontend continuity and community approval (Phase 9).

Do not release V2 or cut over a Rails community before Phases 0-4 and the relevant Phase 5/6 P0 items are complete.

## Suggested issue/PR slicing

Keep changes reviewable and independently verifiable. A practical sequence is:

1. CI truthfulness + broken scripts.
2. Full-suite stabilization/test isolation.
3. Canonical V2 contract harness with optional legacy comparisons.
4. Hono canonical contracts and legacy dispositions domain-by-domain.
5. Mandatory dual-backend CI for D1/SQLite-compatible behavior and PostgreSQL.
6. Migration/restore test harness.
7. Durable database-backed Hono sessions, cookie hardening, local recovery, and restart/multi-instance tests.
8. CORS/cookie/CSRF/rate-limit hardening.
9. Sovereignty authorization matrix + adversarial tests.
10. File/media hardening.
11. Container/startup/shutdown/readiness hardening.
12. Supply-chain/SBOM/image scanning.
13. Observability/runbooks/failure injection.
14. Load/capacity suite.
15. Explore read adapter (#198) so the existing Explore client can read V2 before frontend work starts (#185).
16. Persona QA script (#199): the API-readiness gate for frontend work (#185).
17. Staging/canary/release-evidence automation.

Every PR should run the Terrastories `pr-cycle` skill and must leave the repository's production-readiness evidence stronger than it found it.
