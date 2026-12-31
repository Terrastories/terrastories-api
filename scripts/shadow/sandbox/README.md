# V1 and V2 sandbox

Runs V1 (Rails) and V2 (Hono) on one machine, on the same synthetic data (#433).
Terms and safety rules: #426. **Synthetic data only.**

```bash
scripts/shadow/sandbox/sandbox.sh up     # build, start from empty, check
scripts/shadow/sandbox/sandbox.sh check  # repeat the checks
scripts/shadow/sandbox/sandbox.sh compare  # compare every public answer (needs npm ci)
scripts/shadow/sandbox/sandbox.sh prove    # after compare: a planted fault is reported
scripts/shadow/sandbox/sandbox.sh signed-in        # compare what each role sees (needs npm ci)
scripts/shadow/sandbox/sandbox.sh prove-signed-in  # after signed-in: the same proof
scripts/shadow/sandbox/sandbox.sh writes           # do the same writes on both sides
scripts/shadow/sandbox/sandbox.sh prove-writes     # after writes: a wrong field is reported
scripts/shadow/sandbox/sandbox.sh down   # stop and delete the data
```

| Side | Address                 | Example                |
| ---- | ----------------------- | ---------------------- |
| V1   | `http://127.0.0.1:3300` | `/api/communities`     |
| V2   | `http://127.0.0.1:3301` | `/explore/communities` |

It needs Docker with Compose and `curl`. The first build compiles the V1 gems,
builds the V1 stylesheets and scripts, and installs the V2 packages: allow several
minutes and several GB of free disk. The build needs the internet. The running V1
and V2 have no route to it.

- Each worktree has its own Compose project, so `up` and `down` do not touch the
  stack of another worktree. Two stacks at once need different ports:
  `SANDBOX_V1_PORT` and `SANDBOX_V2_PORT`. `check` reads the ports from the
  running proxy of its own worktree.
- The readiness deadline is 600 seconds (`SANDBOX_WAIT_SECONDS`).
- The Docker Engine must accept the network gateway mode `isolated`. It was tried
  with Engine 29.4.1.

## What `check` proves

- From inside the V1 container: the database answers, `1.1.1.1:443` and the S3
  host do not, and no variable starts with `AWS_`.
- From inside the V1 container: the host does not answer at the first address of
  the internal subnet.
- These routes answer 200 and hold the expected id on both sides (`/api` on V1,
  `/explore` on V2): community list, community `rio_verde`, its story list,
  story 30 and place 50.
- Restricted rows stay hidden on each side. The community list, community
  `muitas_vozes` and its 100 newest stories do not hold `RESTRICTED-MARKER`;
  stories 1203 and 1204 and the private community `so_membros` answer 404.
  On V2, place 1009 also answers 404: its only stories are 1203 and 1204.
- `muitas_vozes` counts 123 public stories, its story list totals 120, and
  pages of 50 hold exactly the ids 1000 to 1119, on each side separately.
- The filter options of `muitas_vozes` are exactly the sets in
  `filters.expected`, on each side separately. V2 lists no option without a
  listable story (`docs/EXPLORE-ADAPTER.md`), so place 1006 (no coordinates),
  its region and type, and the topics and languages of stories 1200-1202 are in
  the V1 list only.
- The detail route of stories 1200, 1201 and 1202 answers 200 on both sides,
  and story 1202 holds no place 1006: its only place has no coordinates.
- Users 21, 22, 23, 24 and 25 sign in on both sides (`sign-in.ts`) and read one
  signed-in address: `/en/member/stories` on V1 and `/v2/stories` on V2, or
  `/en/admin` and `/v2/admin/communities` for the super admin. V1 must show the
  account as signed in, and each stylesheet, script and image that its page takes
  from the asset build must answer 200. Without a session the same addresses
  must not answer 200. User 23, a community admin, first creates recovery codes
  on V2: until then V2 answers 403 to every other request of a migrated admin.
- User 27 has no email. The check prints which side accepts it, and does not
  depend on it.

It also prints the rows that are not in V2, and fails if one has an id of
1000 or more and is not named as expected in `sandbox.sh`. It does **not**
compare V1 answers with V2 answers, compare what an account sees, write, or
fetch media.

## Compare V1 and V2

`compare` runs `npm run shadow:compare` (`docs/CONTRACTS.md`) on this machine
against the two published ports, for every public community: `rio_verde`,
`lago_azul`, `muitas_vozes` and `sem_nada`:

- `--captured-at 9999-01-01T00:00:00Z`. The tool excuses a difference as
  `changed` when the V1 row is newer than the copy. Here both sides hold the same
  rows, so this time after every row excuses nothing.
- `--mapbox-hidden` for each: none has a public (`pk.*`) Mapbox token.
- No `--v1-default-style`: this V1 has no default map style configured.
- `--filter-samples 20`: every filter value of the fixtures is queried.
  The largest category is `topic` in `muitas_vozes`, with 13 values in
  `edge-cases.sql`; every other category and community has fewer.
- `--story muitas_vozes:1200`, `:1201` and `:1202`: no list returns these
  stories, so their details are opened and compared here, and the coverage gap
  does not count them.

Beside the records, `compare` writes `summary.json` (`failures`, `skipped`
and `unexplained` counts) and `baseline-meta.txt` (the V1 and V2 container
ids, this checkout's revision and the revision stamped in the V2 container).

The summary has one line per fingerprint: the fingerprint, the verdict, the
count, the step and kind of the difference, the field path, the types or status
on V1 and V2, and the first request that showed it. The records (one JSON line
per difference, without values) are in `SANDBOX_OUT`, by default
`$TMPDIR/shadow-sandbox-<number>/records.jsonl`. Exit code 1 means unexplained
differences, failed requests or skipped communities; 2 means the run did not
finish. **A difference is a finding.** Fix V2, or have the difference decided;
do not add an allowed rule or change a fixture to hide it.

`prove` makes the sandbox proxy change `typeOfPlace` of place 50 in the V2
answer, runs the comparison again and removes the change. It truncates the
fault records and counts before that run, and passes only if the fault run
finished, neither run had request failures or skipped communities (the
counts are in `summary.json` and `summary-fault.json`), the baseline belongs
to the running sandbox and this code (`baseline-meta.txt`), and the fault
run fails with its records differing from those of `compare` by one record,
fingerprint `1300436c242f`. Run `compare` first. Nothing in `src/` changes.

## Compare what each role sees

`signed-in` runs `npm run shadow:signed-in` (`docs/CONTRACTS.md`) with a viewer
(27), member (21), editor (22) and admin (23) of `rio_verde`. Run `up` or `check`
first: V2 refuses an admin without recovery codes, and `check` creates them. The
accounts file is written with mode 600 and removed after the run. The records are
in `SANDBOX_OUT`, in `signed-in.jsonl`; they hold ids and counts only. Besides
them, `signed-in` writes `signed-in-summary.json` (`failures` and `unexplained`
counts) and `signed-in-meta.txt` (the identity of the sandbox and code, as
`compare` writes `baseline-meta.txt`). The exit codes are those of `compare`. The
run covers `rio_verde` only, which has few rows.

`prove-signed-in` makes story 1206, which is for members, visible to editors only
in the V2 database, runs the comparison again and restores it. It passes only if
neither run had a failed request, the baseline belongs to the running sandbox and
this code (`signed-in-meta.txt`), each record the fault adds names the member and
that story, one of them in the story list, and no other record changes. Records
are compared with their multiplicity. Run `signed-in` first.

Every command refuses to run when `DOCKER_HOST` or the Docker context is not a
local unix socket. Images are built by that same Docker Engine: a builder chosen
with `BUILDX_BUILDER` or `docker buildx use` is not used.

On a host short of disk, `SANDBOX_NO_BUILD=1` starts with the images of an
earlier `up`. That is right only when nothing outside `scripts/shadow` changed.
The container then has no source stamp, so every comparison and proof refuses it.
Only `up`, `check` and `down` work.

## What runs

- PostgreSQL 13, loaded from `tests/fixtures/rails` (schema version
  `20240410210545`, with `data.sql`, `edge-data.sql` and `golden-data.sql`),
  then `edge-cases.sql` from this folder. `sequences.sql` then moves each id
  sequence past the loaded ids.
- V1 from `Terrastories/terrastories`, at the commit pinned in `compose.yml`.
  It is the commit that the live Heroku app runs (release list read on
  2026-12-31). After a new deploy of V1, pin the new commit and compare again.
- V2 from this checkout. It copies the same database through capture, transform
  (`--allow-manual --include-system-users`) and load into SQLite. Run `up` again
  after a code change: `up` stamps the checkout's revision into the container,
  and `compare`, `prove`, `signed-in`, `prove-signed-in` and `prove-writes`
  refuse when the running stamp is not the checkout's revision (`writes` runs
  `up` itself first).
  Uncommitted changes and new files are part of the stamp as
  `HEAD-dirty-<digest>`, a digest of their content, so two different edits never
  share one stamp.
- A proxy, the only container with published ports, bound to `127.0.0.1`.

V1, V2 and the database are on an internal Docker network. V1 stores media on its
own disk and has no mail server configured. PostgreSQL has no password (`trust`):
its port is not published and the data is synthetic.

## Edge-case rows

`edge-cases.sql` holds rows that only the sandbox loads, with ids from 1000. They
are literals or functions of the row number, so each load is the same.

- `muitas_vozes`: 123 public stories counted, 120 of them listed on three
  pages of the comparison's 50 (ids 1000 to 1119). Titles repeat, 7 stories
  share each `created_at` and 9 each `updated_at`.
- Titles and names with accents, both cases, digits, punctuation, leading
  spaces, emoji and non-Latin letters. `NULL` and empty optional fields, long
  text, HTML, quotes and line breaks.
- Coordinates at the limits and with six decimals; a place without coordinates,
  places without stories and shared by many stories.
- Speakers with and without photo and birthdate; stories with several places,
  speakers or media, in mixed order.
- Several values for every filter, most of which need URL encoding.
- Restricted stories and a private community, marked `RESTRICTED-MARKER`.
- Story 1206 of `rio_verde`, for members, which both sides show alike.
- `sem_nada`: a public community with no rows and a theme of `NULL`s.

Rails accepts these rows, with one exception. Stories 1200, 1201 and 1202 have no
place, no speaker or only a place without coordinates. Rails refuses to create
them, but deleting the last place or speaker, or clearing coordinates, leaves a
story like this.

No list returns stories 1200, 1201 and 1202. `check` opens each one by id and
expects the story's own id at the start of `data` on both sides, and `compare`
opens them with `--story`: both sides answer 200. Story 1202's only place, 1006,
has no coordinates, so both sides leave it out of the answer.

The sandbox database is PostgreSQL on Alpine, whose text order differs from a
glibc server. A title order difference here may not be the same in production.

## Rows that V2 does not hold

The transform needs a manual decision for these fixture rows, so V1 has them and
V2 does not. Expect differences that come from them.

| Table              | Ids                       |
| ------------------ | ------------------------- |
| `communities`      | 12                        |
| `users`            | 20, 28, 29, 201, 202, 203 |
| `stories`          | 33                        |
| `media_links`      | 81                        |
| `flipper_features` | 97                        |

Accounts present on both sides, with the passwords in
`tests/fixtures/rails/README.md`: users 21 (`member_rio`), 22 (`editor_rio`),
23 (`admin_rio`), 24 (`superadmin`), 25 (`member_sierra`) and 27
(`nullemail_user`). The first sign-in on V2 replaces the stored Rails key with an
Argon2id key, as in production.

## Compare what writes leave behind

`writes` always starts from a fresh stack. It then does the same actions in V1,
through its pages and forms, and in V2, through its signed-in API: create, edit
and delete stories, places and speakers, with files; import CSV files; change a
role; and try each of these as a member. The list is in `writes.ts`, with fixed
addresses that exist only on the sandbox's own network, so it cannot write to
another V1 or V2.

Before and after, V1 goes through capture, transform and load, so both sides are
V2 databases with one schema. `../writes.ts` compares all four:

- Before the writes both sides must be equal, or the run proves nothing (exit 2).
- New rows are matched by an alias in their name, links by their two ends, new
  files by their bytes. Ids, new times and the last part of a new slug are not
  compared.
- Both live databases are also read around each action. An action counts only when
  the database of that side shows its rows and links right after it, and they are
  still there at the end. An action that a side did not do must change nothing.
- Right after a create, an edit or an import, the row must hold what the action
  sent, on each side and also in a draft that is edited or deleted later. V1's rows
  first go through the transform. A field that differs is `not-as-sent`. A blank
  audience in an import asks for nothing, so only the end compares it.
- An attachment is named with its file, so two swapped uploads are found.
- Only an action that both sides did, or an attempt that both refused, gives no
  record. The outcomes that differ today are records too.
- A changed password is reported, for each action and at the end, by the name of its
  column only. So is a file whose stored bytes are
  missing or are not the ones that its row names.
- A changed row that no action is about is reported as `unplanned`, also when it
  changed on both sides. Sessions, audits and other bookkeeping of V2 are listed
  in `../writes.ts`; a table that it does not know stops the comparison.

Exit 1 means differences. `writes-meta.txt` names the sandbox and code of the run;
`prove-writes` refuses another one. The records are in `SANDBOX_OUT`, in `v2-after.jsonl`;
they hold ids, aliases and column names, never a value. `plan.json` in
`/tmp/writes` of the V2 container says what each side answered.

`prove-writes` plants three faults in V2, one at a time: a wrong region for a new
place, a story that lost a place, and a stored file with one other byte. It passes
only if each adds exactly its own records. It first puts V2 back as the writes left
it, so it can run again. After a
failed or stopped `prove-writes`, a fault can still be in V2: run `up` before
another comparison.

Not covered:

- files that are replaced or removed on their own, and files in a CSV import;
- stored files that no row names any more after a delete;
- rows that only V1 has, such as curriculums;
- new users, and the settings of a community;
- the order of a story's places and speakers as a choice of a person: V1 stores
  none, so `sort_order` is compared with the order of V1's link rows.

## Differences from production V1, and limits

- HTTPS is not forced (`v1-sandbox.rb`).
- V1 builds story preview URLs from `HOST_HOSTNAME` and the protocol in
  `v1-sandbox.rb`, not from the request. Both point at the published V1 port, as
  `HONO_PUBLIC_ORIGIN` does for V2 media URLs. All are fixed at `up`.
- V1 serves its own stylesheets and scripts (`RAILS_SERVE_STATIC_FILES`). They
  come from the `yarn.lock` of the pinned commit, built on Alpine.
- The media of `edge-cases.sql` reuse fixture blobs; no new files.
- Every fixture blob labelled `image/png` is replaced by its own 32 by 32 PNG,
  on both sides (`media.sh`): a different solid colour per blob id, with a
  `tEXt` chunk naming the id, and the size and base64 MD5 of each PNG in
  `media.sql`, by blob id. The shared fixtures do not change. The four media
  of story 1002 therefore differ in bytes. The comparison samples media per
  field (10 by default, as `run_compare` passes no `--media-samples`) and
  compares the bytes of sampled files; a wrong order of those four shows up
  there as a bytes difference.
- V2 runs in `development` mode.
- V2 trusts the proxy's `X-Forwarded-For`. All requests from this host can still
  reach it from one address, and then they share one sign-in throttle.
