# Persona walkthroughs

Scripts that a person can read and follow. They drive the real V2 HTTP API as
every persona (anonymous visitor, viewer, member, editor, community admin,
super admin, steward, field-kit operator) and write one narrated transcript
per persona. There is no UI yet; these stand in for it. The source of truth is
[`V2-FRONTEND-HANDOFF.md`](V2-FRONTEND-HANDOFF.md) sections 4 and 5
(89 interaction rows) and [`V2-ROUTE-REGISTRY.md`](V2-ROUTE-REGISTRY.md).

## Run it

Everything that changes data runs in a **disposable play community** that the
script creates itself: the super admin creates and claims
`wt-<runid>-play`, and its admin is a script-created account ("Ana"). The
community given with `--community` (the real, migrated one) is only **read**.

```sh
export WT_SUPER_IDENTIFIER=...   # super admin: required to create the play community
export WT_SUPER_PASSWORD=...     # never printed, never written
npm run walkthrough -- --base-url https://staging.example --community barbara \
  --persona all --out walkthrough-out --super-credentials-env --allow-destructive

# also sign in as the real admin for the read-only check (see below)
export WT_ADMIN_IDENTIFIER=... WT_ADMIN_PASSWORD=...
npm run walkthrough -- ... --admin-credentials-env --login-real-admin

# no server at hand: an in-process stand-in (SQLite, local files)
npm run walkthrough -- --local --allow-destructive

# a Cloudflare D1 Worker (staging, production, or a local workerd): add --d1
npm run walkthrough -- --base-url https://... --super-credentials-env --allow-destructive --d1
```

| Option                             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--base-url`                       | API origin. Required unless `--local`.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `--community`                      | Slug of the real community. Read-only. Default `barbara`.                                                                                                                                                                                                                                                                                                                                                                                          |
| `--persona`                        | `anonymous`, `viewer`, `member`, `editor`, `admin`, `super`, `steward`, `fieldkit` or `all`. Coverage is enforced only for `all`.                                                                                                                                                                                                                                                                                                                  |
| `--super-credentials-env [PREFIX]` | Super admin (`PREFIX_IDENTIFIER`, `PREFIX_PASSWORD`, default `WT_SUPER`). Without it no play community can be made: the run says which personas did not run, lists the uncovered rows and fails.                                                                                                                                                                                                                                                   |
| `--admin-credentials-env [PREFIX]` | Real admin credentials (default `WT_ADMIN`). Used only with `--login-real-admin`.                                                                                                                                                                                                                                                                                                                                                                  |
| `--login-real-admin`               | Explicitly sign in as the real admin in the read-only check. A successful login of a migrated bcrypt account upgrades the stored verifier to Argon2id: expected product behaviour, but a write, so it is opt-in.                                                                                                                                                                                                                                   |
| `--setup-from-bootstrap`           | Fresh install: the field-kit operator creates the community and its admin through `/v2/bootstrap` (reads `WT_BOOTSTRAP_SECRET`); that community is the play community. Only this flag ever sends the secret.                                                                                                                                                                                                                                       |
| `--d1`                             | The target runs on Cloudflare D1 (also `WT_D1=1`). D1 allows **one committed import per UTC day for the whole database** (SPEC-V2 §4, not per community), so the import chapter previews everything first, commits the stories import once, and asserts `429 d1_daily_import_limit` for the places commit and for a new preview as covered negative steps. Without it, the chapter commits twice and a D1 target fails at step 4.61 with that 429. |
| `--allow-destructive`              | Also walks steward notices, withdrawal and erasure (on the lab community). Without it those steps appear as "deferred".                                                                                                                                                                                                                                                                                                                            |
| `--out`                            | Output folder.                                                                                                                                                                                                                                                                                                                                                                                                                                     |

Exit code is non-zero when any step fails, when `--persona all` leaves a
non-dropped handoff row without a step, or when a requested persona could not
run (for example no super admin credentials).

### Migrated community check (read-only)

The first chapter only reads the real community: public community page,
stories, places, speakers, media serving and counts. With
`--login-real-admin` the real admin also signs in and the check reads the
community record, the map-config renderer block and the readable counts. It
never generates recovery codes, and never changes steward, visibility,
settings, profile or password. Counts are written into the transcript
(`migrated-community-check.md`).

With `--login-real-admin` the check also streams up to three migrated files
(distinct media types) through the authenticated `GET /v2/media/:id` (first
bytes, `Range`), comparing the served content type with the file record. If
the real admin has not saved recovery codes the API gates every read
(`403 recovery_codes_required`). The run then reports **GATED** in the
transcript (`admin_reads` and `admin_media` are `gated` in the counts line)
and does not skip silently: a person signs in as that admin, saves the codes,
and the check is run again. The script never generates codes for a real
account.

## Run it on Workers (workerd)

CI runs it as a step of the `persona-qa-workers` job ("Persona QA gate (Workers
D1)"). `npm run walkthrough:workers` runs the whole walkthrough (89/89, `--d1`
semantics, `--login-real-admin`) against `src/worker.ts` bundled and executing
in workerd through Miniflare with D1 and R2 (`scripts/walkthrough/workers-app.ts`,
`tests/scripts/walkthrough-workers/`). It is a dedicated gate, like
`qa:personas:workers`: the test skips unless `WALKTHROUGH_WORKERS=1`. The
stand-in community holds one migrated story with a PNG in D1 and R2.

For a rehearsal against `wrangler dev --local` use
`scripts/staging/smoke.sh --local` with `STAGING_URL=http://127.0.0.1:<port>`
(loopback http only). Put local R2 objects with their type, because direct R2
reads use it (the Worker itself serves the type from the D1 `files.mime_type`
column):

```sh
npx wrangler r2 object put <bucket>/<key> --file ./photo.png --content-type image/png --local
```

`scripts/migrate-rails-load.ts --target r2` already sends `Content-Type` (from
the file record) on every PUT and multipart create; a test asserts it.

## One real account: `npm run walkthrough:user`

One real migrated account uses V2 as a person with its role would. The
owner types the V1 password once. The command then does everything that role
can do in the interface, on a **V2 test copy** (Node + SQLite, Node +
PostgreSQL, or a Workers staging copy). The persona walkthrough above keeps
using made-up accounts.

```sh
npm run walkthrough:user -- --base-url http://127.0.0.1:3000 --community barbara

# an admin without recovery codes: they go to a new file outside the repository
mkdir -p ~/tsapi-private && chmod 700 ~/tsapi-private
npm run walkthrough:user -- --base-url https://terrastories-staging-api.<sub>.workers.dev \
  --community barbara --refresh YYYYMMDD --codes-file ~/tsapi-private/recovery-codes.txt
```

| Option          | Meaning                                                                                                                                                                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--base-url`    | An address on this machine (`http://127.0.0.1`, `http://localhost`, `http://[::1]`), or a staging Worker with `--refresh`. Anything else is refused before a password is asked for.                                                                             |
| `--community`   | Slug of the community of the account. Default `barbara`. The run stops when the account is not in it.                                                                                                                                                           |
| `--refresh DAY` | The Worker must pass the checks that `scripts/staging/redeem-super-admin.ts` and `smoke.sh --refresh` use: the deploy of that day named the address, and the active version binds the database and the bucket of that copy.                                     |
| `--codes-file`  | A new file outside the repository for the recovery codes, when the account is an admin without codes. Mode `0600`, in a folder that is there. An existing file is refused, and a path inside the repository too. The file is made before any code is asked for. |
| `--read-only`   | Change nothing. The first sign-in of a migrated account still upgrades its stored password.                                                                                                                                                                     |

The command asks for the login name and then the password on the terminal,
and shows neither; each prompt says so. Without a terminal it reads
`WT_USER_IDENTIFIER` and `WT_USER_PASSWORD`. They are never arguments. With
`NODE_USE_ENV_PROXY` or `--use-env-proxy` set in the environment a run for an address on this
machine is refused unless `NO_PROXY` names that address: Node would send the
requests through the proxy in plain HTTP.

For the role of the account (viewer, member, editor, admin) it:

1. Signs in with the V1 password, signs out, signs in again. It tries one
   wrong password, once. An admin without recovery codes gets
   `403 recovery_codes_required`: the run makes a sheet and writes it only to
   `--codes-file`. Without that option, or with `--read-only`, it stops with
   exit 2 and makes no code.
2. Reads: the community and map settings, map points, every page of the
   story, place and speaker lists, the three sort orders, each filter
   category with one option (every row must fit it), a search with a word
   taken from a record, every story, place and speaker page, and every media
   file in full and as a Range read (type and size must match the record).
   An admin also reads the users and the audit log.
3. Tries what the role may not do, once each. The API must refuse with the
   documented status.
4. Without `--read-only`, and only on records the run made (every name
   starts with `qa-` and a random run id): creates, edits, reads back and
   deletes a place with a photo and name audio, a speaker with a photo, and
   a story with media, an external link and each audience; previews and
   commits a places import, then reads the list of imports. An admin also
   creates a user with a one-time code, changes its role and disables it
   (users cannot be deleted), and saves the map settings and the community
   settings with the values they already have. The own display name and
   password are changed and put back. A display name that the API would not
   store back as it is (it trims what it gets, and stores it composed) is
   not changed at all: that step says it is not possible here.
5. Cleans up in a `finally`, also after a failure, Ctrl+C or a terminal that
   closes (SIGHUP), and compares the counts of stories, places and speakers
   with the start.

**When a request fails halfway, the run either repairs the copy or says
exactly what is left.** Before every request that changes something the run
writes down what it may make (a password, a display name, a user, a story, a
place, a speaker, a file, an attachment, an import). Only a definite answer
settles that: a 2xx says it is there, a 4xx says it is not, and a 5xx, a
line that drops or an answer that cannot be read leaves it open. The cleanup
then finds out: it searches the lists for what carries the run id (users and
imports too, where the role may list them), reads the profile, and signs in
with the typed password first and then the random one. Each record is
handled on its own, so one request without an answer never stops the rest. A
record is deleted only when its own name starts with the run id, read on the
record itself just before the delete. The API lists no files, so a file whose
upload answer was lost is reported as unknown.

- **Password.** `password put back: yes` is printed only after a new
  sign-in with the typed password passed in the cleanup. When that did not
  happen, the run prints `PASSWORD NOT CONFIRMED`, keeps the random password
  in a new file (mode `0600`) next to the codes file or in a new folder of
  its own, names that folder and never the password, and exits 1.
- **Recovery codes.** When codes were made and not kept, the run says that
  they are active and lost. The person signs in and makes recovery codes
  again: `POST /v2/auth/recovery-codes` gives a new sheet and sets the old
  one aside. A next run of this command makes no sheet then, because the
  account has codes.
- **What is left.** `left behind:` names every record that was not confirmed
  gone, by kind and id, or as `unknown, name starts with the run id` when no
  answer gave its id.

**The output is read by an agent, so it is privacy-critical.** It holds only
interaction ids, fixed English text, routes with `:id`, HTTP statuses, error
codes, counts, numeric ids, content types and yes/no. Never a name, a
title, a login name, a search word, a file name, a coordinate, a password, a
key, a cookie or a token, also not in an error. The client of the command
refuses every route outside its allowlist (`real-user-client.ts`), among
them withdrawal, erasure, steward, export, the admin routes, bootstrap, and
any change of the visibility of the community.

The run ends with `result: done` only when every step is ok or says why it
could not run, the cleanup signed in, the counts were compared and are
equal, and nothing is left open.

Exit code: `0` nothing failed and nothing is left open, `1` a step failed or
something is left behind (also a password that was not confirmed to be put
back), `2` it could not run (target refused, password not accepted,
interrupted).

## Follow it

Open `<out>/summary.md` first: the coverage table maps every handoff row (A01
to V21) to the step numbers that exercised it, and prints each dropped row as
"skipped by decision Dxx". Then read the persona transcripts
(`community-admin.md`, `editor.md`, ...). Each step has a number
(chapter.step), a sentence in plain language, the request it sends, the
result, and what a UI screen would show. Negative checks (for example a viewer
trying to edit) say "must be refused". `results.json` holds the same data.

Chapters run in this order: the read-only check of the real community; Sam prepares the play community; Ana opens the community and invites the team;
Elena (editor) writes; Vera (viewer); Mateo (member); Pia (anonymous); Ana
manages maps, branding, export, sovereignty and a second admin, Adrian; Sam
(super admin); Samir (steward, destructive); Kofi (field-kit operator); Ana
and Sam tidy up.

## Safety on a shared staging

- Everything the run creates is prefixed `wt-<runid>`. Accounts come from the
  real V2 flows (admin creates user, one-time login code, redeem), never from
  database writes. Passwords, derived keys, cookies, tokens and recovery codes
  stay in memory and are masked in every output; the real admin identifier is
  masked too.
- The real community is never written to. Visibility, map settings,
  description, branding, steward, sovereignty and export all run in the play
  community; settings are restored first in the cleanup chapter.
- Lab (`wt-<runid>-lab`, withdrawal and erasure) and play communities are
  created even without `--allow-destructive`, and always disabled at cleanup.
  Erasure runs only with `--allow-destructive`, only on the lab, and the steps
  refuse any slug that is not run-prefixed or equals `--community`.
- Cleanup is a set of independent tasks (one failure never stops the rest) and
  also runs on SIGINT/SIGTERM. There is no user delete (D12): created users are
  disabled. Audit rows and the erasure record stay by design. An unclaimed
  `wt-<runid>-gone` community is deprovisioned during the run.
- Login throttle: the server blocks after 10 failed attempts per 15 minutes
  per IP. The run makes at most 5 deliberate failed login or step-up attempts,
  only against accounts it created, spaced 3 seconds apart on a remote server.
- The export runs on the (small) play community so Workers Free limits are not
  hit.

## Known limits

- Client-only rows (language picker, cluster expansion, intro popup, ...) are
  printed as explicit skip lines; browser and offline field-kit proof (V21)
  stays with the frontend phase (#147, #185).
- A08 and A09 (first install) are fully walked only with
  `--setup-from-bootstrap`. Otherwise the summary shows them as "partially
  covered: closed-setup check only" (a refused second bootstrap, sent with a
  made-up secret); that does not fail the run.
- Discarding an import preview and then exporting is walked as a normal step
  (the old `export_failed` defect was fixed in #280).
- Coverage gate: an API row counts as covered only when a step actually ran.
  A deferred row (V04-V06 without `--allow-destructive`) is uncovered, so
  `--persona all` fails without that flag. Only explicit labels soften this:
  "partially covered" (A08/A09 closed-setup check, V18 copy-for-publication
  with no handler). Client-only rows (including M05 filter control and M06 sort
  select) are skip lines, never API-tested.
- Cookies: a Secure session cookie is never sent over plain HTTP (except to
  localhost); the run stops with a clear error instead.
- Map settings: if the play community had no map configuration the cleanup
  does not write a blank one (there is no delete endpoint); the community is
  disabled anyway. Every uploaded file is cleared at the end, including a
  stray one left by a failed step.

## Test

The walkthrough runs on all three database targets in CI, with no skipped
playback: every media play step must answer `206` to a range request, and a
story attachment without a URL fails the run.

| Target     | Command                        | CI job                |
| ---------- | ------------------------------ | --------------------- |
| SQLite     | `npm run walkthrough:sqlite`   | test suite (coverage) |
| PostgreSQL | `npm run qa:personas:postgres` | `persona-qa-postgres` |
| Workers/D1 | `npm run walkthrough:workers`  | `persona-qa-workers`  |

For PostgreSQL set `QA_POSTGRES_URL` (a dedicated `*_test` database, which is
reset) and `ALLOW_POSTGRES_TEST_RESET=true`.

`npm run walkthrough:user` is tested in
`tests/scripts/walkthrough/real-user.test.ts` with the same in-process app
and an account of each role that still has its V1 (bcrypt) password: every
role, an admin with and without recovery codes, a planted server failure
(exit 1, and the cleanup still runs), an interrupt, a refused target, the
route allowlist, and that the whole output of each run holds none of the
names, titles, login names, search words or secrets of the fixture.
`real-user-cleanup.test.ts` makes a write reach the server and then takes
its answer away (no answer, a 500, a 502 page) for every kind of write, and
reads the real final state in the database: what is left, and whether the
typed password still signs in. The Workers and PostgreSQL suites each run it
once more as an admin.

`npm run walkthrough:sqlite` runs every persona against an in-process app and
asserts a complete coverage table, no failed step, no secret in any output,
that the cleanup restored the play settings and disabled play and lab, that the
real community's rows (community, steward, visibility, settings, admin and
recovery-code state) are byte-identical before and after, and that a run without
super admin credentials fails clearly and changes nothing.
