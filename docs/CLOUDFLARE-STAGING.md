# Cloudflare staging — operational reference

**Status (2026-11-29):** Hono Workers/D1/R2 staging exists (#297). Workers Free is the default/staging profile; Paid is an approved production option, subject to human approval and profile-specific proof. Use [CUTOVER-RUNBOOK](CUTOVER-RUNBOOK.md), [OPERATIONS-GOVERNANCE](OPERATIONS-GOVERNANCE.md), and [WORKERS-PAID-PROFILE](WORKERS-PAID-PROFILE.md) for current procedures. The rejected Containers experiment and pre-Hono feasibility analysis are preserved in [Git history](https://github.com/Terrastories/terrastories-api/blob/38a664b0de7f58b4107b8b89ea447b53aa7a9b4d/docs/CLOUDFLARE-STAGING.md). The retained command outline below is historical and must be checked against current `scripts/staging/`, `wrangler.jsonc` and the pinned CLI before use; it does not authorize remote mutations.

Development routes and the demo CLI seeder require exactly `NODE_ENV=development`
or `NODE_ENV=test`. Unset, staging, production, field-kit, offline and unknown
values do not enable them. Unset mode selects production; unknown values reject startup.
The development-only npm scripts (`npm run dev`, `npm run db:seed`) set
`NODE_ENV=development` themselves (POSIX shell syntax; Linux/macOS). Other
tooling needs `export NODE_ENV=development`; setting it only in a dotenv file
does not opt in. `npm start`, `build` and `db:migrate` never set it.
Use `NODE_ENV=production` for staging; `staging` names the deployment environment,
not the application runtime mode. Never seed staging with demo credentials.
Field-kit/offline installations also require a unique SESSION_SECRET; generate it
locally and keep it across restarts. They use ordinary session login, without a
shared offline admin marker.

## Implementation and deployment plan

Issue #147 owns staging integration. Follow SPEC-V2 Sections 5, 7, 8, 12 and 13
and roadmap Phase 9; this document does not declare a release ready.

1. Hono, D1/R2 and durable sessions are implemented. Prove
   login, protected media, revocation and Rails bcrypt verification on the real
   platform while retaining PostgreSQL and offline SQLite support.
2. Pin Wrangler locally and commit a reviewed `wrangler.jsonc` with an isolated
   `staging` environment: dedicated Worker name, D1 `DB` and R2 `MEDIA` bindings,
   compatibility date/flags, and `ENVIRONMENT` unset (unset means production —
   the strictest rules). The configuration gate (#150,
   `docs/OPERATIONS-GOVERNANCE.md`) then requires a real `PUBLIC_ORIGIN` in the
   staging `vars` — the deployed workers.dev URL or custom origin — and refuses
   to serve (`503 {"code":"config-refused"}` on every route, including
   `/health`) while the committed `https://example.org` template or a missing
   origin remains. Set `CORS_ORIGINS` only if a second origin needs credentialed
   access. Check binding names against the current adapters. Do not bind production
   data. Use a workers.dev URL; do not change DNS. Confirm the intended account
   and resource costs before creating anything; paid resources need approval.
   Local `wrangler dev` must not carry staging values: put
   `ENVIRONMENT=development` and a local `PUBLIC_ORIGIN` (a loopback origin,
   or empty to unset it — the committed template's `https://example.org` is
   refused in every mode) in a gitignored `.dev.vars` file; Wrangler loads
   `.dev.vars` only for local development, never for deploys.
3. Supply `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` through the operator
   environment. Supply application secrets through Wrangler secrets; never
   commit their values. With production mode selected (explicitly or by an unset runtime mode), startup refuses
   missing or known-placeholder secrets: Node startup rejects missing or
   known-placeholder `JWT_SECRET`/`SESSION_SECRET` (minimum 32 characters each),
   and the V2 runtime gate refuses missing, sub-32-character or placeholder
   `AUTH_SERVER_SECRET` (the prelogin HMAC key, SPEC-V2 §7) on both Node startup
   and every Worker served in production mode. Supply unique values for both and
   verify secret presence without printing them; review the final Worker adapter
   for its exact secret requirements. D1/R2 use bindings rather than `DATABASE_URL` or
   local upload-directory variables.
4. Use the following historical command outline only after checking the current staging scripts and configuration. Validate commands against the pinned CLI before execution.

   ```bash
   cf auth whoami
   npx wrangler whoami
   npx wrangler deploy --env staging --dry-run
   npx wrangler secret put JWT_SECRET --env staging
   npx wrangler secret put SESSION_SECRET --env staging
   npx wrangler secret put AUTH_SERVER_SECRET --env staging
   npx wrangler d1 info terrastories-staging --env staging
   npx wrangler d1 export terrastories-staging --remote --env staging --output "d1-backup-$(date -u +%Y%m%dT%H%M%SZ).sql"
   npx wrangler d1 time-travel info terrastories-staging --env staging
   npx wrangler d1 migrations apply terrastories-staging --remote --env staging
   npx wrangler deploy --env staging
   ```

   Review the dry-run output and account before remote mutations. Provision the
   isolated D1 database and R2 bucket and configure their bindings before applying
   migrations. Check that `d1 info` reports `version: production` (Time Travel
   needs it; Wrangler 3.4.0 or later). Keep the timestamped export as a
   retained copy. It is imported into an empty database only after
   `npx tsx scripts/ops/d1-export-reorder.ts <export.sql> <output.sql>` writes
   its restorable copy, then
   `npx wrangler d1 execute <DB_NAME> --remote --file <output.sql>`: as written
   the export fails with `foreign key mismatch`
   ([OPERATIONS-GOVERNANCE.md §6.5](./OPERATIONS-GOVERNANCE.md#65-restore-drills-rporto-targets-and-rollback-policy),
   "Retained D1 export"; checked against the local exporter only). Record the
   bookmark that `d1 time-travel info` prints
   immediately before the apply. `wrangler d1 migrations apply` is not known to
   run a migration file atomically. Before any restore, set the restore hold so
   the hourly orphan-sweep cron (`0 * * * *`) cannot delete restored bytes whose
   `files` rows are not yet visible to it — a Time Travel restore recreates
   database state, not storage, and the cron reacts within the hour:
   - Workers binding: `ORPHAN_SWEEP_PAUSED=true` (re-enable only after the
     restored D1 and R2 agree), or
   - `system/orphan-sweep-hold` object in the MEDIA bucket
     (`npx wrangler r2 object put <bucket>/system/orphan-sweep-hold --file /dev/null --remote`; wrangler requires a body, so pass the empty file);
     remove it with
     `npx wrangler r2 object delete <bucket>/system/orphan-sweep-hold --remote`
     once they do;

   the hourly cron is the reaction window — the hold closes it. See
   [`OPERATIONS-GOVERNANCE.md` §6.4](./OPERATIONS-GOVERNANCE.md#64-restore-hold-for-the-orphan-sweeper)
   for the full procedure and the exact hold semantics. If a run fails after a
   migration's guard, do not restore in place: follow
   [`OPERATIONS-GOVERNANCE.md` §6.4-6.5](./OPERATIONS-GOVERNANCE.md#65-restore-drills-rporto-targets-and-rollback-policy)
   — hold the orphan sweep, then restore
   into a fresh database (D1 Time Travel is always on: 7 days of history on
   Workers Free, 30 on Paid,
   https://developers.cloudflare.com/d1/reference/time-travel/). On
   SQLite, run the
   post-restore step (`scripts/ops/post-restore.ts sqlite <restored-file>
--replay-from <frozen-db> --after-audit-id <n>`) before serving to purge credentials and replay
   account changes. On PostgreSQL, the automated replay exists too: run
   `post-restore.ts postgres --replay-from --after-audit-id <n>` with
   `DATABASE_URL` and `POST_RESTORE_FROZEN_DATABASE_URL` in the environment,
   as [OPERATIONS-GOVERNANCE.md §6.5](./OPERATIONS-GOVERNANCE.md#65-restore-drills-rporto-targets-and-rollback-policy)
   ("PostgreSQL replay") describes. Without `--replay-from` it only purges
   credentials; account and authority changes since the backup are then
   reconciled by hand against the frozen pre-restore database before it
   serves. On D1 there is no `post-restore.ts`;
   the equivalent credential purge is the R1a emergency global
   session/code/token revocation (OPERATIONS-GOVERNANCE §3, R1a) run against
   the restored database, followed by the restore-only block of
   OPERATIONS-GOVERNANCE §6.5 (export tokens and the password-reset and
   remember-me columns of `users`), which a Time Travel restore needs as much
   as a retained export does; account changes since the backup are reconciled by
   hand against the frozen pre-restore copy before it serves traffic. Reconcile
   against the out-of-band erasure records,
   and lift the hold only after the restored D1 and R2 agree with each other.
   See the header of `src/db/migrations/0005_composite_tenant_fks.sql`. Secrets are entered
   interactively or supplied from an approved
   environment-backed secret source. Seed only synthetic data through authorized
   V2 bootstrap/import tooling, not the development endpoint or demo seeder.

5. Record exact Git SHA, Worker version/deployment identity, migration version,
   bindings and test results. With `STAGING_URL` set to the deployed workers.dev
   URL, verify health and absent development routes (including automatic HEAD):

   ```bash
   test "$(curl -sS -o /dev/null -w '%{http_code}' "$STAGING_URL/health")" = 200
   test "$(curl -sS -o /dev/null -w '%{http_code}' "$STAGING_URL/dev/seed")" = 404
   test "$(curl -sS -I -o /dev/null -w '%{http_code}' "$STAGING_URL/dev/seed")" = 404
   ```

   Run the canonical auth, sovereignty, media, migration, and failure tests on
   that deployment. A health check alone is insufficient release evidence.

## Teardown and rollback

Preserve the prior Worker version and database backup before upgrades. Rehearse
Worker rollback separately from D1 restore/forward-fix; code rollback does not
undo database writes. Before destructive teardown, confirm account, environment,
resource names and retention approval. Delete only the dedicated staging Worker
(`npx wrangler delete --env staging`), then its dedicated D1 database and R2 bucket
using the pinned CLI's help after any required export/backup. Never delete shared
resources. No teardown has been performed by this change.

## Primary references

- [Wrangler environments](https://developers.cloudflare.com/workers/wrangler/environments/)
- [Node.js compatibility](https://developers.cloudflare.com/workers/runtime-apis/nodejs/)
- [Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/)
- [Worker secrets](https://developers.cloudflare.com/workers/configuration/secrets/)
- [Local development variables (`.dev.vars`)](https://developers.cloudflare.com/workers/local-development/environment-variables/)
