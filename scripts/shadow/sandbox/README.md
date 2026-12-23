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

It also prints the rows that are not in V2. It does **not** compare V1 answers
with V2 answers, sign in, write, or fetch media.

## Compare V1 and V2

`compare` runs `npm run shadow:compare` (`docs/CONTRACTS.md`) on this machine
against the two published ports, for both public fixture communities,
`rio_verde` and `lago_azul`:

- `--captured-at 9999-01-01T00:00:00Z`. The tool excuses a difference as
  `changed` when the V1 row is newer than the copy. Here both sides hold the same
  rows, so this time after every row excuses nothing.
- `--mapbox-hidden` for both: neither has a public (`pk.*`) Mapbox token.
- No `--v1-default-style`: this V1 has no default map style configured.

The summary has one line per fingerprint: the fingerprint, the verdict, the
count, the step and kind of the difference, the field path, the types or status
on V1 and V2, and the first request that showed it. The records (one JSON line
per difference, without values) are in `SANDBOX_OUT`, by default
`$TMPDIR/shadow-sandbox-<number>/records.jsonl`. Exit code 1 means unexplained
differences, failed requests or skipped communities; 2 means the run did not
finish. **A difference is a finding.** Fix V2, or have the difference decided;
do not add an allowed rule or change a fixture to hide it.

`prove` makes the sandbox proxy change `typeOfPlace` of place 50 in the V2
answer, runs the comparison again and removes the change. It passes only if that
run fails and its records differ from those of `compare` by one record,
fingerprint `1300436c242f`. Run `compare` first. Nothing in `src/` changes.

## What runs

- PostgreSQL 13, loaded from `tests/fixtures/rails` (schema version
  `20240410210545`, with `data.sql`, `edge-data.sql` and `golden-data.sql`).
  `sequences.sql` then moves each id sequence past the fixture ids.
- V1 from `Terrastories/terrastories`, branch `heroku-production`, at the commit
  pinned in `compose.yml`. That this commit matches the Heroku release is **not
  confirmed**.
- V2 from this checkout. It copies the same database through capture, transform
  (`--allow-manual --include-system-users`) and load into SQLite. Run `up` again
  after a code change.
- A proxy, the only container with published ports, bound to `127.0.0.1`.

V1, V2 and the database are on an internal Docker network. V1 stores media on its
own disk and has no mail server configured. PostgreSQL has no password (`trust`):
its port is not published and the data is synthetic.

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
- Every fixture blob labelled `image/png` is replaced by one 32 by 32 PNG, on both
  sides (`media.sh`, `media.sql`). The shared fixtures do not change.
- V2 runs in `development` mode.
- V2 trusts the proxy's `X-Forwarded-For`. All requests from this host can still
  reach it from one address, and then they share one sign-in throttle.
