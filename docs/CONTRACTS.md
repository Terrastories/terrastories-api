# V2 API Contract Harness

This note explains how the persona contract harness separates approved V2 requirements from temporary V1 coexistence checks.

- **Normative V2 route registry:** [`docs/V2-ROUTE-REGISTRY.md`](V2-ROUTE-REGISTRY.md) (Issue #134 route registry per [`SPEC-V2.md` §9](SPEC-V2.md#9-api-contract)).
- **Ordered domain build plan:** [`docs/V2-DOMAIN-BUILD-PLAN.md`](V2-DOMAIN-BUILD-PLAN.md) (mergeable Hono implementation slices for #145/#146 across SQLite, PostgreSQL, and Workers D1).

## Contract classes: `canonical-v2` vs `legacy-v1`

- **`canonical-v2`** — assertions derived from [`docs/SPEC-V2.md`](SPEC-V2.md) (the V2 product and architecture oracle). These run against the Hono V2 app on: in-process SQLite, real Node HTTP (`@hono/node-server`) over the selected in-process QA database (SQLite by default), in-process PostgreSQL 13, and Workers D1/R2 (in-process only).
- **`legacy-v1`** — assertions running against the frozen Fastify V1 coexistence fixtures (SQLite and PostgreSQL). Fastify V1 and legacy Rails are **evidence**, not the V2 oracle: `legacy-v1` pins frozen V1 behaviour during coexistence without making V1 routes or response shapes a V2 requirement.

Both classes fail closed on status mismatches, body-check failures, or uncovered endpoints (`report.pass === false`). The `contract` label on the report and each `Result`, along with the per-class pass/fail counts in `report.summary`, keeps the two classes distinguishable in CI reports.

## Legacy contract evidence

[`tests/migration/explore-golden.integration.test.ts`](../tests/migration/explore-golden.integration.test.ts) is the evidence that data migrated from Rails serves the legacy Explore client and that migrated users can work afterwards, on SQLite, PostgreSQL and Workers/D1. Its expected payloads are written by hand from the Rails Jbuilder views, and every deliberate difference is in its allowlist. It runs in [`rails-migration-contract.yml`](../.github/workflows/rails-migration-contract.yml). `api-comparison.yml` compares the retired Fastify V1 with a mock and is not legacy evidence.

## Comparing a running V1 with V2

`npm run shadow:compare` sends the same `GET` requests for every public Explore route to two servers, normally the private Rails copy and the V2 shadow (with one exception, topics in several spellings, below), and compares status, content type, structure and then values (#428, #426). A different status or content type ends the comparison of that answer; structure and value differences are reported together.

```bash
npm run shadow:compare -- --v1 http://private-v1:3000 --v2 http://shadow:3000 \
  --community SLUG --captured-at 2026-12-01T00:00:00Z --out records.jsonl
```

`--captured-at` is when the copy was taken. Repeat `--community` for each community. Repeat `--story SLUG:ID` to open that story's detail even when no list returns it; its slug must be one of the `--community` values and its id a positive whole number, or the run is refused (exit 2). Add `--media-origin` when V1 redirects media to a separate file store; other origins are not read. The tool refuses the live V1 hosts, but it cannot recognise another DNS name for them, so check the address first.

State what each community is expected to expose with `--mapbox-exposed SLUG` or `--mapbox-hidden SLUG`; for an unlisted community a lost `pk.*` token or its style is unexplained. Pass `--v1-default-style` when the private V1's default map style is a tile server URL. V2 media URLs must use the origin given to `--v2`.

Each difference is `allowed` (a rule in [`scripts/shadow/allowed.ts`](../scripts/shadow/allowed.ts), which also holds the golden test's list), `changed` or `unexplained`. `changed` excuses three things only: a value that differs inside a V1 row whose `updatedAt` is later than the capture, list rows that only V1 has whose `createdAt` is later, and a story detail that V1 answers 200 and V2 answers 404 when V1's story list says the story was created after the capture and no V2 list in that community returned it. It never excuses a missing or extra field, a type, a media URL, `createdAt`, an id, row order or a row only V2 has. Rails updates a community's `updatedAt` when its stories, places, speakers or theme change, so after any such edit a changed value on the community card is excused, including one the edit did not cause.

Within a community each V1 blob must be exactly one V2 file over the whole run, and a V2 blob id must be the file in its URL. Some faults are reported from the V2 answer alone, even when V1 has the same value: a V1 ActiveStorage URL, and `image/svg+xml` or `video/mpeg` as a content type.

A `leak` is reported from the V2 answer alone, even when V1 serves the same value: a secret `sk.*` token on any community, and any Mapbox token or `mapbox://` style of a community passed as `--mapbox-hidden` (SPEC-V2 6.6). A community not passed as hidden is not checked for public tokens.

The run covers these only in part:

- **Communities:** only those passed with `--community`. The summary counts the others that V1 lists.
- **Filters:** every filter option is compared in the community answer, but the story list is compared for only two values of each category, one at a time. A topic that V1 offers in several spellings that V2 joins is the exception: V1 is asked for all of them and V2 for one ([Topic filter](EXPLORE-ADAPTER.md#topic-filter)). For each option V2 does not offer, the crawl also asks V1 for that list, and allows the loss only when it is empty. It allows nothing when either side repeats an option; the repeat is reported as a missing or extra row.
- **Media:** status and content type for `--media-samples` V1/V2 file pairs (default 10) per community and field path, plus every file that V1 declares, or names, as SVG or MPEG. A sampled file that V2 serves as SVG or MPEG is reported whatever V1 serves. A file that V1 declares or serves as SVG or MPEG, or serves as `application/octet-stream` with no declared type under such a name, must come from V2 converted. Size and hash are also compared, in memory, for sampled files that V1 serves from a blob URL and that are not converted. A file is checked only when it is sampled, so an SVG or MPEG with no declared type and another name can be missed. Identity is **not proven** for unsampled files, converted files, and files V1 serves only as resized variants; the summary counts them. Only URL pairs that passed the media rule are sampled.
- **Stories:** V1 lists only stories with a mapped place, so stories are found through the lists and through `--story`. A `--story` that the list also returns is opened once. The summary counts, as a coverage gap, the stories that `storiesCount` includes and the list does not: a story opened with `--story` is compared and no longer counted, and the others are not compared and do not fail the run. A story that answers 404 on both sides is a failed request, and one that answers 404 on one side only is an unexplained difference.
- **Places:** only places that a story or community answer names are requested. The public V1 answers give no creation time for a place, so a place added after the capture is unexplained and fails. V1's point at 0,0 for a place that V2 does not map is allowed only when V1's community answer offers the place as a filter option and leaves it out of its points, so V1 holds no coordinates for it.
- **New content:** a story added after the capture still changes values V1 does not date, such as the list `total` and the community's `storiesCount`. Those stay unexplained, so take a new copy rather than expecting a clean run.
- **List order:** the stories of each query are compared joined over all pages, so a tie or the title order can move a row between pages. Each page's row count, `points`, `meta`, status and content type are still compared page by page. V2's joined list must be in its documented order (title order, or date then id in the sort direction), and under a date sort only rows that V1 dates alike may change places. When the pages cannot be joined, because one failed or has no story list, rows are compared page by page.

`--out` receives one JSON record per difference, without values; the summary counts them by fingerprint. The exit code is 1 for any unexplained difference, failed request or skipped community, and 2 if the run did not happen.

The crawl (`scripts/shadow/crawl.ts`) uses `compareAnswers` from [`scripts/shadow/compare.ts`](../scripts/shadow/compare.ts). `npm run shadow:replay` uses the same function and the same requests code on recorded requests; see [its operator guide](../scripts/shadow/REPLAY-REQUESTS.md) (#434). In both, a JSON answer over 32 MiB is a failed request.

### Signed-in reads

`npm run shadow:signed-in` compares what a viewer, member, editor and admin of one community see in the private V1's HTML pages and in the signed-in V2 API (#433, check 2 of #426). It sends `GET` requests and the sign-ins only.

```bash
npm run shadow:signed-in -- --v1 http://127.0.0.1:3300 --v2 http://127.0.0.1:3301 \
  --accounts-file accounts.json --out records.jsonl
```

The accounts file must have mode 600 and hold a JSON list with one `{"role", "login", "password"}` for each role; `communitySlug` is optional. Without the option the same JSON is read from `SHADOW_ACCOUNTS`. All four accounts must belong to the same community on both sides, otherwise the run is refused (exit 2). `--v1` and `--v2` take an origin only, without a path. Use accounts made for the comparison: V2 replaces a migrated password verifier at its first sign-in, and the V2 sessions stay until they expire.

V2 answers a community admin without recovery codes with `403 recovery_codes_required` on every route the run reads, and the run fails with `recovery-codes-required`. The tool does not create them. Do it once after each load, because a load brings accounts without codes:

1. Sign in as the admin account. The first sign-in replaces the migrated verifier with an Argon2id one; a run of the tool that ended with this failure has already done that.
2. Ask `POST /v2/auth/prelogin` again and derive the current key from its answer. After the first sign-in that is the Argon2id key, not the bcrypt one.
3. Send it with the session cookie as `{"currentDerivedKey": "…"}` to `POST /v2/auth/recovery-codes`. The answer shows the codes once; they are secrets, so do not log them.

Searching needs a word. The run takes words from real titles and names and sends them in the address, so they stay in the request logs of both private servers. Those logs are private like the databases: agents must not read them, and they are deleted with the copy.

For each role the run compares record ids in the lists, V1's map screen, its story filters and searches. It then requests every story, place and speaker that any role saw on either side, so a record hidden from a role must be refused by both. A record that a role saw in any list, search, filter or relation and that both sides then refuse is a difference with the path `listed`. A role without one story or place that both sides list fails with `nothing-compared`, because V1 states its community by name only. A relation that is repeated on one side only is a difference with `repeated` in its query. Speakers and the interviewer are compared apart, by name and count; birth date and birthplace are compared apart, by value. V1 prints both alike: a lone date fails with `ambiguous-birth` when a birthplace could have that name. Not covered: a birthplace named like a date that V2 also renamed and stored as a birth date.

V1's map screen shows only stories with a speaker and a place that has a latitude or a longitude, and V1's story maps leave out places without either. The run therefore compares the map screen with the V2 stories and points that meet the same rule, and the markers of a story page with the V2 places that have coordinates and with the points of V2's answer. Neither side maps the place of an interview (V2 stopped in #494), so a V2 point that is only an interview place is a difference. What the rule leaves out is printed as `map rule` with its cause, count and first ids, and is not a difference. A story that V1 shows although V2's data does not meet the rule, for example because V2 has no coordinates, is a difference with `rule` in its query.

Files are compared by size and SHA-256 as each role gets them, and each file's address is tried with each role. An SVG or MPEG file that V2 serves converted is `allowed` (`convertedType`) and counted apart as "bytes not proven". It is paired only when it is the one photo or audio of its record on both sides, or when its name is the same and unique in its story. No other difference is allowed by the tool.

A failed sign-in, a login page, a page whose layout [`scripts/shadow/v1-pages.ts`](../scripts/shadow/v1-pages.ts) does not recognise, an incomplete list, or a kind of record that no role saw on both sides fails the run. Records hold route, role, counts and ids only. Exit codes are those of `shadow:compare`.

## Adding a canonical contract case

1. **Seed and assert in [`scripts/qa/hono-fixture.ts`](../scripts/qa/hono-fixture.ts).** Add any isolated fixture data (one fixture per gate) and a `Step` with its `expected` status and exact `check` predicate to the relevant persona journey.
2. **Route coverage is enforced automatically.** For in-process and HTTP Hono runs, `routeTableOf(app)` derives the endpoint inventory directly from the served Hono app's `app.routes` (and `honoPersonaRouteTable()` reconstructs the same table for Workers). Any newly registered concrete-method Hono route fails the gate until a journey reaches it.
3. **Exclusions require a reviewed reason.** If an endpoint genuinely cannot be reached by a persona journey, add an entry to `exclusions` with a non-empty `reason` explaining why; stale or blank exclusions fail the runner immediately.

## Recording a breaking change to released V2 contracts

Once a V2 contract is released, accidental breaking changes are forbidden. An intentional breaking change follows the deprecation, approval and PR requirements in [Versioning and deprecation](#versioning-and-deprecation) below.

## Versioning and deprecation

### Where the version lives

- **URL prefix.** V2 product operations are under `/v2` (`/v2/public/*`, `/v2/*`, `/v2/admin/*`, [SPEC-V2.md §9](SPEC-V2.md#9-api-contract)), so the major version is in the path. The unversioned exceptions are the `/health` and `/ready` probes and the `/explore/*` read adapter. This policy covers `/health` and `/ready` too. `/explore/*` is transitional: [SPEC-V2.md §9](SPEC-V2.md#9-api-contract) removes it once the V2 frontend uses the canonical API, so it is not a released baseline.
- **OpenAPI.** [`docs/openapi/v2.json`](openapi/v2.json) is generated by [`scripts/openapi/generate.ts`](../scripts/openapi/generate.ts) from [`docs/V2-ROUTE-REGISTRY.md`](V2-ROUTE-REGISTRY.md), the mounted Hono routes and the zod schemas. Its `info.version` is the literal string `v2` today. That is not a release number and does not change per release.
- **Git release tag.** A release is identified by a git tag on the released commit, named `v2.<minor>.<patch>` (for example `v2.0.0`): `2` is the major version of the URL prefix. Another tag, such as `v2.0.0-rc.1`, is not a release. No V2 release tag exists yet, so the released baseline starts at the first V2 release tag and nothing is released-baseline protected before it.

[SPEC-V2.md §9](SPEC-V2.md#9-api-contract) requires CI detection of breaking changes after release. CI runs `npm run openapi:compat -- --latest-release` ([`scripts/openapi/compat.ts`](../scripts/openapi/compat.ts)), which compares with the highest release tag and exits 1 when it finds a breaking change that is not approved. It passes while there is no release tag. To compare with another release, use `--baseline <release tag>`.

The check reads the two documents only: routes, statuses, content types, authentication, caller and JSON schemas, with `/explore/*` left out. A change is additive only when it is on the list above or widens what a request accepts; anything else is breaking. Response ordering, and rules that a zod refinement cannot express as JSON Schema, are not in the document and stay with the canonical contract tests.

### Breaking and additive changes

These count as breaking changes to a released V2 contract:

- removing or renaming a route;
- removing a field or an enum value from a response;
- adding a required request field;
- narrowing validation (a value the server accepted is now rejected);
- changing the status an existing case returns, content type, default value, response ordering, or who can see a resource (audience visibility);
- changing authentication or role requirements.

A breaking change ships as a new route or a new version, and the old one is deprecated and kept for the notice window. Additive changes are a new route, a new optional request field, a new response field, a new status code for a newly possible case, or widened validation. When a change does not clearly fit either list, treat it as breaking.

Published response schemas use `additionalProperties: false` (generated from closed zod objects), but clients must not enforce `additionalProperties: false` on responses, because new response fields are additive.

### Deprecating a breaking change

Every breaking change, not only removing an operation, follows these steps, and the old shape is kept working until the window ends:

1. Record the deprecation in the route registry and mark the operation `deprecated: true` in OpenAPI. [`docs/openapi/v2.json`](openapi/v2.json) is generated and never hand-edited, and the generator has no `deprecated` support yet: the first PR that deprecates an operation must add it.
2. Add a dated entry to [15. Change log](SPEC-V2.md#15-change-log) in [`docs/SPEC-V2.md`](SPEC-V2.md) with the decision, the replacement, and a migration note for client owners.
3. Keep the old shape working for the notice window: **Proposed, pending owner approval** 6 months or two releases, whichever is longer.
4. Remove it only after the window ends, in a later release.

A security or data-sovereignty fix may skip the window, or an explicit owner waiver recorded in the PR may. Either way it still gets a change-log entry and a migration note.

### Approval and PR contents

The repository owner approves a breaking change. The PR must contain:

- the owner approval reference, also in [`docs/openapi/approved-breaking-changes.json`](openapi/approved-breaking-changes.json): one entry for each breaking change, as the check prints it, with `approval` filled in (an `https` link to the approval of the owner). An entry counts for that release only, and only while the operation (or path, or security scheme) stays exactly as it was approved: a later change to its contract needs new entries, and a change to its texts can need them too;
- the window end date or the exemption (security, data sovereignty, or owner waiver);
- the route registry update;
- the regenerated `docs/openapi/v2.json` (`npm run openapi:generate`);
- updated canonical contract assertions in [`scripts/qa/hono-fixture.ts`](../scripts/qa/hono-fixture.ts) and every affected contract test;
- the dated `SPEC-V2.md` §15 change-log entry with the migration note;
- a migration note for client owners, including field-kit operators.

### Field kits and offline clients

Field kits are deployed rarely, update slowly, and often run offline. An old client talking to a new server, and a new client talking to an old server, must both be expected. The server keeps a deprecated operation for the full notice window. Clients must ignore unknown response fields and fail gracefully when an operation is missing. A change that requires both sides to upgrade at once is not acceptable without owner approval.

### Legacy shapes are not the baseline

The baseline is released V2 contracts only. Rails and Fastify V1 response shapes are migration evidence, not compatibility promises ([SPEC-V2.md §9](SPEC-V2.md#9-api-contract)). Matching a legacy shape is not a reason to keep it, and diverging from it is not a breaking change. The one exception is `/explore/*`: SPEC-V2 §9 requires it to keep the Rails-shaped JSON that the existing Explore client reads until that client moves to the canonical API.

## Where legacy differences get their disposition

When comparing legacy Rails or Fastify V1 behaviour against V2 reveals a difference, do **not** invent ad-hoc runtime workarounds or new disposition labels. Every material difference uses the `RETAIN` / `IMPROVE` / `ARCHIVE` / `DROP` / `DEFER` classifications governed by:

- [`docs/SPEC-V2.md`](SPEC-V2.md): [3. Authority and intentional-evolution policy](SPEC-V2.md#3-authority-and-intentional-evolution-policy) and [Audited legacy evidence](SPEC-V2.md#audited-legacy-evidence)
- [`docs/SPEC-V2.md`](SPEC-V2.md): [11. Legacy disposition at V2 launch](SPEC-V2.md#11-legacy-disposition-at-v2-launch)
- [`docs/SPEC-V2.md`](SPEC-V2.md): [Appendix A — Later: deferred Fastify-era profile and features](SPEC-V2.md#appendix-a--later-deferred-fastify-era-profile-and-features)
- [Issue #191](https://github.com/Terrastories/terrastories-api/issues/191) and [`scripts/qa/README.md`](../scripts/qa/README.md) ([#191 fail-closed cases](../scripts/qa/README.md#191-fail-closed-cases)) for V1 public-projection leaks turned into fail-closed canonical V2 cases.
