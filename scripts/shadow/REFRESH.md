# Refresh the shadow with a new copy of V1 (operator guide)

Once a week, V2 and the private V1 get a new copy of V1, both from the same database backup ([issue #429](https://github.com/Terrastories/terrastories-api/issues/429); terms and safety rules: [issue #426](https://github.com/Terrastories/terrastories-api/issues/426)). This guide is for V2 on Node with SQLite, on the dedicated machine. The migration steps themselves are described in [RAILS-MIGRATION.md](../../docs/RAILS-MIGRATION.md).

**Everything written on the shadow is lost at each refresh**: sessions, new passwords, edits, uploads. The same is true of the private V1. Tell every tester before each refresh. Testers sign in again on V2 afterwards, because sessions are in its database. The private V1, which only the owner reaches, gets a new key (step 6).

## How it works

Each copy is a new directory with its own database and media. V2 starts on the copy that `ROOT/current`, a symbolic link, points to:

```
ROOT/current -> copies/20261201T030211Z
ROOT/copies/20261201T030211Z/v2.sqlite    the database
                             media/       the files that V2 serves
                             transform/   the converted capture, with the private archive
                             verified     written by `load` when the copy is verified
```

`shadow:refresh load` converts a capture, loads it into a new directory and verifies the result: row count of each table, every file by SHA-256, no other file, database integrity and schema. Only then does the directory get its final name and the link change, in one step. If anything fails before that, the link and the copy in use are not touched, and the new directory keeps a name with `.unverified-`, which can never be served.

A new directory is used because the loader only fills an empty target, and because rows and files of the old copy then cannot stay behind. SQLite is used because one link then switches the database and the media together, and a copy is one directory. With PostgreSQL the database and the media directory would have to be switched separately.

The command never deletes a copy. It lists the copies, and a person deletes the old ones. It knows only which copy `current` selects, not which one a running V2 serves.

## Before the first refresh

- Approval for each step marked **REQUIRES HUMAN APPROVAL**. The owner runs those with their own login. No credential goes to an agent.
- PostgreSQL server and client tools of the same major version as the V1 database (17), or newer, on the dedicated machine. ffmpeg and fonts for the conversion ([RAILS-MIGRATION.md](../../docs/RAILS-MIGRATION.md#legacy-type-conversion-svg-mpeg)).
- After each checkout or release update, install and build before you run `load` or start V2:

  ```sh
  npm ci && npm run build
  ```

  V2 starts from the built code in `dist/`, but `shadow:refresh` runs the source. Without a new build, V2 runs old code on a copy made by the new source.

- **Only the owner may reach the private V1.** Bind it to `127.0.0.1` and never give a tester its address or a tunnel to it. Its database holds the rows of every community, also of those that do not take part, and its public pages show them without a sign-in. `--community` limits V2 only. Testers use V2; the comparison tools read the private V1 on the machine itself.
- One person at a time runs the steps of this guide. Nothing locks `ROOT`: a `use`, a `load` or a start of V2 must never run during step 8.

- Make V2 start with these commands. They read the link once, at each start, so that a start during a switch cannot take the database of one copy and the media of another:

  ```sh
  COPY=$(readlink -e "$ROOT/current") || exit 1
  export DATABASE_URL="$COPY/v2.sqlite" HONO_STORAGE_ROOT="$COPY/media"
  exec npm run start:hono
  ```

  The commands stay the same for every copy; the two values do not. Do not write the values into a settings file.

  Leave `ERASURE_RECORDS_ROOT` unset. Its records outlive a copy, so a community erased in a test would be erased again from every later copy.

- Disk space, for M = the size of the media (about 30 GB for all communities), plus the databases:

  | What                                        | New copy | Old copy, kept to go back |
  | ------------------------------------------- | -------- | ------------------------- |
  | Capture (the private V1 shares these files) | 1 × M    | 1 × M                     |
  | `transform/`                                | 1 × M    | 1 × M, or 0 when deleted  |
  | `media/`                                    | 1 × M    | 1 × M                     |

  So two copies need 5 to 6 × M: 150 to 180 GB. Converted SVG and MPEG files need more. On a disk of 200 GB, delete the old `transform/` first and keep one old copy at most. Check with `df -h` before you start. `load` refuses to start with less free space than 2 × the capture; it cannot foresee the size of converted files.

## Each refresh

Run everything on the dedicated machine, from the checkout of the release that V2 runs. Use one new directory per week, on the same disk as `ROOT` and outside the repository. `mkdir` must not say that it exists already:

```sh
umask 077
ROOT=/srv/shadow
WEEK=/srv/captures/2026-12-01
mkdir -p /srv/captures && mkdir "$WEEK"

# PostgreSQL tools for the server on this machine only.
local_pg() {
  tool=$1; shift
  env -i PATH="$PATH" "$tool" --host=/var/run/postgresql --port=5432 "$@"
}
```

`env -i` matters: settings such as `PGHOST`, `PGHOSTADDR` or `PGSERVICE` in your shell could otherwise send the restore, or the `UPDATE` of step 4, to another server. Use `local_pg` for every PostgreSQL command below. If the socket directory or the port is different on this machine, change it here and in step 3. In a new terminal, set all of this again, without the `mkdir` line.

1. **Back up V1. REQUIRES HUMAN APPROVAL** (reads production data, and **can delete the oldest manual backup in Heroku**). Owner only.

   Heroku keeps a limited number of manual backups: 5 on Essential plans, 25 on Standard. At the limit, `capture` first deletes the oldest one ([Heroku documentation](https://devcenter.heroku.com/articles/heroku-postgres-backups#manual-backup-retention-limits)). So list them first, and download each one that must be kept:

   ```sh
   heroku pg:backups --app APP
   heroku pg:backups:download OLD_ID --app APP --output /srv/captures/OLD_ID.dump
   ```

   Then take the new one. `capture` prints its ID, such as `b251`. Use that ID, not "the latest", in the other two commands:

   ```sh
   heroku pg:backups:capture --app APP
   BACKUP=b251
   heroku pg:backups:info "$BACKUP" --app APP
   heroku pg:backups:download "$BACKUP" --app APP --output "$WEEK/v1.dump"
   ```

   Go on only if `info` shows `Status: Completed`. Its **Finished at** is the capture time for every later step. Rewrite it with a `T` and a `Z`; `+0000` means UTC:

   ```sh
   # Finished at:      2026-12-01 03:02:11 +0000
   CAPTURED_AT=2026-12-01T03:02:11Z
   ```

   Use the end of the backup, not its start and not the time of step 3. Every row in the copy is older than the end. The comparison excuses a difference in a row that is newer than `--captured-at`, so a time that is too early could hide a real difference.

2. **Restore that backup into a new, empty database for the private V1.** Do not start the private V1 on it yet: a running Rails writes new thumbnails.

   ```sh
   V1_DB=v1_20261201
   if [ ! -e "$WEEK/restored" ] &&
     local_pg createdb --template=template0 "$V1_DB" >>"$WEEK/restore.log" 2>&1 &&
     local_pg pg_restore --no-owner --no-privileges --schema=public --single-transaction \
       --exit-on-error --dbname="$V1_DB" "$WEEK/v1.dump" >>"$WEEK/restore.log" 2>&1 &&
     echo "$V1_DB" >"$WEEK/restored"
   then echo "restore: done"
   else echo "restore: FAILED, do not go on"
   fi
   ```

   **Go on only after `restore: done`.** `createdb` stops the step when the database exists already, and `--single-transaction` keeps nothing of a restore that fails. Step 3 takes the name of the database from `$WEEK/restored`, which only a complete restore writes. After a failure, never use that database again: correct the cause and repeat this step with another name, such as `v1_20261201_2`. Delete the failed one in step 8. The reason is in `restore.log`, which can hold rows of V1: do not show it to an agent.

3. **Capture from the restored database**, never from live V1, so that both sides hold the same rows. The media come from the V1 bucket. **REQUIRES HUMAN APPROVAL** (reads production files). Owner only, with read-only credentials in the environment, soon after step 1: a file that V1 deletes in between stops the capture, and then you start again at step 1, with a new `$WEEK` directory and a new `V1_DB` name. Never restore a second backup into the same database.

   ```sh
   if V1_DB=$(cat "$WEEK/restored") && [ -n "$V1_DB" ] &&
     npm run migrate:rails:capture -- \
       --source "postgresql:///$V1_DB?host=/var/run/postgresql&port=5432" \
       --blob-source s3 --s3-bucket BUCKET --s3-region us-east-2 \
       --output "$WEEK/bundle" >"$WEEK/capture.log" 2>&1
   then echo "capture: done"
   else echo "capture: FAILED, do not go on"
   fi
   ```

   The output goes to `capture.log` because an error can name a community or a media file. The file is private: only the owner reads it. Go on only after `capture: done`.

   Add `--community SLUG` for each community that takes part when not all do. Only their media is then copied. The database still holds the rows of every community. **Do not add it when you use a list of assigned users (step 5)**: only a full capture surely holds the photos of those users.

4. **Give the private V1 the same files.** Rails expects them in subdirectories. These are links to the captured files and use no space:

   ```sh
   link_media() {
     mkdir "$WEEK/v1-media" || return 1
     [ -f "$WEEK/bundle/manifest.json" ] || return 1
     [ -d "$WEEK/bundle/blobs" ] || return 0
     (cd "$WEEK/bundle/blobs" && find . -type f -exec sh -c '
       to=$1; shift
       for f do
         k=${f##*/}; a=$(printf %.2s "$k"); b=$(printf %.4s "$k"); b=${b#??}
         mkdir -p "$to/$a/$b" && ln "$f" "$to/$a/$b/$k" || exit 1
       done' sh "$WEEK/v1-media" {} +)
   }
   link_media && local_pg psql --no-psqlrc --quiet --set=ON_ERROR_STOP=1 --dbname="${V1_DB:?}" \
     --command="UPDATE active_storage_blobs SET service_name = 'local'" &&
     echo "media: done"
   ```

   Go on only after `media: done`. Without `manifest.json` the capture is not complete, and the step stops. A capture without any media file (no `blobs` directory) is valid: `v1-media` then stays empty. After a failure, correct the cause, move the unfinished directory aside (`mv "$WEEK/v1-media" "$WEEK/v1-media.failed"`) and repeat the whole step. The `UPDATE` is needed: the rows name the production bucket, and the private V1 must never read or write it.

5. **Load the copy into V2.** The running V2 is not disturbed.

   ```sh
   npm run --silent shadow:refresh -- load --root "$ROOT" --bundle "$WEEK/bundle" \
     --captured-at "$CAPTURED_AT" --community SLUG
   ```

   This is the command when only some communities take part. **Do not add `--include-system-users` to it**: with it, every V1 user without a community belongs to the run, also one who has nothing to do with the selected communities, and the rule archives each of them (`role_requires_community`). Without the option V2 gets no system administrator from V1. If a test needs one, create it after the load, again at each refresh ([SUPER-ADMIN-SETUP.md](../../docs/SUPER-ADMIN-SETUP.md)).

   For all communities, leave out `--community` and add both of these:

   ```sh
     --include-system-users --assign-users /srv/captures/assigned-users.csv
   ```

   `--include-system-users` brings the V1 system administrators. The users without a community who are not on the list are archived by the rule (`role_requires_community`); they are under the rows of no community in `transform/migration-report.json`, for the operator.

   `--assign-users` puts V1 users without a community in one, as the owner decided ([format and rules](../../docs/RAILS-MIGRATION.md#users-without-a-community---assign-users)). Leave it out when there is no such list. The list is private: keep it outside the repository, readable by the owner only, and never commit it. Use the same file every week; without it those users are missing from the new copy. It needs a full capture (step 3). A wrong entry stops `load`, and `error.txt` says which one.

   Pass the same `--community` options as in step 3. With a full capture and a list, pass them here only. If it stops on MANUAL rows, the owner decides what happens to each. `--allow-manual` leaves them out of V2, and the comparison then shows them as missing.

   A row that a rule repaired or left out does not stop `load` ([RAILS-MIGRATION.md, Rows that a rule changed](../../docs/RAILS-MIGRATION.md#rows-that-a-rule-changed)). The counts by code are in `transform/validation-summary.txt` and the rows in `transform/migration-report.json`. `load` also stops when a community has more rows repaired or left out than the limits allow. Then correct V1 and capture again, or pass `--accept-repairs COMMUNITY_ID=COUNT` with exactly the count that `migration-report.json` gives for that community; any other count stops, and `--allow-manual` does not help there.

   The output holds counts and capture times, and may be shown to an agent. Everything inside `$WEEK` and `ROOT` is private, also `error.txt` and `transform/`.

6. **Restart both servers.** Stop the private V1, point it at `$V1_DB` and `$WEEK/v1-media` (its `/media`, with `ACTIVE_STORAGE_SRC=local`), give it a new key, and start it:

   ```sh
   export SECRET_KEY_BASE=$(openssl rand -hex 64)
   ```

   Make a new key each time, also when you go back to an older copy. V1 keeps a session in an encrypted cookie, not in the database, so without a new key a session from before the refresh stays valid until 30 minutes after its last use. Never use the key of the live V1: a live session would then open the private copy, and the reverse. The signed Active Storage (media) links also depend on the key: links from before stop working, and pages and API answers contain new ones.

   Stop V2. Until it stops, it serves the old copy, rows and files. Before you start it again, prove that no old process is left (`fuser` is in the package `psmisc`; `sudo` lets it see the processes of all users):

   ```sh
   sudo fuser -v "$ROOT"/copies/*/v2.sqlite
   ```

   It must print nothing. A running V2 keeps its database open, so it would be listed here. Then start V2 with the commands [above](#before-the-first-refresh), and check that V2 answers 200 on `/ready`, and that `status` shows the new copy as `current`:

   ```sh
   npm run --silent shadow:refresh -- status --root "$ROOT"
   ```

7. **Compare** with `--captured-at "$CAPTURED_AT"` in [`shadow:compare`](../../docs/CONTRACTS.md#comparing-a-running-v1-with-v2) and [`shadow:replay`](REPLAY-REQUESTS.md). Both sides come from one backup, so the number of `changed` differences must be 0. If it is not, the two sides are not from the same backup, the time is wrong, or somebody wrote on one of them: do not use the result.

8. **Delete what is old. REQUIRES HUMAN APPROVAL.** Only after step 7, and only what `status` does not call `current`. That is not enough: a V2 that was not restarted still serves an old copy, and neither `status` nor `/ready` shows it. So first prove, for each copy to delete, that no process uses it:

   ```sh
   ls "$ROOT/copies/OLD/v2.sqlite" && sudo fuser -v "$ROOT/copies/OLD/v2.sqlite"
   ```

   It must print the name of the file and nothing else. If it lists a process, stop: that is a V2 on the old copy. Rename a copy before you delete it, so that `use` can never take a half-deleted one, and check again after the rename:

   ```sh
   mv "$ROOT/copies/OLD" "$ROOT/copies/OLD.deleting"
   readlink -e "$ROOT/current" && sudo fuser -v "$ROOT/copies/OLD.deleting/v2.sqlite"
   ```

   It must print the path of the copy that V2 should serve, and nothing else. If it prints no path, somebody switched to `OLD` meanwhile; if it lists a process, a V2 uses it. In both cases rename it back and stop. Only then delete. For an old copy these belong together: `ROOT/copies/<time>`, its `$WEEK` directory and its V1 database. `local_pg dropdb NAME` refuses a database that the private V1 still uses; never add `--force`. Directories with `.unverified-` in their name can go at any time when no `load` is running.

## If something goes wrong

- **`load` stops.** V2 still serves the copy before. The command prints the stage, and the reason is in `error.txt` of the `.unverified-` directory. Correct the cause and run `load` again with the same capture. When communities have more rows repaired or left out than the limits allow, the command says how many, and `error.txt` names each community with its count and its codes, never a row. If it stops at `switch`, `current` did not change, but the new copy is already verified and has its final name, with `error.txt` in it, which harms nothing: switch to it with `use`. Run `status`, and `use` if the new copy is not `current`, if `load` was killed and a second `load` says that the copy exists already. After a full disk (`ENOSPC` or `SQLITE_FULL`), a person first makes room: the failed attempt also takes space.
- **`load` or `use` prints `switched` and then a warning.** The switch happened, and the next start of V2 takes the new copy. If the warning says that the disk did not confirm the switch, a power failure can bring the old link back: check the disk, and run `status` before you restart V2.
- **The new copy is not good.** Go back to the copy before, on both sides, then restart both:

  ```sh
  npm run --silent shadow:refresh -- use --root "$ROOT" --copy 20261124T030211Z
  ```

  `use` takes only a copy that `load` verified, under the name that `load` gave it; `status` calls the others `not usable`. It refuses a copy with a damaged database, or with a media file that is missing or altered. It reads every file for that, so it takes some time. Point the private V1 at the database and the media directory of that same week, with a new `SECRET_KEY_BASE`, and use the `--captured-at` of that copy: its name is that time. What testers wrote on that copy before the refresh is still in it.

- **V2 does not start after `use`.** The command refuses a copy whose database this release cannot serve. Check that it starts with the commands above.

## Not covered

- Cloudflare: see [REFRESH-CLOUDFLARE.md](REFRESH-CLOUDFLARE.md).
- V2 on PostgreSQL. The loader supports it, this command does not.
- Starting the private V1 on real data. The [sandbox](sandbox/README.md) is for synthetic data only.
- Backups in Heroku, and copies of the backup file elsewhere: the owner deletes those.
