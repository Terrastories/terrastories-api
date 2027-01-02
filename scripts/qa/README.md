# Persona QA

See [`docs/CONTRACTS.md`](../../docs/CONTRACTS.md) for how `canonical-v2` vs
`legacy-v1` contract classes work, how to add canonical contract cases, how
released-V2 breaking changes are recorded, and where legacy differences receive
their `SPEC-V2.md` dispositions.

Run the isolated SQLite acceptance wrapper with:

```sh
npm run qa:personas:sqlite
```

which is `vitest run tests/scripts/qa/ --maxWorkers=2`.
The PostgreSQL wrappers live in `tests/scripts/qa-postgres/` and the
Workers wrapper in `tests/scripts/qa-workers/`, outside that glob, so this
job never touches PostgreSQL or workerd. The `qa:personas` CLI runs on
SQLite only; PostgreSQL runs go through `npm run qa:personas:postgres` and
Workers runs through `npm run qa:personas:workers`.

The CLI accepts an explicit fixture module so it never silently seeds a deployed
community:

```sh
npm run qa:personas -- --fixture ./scripts/qa/sqlite-fixture.ts
```

A second in-process fixture drives the Hono V2 app (foundation routes plus
the #198 Explore read adapter) the same way:

```sh
npm run qa:personas -- --fixture ./scripts/qa/hono-fixture.ts
```

`scripts/qa/hono-fixture.ts` calls the Hono app through `app.fetch` on an
isolated SQLite database with an in-memory storage adapter, and returns the
same shape (`routes`, `journeys`, `exclusions`, `handler`, `close`) plus
`sessionCookieName: 'ts_session'` — the runner tracks that cookie name for
the Hono stack instead of Fastify's `sessionId`. Its endpoint table is
derived from `app.routes` itself (all method-`ALL` registrations — `app.use`
middleware and any `app.all` handler alike; src registers no `app.all`
routes today — and `bodyLimit`'s duplicate login entry are dropped, and a
concrete-method route stays in coverage even on a wildcard path), so
registering a new concrete-method Hono route fails coverage until a journey reaches it or a
reviewed exclusion names it; today every Hono endpoint is reached and the
fixture excludes nothing. Journeys cover
anonymous Explore browsing (ruling #162
option A), session lifecycle for viewer, member, editor and community admin
(own-user profile without secrets, community-scoped media, logout/revoke
replay), super-admin boundaries, identical 401 bodies for wrong-password and
unknown-user logins, and the API-level field-kit persona (see below). Each withheld
Explore fixture fails exactly one gate: the restricted story/place and media
carry no other withholding property, the unevidenced story is public but
edgeless (hidden from the stories list by the evidence rule alone; story
show has no join requirement and serves it with empty relations), the
unknown-privacy story carries full evidence, and the foreign story/place/
media live in a second public community — visible on their own community's
Explore surface and, for media, to a foreign-community viewer persona on
`/v2/media` — so their 404s on this community's surfaces are community
scoping alone. An unrestricted file in the private community isolates the
Explore community-publication gate. The [#191 fail-closed cases](#191-fail-closed-cases)
extend the same one-fixture-one-gate set (members-only story,
deactivated-but-public community, explicit `publicStories=false` surface).
Member, editor, community admin and super_admin
also drive the Explore steps with a session cookie: the anonymous projection
never widens for an authenticated caller — member included, the persona whose
canonical role would grant the community audience. The Vitest
wrapper `tests/scripts/qa/hono.test.ts` runs inside
`npm run qa:personas:sqlite` and, when `QA_REPORT_PATH` is set, writes a
sibling report ending in `-hono.json` so parallel wrappers never race on one
file. `tests/scripts/qa/hono-http.test.ts` runs the exact same Hono journeys
over real Node HTTP (`createFixture({ transport: 'http' })` using
`@hono/node-server` on `127.0.0.1:0`), writing `-hono-http.json` when
`QA_REPORT_PATH` is set, and `tests/scripts/qa/hono-mismatch.test.ts` proves
the harness fails closed on deliberate status and body mismatches.

The SQLite fixture requires the normal test environment configuration. Vitest
supplies it through the repository test setup. For a deployed target, supply
`--base-url https://your-staging-host.example` and a fixture module that exports
`createFixture({baseUrl})`. That module must provision isolated QA data and return
`contract`, `routes`, `journeys`, optional reasoned `exclusions`, and an asynchronous `close`
cleanup function. The in-process form also returns a `handler(Request)`.
The SQLite fixture refuses an external `--base-url` because its database does not seed
a remote server. Never point a provisioning fixture at community production data.

Reports default to `qa-report.json`; use `--report PATH` to select another path.
Reports contain request paths and outcomes, without credentials or cookies.
Skipped personas do not count toward route coverage. Any failed assertion or
unreached route makes the command exit nonzero. A nonempty reason is required for
each explicitly excluded endpoint.

### Lifecycle, expiry and anonymous-denial journeys

These live in `scripts/qa/hono-journeys/` and run on every backend just before
`fresh_bootstrap`, which resets the database on PostgreSQL.
`content_lifecycle` takes image, audio and video from upload through publish,
exact and ranged reads, restriction, republishing and deletion.
`tenant_denials` has another community try the change, delete, upload-session,
account and account-recovery id routes, expects 404 and proves the target unchanged; the
acting account is otherwise allowed, so the community check is what refuses it.
`speaker_withdrawal` withdraws a speaker of a public story, expects anonymous,
viewer and member to lose the speaker, the relation and the photo bytes while the
story and the editor view stay, then reactivates and expects everything back.
`session_expiry` ages the
stored session row (idle, absolute, renewal). `anonymous_denied` expects 401
from every `/v2` route that is not in its explicit public list; those steps set
`coverage: false`, so they never count a route as reached.

### Field-kit persona (API level)

The Hono `field-kit` journey runs after `fresh_bootstrap` on the same fresh
installation (its own isolated in-memory SQLite, or a reset PostgreSQL
schema, with an in-memory byte store). `fresh_bootstrap` owns the bootstrap,
the 10 one-time recovery codes and the recovery-code redeem that sets a new
password; `field-kit` then logs in with that new password, checks
`recoveryCodesConfirmed`, uploads local media, previews and commits a places
CSV import with a local photo, and reads the imported media back through
`/v2/media/:id` by the file identity `/v2/places` lists, byte for byte. All
credentials and secrets are generated at runtime.

Not covered here, and still owned by #147 (with #185): the browser,
offline/disconnected behaviour and network-block proof. The separate
`field-kit-restart` journey closes and reopens the fresh install on SQLite only;
it is reported as skipped on PostgreSQL and Workers. On Workers `field-kit` runs against
the fresh workerd runtime (D1 `DB`, R2 `MEDIA`) through the fresh handler.
SQLite results do not establish PostgreSQL or Workers readiness.

## CI release gate

The `persona-qa-sqlite` job in `.github/workflows/ci.yml`, with check name
**Persona QA gate (SQLite)**, runs `npm run qa:personas:sqlite` on Node
22.20.0 with `QA_REPORT_PATH` set on every pull request and push to `main`.
The job uses no secrets and fails closed: any failed assertion or unreached
endpoint exits nonzero. The `qa-report.json` it produces is uploaded as the
`persona-qa-report` artifact, and its Hono `-hono` and `-hono-http`
siblings as `persona-qa-report-hono`, on every run, including failed ones, and a
missing report fails the upload step.

A maintainer must add **Persona QA gate (SQLite)** to the repository's
required status checks for `main` (Settings → Branches → branch protection).
That branch-protection change cannot be made from a pull request, so the
gate is advisory in CI until it is applied.

### #191 fail-closed cases

The Hono fixture seeds the V1 public-projection leaks as fail-closed cases on
every backend (SQLite, PostgreSQL 13, Workers D1 — one fixture, three
backends):

- A `privacyLevel 'members'` story with its own place and speaker edges,
  used by no visible story (so a projection leak of those edges changes the
  exact id sets instead of hiding inside rows the public story already
  evidences): absent from the stories list (exact id set, `meta.total`),
  absent from community-detail counts/points/filters (`storiesCount` pins the
  count a V1-style leak would inflate), and 404 by id for anonymous,
  member, editor, admin and super_admin personas (ruling #162 option A:
  Explore is a public surface; members-only content never appears there) —
  each of list, community detail and 404 asserted while authenticated for
  every one of those roles. Its place and speaker stay out of points,
  filters and place detail (404: its only association is the hidden story,
  §6.4a). V1's story service checked `isRestricted` but not `privacyLevel`.
- A community with `isActive` false but `publicStories` true (the schema's
  names for the SPEC §4/§6.1 lifecycle and publication flags), owning a fully
  evidenced public story, its own place/speaker and an unrestricted branding
  file: the communities list excludes it (exact slug set), and detail,
  stories, story, place and `/explore/media` under it are 404 — the lifecycle
  gate alone.
- The `publicStories=false` surface made explicit: stories, story and place —
  the private community's own fully evidenced, unrestricted public rows, so
  the 404s are the publication flag rather than cross-community id scoping —
  under the private community's slug are 404, alongside the existing detail
  and media 404s.
- #180 on Hono: story list rows and story detail assert the exact key sets
  fixed by `docs/EXPLORE-ADAPTER.md` with populated `title`/`desc` — never
  `{}`.
- Logging (#191: V1 logged story titles): the Hono app has no logging seam —
  `src/hono-app.ts` answers errors without logging anything and the Explore
  adapter logs nothing — so the **in-process wrappers only** (SQLite
  `tests/scripts/qa/hono.test.ts` and PostgreSQL
  `tests/scripts/qa-postgres/postgres-hono.test.ts`, through the shared
  `scripts/qa/output-capture.ts`) capture console methods and
  `process.stdout`/`process.stderr` writes during the journeys and assert no
  seeded story title, description, place or speaker name
  (`HONO_PERSONA_CULTURAL_STRINGS`) appears in any captured line. Speaker
  names are protected cultural data like story text; stream writes are
  captured because loggers such as pino bypass `console` entirely. The
  Workers wrapper runs the app inside workerd, where console output is out of
  process and is not captured.

## PostgreSQL 13

The same persona journeys — Fastify fixture and Hono fixture — also run
against PostgreSQL 13:

```sh
QA_POSTGRES_URL=postgresql://terrastories:...@localhost:5432/terrastories_test \
ALLOW_POSTGRES_TEST_RESET=true \
npm run qa:personas:postgres
```

The command runs the PostgreSQL wrappers listed in the
`qa:personas:postgres` script serially (`--maxWorkers=1
--no-file-parallelism`), because each wrapper resets and re-migrates the one
shared test database through `scripts/qa/qa-database.ts`. They include the
Fastify and Hono persona journeys, the revocation, outage and upload-race
wrappers, the import staged-media hold race, role matrix A
(`tests/scripts/qa-postgres/role-matrix-a-postgres.test.ts`, the same cases as
the SQLite matrix in `tests/hono/role-matrix-a.test.ts`) and the interview
place matrix of #494
(`tests/scripts/qa-postgres/interview-place-postgres.test.ts`, the same cases
as `tests/hono/interview-place.test.ts`). The persona
walkthrough (`scripts/walkthrough`, `docs/WALKTHROUGHS.md`) runs here too
(`tests/scripts/qa-postgres/walkthrough-postgres.test.ts`).
The persona journeys and expectations are identical to SQLite; only the
backend changes, so SQLite-only behaviour (collation, timestamps, booleans,
JSON) cannot hide a sovereignty leak. The hold-race wrapper (#282) runs two
concurrent import previews that declare the same staged upload: PostgreSQL is
the only backend where a second preview transaction can reach the hold while
the first one is open.

The wrappers run only under the dedicated gate: `qa:personas:postgres` sets
`QA_PERSONAS_POSTGRES=1`, and without that marker they skip with a reason —
so `qa:personas:sqlite`, which shares their directory, never touches
PostgreSQL even when `QA_POSTGRES_URL` is exported. The gate's target is
selected by `QA_POSTGRES_URL` (a dedicated variable on purpose: the
repository Vitest test environment pins `DATABASE_URL` to `sqlite::memory:`
inside every worker, overriding any outer value) with the same
`ALLOW_POSTGRES_TEST_RESET=true` reset guard and the same
dedicated-test-database restriction as the PostgreSQL database gate — only
bare `test` and `*_test`-suffixed names such as `terrastories_test` may be
reset; a `test_*` prefix is not allowed. When the gate is active but its
target is not ready — including a PostgreSQL URL without the guard, an
explicit operator intent — the wrapper fails closed instead of skipping
green or silently downgrading to SQLite. Reports are written as `-postgres`
and `-postgres-hono` siblings of `QA_REPORT_PATH`, so parallel wrappers
never race on one file.

The `persona-qa-postgres` job in `.github/workflows/ci.yml`, with check name
**Persona QA gate (PostgreSQL 13)**, runs this command on Node 22.20.0
against a `postgres:13` service whose database, server and job time zones
are deliberately non-UTC (`America/Sao_Paulo`), mirroring the PostgreSQL
database gate. The job uses no secrets and fails closed: any failed
assertion or unreached endpoint exits nonzero. Both dialect reports are
uploaded as the `persona-qa-report-postgres` artifact on every run,
including failed ones, and a missing report fails the upload step. A
maintainer must add **Persona QA gate (PostgreSQL 13)** to the repository's
required status checks for `main` together with the SQLite gate.

## Workers (workerd, D1, R2)

The same Hono persona journeys also run against the real Workers build:

```sh
npm run qa:personas:workers
```

`scripts/qa/workers-fixture.ts` bundles `src/worker.ts` (behind a gateway
that injects the password verifier and adds no routes) with the same esbuild
and Miniflare steps as `tests/hono/worker.test.ts` (`tests/helpers/
worker-runtime.ts`), executes it in workerd with the D1 `DB` and R2 `MEDIA`
bindings of the Workers Free profile, applies the repository's SQLite
migrations to D1 through the binding, seeds through
`drizzle-orm/d1` over `mf.getD1Database('DB')` and stores media bytes with
`bucket.put` over `mf.getR2Bucket('MEDIA')` under the keys the worker reads
back. The runner's handler rebuilds each request as a
`dispatchFetch(url, init)` call — a Node-global `Request` object is a
foreign realm to Miniflare's bundled undici — and tracks the same
`ts_session` cookie. Journeys, steps and expectations are identical to the
SQLite fixture (`createFixture({ backend })` in `scripts/qa/hono-fixture.ts`),
so no Node-only behaviour can hide a sovereignty leak from the hosted
Workers Free profile.

Passwords: client-stretched login (SPEC-V2 §7) — the journeys present the
same stretched key the browser would compute, and no password KDF runs
inside workerd. (Interim state during the Slice 10 auth rollout; the
journey seeds and expectations migrate to the client-stretched protocol in
this slice.) Route coverage uses the table the
backend states (`backend.routes`): the served app lives inside workerd, so
its `app.routes` cannot be read from Node, and the backend passes the shared
`honoPersonaRouteTable()` table, which is derived from `createHonoApp` — the
factory `createWorker` in `src/worker.ts` composes. That derivation is the
table's only evidence: the bundled worker's own route table is not
independently checked, and a worker-only route registered outside
`createHonoApp` would escape coverage. The in-process SQLite and PostgreSQL
runs, by contrast, derive coverage from the app they actually serve. Every
endpoint must be reached with zero exclusions — today all 93 endpoints are,
by about 1,600 steps across the same personas.

The wrapper `tests/scripts/qa-workers/workers-hono.test.ts` lives outside
`tests/scripts/qa/`, so `qa:personas:sqlite` never collects it, and runs
only under the dedicated gate: `qa:personas:workers` sets
`QA_PERSONAS_WORKERS=1`, and without that marker the wrapper skips with a
reason. It needs no services, no secrets and no network; when
`QA_REPORT_PATH` is set it writes a sibling report ending in
`-workers-hono.json`.

The `persona-qa-workers` job in `.github/workflows/ci.yml`, with check name
**Persona QA gate (Workers D1)**, runs this command and then the persona
walkthrough (`npm run walkthrough:workers`) on Node 22.20.0 with
the same SHA-pinned actions as the SQLite gate. The job uses no secrets and
fails closed: any failed assertion or unreached endpoint exits nonzero.
The report is uploaded as the `persona-qa-report-workers` artifact on every
run, including failed ones, and a missing report fails the upload step. A
maintainer must add **Persona QA gate (Workers D1)** to the repository's
required status checks for `main` together with the other persona gates.

Negative matrices cover each resource's actual schema. Stories have restricted
and unevidenced audience fixtures; places have a restricted flag; media has held
and unknown legacy restriction metadata. Speakers, themes and users have no
independent restricted/unknown audience field in this schema, so their matrix
checks community boundaries instead of inventing product fields. The
`restrictionApplicability` map in `personas/negative-matrix.ts` records this.
The restricted-holder logs in as a separately provisioned community admin;
there is no V2 elder role and this identity receives no extra read privilege.

The spec requires unavailable content to remain unavailable, without prescribing
one HTTP status for every authorization stage. Journeys expect 404 for a hidden
row when the route permits the actor to perform lookups, and 403 when a role is
refused access to the entire route family regardless of the requested ID.
Request-failure messages identify the failed operation (preparation, transport,
or response JSON) and never copy exception text that could contain credentials.
Use `QA_REPORT_PATH=/absolute/path/report.json` with the SQLite Vitest wrapper to
retain its report even when assertions fail.

Requests have a 30-second default deadline spanning preparation, transport and
body reads. Set `--request-timeout-ms 10000` (or `requestTimeoutMs` in-process)
to change it. Responses are consumed or cancelled, and stalled operations fail
with a sanitized stage diagnostic. Logout journeys explicitly replay the saved
pre-logout cookie, and a Set-Cookie that empties the session cookie (for
example `ts_session=`) clears the runner's tracked cookie instead of adopting
the empty value. Media isolation fixtures contain real owned PNG files and a
readable control; fixture cleanup removes only those created files.

Password reset token lookup remains disabled in the current API. The journey
checks a complete request with an invalid token **format**, at the handler,
without claiming successful recovery or valid-format token lookup coverage.
Restoring the full recovery flow is outside this phase-1 QA change.
