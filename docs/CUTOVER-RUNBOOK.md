# Cutover runbook: Rails on Heroku to Terrastories V2

Status: draft for review. Offline authoring: no Cloudflare or Heroku call was made to write it, and none of the numbers below were re-measured here. Contract: [SPEC-V2 §10](./SPEC-V2.md) and §13 step 9, maintenance-window cutover only (#197). Migration mechanics: [RAILS-MIGRATION.md](./RAILS-MIGRATION.md). Staging background: [CLOUDFLARE-STAGING.md](./CLOUDFLARE-STAGING.md).

Source: Heroku app `terrastories`, Heroku Postgres essential-1 (PG17), ActiveStorage on S3 `us-east-2`, about 30 GB media, 89 communities, 289 users.
Target: Cloudflare Workers (Free default, or Workers Paid per section 5 "Workers Paid go-live") + D1 + R2.

**Markers.** Every step that is destructive, outward-facing (users see it), spends money, or touches production is tagged **REQUIRES HUMAN APPROVAL**. An agent or script must stop at that tag and ask a person. Nothing in this runbook authorises it by itself.

## 0. Read this first: Heroku shutdown is blocked on the frontend

V2 ships an API only. The V2 frontend is not built ([V2-FRONTEND-HANDOFF.md](./V2-FRONTEND-HANDOFF.md)). Communities use the Rails UI today, so **the Rails app cannot be retired, and sections 7 and 8 (traffic switch and Heroku shutdown) cannot run, until a V2 frontend has shipped and been accepted** (SPEC-V2 §13 step 9, Slice 15 in [V2-DOMAIN-BUILD-PLAN.md](./V2-DOMAIN-BUILD-PLAN.md)). Sections 1 to 6 (prerequisites, staging rehearsal, go/no-go) can proceed now. Do not point `our.terrastories.app` at an API with no UI.

## 1. Where everything lives

| Artifact | Location |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------- | ------ |
| Spec and contracts | `docs/SPEC-V2.md` (§10 migration, §13 phases), `docs/RAILS-MIGRATION.md` |
| Capture / transform / load tools | `scripts/migrate-rails.ts`, `scripts/migrate-rails-transform.ts`, `scripts/migrate-rails-load.ts` (`npm run migrate:rails:capture                   | transform | load`) |
| Staging kit | `scripts/staging/`: `provision.sh`, `load-community.sh`, `smoke.sh`, `cors-preflight.sh`, `guards.ts`, `r2-cors.json`, `verify-r2-part-checksum.ts` |
| Staging env template | `wrangler.jsonc` `env.staging` (placeholders) |
| Walkthrough | `npm run walkthrough` (`scripts/walkthrough/`, `docs/WALKTHROUGHS.md`) |
| Stage-1 bundle, Stage-2 output, legacy archive | Trusted migration host only, owner-only permissions, encrypted when moved (SPEC-V2 §10.3, §10.4). Never in git, CI or public storage. |
| D1 SQL dump, `verify.sql`, `wipe-and-retry.sql`, `r2-upload-manifest.json` | Beside the Stage-2 output on the same host (`--sql-out`) |
| Go/no-go evidence (walkthrough `summary.md`, CPU table, counts) | Operator-private evidence folder; summaries hold counts only |
| Heroku backup (`.dump`) | Same restricted store as the archive; part of archive custody |
| Restore and orphan-sweep hold procedure | `docs/CLOUDFLARE-STAGING.md`, `docs/OPERATIONS-GOVERNANCE.md` §6.4 |

## 2. Prerequisites (owner: operator unless noted)

1. **Cloudflare work account access.** Operator can log in to the work account; its 32-hex account id is exported as `CLOUDFLARE_ACCOUNT_ID` (kit scripts refuse to run if `wrangler whoami` does not show it). Account-level settings changes: **REQUIRES HUMAN APPROVAL**.
2. **R2 API token** scoped to the media bucket only, object read/write only. Create one for staging and a separate one for production. Creating tokens: **REQUIRES HUMAN APPROVAL**. Keep values in the environment, never in files: `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`.
3. **Worker secrets**, per environment, set by hand with `npx wrangler secret put NAME --env <env>` (omit `--env` for Free production; pass `--env production` on Workers Paid; setting production secrets **REQUIRES HUMAN APPROVAL**):
   - `AUTH_SERVER_SECRET`: prelogin HMAC key, at least 32 characters, unique.
   - `BOOTSTRAP_SECRET`: installation bootstrap secret, unique, length per `BOOTSTRAP_SECRET_MIN_LENGTH`.
   - `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`: for `/v2/media/uploads`; without all of them plus the var `R2_BUCKET_NAME` the route answers `501`.
   - Binding `ERASURE_RECORDS`: dedicated R2 bucket (staging `terrastories-staging-erasure-records`, created by `provision.sh`). Never restored, rotated or copied with D1/MEDIA; excluded from backups; no lifecycle expiration. Var `R2_BUCKET_NAME` names the media bucket; `ENVIRONMENT` stays unset; `ORPHAN_SWEEP_PAUSED` is set only during a restore.
   - `MAPBOX_ACCESS_TOKEN`: optional instance default (a public `pk.*` token; `sk.*` is rejected with `422`). Unset falls back to OpenFreeMap.
   - Verify presence without printing: `npx wrangler secret list --env staging` (omit `--env` for Free production; `--env production` on Workers Paid).
4. **Bucket configuration** (staging and production): CORS for the frontend origin (allow `PUT`; headers `x-amz-content-sha256`, `content-type`; expose `ETag`; MaxAge at least 3600) and a lifecycle rule aborting incomplete multipart uploads after 1 day. Staging gets both from `scripts/staging/provision.sh --apply`, which renders `scripts/staging/r2-cors.json` with `STAGING_FRONTEND_ORIGIN`, applies it, adds the lifecycle rule only when it is missing, and then reads both back (`wrangler r2 bucket cors list`, `wrangler r2 bucket lifecycle list`) and refuses unless `PUT` with `x-amz-content-sha256` is allowed. Production is configured by hand with the same values (**REQUIRES HUMAN APPROVAL**).
5. **Community approvals and steward designations.** Each community (or its named steward) approves the maintenance window and designates the archive custodian (SPEC-V2 §10.4 item 5). Record custodian and retention (30 days after acceptance unless the community sets another) per community. Sending approval requests to communities: **REQUIRES HUMAN APPROVAL**.
6. **Mapbox notice.** Communities with Mapbox styles/tokens are told that tokens migrate as public `pk.*` values only and that they remain responsible for their Mapbox usage; field kits fall back to local PMTiles. Sending the notice: **REQUIRES HUMAN APPROVAL**.
7. **Heroku access.** Operator can run `heroku` against app `terrastories` (backups, maintenance, scale) and holds read-only AWS credentials for the ActiveStorage bucket in the environment. Using the production Heroku or AWS credentials: **REQUIRES HUMAN APPROVAL** each time.
8. **Trusted migration host** with disk for about three copies of the media at peak (Stage-1 bundle, Stage-2 output, loaded copy), so plan for roughly 90 GB of free disk for 30 GB of media.
9. Repo on the release commit; `npm ci`; `npm run validate` green.

## 3. Staging rehearsal

Staging uses only `terrastories-staging-*` resources, a workers.dev URL, no DNS changes, and an isolated D1 and R2 bucket. See [CLOUDFLARE-STAGING.md](./CLOUDFLARE-STAGING.md) for the platform rules.

1. **Provision (dry run first).**
   ```bash
   export CLOUDFLARE_ACCOUNT_ID=<expected account id>
   export STAGING_FRONTEND_ORIGIN=https://<frontend origin>   # may PUT parts to R2
   scripts/staging/provision.sh            # prints the plan
   scripts/staging/provision.sh --apply    # creates D1 + two R2 buckets (media, erasure records), then applies and verifies the media bucket's CORS and lifecycle rule
   ```
   Creating Cloudflare resources: **REQUIRES HUMAN APPROVAL** (free tier, create-only; the script never deletes). If the shell exports a `CLOUDFLARE_API_TOKEN` for a different account, run the kit as `env -u CLOUDFLARE_API_TOKEN scripts/staging/<script>.sh ...`: the account guard refuses a mismatch, but unset the variable first. Paste the printed `database_id` and your workers.dev subdomain into `wrangler.jsonc` `env.staging` (do not commit real ids if the repo is public; keep the edit local or commit only if the owner agrees). Set secrets (section 2.3), then rerun `provision.sh --apply` to deploy the Worker (before deploying, `--apply` resolves `terrastories-staging-db` in the guarded account via `wrangler d1 list --json` and refuses unless its UUID matches `wrangler.jsonc` `env.staging` `DB` `database_id`). The bucket's CORS and lifecycle rule are part of that same `--apply`: `STAGING_FRONTEND_ORIGIN` is required, the rendered file is checked before wrangler sees it, the rule is added only when the read-back does not already show it, and a dry run prints those commands without running any of them. Time Travel needs `wrangler d1 info` to show `version: production`.
2. **Capture, barbara first.** Use a real source capture only on the trusted host. The pilot community `barbara` goes first:
   ```bash
   npm run migrate:rails:capture -- --source '<postgres url from env>' --blob-source s3 \
     --s3-bucket <bucket> --s3-region us-east-2 --community barbara --output <new bundle dir>
   npm run migrate:rails:transform -- <flags per RAILS-MIGRATION.md> --community barbara
   ```
   Heroku read access for capture: **REQUIRES HUMAN APPROVAL** (reads production data).
3. **Load into staging.**
   ```bash
   scripts/staging/load-community.sh --transform-output <stage-2 dir>            # dry run + budget check
   scripts/staging/load-community.sh --transform-output <stage-2 dir> --apply
   ```
   It runs the D1 budget dry run, a pre-load export and Time Travel bookmark, applies migrations, executes the SQL files in order through the `_rails_migration_load` ledger (reruns skip applied files), uploads to R2 with environment-only credentials, then runs `verify.sql`. It prints counts and step status only; wrangler output goes to a mode-600 log. Run `load-community.sh` by one operator at a time per bucket: the `--r2-via-wrangler` path checks absence before an unconditional put (wrangler has no create-only write). A file that fails midway is never rerun by itself: read the log, then rerun with `--wipe-and-retry`.
4. **Smoke.**
   ```bash
   export STAGING_URL=https://terrastories-staging-api.<subdomain>.workers.dev
   export STAGING_FRONTEND_ORIGIN=...     # the origin set in step 1 (section 2.4)
   export WT_SUPER_IDENTIFIER=... WT_SUPER_PASSWORD=...     # staging super admin, env only
   scripts/staging/smoke.sh --community barbara --apply
   ```
   Checks `/health` is 200, `/dev/seed` is 404 for GET and HEAD, runs `npm run walkthrough` with `--d1 --super-credentials-env --allow-destructive` (disposable community only), sends the browser's `OPTIONS` preflight for a part `PUT` with `x-amz-content-sha256` to `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com/<bucket>` and fails unless that origin, method and header are allowed (`scripts/staging/cors-preflight.sh`), runs the R2 part-checksum probe, and prints the CPU measurement procedure (`scripts/staging/smoke.sh --cpu-procedure`). `WT_SUPER_IDENTIFIER`/`WT_SUPER_PASSWORD` are required only when the walkthrough will actually run (not with `--skip-walkthrough`, and not when smoke's own marker shows a run today).
   Without bucket-scoped S3 credentials, add `--skip-r2-probe`: it skips both the CORS preflight and the probe, prints `R2 probe skipped: not verified`, and the final summary records the probe as NOT done, never a pass; the go/no-go probe and CORS items stay unchecked until they actually run.
   For a rehearsal on `wrangler dev --local` use `scripts/staging/smoke.sh --local` with `STAGING_URL=http://127.0.0.1:<port>` (loopback only; the R2 CORS preflight and probe are skipped and the summary records the probe as NOT done).
5. **All communities in staging.** Only if the R2 budget allows (decision A below) or a paid plan is approved. Free R2 holds 10 GB, so 30 GB cannot be staged on Free. If not possible, rehearse the rest as D1-only (`--skip-r2` on `load-community.sh`), accept that media-dependent checks are covered by `barbara` only, and record that in the go/no-go sheet. Rehearse the real full capture timing at least once: its duration is the maintenance-window length.
6. **Rollback rehearsal on staging**: restore from a Time Travel bookmark (section 9) at least once, with the orphan-sweep hold set first.

### First real staging run (2026-11-23)

Account `<account-id>`, worker URL `https://terrastories-staging-api.<subdomain>.workers.dev` (placeholders; real values stay out of the repo). Workers Free plan.

| Item                    | Result                                                                                                                                                |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Load, `barbara`         | D1 via SQL dump: 12 files applied, `verify.sql` passed. R2: 7 objects uploaded with `wrangler r2 object put` (`--r2-via-wrangler`) and size-verified. |
| Walkthrough             | PASS 89/89 (336 steps, 0 failed) on Workers Free                                                                                                      |
| CPU `POST /v2/media`    | 90 MB raw upload: 9 ms CPU, 5.8 s wall (under the 10 ms Free budget)                                                                                  |
| CPU auth                | login 6 to 7 ms, prelogin 3 to 5 ms                                                                                                                   |
| CPU `DELETE /v2/media`  | 18 ms: over 10 ms but the outcome was ok (no 1102). **Track**: re-measure and decide before production.                                               |
| R2 part-checksum probe  | NOT run: needs a bucket-scoped R2 API token (S3 credentials)                                                                                          |
| 300 MB multipart upload | NOT run: same token requirement                                                                                                                       |

Both open items stay unchecked in section 5 until the token exists and they are run.

Operator notes from the run:

- The shell may export a `CLOUDFLARE_API_TOKEN` that belongs to another account. Always run wrangler and the kit as `env -u CLOUDFLARE_API_TOKEN scripts/staging/<script>.sh ...` and confirm the account id in `npx wrangler whoami`. The kit's account guard refuses a mismatch, but unset the variable first.
- Without S3 credentials use `scripts/staging/load-community.sh ... --apply --r2-via-wrangler` (objects over 300 MiB need the S3 path).
- `wrangler tail <worker> --format json` takes no `--env` (the worker name already includes `staging`) and prints pretty-printed multi-line JSON. Parse it with `node scripts/staging/parse-tail.mjs`.
- `POST /v2/media` with raw bytes accepts only `role=user_photo`; send no role for the CPU measurement.
- D1 allows one committed import per UTC day, so a second walkthrough on the same UTC day fails. Use `smoke.sh --skip-walkthrough`, or rerun after 00:00 UTC (smoke prints "walkthrough already ran today" when its own marker for that target shows a run today; a run from another machine is not seen, so use the flag). The marker records the UTC day the import COMMITTED (the server's `data.committedAt` from the commit step in the walkthrough's `results.json`, else the client's response time; fallback only when `results.json` is missing or unreadable: the day the walkthrough started, never the end time; a readable `results.json` with no passing commit writes no marker; `STAGING_MARKER_DIR` overrides the marker directory), so a walkthrough that crosses midnight does not move the marker to the new day when the commit happened before midnight.
- For the 300 MB multipart CPU measurement, `npx tsx scripts/staging/upload-large.ts --file sample300.mp4` (`WT_SUPER_IDENTIFIER`/`WT_SUPER_PASSWORD`, env only) signs in as the super admin, creates a throwaway community `stg-upload-<random>` and a throwaway community admin (random password, memory only), signs in as that admin (direct upload authorizes by community role; the super admin alone gets 403), runs create -> parts -> complete -> delete media, and disables the community afterwards (a claimed community cannot be deleted, so it stays behind disabled). The slug is printed before the create call. If cleanup cannot confirm the disable (ambiguous create, failed or unverified disable) the helper exits non-zero and prints one line, `STAGING_URL=... npx tsx scripts/staging/upload-large.ts --disable-community <slug>`, with the real slug (values shell-quoted, `--local` and `STAGING_ALLOW_HOST` kept when used); after a definitive 4xx on create nothing exists and nothing is printed, except 408 and 499 (edge or client timeouts), which are ambiguous and print the line. Ctrl-C or kill may leave the community active: run that command with the slug printed at the start. `--disable-community <slug>` accepts only `stg-upload-<8 hex>`, signs in as the super admin, finds the community by exact slug across all list pages, disables it and verifies the 200 body (exit 0 on disabled or already disabled, 1 on not found or unverified). It requires 2xx on every call, attaches the session cookie only to the validated staging origin (never to R2), refuses redirects, never prints secrets, and prints the community slug, bytes, part count, file id, per-phase HTTP status and the cleanup outcome. `--dry-run` prints the plan without a network call. It needs the bucket-scoped R2 S3 credentials on the Worker (create answers 501 otherwise). See `smoke.sh --cpu-procedure`.
  Reserved prefix: `stg-upload-<8 hex>` slugs belong to `upload-large.ts` only. Never provision a real or test community with that prefix: `--disable-community` identifies its target by that exact slug (the admin API stores no name to check), and it runs only against a URL that passes the staging guard.
- No bucket-scoped R2 API token yet: run smoke with `--skip-r2-probe`. It prints "R2 probe skipped: not verified" and its summary says the probe is NOT done; that is not a pass and not a recorded result, so the section 5 probe item stays unchecked until the probe runs with real credentials.

## 4. Decisions to resolve before production

### A. R2 Free (10 GB) versus 30 GB media (must be resolved before production cutover)

R2 Free includes 10 GB-month storage per account; the media is about 30 GB. Options:

| Option                                                                      | Cost                                                                                                                       | Note                                                                                                        |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Paid R2 (pay-as-you-go storage)                                             | about USD 0.30 per month for 30 GB at the published storage rate (estimate: recompute from current pricing; no egress fee) | R2 charges for storage above the free tier even on Workers Free; this needs a payment method on the account |
| Reduce what is migrated (archive non-canonical media, per-community quotas) | USD 0                                                                                                                      | Needs a product decision; media dropped from canonical storage stays in the legacy archive, not served      |
| Keep part of the media in S3                                                | AWS cost continues                                                                                                         | Conflicts with the Heroku/AWS retirement and the zero-cost goal; not recommended                            |

Owner decision and any payment method change: **REQUIRES HUMAN APPROVAL**. Record the decision and date here: **\_\_**.

### B. Workers Free CPU

Upload routes must stay within the Free CPU budget (about 10 ms per invocation). If section 5 measurements fail, the options are Workers Paid or a design change; either needs approval. The Workers Paid switch plan (triggers, config, cost, rollback) is in [`WORKERS-PAID-PROFILE.md`](WORKERS-PAID-PROFILE.md); the operator checklist is under [Workers Paid go-live](#workers-paid-go-live) in section 5.

### C. Capacity envelopes

Recorded 2026-12-01, before benchmarking. The offline harness `npm run perf:load:sqlite` (`scripts/perf/load.ts`, scenarios `scripts/perf/scenarios/v1.ts`, thresholds `scripts/perf/thresholds.ts`) runs in-process on Node+SQLite with no network or staging and writes a JSON report. It exits non-zero when a cleanup fails (listed under `cleanupFailures`), or on a breach with `--enforce`, which CI does not pass yet. Node numbers are proposals; throughput floors and the field-kit hardware owner are TBD. The Workers rows restate section 5 / `SPEC-V2.md` §12.

`npm run perf:load:postgres` runs the same scenarios on PostgreSQL. `QA_POSTGRES_URL` must name a server whose role may create databases (`CREATEDB`): each run creates and drops its own `perf_load_*` database. No PostgreSQL threshold is enforced, so `--enforce` only warns there.

The search, deep place list, spatial (`near`, `bbox`) and media upload scenarios read a separate private community, so they leave the older scenarios' dataset unchanged. It holds 200 places by default; `PERF_PLACES=12000 npm run perf:load:sqlite` runs them on the large dataset (add `-- --backend postgres` with `QA_POSTGRES_URL` for PostgreSQL). Uploads are deleted after timing. Their bounds in `scripts/perf/thresholds.ts` are report-only proposals (search p95 250 ms, place list 100 ms, spatial 150 ms, upload 250 ms): a run lists exceedances under `advisories` and never fails on them, pending an owner decision. `tests/scripts/perf/scenario-bounds.test.ts` checks that place paging stays in SQL.

| Profile         | Scenario             | p95    | p99                | Unexpected errors | Budget                                                          |
| --------------- | -------------------- | ------ | ------------------ | ----------------- | --------------------------------------------------------------- |
| Node+SQLite     | reads                | 50 ms  | 150 ms             | 0%                | memory <= 512 MB; field-kit HW: owner TBD                       |
| Node+SQLite     | story write          | 100 ms | 300 ms             | 0%                | same                                                            |
| Node+SQLite     | login/password       | 500 ms | 1000 ms            | 0% (200 expected) | —                                                               |
| Node+PostgreSQL | same                 | same   | same               | 0%                | memory <= 1 GB; pool size                                       |
| Workers Free    | all                  | —      | CPU<10 ms, no 1102 | 0%                | 128 MB, D1 500 MB, 100k writes/day                              |
| Workers Paid    | routes+crons         | —      | CPU< half limit    | no CPU-limit hits | [`WORKERS-PAID-PROFILE.md`](WORKERS-PAID-PROFILE.md)            |
| All             | upload/bundle/export | owner  | owner              | 0%                | [`src/shared/export-policy.ts`](../src/shared/export-policy.ts) |

The v2 login route answers `401` for every rejected attempt, including throttled ones, so this successful-login scenario expects only `200`; a `401` (bad credentials) counts as an unexpected error. A `429` only appears behind an HTTP/edge rate limiter in a later slice. The harness never bypasses the throttle with `X-Forwarded-For`.

#### Measured runs (not thresholds)

**Measured on a shared VPS under heavy contention. These numbers are not thresholds, not a baseline for comparison, and not field-kit hardware.** Other agents' jobs ran on the same host: the 1-minute load average was 24.7 before and 22.0 after the SQLite run, and 19.9 before and 19.3 after the PostgreSQL run, on 3 cores. The latency and throughput figures therefore show neither what the code can do nor how the two backends compare. No threshold changed.

- Date: 2026-12-22. Commit: `a9c8cd6` (tracked tree clean). Scenarios: `scripts/perf/scenarios/v1.ts`, in-process (no network between client and app).
- Hardware: VPS with 3 shared AMD EPYC cores and 8 GB RAM. Node 24.22.2. PostgreSQL 13.23 (`postgres:13-alpine`) in a disposable Docker container on the same host.
- Data size: 200 places and 400 stories in the dataset community, plus 10 seeded stories for `story-read`.
- Load: 200 requests per scenario, concurrency 4, 20 warm-up requests. One run per backend. With 200 samples, p99 rests on the slowest two or three requests.
- Commands: `npm run perf:load:sqlite -- --iterations 200 --concurrency 4 --warmup 20`, and the same options with `perf:load:postgres`.

| Scenario              | SQLite p50 / p95 / p99 (ms) | SQLite req/s | SQLite errors | PostgreSQL p50 / p95 / p99 (ms) | PostgreSQL req/s | PostgreSQL errors |
| --------------------- | --------------------------- | ------------ | ------------- | ------------------------------- | ---------------- | ----------------- |
| public-read           | 96 / 374 / 900              | 30.8         | 0             | 403 / 808 / 1193                | 8.7              | 0                 |
| story-read            | 311 / 810 / 1675            | 10.5         | 0             | 1298 / 2741 / 3490              | 2.8              | 0                 |
| story-write           | 197 / 778 / 999             | 14.5         | 0             | 986 / 1780 / 2282               | 3.8              | 0                 |
| login (concurrency 2) | 98 / 308 / 606              | 16.7         | 0             | 595 / 1413 / 1899               | 2.9              | 0                 |
| story-search          | 200 / 414 / 812             | 16.5         | 0             | 2396 / 4109 / 5826              | 1.7              | 0                 |
| place-list-deep       | 199 / 803 / 1212            | 15.1         | 0             | 902 / 1604 / 1923               | 4.2              | 0                 |
| place-near            | 106 / 390 / 1089            | 24.3         | 0             | 1518 / 3109 / 5309              | 2.3              | 0                 |
| place-bounds          | 188 / 498 / 800             | 19.4         | 0             | 1195 / 2328 / 2903              | 3.0              | 0                 |
| media-upload          | 106 / 201 / 398             | 30.7         | 0             | 1210 / 3028 / 4192              | 2.7              | 0                 |

Every request returned its expected status, and no cleanup failed. The SQLite report listed p95/p99 breaches for `public-read`, `story-read` and `story-write`; `--enforce` was not passed. PostgreSQL exceeded the proposed read, story write and login limits too, but its report does not say so: the runner lists neither breaches nor advisories for those rows. SQLite `media-upload` stayed within its limits. Resident memory at the end of each run was 175 MiB (SQLite) and 231 MiB (PostgreSQL, app process only); peak memory was not measured. Repeat on an idle host, ideally the field-kit hardware, before using any figure for a decision.

## 5. Go/no-go checklist

All must be true on the final rehearsal, with evidence attached. A single NO is a NO-GO. One exception: on Workers Paid with claim option (a), the claim evidence is checked inside the window, before the traffic switch (section 7 step 7).

- [ ] Staging walkthrough PASS **89/89** interaction rows (`summary.md`), run with `--d1`. D1 allows one committed import per UTC day for the whole database, so the walkthrough commits one import and asserts the `429 d1_daily_import_limit` for the second (a covered negative step, not a failure). Do not run it twice on the same UTC day, and not on a day a real import is planned: it uses the day's single import. Rehearse with `--login-real-admin` too; if the real admin is **GATED** (no recovery codes saved) the authenticated-media check did not run: a person must save the codes first, then rerun. A GATED result is not a PASS for that check.
- [ ] Local workerd rehearsal (optional, before staging): `npm run walkthrough:workers` passes 89/89.
- [ ] `verify.sql` passed on staging D1 (rows, applied-file count, sequence floors).
- [ ] Row and object counts reconcile with the Stage-2 manifests (source, bundle, target, archive; `validation-summary.txt` has no unexplained difference).
- [ ] R2 part-checksum probe confirms payload hash enforcement (exit 0). Exit 2 means corrupted bytes were accepted. Exit 1 is inconclusive. Both block cutover. A `--skip-r2-probe` smoke run is NOT a result: its summary says the probe is NOT done and this box stays unchecked.
- [ ] R2 CORS preflight allowed from the frontend origin: `PUT` with `x-amz-content-sha256` (run by `scripts/staging/smoke.sh --apply`, or `scripts/staging/cors-preflight.sh --apply` by hand).
- [ ] CPU measurements recorded and under budget for the production plan. On Workers Free: 90 MB raw upload and 300 MB multipart upload, no error 1102 (`scripts/staging/smoke.sh --cpu-procedure`). On Workers Paid: the staging upload gate does not apply; attach the "Workers Paid go-live" step 5 evidence before cutover is authorized: from the rehearsal deployment in the Paid account, the upload routes, the admin-reachable #295 routes (not claim), export, erasure and all three crons (zero `exceededCpu`, numeric `cpuTime`, p99 under half of `limits.cpu_ms`); and the CPU of `POST /v2/admin/communities/:id/claim-tokens` and `POST /v2/bootstrap/claim`, which the Paid rehearsal cannot measure. Claim evidence must come from one of two sources. (a) Measure it on production after the load (section 7 step 7) and before the traffic switch (section 7 step 8): a migrated super admin issues a claim token for a throwaway community, claims it, and the community is then erased; a failure aborts the cutover (section 9) (**REQUIRES HUMAN APPROVAL**). (b) Use the staging Free run of `scripts/staging/upload-large.ts`. Option (b) deviates from the SPEC-V2 §12 Paid gate, so it counts only with the owner's recorded approval of that deviation (**REQUIRES HUMAN APPROVAL**).
- [ ] On Workers Paid: a service-level test proves `CommunityErasureService.verifyRestorePoint` (`erasureRestoreBlocked`) refuses a restore while an erasure is pending, and it passes in CI (section 10 Known gaps). The live drill cannot reach the pending state.
- [ ] Rehearsals and the rules of the transform ([RAILS-MIGRATION.md, Rows that a rule changed](RAILS-MIGRATION.md#rows-that-a-rule-changed)):
  - Two rehearsals ran on the full backup of all communities, and every stop of each was corrected in V1 before the day: a row that still stops the transform, and a community over the limits (more than 20 repaired or left-out rows, or more than 2 % of a table from 5 such rows). A community over the limits that the owner approved nevertheless carries `--accept-repairs COMMUNITY_ID=COUNT`, with exactly the count that `migration-report.json` gives for it; any other count stops the run.
  - The final transform ran without `--allow-manual`. That option is for rehearsals only: it lets every MANUAL item through and checks no list. On the day, MANUAL items in the transform output are **zero**.
  - `migration-report.json` of the last rehearsal was reviewed with the administrators of each community: what the rules repaired or left out (a date to ask for again, a link to make again, an account that needs an identifier, a role or a code), each with its repair in that document. Every row that belongs to no community has a recorded decision.
  - Each community keeps an active administrator who can sign in. The transform stops otherwise (`no_active_admin`).
- [ ] Manual-review list resolved and signed off:
  - 92 users with null community: 89 are `role_requires_community` and 3 are `super_admin` contradictions; each has a recorded disposition. The 89 are imported when the owner assigns them (`--assign-users`) and archived by the rule otherwise; then they are under the rows of no community in `migration-report.json` and not in `manual-review.json`. The 3 contradictions still stop the run (`role_super_admin_contradiction`), so they are corrected in V1 before the day.
  - 58 videos over 100 MiB are present in R2 (they use the multipart path) and readable.
  - Users with role 100 and `super_admin` true: without `--include-system-users` they are archived with the warning `system_user_archived`; with it they are imported as system administrators (section 7 step 7 can need one). In every full run, with or without `--include-system-users`, the profile photos of the users who are archived, and the resized copies of these photos, are archived too (`media_owner_not_imported` in `active_storage_attachments` and `active_storage_variant_records`; in the report, not MANUAL).
- [ ] Decision A (R2 storage) resolved and any paid plan active.
- [ ] D1 plan limits hold: on Workers Free, database under 500 MB with 10% headroom and row-write estimate under 100,000/day (or a split load across days, or a Paid decision); on Workers Paid (`WORKERS_PLAN=paid`), database within 10 GB with 10% headroom (`guards.ts d1-size --json paid`) and row-write preflight checked against the Paid monthly allowance ([`WORKERS-PAID-PROFILE.md`](./WORKERS-PAID-PROFILE.md) §3 step 6). A real `migrate:rails:load --target d1 --sql-out` run refuses an over-budget estimate unless a person passes `--allow-over-budget`. `--dry-run` only warns and exits 0 when over budget, so a successful dry-run exit is not budget approval: read its warning.
- [ ] Cron triggers within account limit: on Workers Free (5 crons/account), staging (3) crons removed before production (3) is deployed (section 6); on Workers Paid (separate production account, 1,000 crons/account), production account crons verified with `guards.ts crons wrangler.jsonc production <other-crons> paid` ("Workers Paid go-live" step 3).
- [ ] V2 frontend accepted (section 0), custom domain access confirmed, community approvals and custodians recorded, Mapbox notice sent.
- [ ] Rollback rehearsed (section 9) and the Heroku DB and S3 confirmed intact.

### Release evidence bundle (#147)

`scripts/release/evidence.ts` writes one JSON bundle for a commit. Run it in a clean checkout of that commit, after its `main` push CI has finished. Keep the inputs outside the repository, or the tree counts as modified.

```bash
SHA="$(git rev-parse HEAD)"
EV="$(mktemp -d)"
gh run download "$(gh run list --workflow supply-chain.yml --commit "$SHA" --event push --limit 1 --json databaseId --jq '.[0].databaseId')" --name "release-evidence-$SHA" --dir "$EV/image"
gh run download "$(gh run list --workflow ci.yml --commit "$SHA" --event push --limit 1 --json databaseId --jq '.[0].databaseId')" --name restore-drill-reports --dir "$EV/drills"
npm run --silent perf:load:sqlite > "$EV/load-sqlite.json"
npm run --silent perf:load:postgres > "$EV/load-postgres.json" # needs QA_POSTGRES_URL
gh api --method GET --paginate --slurp "repos/{owner}/{repo}/commits/$SHA/check-runs?per_page=100" > "$EV/checks.json"
npx --no-install tsx scripts/release/evidence.ts --strict --commit "$SHA" --ci-checks "$EV/checks.json" \
  --image-evidence "$EV/image/release-evidence.json" \
  --sbom "$EV/image/release-sbom.spdx.json" \
  --vulnerabilities "$EV/image/release-vulnerabilities.json" \
  --drill-dir "$EV/drills" \
  --load-sqlite "$EV/load-sqlite.json" \
  --load-postgres "$EV/load-postgres.json" \
  --out "$EV/evidence-$SHA.json"
```

`--ci-checks <file>` reads the saved check-runs pages; `--gh` makes the same read-only request itself. If the file holds fewer runs than `total_count`, every CI item is `unavailable`. Any CI check that failed for the commit makes the bundle not releasable, whether or not it is a required check; there is no waiver flag. The required list only decides whether a missing, pending or skipped check blocks. Each item is `present`, `unavailable` (with a reason) or `failed`. `--strict` exits 1 if any item is `failed` (which includes evidence from another commit) or a required item is not `present`. The load runs are in-process and do not measure a deployment. A load report fails on any unexpected error, any cleanup failure or any missing scenario. Latency thresholds are enforced only for the four original scenarios (`public-read`, `story-read`, `story-write`, `login`) on SQLite. The newer scenarios are report-only on both backends, and the bundle counts what exceeds their proposed bounds as `advisories`. PostgreSQL latency thresholds are not enforced. `latencyThresholdsEnforced` records whether any were. Archive the bundle with the files it digests.

The bundle is not a release approval. These remain owner tasks, and the bundle records none of them:

- [ ] Staging validation of each launch profile, including the Workers CPU gates.
- [ ] Canary or pilot rollout with abort thresholds.
- [ ] Rollback and restore rehearsal (section 9).
- [ ] Reviewer sign-off, accepted risks and explicit approval of the rollout (**REQUIRES HUMAN APPROVAL**).

### Workers Paid go-live

Use this checklist when deploying production on the Workers Paid profile (`SPEC-V2.md` §5, §7, §12; [`WORKERS-PAID-PROFILE.md`](./WORKERS-PAID-PROFILE.md)).

1. **Subscribe the production account to Workers Paid.** **REQUIRES HUMAN APPROVAL** (payment method). Subscribe only the production Cloudflare account. Staging stays on its separate Workers Free account, so staging cannot rehearse Paid limits. The first Paid CPU measurement happens on the production deployment before it serves communities. Export the production 32-hex `CLOUDFLARE_ACCOUNT_ID` and confirm with `env -u CLOUDFLARE_API_TOKEN npx wrangler whoami`.
2. **Create the production resources first.** The real `database_id` exists only after the database does, and the config guard in step 3 refuses the placeholder. Do this step before step 3. `scripts/staging/provision.sh` is staging-only and refuses production runs for two reasons: `assertStagingName` rejects any name without the `terrastories-staging-` prefix, and running `WORKERS_PLAN=paid scripts/staging/provision.sh` fails at `guard config wrangler.jsonc paid` (`assertStagingConfig` in `scripts/staging/guards.ts`) because `env.staging` stays Free with no `limits.cpu_ms` (`resolve_workers_plan` in `scripts/staging/lib.sh` also refuses empty or unknown values). Create the production D1 database (`DB`), `MEDIA` R2 bucket, and dedicated `ERASURE_RECORDS` R2 bucket (no lifecycle expiration rule, excluded from backups) by hand with `wrangler d1 create` and `wrangler r2 bucket create` (**REQUIRES HUMAN APPROVAL**). Configure `MEDIA` CORS (`PUT`, `x-amz-content-sha256`, expose `ETag`, `maxAgeSeconds >= 3600`, exact frontend origin) and the 1-day abort-incomplete-multipart lifecycle rule by hand (**REQUIRES HUMAN APPROVAL**). `wrangler d1 create` prints the new `database_id`: copy it for step 3.

3. **Fill `env.production` in `wrangler.jsonc` and validate it.** Copy the `env.production` block from `scripts/production/wrangler.env.production.example.jsonc` into `wrangler.jsonc` under `env`. Keep `limits` inside `env.production`, never at the top level (`limits` is inheritable and would break `env.staging` on Free). Replace every `REPLACE-WITH-PROD-*` placeholder (`name`, `DB` `database_name` and `database_id` (the UUID that step 2 printed), `MEDIA` and distinct `ERASURE_RECORDS` bucket names, `vars.PUBLIC_ORIGIN`, `vars.R2_BUCKET_NAME`). Add `"WORKERS_PLAN": "paid"` under `env.production.vars` (unset defaults to `"free"` in `src/config/v2-runtime.ts`). Set `env.production.limits` to `{ "cpu_ms": 30000 }` (the Paid default; leave `limits.subrequests` unset for the 10,000 default). Keep `triggers.crons` as `["0 * * * *", "* * * * *", "*/1 * * * *"]` and keep `ENVIRONMENT` unset. Run both config guards and the deploy dry run:

   ```bash
   npx --no-install tsx scripts/staging/guards.ts prod-config wrangler.jsonc paid
   npx --no-install tsx scripts/staging/guards.ts config wrangler.jsonc free
   env -u CLOUDFLARE_API_TOKEN npx wrangler deploy --env production --dry-run
   ```

   Then count existing cron triggers across all other Workers in the production account (`<other-crons>`), verify the Paid cron and D1 budgets (`1,000` crons per account, 90% of `10 GB` D1) and confirm `version: production` for Time Travel. These need the database from step 2:

   ```bash
   npx --no-install tsx scripts/staging/guards.ts crons wrangler.jsonc production <other-crons> paid
   env -u CLOUDFLARE_API_TOKEN npx wrangler d1 info <prod-db-name> --env production --json --config wrangler.jsonc \
     | npx --no-install tsx scripts/staging/guards.ts d1-size --json paid
   ```

4. **Set secrets and deploy.** Set every production secret by hand (`env -u CLOUDFLARE_API_TOKEN npx wrangler secret put <NAME> --env production` for `AUTH_SERVER_SECRET`, `BOOTSTRAP_SECRET`, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, and optional `MAPBOX_ACCESS_TOKEN`; **REQUIRES HUMAN APPROVAL**) and confirm with `env -u CLOUDFLARE_API_TOKEN npx wrangler secret list --env production`. Apply D1 migrations and deploy (**REQUIRES HUMAN APPROVAL**):

   ```bash
   env -u CLOUDFLARE_API_TOKEN npx wrangler d1 migrations apply <prod-db-name> --remote --env production
   env -u CLOUDFLARE_API_TOKEN npx wrangler deploy --env production
   ```

   Verify `GET /health` returns `200` and `GET` and `HEAD /dev/seed` return `404` before attaching `our.terrastories.app` or serving communities.

5. **Run the CPU procedure against the Paid deployment and check `SPEC-V2.md` §12 Paid gates.** Print the Paid steps with `WORKERS_PLAN=paid scripts/staging/smoke.sh --cpu-procedure`. Note that `scripts/staging/smoke.sh` and `scripts/staging/upload-large.ts` are staging-only: `assertStagingUrl` refuses `our.terrastories.app`, even with `STAGING_ALLOW_HOST`; and `assertPartTarget` in `scripts/staging/upload-large.ts` rejects presigned R2 URLs for non-`terrastories-staging-*` buckets before uploading any part, and `upload-large.ts` leaves behind a disabled `stg-upload-<8 hex>` community and throwaway admin that cannot be deleted without erasure. Timing: run steps 5 and 6 before the go/no-go decision, on a separate rehearsal deployment in the same Paid account, never on the migrated production database. Paid limits are per account, so the measurements carry over. Create the rehearsal's own Worker name, empty D1 database, `MEDIA` bucket and `ERASURE_RECORDS` bucket by hand (`wrangler d1 create`, `wrangler r2 bucket create`; **REQUIRES HUMAN APPROVAL**). Copy `env.production` to a new `env.rehearsal` in `wrangler.jsonc` and put the new names and the printed `database_id` in it. Set its secrets (**REQUIRES HUMAN APPROVAL**). Apply the D1 migrations to the empty rehearsal database before anything else, because bootstrap reads `installation_bootstrap`, `communities` and `users`: `env -u CLOUDFLARE_API_TOKEN npx wrangler d1 migrations apply <rehearsal-db-name> --remote --env rehearsal` (**REQUIRES HUMAN APPROVAL**). Then deploy with `env -u CLOUDFLARE_API_TOKEN npx wrangler deploy --env rehearsal` (**REQUIRES HUMAN APPROVAL**). Keep the rehearsal until step 6 passes, then delete its Worker, database and buckets (**REQUIRES HUMAN APPROVAL**). Next, call `POST /v2/bootstrap` with the rehearsal `BOOTSTRAP_SECRET` (**REQUIRES HUMAN APPROVAL**). It creates one community and its first `admin`, not a `super_admin` (`src/services/bootstrap.service.ts:415` sets `role: 'admin'`). The system routes `POST /v2/admin/communities` and `POST /v2/admin/communities/:id/claim-tokens` need a `super_admin` with `communityId: null`. The only way to get one is `migrate:rails:transform --include-system-users` (`docs/RAILS-MIGRATION.md`), which needs a Stage-1 bundle. The repo has a synthetic Rails fixture (`tests/fixtures/rails/data.sql`, super admin user 24), but no documented command turns it into a bundle: `migrate:rails:capture` reads only a live PostgreSQL source, and only the tests build bundles from the fixture. `scripts/staging/load-community.sh` is hard-wired to `terrastories-staging-db`. So this runbook does not load the fixture into the rehearsal. Do not use system routes on the rehearsal. The bootstrapped community is the throwaway community. Sign in as its admin and run every check below as that admin. Do not use `upload-large.ts` here (it needs system routes). **Claim is not measured on the Paid rehearsal.** `POST /v2/admin/communities/:id/claim-tokens` and `POST /v2/bootstrap/claim` (the `POST /v2/bootstrap/claim` of #295) need other evidence, from one of the two sources in the section 5 CPU checkbox. Option (a) measures claim on production inside the window (section 7 step 7, Paid claim check). Option (b) runs `scripts/staging/upload-large.ts` on the staging Free deployment (it creates a community, issues a claim token and claims it, `scripts/staging/upload-large.ts:643-734`) with `wrangler tail` running, and records both routes' `cpuTime` and outcome in the evidence sheet. Option (b) deviates from the SPEC-V2 §12 Paid gate and counts only with the owner's recorded approval of that deviation (**REQUIRES HUMAN APPROVAL**). Keep credentials in the environment, never in files. Run the 90 MB raw `POST /v2/media` upload (no `role` param) and the 300 MB multipart `/v2/media/uploads` `curl` flow (`create`, parts, `complete`, `DELETE`) by hand per `smoke.sh --cpu-procedure` steps 2 and 3a–3c, exercise every #295 route that an admin can reach (`bootstrap`, `login`, `story write`, `POST /v2/community/export` and artifact download; not claim, see above), and leave the erasure for step 6 (**REQUIRES HUMAN APPROVAL** for rehearsal uploads and route writes). Stream logs while running. This tail covers step 5 only; step 6 runs under its own tail (end of this step):

   ```bash
   env -u CLOUDFLARE_API_TOKEN npx wrangler tail <rehearsal-worker-name> --format json > cpu-tail.json
   # run the step 5 calls in another terminal, then stop the tail
   node scripts/staging/parse-tail.mjs cpu-tail.json
   ```

   `parse-tail.mjs` prints HTTP request rows only. `tailRows()` skips every event without `event.request.url`, so it drops scheduled (cron) invocations, including any that exceeded CPU (`scripts/staging/parse-tail.mjs:47-48`). Check cron events from the raw file with `jq` (a stream of concatenated JSON objects is valid `jq` input). Use the fields `outcome`, `cpuTime` and `wallTime`, plus `event.cron` (a scheduled event carries its cron expression in `event.cron`). Keep the tail running across at least one top of the hour so the hourly cron appears, and across several minutes so the `* * * * *` and `*/1 * * * *` entries appear. The first command below must list all three expressions. A missing expression means no evidence for that cron: extend the tail. `cpuTime` must be a number; a null or missing value is not evidence.

   ```bash
   # cron expressions seen (must list all three)
   jq -s '[.[] | select(.event.cron != null) | .event.cron] | unique' cpu-tail.json
   # count of CPU-limit hits over ALL events, HTTP and cron; must print 0
   jq -s '[.[] | select(.outcome == "exceededCpu")] | length' cpu-tail.json
   # per cron: runs, numeric cpuTime sorted, and p99 (nearest rank); runs with no numeric cpuTime are counted in "missing"
   jq -s '[.[] | select(.event.cron != null)] | group_by(.event.cron)
     | map({cron: .[0].event.cron, runs: length,
            missing: ([.[] | select((.cpuTime | type) != "number")] | length),
            cpuTime: ([.[] | .cpuTime | select(type == "number")] | sort)})
     | map(. + {p99: (if (.cpuTime | length) == 0 then null else .cpuTime[((.cpuTime | length) * 0.99 | ceil) - 1] end)})' cpu-tail.json
   ```

   Pass gates (`SPEC-V2.md` §12): **zero `exceededCpu` outcomes** across all measured routes and crons (the second command prints `0`), a numeric `cpuTime` for every cron run (`missing` is `0` for each cron in the third command), and **p99 `cpuTime` per route and per cron (the `p99` field of the third command) under half of `limits.cpu_ms`** (under `15,000 ms` at `30,000 ms`). Record route or cron, size, p50/p99 `cpuTime`, `wallTime`, and outcome in the operator-private evidence sheet. Then lower `limits.cpu_ms` to about `5x` the slowest route's measured p99 on both `env.rehearsal` and `env.production`, redeploy the rehearsal with `--env rehearsal`, and rerun this check on the rehearsal deployment (**REQUIRES HUMAN APPROVAL**). After the rerun passes, redeploy production with `--env production` so it carries the lowered value (**REQUIRES HUMAN APPROVAL**). Order: finish step 5, including this rerun on the same community, before starting step 6, because step 6 erases that community. Run step 6 under a new tail (`cpu-tail-step6.json`), started before the erasure request and stopped after the restore checks. Apply the same three `jq` checks to it for the crons, and run `parse-tail.mjs` on it for the HTTP routes, including the p99 of `POST /v2/community/erasure` and its inline sweep.

6. **Run export, erasure, Paid restore drill, and 31-day notice checks.** Order matters. Erasure deletes the community and its users, so finish every export check first, then request erasure, then wait for completion and run the restore checks. All of this runs on the rehearsal deployment in the bootstrapped community, signed in as its admin.
   - _Export boundary checks and sweep (before the erasure request):_ With `WORKERS_PLAN=paid`, `src/shared/export-policy.ts` keeps the Free interim export ceilings and raises `workerExportSweepBatchLimit` ([`WORKERS-PAID-PROFILE.md`](./WORKERS-PAID-PROFILE.md) §3 step 6). In the throwaway community (**REQUIRES HUMAN APPROVAL**), verify an export within the caps succeeds, and that a boundary case for each cap fails closed with `422` (no error `1102`): more than `10,000` rows, more than `30` files, and more than `50 MiB` of media (`WORKERS_PAID_EXPORT_MAX_*` in `src/shared/export-policy.ts`). The `64 MiB` archive cap cannot be reached on its own while media stay within `50 MiB` and `30` files, so there is no live boundary check for it. No unit test asserts rejection over `maxArchiveBytes` either: `tests/unit/deterministic-zip.test.ts` only exceeds `maxTotalMediaBytes`. Confirm the minute export-expiry cron sweeps expired artifacts.
   - _Erasure request:_ Paid raises `workerErasureStorageBudget`, `workerErasureD1Budget`, `ERASURE_PASS_MAX_WALL_MS`, and `workerSweepSubrequestBudget` ([`WORKERS-PAID-PROFILE.md`](./WORKERS-PAID-PROFILE.md) §3 step 6). Confirm `ERASURE_RECORDS` is bound. Request the throwaway erasure with `POST /v2/community/erasure` (**REQUIRES HUMAN APPROVAL**). An admin erasure has no notice period (`src/services/community-sovereignty.service.ts:645`), and the `202` handler runs `erasureService.sweep()` inline (`src/routes/community-sovereignty.hono.ts:95-103`), so a small community completes at once and there is no pending window to test live. The refusal while an erasure is pending is not a live drill. It is covered only partly by tests: `tests/hono/erasure-record-store.test.ts:30` and `tests/hono/community-sovereignty-steward.test.ts:1432` assert that the record-only `verifyErasureRestorePoint` rejects while a record is pending. No test calls `CommunityErasureService.verifyRestorePoint` or the database check `erasureRestoreBlocked` (`src/services/community-erasure.service.ts:344-347`), which is the check the operator relies on. That is listed in section 10 Known gaps.
   - _Completion and post-completion restore checks:_ Wait for the erasure to complete within 24 hours. The live drill is post-completion only, against the rehearsal D1 database, never the production database ([`WORKERS-PAID-PROFILE.md`](./WORKERS-PAID-PROFILE.md) §3 step 8, section 9.3). Then record a Time Travel bookmark (`wrangler d1 time-travel info <rehearsal-db-name> --env rehearsal`) and confirm `CommunityErasureService.verifyRestorePoint` refuses any target point before completion. Run an allowed post-completion restore on the rehearsal database and confirm `CommunityErasureService.reconcileRestore` runs after it (**REQUIRES HUMAN APPROVAL**).
   - _31-day worst-case erasure bound:_ On Paid, D1 Time Travel keeps 30 days from when each `DELETE` lands. Live deletion finishes within 24 hours of `T` (`C <= T + 24 h`), where `T` is the request moment — or, for a steward-initiated erasure, when the request takes effect after the steward notice period (`SPEC-V2.md` §7 Backups) — so deleted rows stay recoverable in Time Travel until `C + 30 days` (up to **31 days** after `T`). **Tell every community hosted on Workers Paid this 31-day worst-case bound** (**REQUIRES HUMAN APPROVAL**).
7. **Keep the one-import-per-UTC-day guard.** In `src/services/imports.service.ts`, the daily import limit stays `1` (`429 d1_daily_import_limit`; [`WORKERS-PAID-PROFILE.md`](./WORKERS-PAID-PROFILE.md) §3 step 6). Do not schedule two committed CSV imports on the same UTC day. The optional Paid walkthrough below and the production smoke in section 7 step 9 each use that single import: run them on different UTC days. Skip the section 7 walkthrough only when a Paid walkthrough has actually passed against production (`--workers-plan paid`, no `--allow-destructive`; keep its date and `summary.md` in the evidence folder). The rehearsal checks in steps 5 and 6 do not count: they never commit a CSV import. For `migrate:rails:load --target d1`, `src/migration/v2/load.ts` reads `WORKERS_PLAN` from the migration host's process environment (not `wrangler.jsonc`), so export `WORKERS_PLAN=paid` in the shell when running the Paid load. If running the walkthrough against Paid production (**REQUIRES HUMAN APPROVAL**), pass `--workers-plan paid` (`npm run walkthrough -- --base-url <url> --d1 --workers-plan paid --super-credentials-env`, skipping the Free-only second-import `429` assertions in `scripts/walkthrough/chapters/editor.ts`) **without** `--allow-destructive` (do not run the destructive walk on production unless the owner decides). Even without `--allow-destructive`, the walkthrough writes to production and commits the day's single UTC-day import, so never run it on the same UTC day as a real import.
8. **When and how to raise the export caps.** Workers Paid keeps the **128 MB isolate memory limit**; D1 materializes snapshot rows in memory while ZIP streaming buffers a 5 MiB multipart chunk with two SHA-256 passes and CRC32. Raise the interim caps only when a real community exceeds them and the self-hosted/field-kit profile is not acceptable: (a) measure isolate memory and CPU on a Paid deployment at the target row, file, and byte sizes without hitting error `1102` (**REQUIRES HUMAN APPROVAL** if touching production), (b) update `WORKERS_PAID_EXPORT_MAX_*` in `src/shared/export-policy.ts` with tests, and (c) amend `docs/SPEC-V2.md` (§7 and §12) in the same change.
9. **Rollback.**
   - _Roll back Worker version only:_ Redeploy the prior commit with `env -u CLOUDFLARE_API_TOKEN npx wrangler deploy --env production` (or revert to the prior recorded Worker version; **REQUIRES HUMAN APPROVAL**). A code rollback does not undo D1 writes or R2 changes; use section 9.3 Time Travel and erasure reconciliation for database state.
   - _Switch `WORKERS_PLAN=free` (keep Paid account or prepare downgrade):_ Set `"WORKERS_PLAN": "free"` (or remove it) in `wrangler.jsonc` `env.production.vars` and redeploy with `--env production` (**REQUIRES HUMAN APPROVAL**). That reverts the Worker's sweep, export-sweep, and erasure budgets to the Free values ([`WORKERS-PAID-PROFILE.md`](./WORKERS-PAID-PROFILE.md) §3 step 6); export caps and the 1/UTC-day import limit stay unchanged. Changing `env.production.vars` affects only the Worker: unset `WORKERS_PLAN` (or set `WORKERS_PLAN=free`) in the migration host's process environment so `src/migration/v2/load.ts` uses the Free `d1RowsWrittenBudget`.
   - _Downgrade the Cloudflare account to Free (**REQUIRES HUMAN APPROVAL**):_ Verify every downgrade precondition in [`WORKERS-PAID-PROFILE.md`](./WORKERS-PAID-PROFILE.md) §3 step 10 first (including D1 sizes, cron count, and Free CPU fixes). Then remove `env.production.limits` (Free refuses `limits`), set `WORKERS_PLAN` to `"free"` in `env.production.vars` (and unset it on the migration host), run `npx --no-install tsx scripts/staging/guards.ts prod-config wrangler.jsonc free`, redeploy with `--env production`, and downgrade the Cloudflare plan last (reducing D1 Time Travel retention from `30` days to `7` days).

## 6. Production resources (create-only; before the window)

Production D1 and R2 names do not use the staging prefix, so the staging scripts will not touch them. Create them by hand after the go decision, including a **production `ERASURE_RECORDS` R2 bucket** (a dedicated bucket, no lifecycle expiration rule, excluded from backups, never restored or copied with D1/MEDIA; without it erasure answers 503): **REQUIRES HUMAN APPROVAL**. **Cron limit:** Workers Free allows 5 cron triggers per account. The Worker dispatches 3 exact crons (`0 * * * *`, `* * * * *`, `*/1 * * * *`), staging holds 3, production needs 3, so 6 > 5. Before deploying production on Free, redeploy staging with its `triggers.crons` emptied (or delete the staging Worker after the rehearsal is closed; deletion **REQUIRES HUMAN APPROVAL**), or use the Workers Paid profile (section 5, "Workers Paid go-live"). Never run production without all three crons: the `*/1` entry is the erasure retry. On Free, use the top-level `wrangler.jsonc` block with real ids; on Paid, use `env.production` from `scripts/production/wrangler.env.production.example.jsonc` with `--env production`. Set production secrets (section 2.3), configure bucket CORS and lifecycle by hand with the same values as section 2.4 (the kit only ever touches `terrastories-staging-*`), and deploy the Worker without a route (**REQUIRES HUMAN APPROVAL**). Confirm that `PUBLIC_ORIGIN` is the final custom origin, not `https://example.org` (the Worker returns `503 config-refused` otherwise). Run the production dry-run: `npx wrangler deploy --dry-run` (or `--env production --dry-run` on Paid).

## 7. Maintenance window (blocked on frontend, section 0)

Estimate the length from the full-capture rehearsal. Run from the trusted host. Times are recorded in the evidence folder.

1. **Announce.** Notify communities and stewards of the window. **REQUIRES HUMAN APPROVAL.**
2. **Heroku maintenance mode on:** `heroku maintenance:on -a terrastories`. **REQUIRES HUMAN APPROVAL.** The source writer boundary must cover relational writes, background jobs, attachments and stored-object uploads.
3. **Record the dyno formation, then drain and freeze writers.** First `heroku ps -a terrastories` and `heroku ps:type -a terrastories`; save the exact formation (every process type, quantity and size: web, worker, any scheduler or release process) in the evidence folder. Then scale every listed type to 0, for example `heroku ps:scale web=0 worker=0 -a terrastories`, and verify with `heroku ps` that nothing runs. Heroku Scheduler jobs are add-on triggers: record and disable them too. The legacy source is now read-only. **REQUIRES HUMAN APPROVAL.**
4. **Final Heroku backup:** `heroku pg:backups:capture -a terrastories`, then `heroku pg:backups:download` to the restricted store; record the backup id and checksum. **REQUIRES HUMAN APPROVAL** (production data copy).
5. **Final S3 capture, full** (do not pass `--community`), from the quiescent source into a new bundle directory, with read-only AWS credentials from the environment. Verify per RAILS-MIGRATION.md ("Required verification before accepting Stage 1"). **REQUIRES HUMAN APPROVAL.**
6. **Transform, full**, then review `validation-summary.txt` and `manual-review.json` (written only when there are MANUAL items) and confirm that MANUAL items are zero, except the items that section 5 allows, and that the manifest counts equal the rehearsal counts.
7. **Load production D1 + R2.** On Workers Paid, export `WORKERS_PLAN=paid` on the migration host for `migrate:rails:load --target d1`, and add `--env production` to every `wrangler d1` command below so Wrangler selects `env.production`'s `DB` binding. Take a D1 export (`wrangler d1 export <db> --remote ...`) and record a Time Travel bookmark (`wrangler d1 time-travel info <db>`) first. To restore that export into an empty database, first write its restorable copy (`npx tsx scripts/ops/d1-export-reorder.ts <export.sql> <output.sql>`, then `npx wrangler d1 execute <DB_NAME> --remote --file <output.sql>` with `--env production` added on Paid): as written it fails with `foreign key mismatch` ([OPERATIONS-GOVERNANCE.md §6.5](./OPERATIONS-GOVERNANCE.md#65-restore-drills-rporto-targets-and-rollback-policy), "Retained D1 export"). Then run the underlying staging-equivalent commands by hand against the production names (the staging wrapper refuses them). Every `migrate:rails:load` call takes `--transform-output <stage-2-output-dir>`: `npm run migrate:rails:load -- --transform-output <dir> --target d1 --dry-run` (over budget it warns and exits 0; read the warning), then the same command with `--dry-run` removed and `--sql-out <new-dir>` added (`npm run migrate:rails:load -- --transform-output <dir> --target d1 --sql-out <new-dir>`; it refuses an over-budget estimate and an existing `<new-dir>`), `wrangler d1 migrations apply <db> --remote` (`--env production` on Paid), each SQL file via `wrangler d1 execute <db> --remote --file <new-dir>/<file>` (`--env production` on Paid) in `d1-import.json` order, `npm run migrate:rails:load -- --transform-output <dir> --target r2 --bucket <bucket>`, then `wrangler d1 execute <db> --remote --file <new-dir>/verify.sql` (`--env production` on Paid). **REQUIRES HUMAN APPROVAL** before the first remote write. Paid claim check (Workers Paid with claim option (a) only; step 6 must then run the transform with `--include-system-users` so a null-community super admin exists, and that account must sign in before this check): with `env -u CLOUDFLARE_API_TOKEN npx wrangler tail <prod-worker-name> --format json > cpu-tail-claim.json` running, a migrated super admin creates a throwaway community (`POST /v2/admin/communities`), issues its claim token (`POST /v2/admin/communities/:id/claim-tokens`) and claims it (`POST /v2/bootstrap/claim`); the throwaway community is then erased (`POST /v2/community/erasure`) by the community admin that the claim created, signed in with its own password and step-up re-verification. A super admin gets `403` here unless designated steward, and a steward erasure waits out a notice period (`src/services/community-sovereignty.service.ts:585-623`). Run `parse-tail.mjs` on the file: zero `exceededCpu` and p99 `cpuTime` under half of `limits.cpu_ms` for both claim routes (**REQUIRES HUMAN APPROVAL**).
8. **Traffic switch.** Attach the custom domain `our.terrastories.app` to the Worker (or the frontend that calls it) and make `terrastories.herokuapp.com` redirect to it. DNS or route changes: **REQUIRES HUMAN APPROVAL.** Note the previous DNS records first (rollback needs them) and lower the TTL beforehand.
9. **Production smoke.** Health 200, `/dev/seed` 404 (GET and HEAD) via curl. Then `npm run walkthrough -- --base-url https://our.terrastories.app --d1 --super-credentials-env` (add `--workers-plan paid` on Paid) **without** `--allow-destructive` (the destructive walk creates and erases a disposable community; do not run it on production unless the owner decides; even without `--allow-destructive`, the walkthrough writes to production and commits the day's single UTC-day import — **REQUIRES HUMAN APPROVAL**). Capture summary.
10. **Community acceptance.** Each steward confirms their community; record acceptance date and custodian. Acceptance starts the 30-day retention clock.
11. **Close the window**, announce completion. **REQUIRES HUMAN APPROVAL.**

Abort criteria before step 8: any failed verify, any count mismatch, any MANUAL item that section 5 does not allow, and on Workers Paid a failed Paid claim check (step 7). Abort means: leave Heroku untouched, restore the recorded formation (`heroku ps:scale web=<n> worker=<n> ...` for every type, then re-enable Scheduler jobs), `heroku maintenance:off`, and wipe nothing on Heroku or S3. **REQUIRES HUMAN APPROVAL** for each of these Heroku writes.

## 8. Post-cutover and Heroku shutdown

1. **Archive custody (SPEC-V2 §10.4).** The Stage-2 legacy archive, the Heroku backup and the Stage-1 bundle stay encrypted in the restricted store, with the custodian and retention window recorded per community. The runtime never reads the archive. The Stage-1 bundle may be deleted only after every payload has exactly one checksum-verified manifest disposition (§10.4).
2. **Retention: 30 days** after each community accepts (unless it sets another window). Keep the Heroku database and S3 bucket read-only for that window as the rollback source.
3. **Destruction attestation** at window end: the custodian attests deletion of the archive and retained copies; record who, when, and what. Destroying archive copies: **REQUIRES HUMAN APPROVAL** (irreversible).
4. **Heroku shutdown and add-on removal, only after acceptance and the retention window,** and only after the V2 frontend is live (section 0): scale to zero is already done; `heroku addons:destroy` for Postgres, deleting the app, emptying the S3 bucket and removing AWS credentials are all irreversible. **REQUIRES HUMAN APPROVAL** for each, from the project owner, in writing. No script or agent does this automatically.
5. Re-enable normal operation: keep `ORPHAN_SWEEP_PAUSED` off, confirm hourly cron runs, and schedule Slice 15 cleanup.

## 9. Rollback

Before DNS switch (steps 1 to 7): nothing user-facing changed. Leave Heroku as is (abort criteria above). Production D1/R2 may be wiped with the ledger-guarded `wipe-and-retry.sql` (**REQUIRES HUMAN APPROVAL**).

After DNS switch, within the retention window:

1. Restore the previous DNS records (recorded in step 8) or detach the custom domain from the Worker. **REQUIRES HUMAN APPROVAL.**
2. Restore Heroku to the **recorded formation** from window step 3: scale every process type (web, worker, scheduler and any other) back to its recorded quantity and size, re-enable Heroku Scheduler jobs, check with `heroku ps`, then `heroku maintenance:off` (**REQUIRES HUMAN APPROVAL** for each Heroku write). Scaling only web leaves background jobs (mail, ActiveStorage processing) stopped. The Heroku DB and S3 were read-only and untouched, so Rails serves the pre-window state. Writes made on V2 after cutover are not carried back; export them first if the community needs them (community export API).
3. D1 problems that do not need a full rollback: use Time Travel, but a restore can resurrect a community that was erased after the bookmark, so the erasure procedure comes first. Record the bookmark before every load (`wrangler d1 time-travel info <db>`; add `--env production` on Workers Paid). Then, per [OPERATIONS-GOVERNANCE.md §6.4](./OPERATIONS-GOVERNANCE.md#64-restore-hold-for-the-orphan-sweeper) and [src/services/ERASURE-OPERATIONS.md](../src/services/ERASURE-OPERATIONS.md):
   1. Quiesce the deployment (no traffic) and set the orphan-sweep hold (`ORPHAN_SWEEP_PAUSED=true` or the `system/orphan-sweep-hold` object).
   2. Run `CommunityErasureService.verifyRestorePoint(targetTimestamp, now)` against the live database and the `ERASURE_RECORDS` bucket. It refuses the restore while an erasure is pending or when the target is before any recorded erasure completion; in that case do not restore, forward-fix instead.
   3. `wrangler d1 time-travel restore <db> --bookmark=<id>` (add `--env production` on Workers Paid; destructive, overwrites the database).
   4. Before serving: `CommunityErasureService.reconcileRestore(targetTimestamp, now)` re-applies every retained erasure (objects, multipart uploads, rows, sessions). A failure keeps the deployment closed.
   5. Verify D1 and R2 agree, then lift the hold and reopen.
      The `ERASURE_RECORDS` bucket is never restored, rotated or copied with D1 or MEDIA. Time Travel keeps 7 days on Free and 30 days on Paid (see section 5 "Workers Paid go-live" step 9 for Paid rollback). **REQUIRES HUMAN APPROVAL.**
4. A Worker code rollback does not undo database writes (CLOUDFLARE-STAGING.md, "Teardown and rollback").

## 10. Known gaps

- **V2 frontend not built.** The Rails UI cannot be retired and Heroku shutdown is blocked until the frontend ships and is accepted (section 0).
- **#282: CSV import media on Workers.** The import preview no longer parses or hashes media on Workers: media is staged first with `POST /v2/media` and listed by file id (`mediaFileIds`). Commit compares the SHA-256 and size R2 holds for each verified `POST /v2/media` upload and reads no body; only an object R2 holds no SHA-256 for is still hashed in TypeScript. A direct multipart upload completed on Workers has no verified digest and still cannot be imported there. Prove a bulk import with media on the staging Free account before promising it.
- **Per-community storage quota** is open (SPEC-V2 open question 15).
- **R2 multipart integrity.** R2 verifies each part against the signed SHA-256 payload hash and length. The API checks the assembled size and sniffs the media type. `File.checksum` is null for multipart uploads on Workers.
- **R2 Free 10 GB** versus 30 GB media (decision A).
- **Restore refusal while an erasure is pending is untested at the service level.** No test calls `CommunityErasureService.verifyRestorePoint` or `erasureRestoreBlocked`; only the record-only `verifyErasureRestorePoint` is tested (`tests/hono/erasure-record-store.test.ts:30`). The live drill cannot reach the pending state (admin erasure completes inline). A passing test is a Workers Paid go-live prerequisite (section 5).
- **Claim is not measured on the Paid rehearsal.** The rehearsal did not create a super admin (one can now be created on a fresh database: `docs/SUPER-ADMIN-SETUP.md`). Claim CPU is measured on production after the load, or taken from the staging Free run with the owner's recorded approval of that deviation (section 5).
- **Time Travel on Free** keeps 7 days; the retention window is 30 days, so archive custody, not D1, is the long-term rollback source.
- The staging kit was authored offline; its first real run (2026-11-23, section 3) found and fixed the issues listed there. Expect further wrangler flag drift on later runs (`d1 execute` flags, `d1 list --json` shape).
