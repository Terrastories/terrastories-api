# V1 and V2 sandbox

Runs V1 (Rails) and V2 (Hono) on one machine, on the same synthetic data (#433).
Terms and safety rules: #426. **Synthetic data only.**

```bash
scripts/shadow/sandbox/sandbox.sh up     # build, start from empty, check
scripts/shadow/sandbox/sandbox.sh check  # repeat the checks
scripts/shadow/sandbox/sandbox.sh compare  # compare every public answer (needs npm ci)
scripts/shadow/sandbox/sandbox.sh prove    # after compare: a planted fault is reported
scripts/shadow/sandbox/sandbox.sh down   # stop and delete the data
```

| Side | Address                 | Example                |
| ---- | ----------------------- | ---------------------- |
| V1   | `http://127.0.0.1:3300` | `/api/communities`     |
| V2   | `http://127.0.0.1:3301` | `/explore/communities` |

It needs Docker with Compose and `curl`. The first build compiles the V1 gems and
installs the V2 packages: allow several minutes and several GB of free disk.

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

It also prints the rows that are not in V2, and fails if one has an id of
1000 or more and is not named as expected in `sandbox.sh`. It does **not**
compare V1 answers with V2 answers, sign in, write, or fetch media.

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

## What runs

- PostgreSQL 13, loaded from `tests/fixtures/rails` (schema version
  `20240410210545`, with `data.sql`, `edge-data.sql` and `golden-data.sql`),
  then `edge-cases.sql` from this folder. `sequences.sql` then moves each id
  sequence past the loaded ids.
- V1 from `Terrastories/terrastories`, branch `heroku-production`, at the commit
  pinned in `compose.yml`. That this commit matches the Heroku release is **not
  confirmed**.
- V2 from this checkout. It copies the same database through capture, transform
  (`--allow-manual --include-system-users`) and load into SQLite. Run `up` again
  after a code change: `up` stamps the checkout's revision into the container,
  and `compare` and `prove` refuse when the running stamp is not the checkout's
  revision. Uncommitted changes and new files are part of the stamp as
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
(`nullemail_user`). No sign-in has been tried here.

## For the writes slice

Do not compare the ids of new rows directly: V1 and V2 give new rows different
ids. Match them by content.

## Differences from production V1, and limits

- HTTPS is not forced (`v1-sandbox.rb`).
- V1 builds story preview URLs from `HOST_HOSTNAME` and the protocol in
  `v1-sandbox.rb`, not from the request. Both point at the published V1 port, as
  `HONO_PUBLIC_ORIGIN` does for V2 media URLs. All are fixed at `up`.
- No Node packages or asset build: HTML pages do not render. Signed-in reads and
  writes need the pages, so add the asset build first.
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
