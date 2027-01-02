# Rails migration operator runbook

This document is the operational companion to the migration contract in `docs/SPEC-V2.md`. It explains how to create and handle a **Stage-1 lossless source bundle** from a legacy Terrastories Rails deployment.

Stage 1 preserves the source. It does **not** yet produce the final canonical V2 runtime database. The later Stage-2 transform consumes a verified bundle and writes the approved V2 SQLite/D1-compatible or PostgreSQL schema.

## Safety boundary

A migration bundle contains sensitive community data. Treat it as a database backup, not as a normal build artifact.

- Run capture only on a trusted migration host.
- Prefer a dedicated PostgreSQL account with the minimum privileges needed to read the complete Rails database.
- The capture transaction is `READ ONLY` and `REPEATABLE READ`; the tool never writes to the source database.
- The PostgreSQL account must be able to see **all** source rows. Capture disables row-security filtering inside the read-only transaction so PostgreSQL fails rather than silently producing a partial bundle when RLS prevents a complete read.
- Never use production/community data in CI, issue attachments, PR comments, public Actions artifacts, or third-party review services.
- Bundle files are created with owner-only permissions on POSIX systems. Encrypt the bundle whenever it leaves the trusted migration host or is retained as a backup.
- Keep retention and deletion under the community/operator's control.

## Supported source contract

Stage 1 supports two pinned `Terrastories/terrastories` revisions selected automatically from the observed `max(schema_migrations.version)` in the source database, and fails closed on any other migration version:

1. **`2024_04_10_210545`** (`schema_migrations.version = '20240410210545'`)
   - Legacy repository: `Terrastories/terrastories`
   - Commit: `f6f033a17bd4a4c600ffea8bc2e773d243f88f72`
   - Contract profile: `rails-2024_04_10_210545`
2. **`2025_11_20_170000`** (`schema_migrations.version = '20251120170000'`)
   - Legacy repository: `Terrastories/terrastories`
   - Commit: `3983848d9ba483e8bf14dcb38d9bafda68685870`
   - Contract profile: `rails-2025_11_20_170000`
   - Schema delta: adds `themes.expose_mapbox_credentials boolean NOT NULL DEFAULT false`

The capture tool records the selected contract profile, observed `schema_migrations` version, and a digest of the **actually discovered** PostgreSQL schema. It validates that the required pinned Rails tables and columns exist (by name and type regardless of column ordinal order), and does not use that allowlist as the universe of preserved data: unknown or community-specific public tables are captured too.

If the source predates, postdates, or has unreviewed schema versions beyond the two supported pins, capture fails closed rather than silently accepting an unreviewed source. Extend and review the source contract before capturing that deployment. If application tables exist outside PostgreSQL's `public` schema, Stage 1 likewise fails closed rather than silently skipping them.

## ActiveStorage blob source

Database rows alone are not a complete Terrastories migration. Every selected ActiveStorage blob is verified by byte size, Rails base64-MD5 checksum (when present), and SHA-256 before the bundle is accepted. Missing, truncated, changed, or corrupt media fails the entire capture.

Stage 1 supports two `--blob-source` modes:

1. **`disk` (default)** — reads from `--blob-root`, which may use either a flat export (`<blob-root>/<key>`) or Rails DiskService layout (`<blob-root>/<first 2 chars>/<next 2 chars>/<key>`).
2. **`s3`** — streams objects directly over AWS Signature Version 4 (`GET`) from `--s3-bucket` and `--s3-region` (with optional `--s3-prefix` and `--blob-concurrency`, default `4`, with bounded retries and exponential backoff). By default, ActiveStorage keys are fetched directly at `<key>` (or `<prefix>/<key>` if `--s3-prefix` is provided).

For `--blob-source s3`, credentials are read **exclusively from environment variables**:

- `AWS_ACCESS_KEY_ID` (required)
- `AWS_SECRET_ACCESS_KEY` (required)
- `AWS_SESSION_TOKEN` (optional, for temporary STS credentials)

Never pass AWS credentials on the command line or store them in `manifest.json` or `validation-summary.txt`.

## Community allowlist (`--community`)

By default, Stage 1 downloads every row in `active_storage_blobs`. When staging or migrating a subset of communities (for example, capturing a single pilot community from a large production S3 bucket), pass `--community <id|slug>` one or more times:

- **All relational source rows are still captured losslessly** in `legacy.sqlite` across every table and community.
- **Only blobs reachable from the selected communities are downloaded**: attachments on `Community`, `Place`, `Speaker`, `Theme`, `User`, and `Media` (via `stories.community_id`) belonging to those communities, plus transitive `ActiveStorage::VariantRecord` and `ActiveStorage::Blob` `preview_image` blobs derived from them.
- **Every other blob is recorded in `manifest.json` with `disposition: "not_selected"`** (preserving `key`, `byteSize`, and `railsChecksum`, with `sha256: null` and no bytes written under `blobs/`), and `validation-summary.txt` reports both `Blobs selected` and `Blobs not_selected` counts.

**A `--community` bundle is partial: it lacks file bytes, not rows.** Stage 2 therefore decides that a row is absent, and applies the rules, exactly as on a complete bundle; only a file that must be imported or archived and whose bytes are not in the bundle stops the run (`media_bytes_not_captured`). `manifest.json` records `complete: false` (it is `true` only for a full capture with no allowlist) and `validation-summary.txt` says `Status: PARTIAL CAPTURE (community_allowlist) — NOT A COMPLETE SOURCE CAPTURE`. Allowlist bundles are for staging and rehearsal only. Stage 2 must refuse a partial bundle unless the transform is also community-scoped to a subset of the selected communities, and a partial bundle never qualifies for cutover.

Allowlist capture fails closed if `active_storage_attachments` contains any `record_type` outside the known set (`Community`, `Place`, `Speaker`, `Theme`, `User`, `Media`, `ActiveStorage::Blob`, `ActiveStorage::VariantRecord`); the error lists the unknown type names with attachment counts only. Capture without `--community`, or extend the resolver.

## Database credentials

Do **not** put a production database password directly in `--source`; shell history and process listings can expose command-line arguments.

Prefer PostgreSQL's password-file mechanism on the trusted migration host. Create a dedicated `pgpass` file outside the repository, restrict it to the operator, and point libpq-compatible clients at it:

```bash
chmod 600 /trusted/path/terrastories.pgpass
export PGPASSFILE=/trusted/path/terrastories.pgpass
```

Use a source URL that contains the host/user/database identity but not the password. Keep the password file and any environment configuration outside the repository and remove/rotate temporary migration credentials after the operation.

## Capture commands

Local disk export (full):

```bash
npm run migrate:rails:capture -- \
  --source 'postgresql://USER@HOST:PORT/DATABASE' \
  --blob-root /trusted/path/to/active-storage-export \
  --output /trusted/path/to/terrastories-rails-bundle
```

S3 single-community staging capture (credentials from environment only):

```bash
export AWS_ACCESS_KEY_ID=...
export AWS_SECRET_ACCESS_KEY=...
npm run migrate:rails:capture -- \
  --source 'postgresql://USER@HOST:PORT/DATABASE' \
  --blob-source s3 \
  --s3-bucket BUCKET_NAME \
  --s3-region us-east-2 \
  --community my-community-slug \
  --output /trusted/path/to/terrastories-rails-bundle
```

(Equivalently: `npx tsx scripts/migrate-rails.ts ...`.)

Do not reuse an output directory. The tool refuses to overwrite an existing destination. It writes to an owner-only temporary directory and only renames that directory to the requested final path after database capture, media verification, SQLite archive self-verification, manifest creation, validation-summary creation, and source-transaction completion all succeed.

If the run fails, there must be no final bundle that could be mistaken for success.

## Bundle contents

A successful Stage-1 directory contains:

```text
terrastories-rails-bundle/
  legacy.sqlite
  manifest.json
  validation-summary.txt
  blobs/
    <active-storage-key>
```

`legacy.sqlite` is a portable source archive. It stores:

- every discovered public source table and row;
- ordered source column metadata including PostgreSQL formatted types, precision/scale/length/default/generation/collation information;
- primary keys, constraints, indexes, and row-security state;
- source values using PostgreSQL text representation to avoid JavaScript bigint/decimal/timestamp precision coercion;
- deterministic per-row and per-table SHA-256 digests.

Before the bundle is accepted, Stage 1 closes and reopens the SQLite archive read-only, runs SQLite integrity/foreign-key checks, re-verifies persisted schema metadata, re-hashes every persisted row and table, and confirms total counts. The final archive byte size and SHA-256 are then recorded in `manifest.json`.

`manifest.json` records the source profile, selected contract profile, pinned legacy commit, observed schema version, actual schema digest, archive size/SHA-256, table/row counts, schema metadata, ActiveStorage metadata, Rails checksums, and blob SHA-256 values. It intentionally does not reproduce full source rows.

`validation-summary.txt` is a human-readable, owner-only acceptance aid. It reports source provenance, archive digest, total/table row counts, and blob count while intentionally excluding source row contents, password hashes, provider/database credentials, reset/session tokens, and media names. It is evidence for Stage-1 source preservation only; it does not declare V2 cutover complete.

## Required verification before accepting Stage 1

A successful process exit is necessary but not sufficient for a real migration. Before accepting a production bundle:

1. Keep the original Rails database backup and original media export unchanged.
2. Confirm the manifest's observed schema version and contract profile, and investigate any unexpected source schema/custom tables rather than deleting them.
3. Confirm all discovered tables have recorded row counts and hashes and that `validation-summary.txt` reports the same aggregate/table counts.
4. Confirm the manifest records `legacy.sqlite` size/SHA-256 and accounts for every ActiveStorage blob, with no missing/checksum failures.
5. Store the bundle encrypted if retained or transferred.
6. Record who performed the capture, the source backup/snapshot identity, capture date, tool commit, and destination custody outside the public repository.
7. Do not delete or alter the legacy deployment solely because Stage 1 succeeded. Cutover requires the later Stage-2 transform plus end-to-end user/data validation from `SPEC-V2.md`.

If custody or transfer could have modified the bundle after capture, recompute and compare the archive/blob SHA-256 values before Stage 2. A hash mismatch invalidates that copy; recreate or restore it from the trusted capture rather than editing the manifest.

## Failure and rerun rules

- Fix the source/export/precondition that caused the failure; do not weaken validation to make the run pass.
- Rerun into a **new empty output path**.
- An unpinned `schema_migrations` version, missing required Rails table/column/type, unreadable source row, row-security visibility problem, unsupported non-public application table, SQLite archive integrity/hash mismatch, missing/corrupt blob, changed row count, or destination collision is a hard failure.
- Do not hand-edit `legacy.sqlite`, `manifest.json`, or `validation-summary.txt` and then treat the result as a valid capture. Recreate the bundle from the authoritative source.

## Stage-2 boundary

Stage 2 consumes the verified Stage-1 bundle rather than querying Rails directly, and maps it into the canonical V2 SQLite/D1-compatible and PostgreSQL schemas:

- map canonical records and preserve/remap IDs explicitly;
- preserve Rails viewer/member/editor/admin/super-admin semantics;
- preserve username-or-email login identifiers and legacy bcrypt hashes as wrapped client-bcrypt verifiers;
- map story audience levels without weakening private/disabled-community publication boundaries;
- migrate every attachment role and external media link;
- retain intentionally non-runtime data (including `themes.expose_mapbox_credentials`, provider credentials, raw timestamps, and operational tables) in the restricted legacy archive;
- change or leave out a row that cannot be mapped by a rule, never guessing, and report it ([Rows that a rule changed](#rows-that-a-rule-changed)); a state that no rule covers stops the run or needs a manual disposition;
- validate the same canonical fixture against both SQLite/D1-compatible and PostgreSQL targets.

## Stage-2 transform (SQLite target)

```bash
npm run migrate:rails:transform -- \
  --bundle /trusted/path/terrastories-rails-bundle \
  --output /trusted/path/terrastories-v2-out \
  [--community <id|slug> ...] [--include-system-users] [--allow-manual] \
  [--assign-users <file>] [--accept-repairs <community id>=<count> ...] \
  [--require-media-conversion]
```

**Prerequisites.** Only when the selection holds a `video/mpeg` attachment that will be converted (see Legacy type conversion): `ffmpeg` and `ffprobe` on `PATH`, version 4.4 or newer (Ubuntu 22.04; older releases are not supported), built with the `libvpx-vp9` and `libopus` encoders (Debian/Ubuntu: `apt-get install ffmpeg`). They are looked up before anything is written. SVG conversion needs the installed npm dependencies (`sharp`) and, for drawings with text, fontconfig (`fc-list`) and fonts (Debian/Ubuntu: `apt-get install fontconfig fonts-dejavu`; the production Alpine image has neither); text in an SVG is drawn with the fonts installed on the migration host (install the fonts your drawings use; a different font changes the look without any warning). Text with a character that no installed font has is refused (`svg_missing_font`); where `fc-list` cannot be run, any drawing with text is refused (`svg_fonts_unchecked`).

The bundle is verified first (manifest, archive size/SHA-256, row and table digests, every captured blob's size and SHA-256); any mismatch fails closed. The output directory must not exist. It is written to an owner-only temp directory and renamed on success, so a failed run leaves nothing behind:

- `v2.sqlite` - V2 SQLite migrations applied, canonical rows inserted with legacy primary keys preserved (`idRemaps` in the manifest records any remap; currently none). Foreign-key and integrity checks run before it is accepted.
- `legacy-archive.sqlite` - restricted. Every source row not represented canonically (`archived_rows`) and every archive-only field (`archived_fields`: raw bcrypt hashes, reset tokens, sign-in IPs, theme credentials, raw role/super_admin values, changed descriptions, raw birthdates, sub-millisecond timestamps), including every row and value that a rule changed or left out.
- `v2-media/` and `archive-media/` - verified media objects (see Media below).
- `manifest.json` - input digests, selection, source counts, per-table dispositions, canonical counts, per-field disposition registry, warnings, MANUAL items, what the rules did counted (the numbers of the report below), the media blob ledger, flipper classification, and checksums of the canonical rows. No timestamps: the same bundle gives a byte-identical manifest.
- `migration-report.json` - what the rules repaired or left out: for each community its rows (table, id, code, action, field) and totals, and the rows that belong to no community in a part of their own for the operator. No value and no name. The same bundle gives a byte-identical file.
- `manual-review.json` - ids and codes only (written only with `--allow-manual` when MANUAL items exist).
- `validation-summary.txt` - counts only; no contents or secrets.

### Dispositions

Every source row gets exactly one status per table: `imported`, `not_selected`, `manual`, `excluded_dependency`, `archived` or `pending_media_slice`. Every pinned Rails column has an entry in `src/migration/v2/dispositions.ts` (a test fails if one is missing). Key rules:

- Roles `0/1/2/3/100` map to member/editor/admin/viewer/super_admin. Contradictory `(role, super_admin)` pairs and a super_admin with a community are MANUAL. A missing or unknown role gives an inactive viewer (`role_missing`, `role_unknown`). A community role without a community is archived by a rule (`null_community_user`, `role_requires_community`) unless the owner places the user with `--assign-users` (see [Users without a community](#users-without-a-community---assign-users)).
- Blank `username` becomes NULL (never synthesized); `email` may be NULL (migration `users.email` nullable). Nobody wins a collision: a same-community normalized email collision, a username collision and a username equal to another user's email remove the disputed identifier from every account (`email_collision`, `username_collision`, `identifier_cross_kind_collision`; see [Rows that a rule changed](#rows-that-a-rule-changed)). An email shared by accounts of two communities is allowed and stays. A super_admin that shares an identifier with any other account is still MANUAL, for both accounts: `super_admin_email_collision` (two emails), `super_admin_username_collision` (two usernames) or `super_admin_cross_kind_collision` (an email and a username). Accounts are compared with those of every community of the source, also in a `--community` run.
- Story `permission_level` 0/1/2 maps to public/members_only/editors. NULL or unknown (a number outside 0/1/2) maps to `editors`. That keeps who can see the story in Rails: V1 shows it to the editors and admins of its community and to nobody else (owner decision 2026-12-31). It is never public or community. Each imported story like this gives a `stories.permission_level:TRANSFORM_DEFAULT` event and a warning `audience_defaulted` (table and id only), so an admin can choose the audience later; an unknown number is kept in the archive. A story that is MANUAL for another reason is not imported and gets no warning. A public story in a private community stays physically `public`; the community's private flag gates it.
- Defaults recorded as `TRANSFORM_DEFAULT` events plus warnings: community locale NULL to `en`; story title/language and place/speaker name NULL to an empty string.
- A private community with a NULL or blank slug gets a generated one (Rails only requires a slug for public communities). It follows Rails `Community#slug=` adapted to the V2 slug rules: accents folded, lowercase, spaces and underscores to hyphens, other characters removed, `community-` prefix for short or reserved results, at most 50 characters, then `-1`, `-2`, ... until unique. Uniqueness covers every source community slug, selected or not, so scoped and full runs agree. It is recorded as a `communities.slug:TRANSFORM_DEFAULT` event and a `slug_generated` warning (table and id only); a blank original is archived. A public community without a slug, or a name with no usable ASCII letters or digits, stays MANUAL `slug_missing`. A generated slug cannot be used as a `--community` selector; use the numeric id. The manifest does not show the generated value: read it from the target database, check it, and give it to the community, because it is their login locator. Take it only from the final migration: a rehearsal on an earlier copy may generate a different one.
- Optional references to a deleted row (`speakers.birthplace_id`, `stories.interview_location_id`, `stories.interviewer_id`): Rails declares them `optional: true` with no foreign key, so the row is imported with that column NULL. The source id is kept in `archived_fields`, with a warning `optional_reference_missing:<column>` (table and row id only). When the source surely has no such row, the reference is left out by a rule (`dangling_reference`). A target in another community is left out the same way, and the record and its audience stay (`cross_community_reference`). A target that was itself rejected (`reference_excluded`) still stops the run.
- Descriptions are sanitized with the migration sanitizer; changed values keep the raw original in the archive.
- Media (`media`, `active_storage_*`) is resolved by the media stage (see below): every row ends `imported` or `archived` (or the status the earlier stages gave it); `pending_media_slice` is an intermediate state that is always 0 in the final manifest. Theme Mapbox/Protomaps settings are imported into `community_map_configs` using the same validators as the API (`src/shared/utils/map-config.ts`): only a public `pk.` token and a valid style URL are imported, and only as a pair (if either half is missing or invalid, neither is imported and a warning is recorded); `sk.`/malformed tokens and invalid style URLs stay in the restricted archive (warning codes `mapbox_token_not_public`, `mapbox_style_url_invalid`, `mapbox_pair_incomplete`; values are never logged). `expose_mapbox_credentials` is reset to false for a private community (`expose_mapbox_credentials_reset_private`), matching Rails.
- Unknown tables are archived whole with a warning; unknown enabled flipper flags are MANUAL.

### Wrapped bcrypt verifiers

A valid Rails hash (`$2a$`/`$2b$`/`$2y$`, cost 4-14) becomes `password_algorithm = client-bcrypt-rails+sha256`, `password_salt` = the 22-character salt, `password_params` = `{"cost":N}` and `password_verifier` = SHA-256 of the hash **normalized to the `$2b$` prefix**. Prelogin does not carry a prefix and the client always recomputes with `$2b$`; for valid input the three prefixes yield an identical hash body, so normalizing preserves every working password (recorded as the `prefix_normalized` field event). Empty hashes become code-only accounts (no verifier; a super_admin is MANUAL instead). A hash V2 cannot wrap gives an inactive account without a verifier (`password_hash_malformed`), until an administrator issues a code (a super_admin is MANUAL instead). The raw hash lives only in `legacy-archive.sqlite`. The first successful login upgrades the account to Argon2id through the existing login flow.

### Rows that a rule changed

A migration must not need a decision for each row of each community. A row that cannot be mapped as it is is changed or left out by a rule, instead of stopping the run (owner decision 2027-01-01). Nothing is guessed and nobody gets more access than in V1: a rule empties or leaves out. The original stays in `legacy-archive.sqlite`, each case is a warning with table and id and a line in `migration-report.json`, and what no rule covers still stops the run. The rules are the default and there is no option to switch them off.

**Repaired, and imported.** The original value is in the archive.

| Code                                            | What the rule does                                                                                                                                                              |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `date_interviewed_invalid`, `birthdate_invalid` | The date is left empty when V2 cannot store it exactly: a year of more than four digits, or no date at all. A date V2 can store is kept as it is, also one of a year below 100. |
| `coordinate_invalid`, `coordinate_out_of_range` | Both coordinates of the place are left empty, because the map needs a pair.                                                                                                     |
| `decimal_invalid`                               | The map setting is left empty, with its whole group: both values of the centre, or all four bounds. The other settings stay.                                                    |
| `bounds_inverted`                               | The four bounds of the map are left empty; the other settings stay.                                                                                                             |
| `projection_unknown`                            | The projection is left empty.                                                                                                                                                   |
| `public_invalid`                                | A community whose `public` flag is neither true nor false becomes private.                                                                                                      |
| `description_unprocessable`                     | The sanitizer cannot read the markup, so the description keeps its text without any markup. When that fails too, or the text alone is too long, the row still stops the run.    |

**Left out or archived, and reported.** The row is in the archive; a record keeps everything else.

| Code                                                                                                    | What the rule does                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `orphan_edge`, `story_missing`, `place_missing`, `speaker_missing`                                      | The link is left out, only when the other row is surely absent: its id is well formed and no row of the whole source has it, also outside the selected communities. A malformed id, or the id of a row that was itself rejected, is not an orphan: there the link still stops the run. |
| `dangling_reference`                                                                                    | A reference of a story or a speaker (interviewer, interview place, birthplace) to a row that is surely absent is left out.                                                                                                                                                             |
| `cross_community_reference`                                                                             | A reference to a row of another community is left out. The record and its audience stay.                                                                                                                                                                                               |
| `url_missing`, `url_invalid`                                                                            | The external media link is left out.                                                                                                                                                                                                                                                   |
| `media_story_missing`, `attachment_unattributable`, `attachment_role_unknown`, `variant_unattributable` | The media row, the attachment or the variant record is archived, with its bytes.                                                                                                                                                                                                       |
| `null_community_user`, `role_requires_community`                                                        | An account without a community is archived, unless the owner assigned the person with `--assign-users`.                                                                                                                                                                                |

A malformed id is never "surely absent": a reference with one stops the run (`reference_invalid`), and so does a file or a variant record that names a malformed blob or record id. An attachment with a `record_type` V2 does not know stops the run too (`attachment_unattributable`, and `variant_unattributable` for its variant records), because its owner may well exist.

After a rule repaired a story, its links, files and attachments are imported as usual. Media of a row that a rule left out follows that row: it is archived and does not stop the run (`media_owner_not_imported`; in the report, but not counted).

**Accounts: the stricter side.** The account is imported, never with more than it had in V1. A super_admin imported by `--include-system-users` is never made inactive by a rule, because nobody could repair it: user management works inside a community and the setup command refuses an existing inactive super_admin. The same holds for one without a password, who could never sign in. The run stops instead, with `super_admin_password_hash_malformed`, `super_admin_no_identifier` or `super_admin_no_password`.

| Code                                                                       | What the rule does                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `email_collision`, `username_collision`, `identifier_cross_kind_collision` | Nobody wins. The disputed email or username is removed from every account of the conflict, inside one community and across the two kinds, in one pass (removing an identifier makes no new conflict); the raw and the normalized field are both cleared. The other identifier of an account stays when nothing disputes it. An account left without any identifier is inactive until an administrator gives it one. An email that two communities may share stays. |
| `role_missing`, `role_unknown`                                             | An inactive viewer, when the community is certain.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `password_hash_malformed`                                                  | Inactive, without a verifier, until an administrator issues a code or resets the password.                                                                                                                                                                                                                                                                                                                                                                         |
| `no_identifier`                                                            | The account had neither an email nor a username in V1. It is inactive until an administrator gives it one.                                                                                                                                                                                                                                                                                                                                                         |

Each community must keep an active administrator who can sign in. When it had one in V1 (an administrator, or an account of the community with a role V2 does not know, with an email or a username) and none can sign in after the rules, the run stops with `no_active_admin` on the community: the rules would lock the community out. A community that had none in V1 does not stop: the report lists it (`community_without_admin`, not a row) and the console counts it.

**One run or one community.** Accounts are compared with those of every community, so a full run and a `--community` run give a community the same result. This also holds for a partial capture: it has the rows of every community and limits only the file bytes. So a row that the bundle does not have is absent from the source, in a partial capture too (Stage 2 refuses a bundle whose rows do not match the counts and checksums of its manifest).

**Still stop, to be corrected in V1 after a rehearsal:** `invalid_id`, `name_missing`, `slug_missing`, `slug_reserved`, `slug_collision`, `community_missing`, `community_excluded`, `timestamp_invalid`, `description_exceeds_max_length`, `super_admin_email_collision`, `super_admin_username_collision`, `super_admin_cross_kind_collision`, `super_admin_password_hash_malformed`, `super_admin_no_identifier`, `super_admin_no_password`, `reference_invalid`, `attachment_unattributable` and `variant_unattributable` of an unknown record type or a malformed id, `no_active_admin`, `role_super_admin_contradiction`, `super_admin_has_community`, `super_admin_invalid`, `unknown_enabled_flag`, `multiple_themes_for_community`, `media_bytes_not_captured`, and `reference_excluded`, `story_excluded`, `media_owner_not_imported` when their parent was not left out by a rule.

**Limits.** That many repaired or left-out rows in one community points at something wrong in the source. The run stops when a community has more than 20 such source rows, or more than 2 % of one of its tables that has at least 5 such rows. A row with several codes is one row, and a row that only follows from another row does not count. Rows that surely belong to no community are for the operator and have no limit; the console prints their number by code. The error names the community id, the count and the codes, never a value. A run stopped by the limits or by a MANUAL row creates no output folder, but writes `migration-report.json`, with the `manual` and `overLimit` lists added, to `<output>.stopped-<random id>/` beside it; the message names that file. The owner can approve one exact count for one community with `--accept-repairs COMMUNITY_ID=COUNT` (repeatable), for example `--accept-repairs 12=7`: the run passes only when that community has exactly that many rows, and any other count stops. `--allow-manual` never lets a community over the limits through.

**The report.** `migration-report.json` lies beside the manifest. For each community it holds its rows (table, id, code, action, field) and totals. Every total and every count by code counts distinct source rows. Rows that belong to no community are in a separate part for the operator, who decides what happens to each account without a community. The file holds no value and no name. The console prints counts by code only.

**Rehearsals.** Two run on the full backup of all communities before the cutover ([CUTOVER-RUNBOOK.md](CUTOVER-RUNBOOK.md), section 5). Every stop is corrected in V1 before the day. The final transform runs without `--allow-manual`: that option is for rehearsals only.

**Years 1 to 99.** The transform used to refuse a timestamp of a year below 100 only because of how JavaScript reads such a year; it keeps the date now, and still refuses a date that does not exist. SQLite and D1 store it and the API returns it with four digits (`0019-05-06T10:20:30.000Z`). PostgreSQL stores it too, but the application on PostgreSQL does not read it back correctly today: it answers 2044 for the year 0044, and no page that holds a date of the year 0019 (503). So before a load into PostgreSQL, look in V1 for timestamps before the year 100, for example `SELECT id FROM stories WHERE date_interviewed < '0100-01-01'`, and the same for `created_at`, `updated_at`, `speakers.birthdate` and the other timestamp columns; correct such a row in V1. The report does not list these dates, because no rule changed them.

**What an administrator does afterwards.** Everything uses the existing API. An administrator cannot reset a password or issue a code for their own account, so another administrator of the community does that; that is why the run stops when a community would have nobody left who can sign in.

| Code                                                                                                                  | Repair with the existing API                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `date_interviewed_invalid`                                                                                            | Ask the person for the date. An editor or an administrator sets it with `PATCH /v2/stories/:id` (`dateInterviewed`, ISO 8601 with a time zone), or leaves it empty. The original is in the restricted archive, for the operator to look up.                                   |
| `birthdate_invalid`                                                                                                   | `PATCH /v2/speakers/:id` with `birthDate` (`YYYY-MM-DD`).                                                                                                                                                                                                                     |
| `coordinate_invalid`, `coordinate_out_of_range`                                                                       | `PATCH /v2/places/:id` with `latitude` and `longitude` together.                                                                                                                                                                                                              |
| `decimal_invalid`, `bounds_inverted`, `projection_unknown`                                                            | `PUT /v2/community/map-config` with the setting; the bounds need southwest at or below northeast.                                                                                                                                                                             |
| `public_invalid`                                                                                                      | `PATCH /v2/community` with `visibility`: `private`, as the rule chose, or `public` when the community wants that.                                                                                                                                                             |
| `description_unprocessable`                                                                                           | The text is kept. An editor writes the markup again with `PATCH /v2/stories/:id`, `PATCH /v2/places/:id` or `PATCH /v2/speakers/:id` (`description`).                                                                                                                         |
| `orphan_edge`, `story_missing`, `place_missing`, `speaker_missing`, `dangling_reference`, `cross_community_reference` | The other row cannot be brought back. An editor links the story again to a row that exists: `PUT /v2/stories/:id/places`, `PUT /v2/stories/:id/speakers`, `PATCH /v2/stories/:id` (`interviewLocationId`, `interviewerId`) or `PATCH /v2/speakers/:id` (`birthplaceId`).      |
| `url_missing`, `url_invalid`                                                                                          | An editor adds the link again with `POST /v2/stories/:id/external-links` (an `http:` or `https:` address).                                                                                                                                                                    |
| `media_story_missing`, `attachment_unattributable`, `attachment_role_unknown`, `variant_unattributable`               | The bytes are in the restricted archive. When the file belongs to a record that exists, an editor uploads it again (`POST /v2/media`) and attaches it with `POST /v2/attachments`; V2 makes its own resized copies.                                                           |
| `null_community_user`, `role_requires_community`                                                                      | Before the migration: put the person on the `--assign-users` list. After it: an administrator of the community creates a new account with `POST /v2/users`.                                                                                                                   |
| `email_collision`, `username_collision`, `identifier_cross_kind_collision`                                            | `PATCH /v2/users/:id` with a new `email` or `username`; the API refuses (`409`) a value that another account holds. An account that is inactive because it has no identifier left gets `status: "active"` as well. The password is unchanged, so the person signs in with it. |
| `no_identifier`                                                                                                       | `PATCH /v2/users/:id` with an `email` or a `username` and `status: "active"`.                                                                                                                                                                                                 |
| `role_missing`, `role_unknown`                                                                                        | `PATCH /v2/users/:id` with the `role` the person should have and `status: "active"`.                                                                                                                                                                                          |
| `password_hash_malformed`                                                                                             | `PATCH /v2/users/:id` with `status: "active"`, then `POST /v2/users/:id/password-reset` or `POST /v2/users/:id/login-codes`. The person redeems the code with `POST /v2/auth/recovery/redeem` and sets a password.                                                            |

### MANUAL handling

By default any MANUAL item fails the run and the error lists `table#id code` lines (no values). Resolve the source data, or pass `--allow-manual` to exclude those rows (and rows depending on them, status `excluded_dependency`) and list them in `manual-review.json`. Excluded rows are archived. MANUAL never guesses a value. A row that a rule covers is never MANUAL, and `--allow-manual` does not let a community over the limits through either. It is for rehearsals: the [cutover runbook](CUTOVER-RUNBOOK.md), section 5, forbids it on the day.

### Users without a community (`--assign-users`)

In V1 some users have no community: they signed up and never got one, or their community was deleted. By default they are not imported. A full run archives them by a rule and lists them for the operator in `migration-report.json` (`null_community_user`; `role_requires_community` with `--include-system-users`), which does not stop the run; a scoped run marks them `not_selected`. Their account data stays in the restricted archive or in the Stage-1 bundle.

Only a user with an empty `community_id` can be on the list. When V1 deletes a community, Rails empties the `community_id` of its users (`dependent: :nullify`), but the database has no foreign key, so a user can still point to a community that no longer exists. Such a user cannot be on the list and stays MANUAL `community_missing` in a full run (`not_selected` in a scoped run).

The owner can put such a user in a community with a private list:

```text
user_id,community_id
123,10
124,11
```

(These ids are examples.) The first line must be exactly `user_id,community_id`. Each other line is one V1 user id, a comma and one V1 community id. Ids go from 1 to 2147483646. Do not add names, emails, spaces, quotes, comments or blank lines. Save it as plain text or plain CSV, without a byte-order mark.

**The list is private. Never commit it, and keep it outside the repository, next to the bundle.** The V1 role is kept (viewer, member, editor or admin), so check the role of each user before you add them: a V1 admin becomes an admin of the assigned community.

The whole run fails, and writes nothing, if any entry is wrong. The error shows only line numbers, ids and these codes:

| Code                                                   | Meaning                                                                       |
| ------------------------------------------------------ | ----------------------------------------------------------------------------- |
| `assignment_file_unreadable`                           | the file cannot be read                                                       |
| `assignment_header_invalid`, `assignment_line_invalid` | the file does not follow the format                                           |
| `assignment_list_empty`                                | the file has no entries                                                       |
| `assignment_duplicate_user`                            | the same user is listed twice                                                 |
| `assignment_unknown_user`                              | no source user has this id                                                    |
| `assignment_user_has_community`                        | the source user already has a `community_id`, even one of a deleted community |
| `assignment_super_admin`                               | the user has role 100 or `super_admin` true                                   |
| `assignment_unknown_community`                         | no source community has this id                                               |

Give `--assign-users` only once; a second one is an error. `--allow-manual` does not skip these errors. After that, an assigned user is handled like any other user of that community:

- Role, password and timestamp checks still apply, now together with the users of the assigned community: a user who fails one is MANUAL with the usual code. The collision rule applies too, and nobody wins: both users lose the disputed identifier when they share a username or an email in the same community, and the existing user alone loses it when their username is the email of the assigned user ([Rows that a rule changed](#rows-that-a-rule-changed)). An identifier shared with a super_admin imported by `--include-system-users` still stops the run for both (`super_admin_email_collision` and its username and cross-kind forms). So one entry on the list can change an account that would otherwise be imported as it is; check `migration-report.json` and `manual-review.json` after you change the list.
- If the community is not in the `--community` selection, the user is `not_selected`, with the warning `assigned_community_not_selected`. One list can therefore serve several scoped runs.
- If the community is selected but cannot be imported, the user is `excluded_dependency` (`community_excluded`). This stops the run unless `--allow-manual` is given.
- The profile photo is stored under the assigned community. A scoped Stage-1 capture does not know the list, so it contains the photo of a user without a community only if the same blob is also reached from a selected community (for example, through another attachment). Otherwise the photo is MANUAL `media_bytes_not_captured`. Use a full capture when you assign users.

The source is never changed. For each imported user on the list, the raw row, with its empty `community_id`, is kept in `archived_rows` with the reason `community_assigned_by_owner`. `manifest.json` gets a `userAssignments` entry with the SHA-256 of the list, the count, and the user id, community id and final status of each entry. The same bundle, list and options give the same output. Without the option there is no such entry. Users who are not on the list are handled as before.

**If an archived person wants their account back**, they must send an email to the instance admins. The instance admins check who the person is. Before the final migration, they add the user to the list. After it, an admin of that community creates a new account in the normal way; instance admins cannot create community users. The API does not send any email for this.

### Scoped runs (`--community`)

`--community <id|slug>` (repeatable) imports only the selected communities; all other rows are `not_selected` and are recorded in the manifest, never silently dropped. Use the same selection for the Stage-1 capture so the media counts reconcile. Null-community super_admins are imported only with `--include-system-users`.

Orphan rows (a join row or media row whose story, place or speaker has no source row) are left out by a rule ([Rows that a rule changed](#rows-that-a-rule-changed)), the same for a complete and a partial capture:

- full run: archived and reported (`story_missing`, `place_missing`, `speaker_missing`, `orphan_edge`, `media_story_missing`, `attachment_unattributable`, `variant_unattributable`); those with an endpoint in a community count for it, the others are listed for the operator;
- scoped run: the same for the orphans of a selected community; the others are `not_selected` and not reported.

The media stage handles only media rows, attachments and variant records reachable from a selected community (Media via story, Place, Speaker, Community, Theme, User, and variants/previews via their blob), matching the Stage-1 allowlist. The number of pending blobs equals Stage 1's `blobsSelected`.

### Media: blobs -> files + attachments

Every captured ActiveStorage blob gets exactly one disposition in `manifest.json` `media.blobs` (hard gate: a missing or duplicated blob fails the run):

- **canonical** - one `files` row per destination community (a blob attached in two communities becomes two files with two tenant-scoped storage keys and two verified copies; a file is never shared across tenants; several relations inside one community share one file). The file id is deterministic (derived from blob id and tenant scope) so reruns are byte-identical. Storage key is `communities/<id>/media/<file-id>` (runtime scheme); the null-community super_admin profile photo uses the account namespace `users/<id>/media/<file-id>` with `community_id` NULL and `uploaded_by` NULL. `files` rows are active, `original_name`/`mime_type`/`size`/`metadata` come from the blob (from the converted copy for converted types, below), `checksum` is the SHA-256 hex of the bytes.
- **archive** - one protected object under `archive-media/<source-key>` (orphan blobs, `ActiveStorage::VariantRecord` images, `ActiveStorage::Blob` preview images, blobs with no accepted attachment). V2 regenerates variants; the rows and the reason (`orphan`, `derived_variant`, `derived_preview`, `no_accepted_attachment`) are in `legacy-archive.sqlite`.
- **not_selected** - outside a `--community` selection; no bytes were captured.

Roles: Community `display_image` / `background_img` / `sponsor_logos`, User `photo`, Place `photo` / `name_audio`, Speaker `photo`, Media `media` (owner = `media.story_id`), Theme `static_map` (owner = the community's map config, also written to `community_map_configs.static_map_file_id`). An unknown (record_type, name) pair on a reachable attachment is archived with its bytes by a rule (`attachment_role_unknown`). Attachment ids are preserved; `sqlite_sequence` is raised above the highest source attachment id.

Ordering (`attachments.ordinal`) is a 0-based rank inside (destination, owner, role): sponsor logos by attachment id, story media by (`media.id`, attachment id), everything else by attachment id (more than one attachment in a single-slot role raises `multiple_single_slot_attachments`). A `media` row without an attachment is archived with a warning (`media_without_attachment_archived`); its `created_at`/`updated_at` otherwise go to the archive.

Bytes are written into `v2-media/` and `archive-media/` (owner-only, fsynced) inside the same temporary directory as the database, streamed with SHA-256 checked while writing and again after an fsync read-back. Any mismatch aborts the whole run and leaves no output. The output holds a second copy of every selected blob; budget disk for bundle plus output (and fan-out copies).

### Legacy type conversion (SVG, MPEG)

Two types the V2 runtime does not serve are converted by this offline tool (owner decision 2026-12-23, audit GAP-05). The runtime and the Workers bundle contain no converter, and uploading SVG or MPEG to V2 is still rejected.

| Source `content_type` | Imported as    | Roles                                            |
| --------------------- | -------------- | ------------------------------------------------ |
| `image/svg+xml`       | PNG (`.png`)   | every role that takes an image (not name audio)  |
| `video/mpeg`          | WebM (`.webm`) | `story_media` only (no other role takes a video) |

Every other type outside `MEDIA_MIME_RULES` is **not** converted and stays archived as before (`media_type_not_supported_runtime`), as do SVG and MPEG in a role that cannot hold the result and blobs without an accepted attachment.

A converted blob keeps its attachment ids, roles and ordinals. The untouched original is written to `archive-media/<source-key>`; its ledger entry in `manifest.json` has the source `sha256`/`byteSize`, `archiveObject` and a `conversion` object (`sourceMimeType`, `mimeType`, `sha256`, `byteSize`, `tool`, `toolVersion`). The source blob row, with its original name, type and metadata, is in `legacy-archive.sqlite` (`archived_rows`, reason `converted_source`). The imported `files` row has the converted name extension, type, size, checksum and dimensions (and duration for video). Stage 3 loads it like any other file. The converted output is checked by signature, size and SHA-256.

Inputs are treated as hostile:

- **SVG** is checked and rendered in a separate process that is killed after 60 seconds and, on Linux with `prlimit` (util-linux), limited to a 2 GiB data segment, which covers the native memory of `sharp`. Without `prlimit` (for example macOS) there is **no** memory limit; run untrusted bundles on a Linux host. It must be UTF-8 (with or without a byte-order mark), UTF-16 with a byte-order mark or declared Latin-1, may be gzip-compressed (`.svgz`), and may be at most 10 MiB, both as stored and inflated. The renderer is given the checked tree written out again, never the source bytes: comments, processing instructions and the DTD are gone and each `<style>` is one piece of text. It is refused, not repaired, if it has scripts or event handlers, XInclude, a stylesheet processing instruction, `@import`, a CSS escape where CSS is read, an unterminated CSS comment or string, `/*` inside a CSS string, or any reference other than a `#fragment` or an embedded base64 PNG/JPEG/GIF/WebP (`url()` only as a plain `#fragment`). Each embedded image is decoded completely and handed to the renderer as PNG, because the renderer silently skips what it cannot decode; one that is truncated or cannot be decoded refuses the file (`svg_embedded_image`). All embedded images of a drawing together may have at most 16777216 pixels (4096 × 4096), counting each use in the file; more is refused (`dimensions_too_large`). Only the first frame of an animated image is kept. It is also refused (`svg_unsupported_content`) if it uses something the renderer is known to skip or misdraw: `textPath`, `tref`, `altGlyph`, flowed text, SMIL animation, `transform-origin`, CSS `var()`, `calc()` (also in size attributes), the CSS `d:` property, a `background`, `background-color` or `background-image` other than `none`/`transparent` in any `<style>` rule, whatever its selector, or in the root `<svg>` `style` attribute, `@media`/`@supports`/`@container`/`@layer`, or nested CSS rules. A PNG with nothing visible in it is refused (`svg_blank`). These are known cases, not a proof that every drawing looks as it did in a browser: spot-check converted images. Accepted for editor exports: up to 16 literal DTD entities of at most 200 characters each, without nested references, used at most 1000 times (Illustrator's namespace URIs); `http`, `https` and `mailto` links on `<a>`, which are removed; and a `foreignObject` whose `requiredExtensions` names only Adobe namespaces (`http://ns.adobe.com/…`, as Illustrator writes) directly inside a `<switch>` whose next alternative without `requiredFeatures`, `requiredExtensions` or `systemLanguage` draws something, which is removed. Any other `foreignObject` refuses the file, because its content would silently vanish; this includes draw.io exports with HTML labels, whose alternative is a placeholder or a shortened label. `<metadata>` and Illustrator's private data are removed. Transparency is kept. The longest side of the PNG is between 1024 and 4096 pixels; a drawing that declares more than 30000 pixels on a side is refused.
- **MPEG** must be a program stream starting with a pack header (the MPEG demuxer is forced; elementary and transport streams, AVI or a leading ID3 tag give `source_container_unsupported`). ffmpeg runs without a shell, with `-nostdin`, the `file` protocol only and two threads. ffmpeg's exit code alone does **not** show damage: it can skip broken parts and succeed with a shorter video. A file is therefore converted only if all of these hold: the stream is an unbroken chain of packs and packets to its last byte, with at most 4 KiB of zero or `0xFF` padding in any one gap (zero padding of any length is accepted when it is the whole rest of the file and follows a packet that does not itself end in zeros) (`source_damaged`); ffmpeg reports nothing at error level (`source_decode_errors` when the demuxer or a decoder complains, otherwise `conversion_failed`); and the WebM has no more than 3 frames fewer than the source has video packets, and is no more than 0.5 seconds shorter (`output_truncated`). This is strict: a file with a harmless decoder error stays archive-only for a person to look at. It cannot detect a file cut, or zeroed to its end, exactly between two packets, since nothing in a program stream says how long it was, nor damage that decodes without an error. Metadata and chapters are removed; interlaced video is deinterlaced; small timestamp jitter in the audio (usual on DVD) is smoothed by resampling. Non-square pixels are kept, and the recorded width is the displayed one. The first video and the first audio stream are converted to VP9 and Opus; other streams exist only in the archived original. Limits: 512 MiB input and output, two hours per file for the encode.

A file that cannot be converted is never dropped: the attachment stays archive-only with the warnings `media_type_not_supported_runtime` and `media_conversion_failed`, and `validation-summary.txt` counts the attachments per reason (`ffmpeg_unavailable`, `conversion_failed`, `conversion_timeout`, `input_too_large`, `output_too_large`, `output_invalid`, `source_container_unsupported`, `source_damaged`, `source_decode_errors`, `output_truncated`, `dimensions_too_large`, `svg_*` including `svg_embedded_image`, `svg_unsupported_content`, `svg_missing_font`, `svg_fonts_unchecked`, `svg_blank`). With `--require-media-conversion` any such failure stops the run, listing blob ids and reasons, and leaves no output.

**Reruns.** The same bundle on the same host gives byte-identical converted files and manifest (bit-exact encoder settings, recorded tool versions). Other ffmpeg, sharp or font versions may produce different bytes, so a new transform may not match objects already loaded; Stage 3 then refuses to overwrite them. Load the output you verified rather than transforming again.

## Stage-3 load (`migrate:rails:load`)

```bash
npm run migrate:rails:load -- --transform-output <dir> --target <node-sqlite|postgres|d1|r2> [--dry-run] ...
```

Every target first re-verifies the output (files table, manifest ledger, size and SHA-256 of every object) and fails closed. `--dry-run` prints counts only.

- **node-sqlite** (`--data-dir`, `--storage-root`): objects are copied first, each through a `<key>.loading` temporary that is SHA-256 verified and then renamed (an identical existing object is kept, a different one aborts before anything is written), then `v2.sqlite` the same way. A stale `.loading` file from an interrupted run is overwritten; a final path never holds a partial object, and an existing database is never overwritten. The storage root is the directory the Node server uses for media. Point the server at the result with `DATABASE_URL=<data-dir>/v2.sqlite` and `HONO_STORAGE_ROOT=<storage-root>` (it defaults to `./data.db` and `./uploads`, so skipping this serves an old or empty database) (the `.db`, `.sqlite` and `.sqlite3` extensions are accepted). For a weekly copy beside the one in use, see [the shadow refresh guide](../scripts/shadow/REFRESH.md).
- **postgres** (`--storage-root`, `DATABASE_URL` in the environment only): for the Node + PostgreSQL deployment. Create an empty database, run this release's migrations on it (`npm run db:migrate`), keep the server stopped, then load. The loader refuses a database not migrated by this release (migration hashes are compared) and any database where a table holds a row; tables owned by an extension, such as PostGIS `spatial_ref_sys`, are ignored. It applies the server's TLS policy: `DATABASE_SSL` (`disable`, `require` or `verify-full`), and when unset `require` under the default `NODE_ENV=production`. It does not read `.env` files, so export both variables. TLS parameters in the URL that differ from that policy are refused. It first checks the database, then copies the media into the storage root (same verified copy rules as node-sqlite) with no database connection open and nothing locked. Only then, in one transaction, it locks the tables, checks again that they are empty, inserts in foreign-key order with timestamps (UTC), booleans and JSON converted, verifies every table's row count and canonical-value checksum, and restarts every id sequence above the highest loaded id and the source's `sqlite_sequence` floor. Foreign keys are enforced on each insert. Any failure rolls the database back; media already copied stays and a rerun reuses it. Then point the server at it with the same `DATABASE_URL` and `HONO_STORAGE_ROOT=<storage-root>`. `--dry-run` runs the database checks and writes nothing.

  ```bash
  export DATABASE_URL   # postgresql://..., set outside shell history
  npm run db:migrate
  npm run migrate:rails:load -- --transform-output <dir> --target postgres --storage-root <dir>
  ```

- **d1** (`--sql-out <new-dir>`): writes a data-only SQL dump (foreign-key ordered, `PRAGMA defer_foreign_keys`, statements below the 100 KB D1 limit, files chunked by `--max-file-bytes`), plus `d1-import.json`, `r2-upload-manifest.json`, `verify.sql` and `wipe-and-retry.sql`. Apply the V2 migrations to D1 first, then `wrangler d1 execute <db> --remote --file <file>` for each file listed in `d1-import.json` in order.
  - `0000-preflight.sql` creates the ledger table `_rails_migration_load(file, sha256, applied_at)` and fails (CHECK violation) unless every table the dump writes is empty and the ledger has no rows. Every file ends by recording itself in the ledger, so `SELECT file FROM _rails_migration_load ORDER BY file` lists what was applied.
  - The `sqlite_sequence` file is required, not optional: the dump fails if an AUTOINCREMENT table has rows and no sequence at or above its highest id. After the last file run `verify.sql`; it fails when a row count, the applied-file count or a sequence floor (for example `attachments`) does not match.
  - Wipe and retry: a file that fails midway may have been partially applied and must not be re-run. Run `wipe-and-retry.sql` (it first asserts that the ledger holds the preflight row of this exact dump and fails without deleting anything otherwise, so it cannot erase a target that was populated beforehand; then it deletes only the rows this dump writes, the matching sequences and the ledger), then restart from the first file.
  - `--dry-run` reports an estimate of rows written (rows + index entries + ledger rows) against the Workers Free budget of 100,000 rows per day and warns when it is exceeded; a real run refuses unless `--allow-over-budget` is given.
- **r2** (`--bucket`, optional `--endpoint`, `--concurrency`): streams each canonical object over the S3-compatible API (SigV4) and verifies it by HEAD (size and SHA-256 metadata); reruns skip objects that already verify. Objects above 100 MiB use multipart upload in 64 MiB streamed parts; request bytes in flight are capped at concurrency x part size, so memory stays flat for large videos. Requests are retried with exponential backoff (up to 5 attempts) on 5xx, 429 and network errors, per object or per part; an abandoned multipart upload is aborted. Credentials come only from the environment: `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID`. Nothing credential-shaped is accepted on the command line, written to a file or printed. Archive objects are never uploaded; they stay in the restricted local archive.

Media type policy (Stage 2): an attachment whose blob content type is not in the runtime upload allowlist (`MEDIA_MIME_RULES`, apart from the converted types under Legacy type conversion), or whose category the role does not allow (a `user_photo` must be an image), is archived (kept in the protected archive, not imported; the runtime allowlist is to be widened separately, so check the per-type counts in `validation-summary.txt`) with the warning `media_type_not_supported_runtime` instead of being imported.

Disk budget: plan for about three copies of the media at peak: the Stage-1 bundle, the Stage-2 output (`v2-media/`, plus the archive), and the loaded destination (node-sqlite or postgres storage root); fan-out to several communities adds copies. Converted files add to this: the archived original is kept beside the converted copy, and during the transform a converted file exists twice (a temporary staging directory beside the output, removed at the end). Allow for a WebM about as large as its MPEG source.

The validation gates (S4) are not part of this stage, so a Stage-2/3 result is not a cutover; a Stage-1 bundle remains **migration-ready source preservation**, not a completed Terrastories V2 migration.
