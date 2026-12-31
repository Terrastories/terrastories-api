# Refresh the copy on Cloudflare (operator guide)

After the weekly refresh on the dedicated machine ([REFRESH.md](REFRESH.md)), the same capture goes to the staging Worker, for `barbara` only and on the free plan (owner decisions of 29 December in [issue #427](https://github.com/Terrastories/terrastories-api/issues/427)).

**Everything written on the copy before is lost for testers**: sessions, new passwords, edits, uploads. Tell them before each refresh.

## How it works

Each refresh gets its own D1 database and its own R2 bucket, named after the day of the capture, and its own Wrangler config that binds both:

```
wrangler.jsonc                     the Worker with the first staging database and bucket
wrangler.refresh-20270115.jsonc    the same Worker with terrastories-staging-db-20270115
                                   and terrastories-staging-media-20270115
wrangler.refresh-20270122.jsonc    the next one
```

To switch, deploy the config of the new copy. To go back, deploy the config of the old one. The database and the bucket always change together, and the copy in use is not touched by a load. A new database is needed because the loader refuses one that has rows. The bucket is new, not a prefix in the old one, because V2 stores its keys without a prefix, and the hourly cleanup deletes objects that its database does not know.

The Worker, its address, its secrets, its cron triggers and the bucket for erasure records stay the same.

## Who does what

The owner runs every step marked **REQUIRES HUMAN APPROVAL**, with their own Cloudflare login. No credential goes to an agent. An agent may see the output of the commands on this page: it holds names, counts and step results. It may not see `wrangler.log`, the SQL files, the media or anything else in `$WEEK`.

## What may leave the machine

The capture (`$WEEK/bundle`) holds the rows of **every** community, also when it was made with `--community`. Of all files, only the content of these goes to Cloudflare, and only through step 4:

| May be uploaded                                                      | Where to                          |
| -------------------------------------------------------------------- | --------------------------------- |
| the numbered `.sql` files listed in `barbara.d1-sql/d1-import.json`  | the new D1 database               |
| `verify.sql`, and `wipe-and-retry.sql` after a failed load           | the same (table names and counts) |
| the files in `barbara/v2-media/` listed in `r2-upload-manifest.json` | the new R2 bucket                 |

**Everything else stays**, also in the output for `barbara`:

- `v1.dump`, the V1 database and `bundle/`: every community.
- `barbara/legacy-archive.sqlite` and `barbara/archive-media/`: the private archive. It can hold rows and files that belong to no community or to another one.
- `barbara/manifest.json`, `manual-review.json`, `validation-summary.txt`: ids and counts from all communities.
- `barbara/v2.sqlite`: not needed there, because the SQL files are made from it.
- `barbara.d1-sql/wrangler.log` and `d1-backup-*.sql`.

One thing about the whole capture does go along: the SQL files set the id counters of the database (`sqlite_sequence`) from the highest ids in the capture, so that a new row never gets an id that V1 used. Those are numbers only, one for each table, and no rows.

Do not copy `$WEEK` or a part of it to another computer: run the upload on the machine itself.

Before the first upload, step 4 runs the SQL files in an empty database in memory and stops unless they hold exactly one community, the one you name, every row belongs to it, and the list of media is exactly the files of those rows. A user without a community, such as a system administrator, also stops it.

It checks to whom rows belong. It cannot see that a text of `barbara` names somebody from another community.

## Before the first refresh

- The staging Worker works, with its secrets ([CUTOVER-RUNBOOK.md, section 3](../../docs/CUTOVER-RUNBOOK.md#3-staging-rehearsal)), and `wrangler.jsonc` in this checkout holds its real database id and address. Never commit those, nor `wrangler.refresh-*`: Git ignores the second, not the first.
- Keep this checkout and its `wrangler.refresh-*` files between refreshes. Without them you cannot go back.
- The machine may connect out to Cloudflare. It still accepts nothing from the internet.
- One person at a time runs these steps.
- Direct uploads of large files (`/v2/media/uploads`) use an R2 token that is limited to one bucket. After a switch they fail until the owner sets a token for the bucket of that copy, also after going back. All other media use the binding and need no token.
- All copies share one bucket of erasure records, on purpose, and a record names a community by its id, which is the same in every copy. A pending erasure would therefore also run on the copy that you switch to. So **switch, or go back, only when no erasure is pending**: no community waits for one, and no object in `terrastories-staging-erasure-records` has `"outcome":"pending"` without a completed record for the same community. Never request the erasure of `barbara` on Cloudflare. For the same reason the walkthrough on a refreshed copy leaves out its erasure (step 7): the communities that it makes can get the same id on two copies.

## Limits of the free plan

Read on 30 December 2026. They count for the whole account, so other projects in it use the same amounts.

| Limit                         | Free                                                   | What it means here                                               |
| ----------------------------- | ------------------------------------------------------ | ---------------------------------------------------------------- |
| D1 databases                  | 10 ([limits][d1-limits])                               | one per copy                                                     |
| D1 size                       | 500 MB per database, 5 GB in all ([limits][d1-limits]) | `provision.sh` refuses above 90% of 500 MB                       |
| D1 rows written               | 100,000 per UTC day ([pricing][d1-pricing])            | an index entry counts too; the load refuses an estimate above it |
| D1 rows read                  | 5 million per UTC day ([pricing][d1-pricing])          |                                                                  |
| D1 Time Travel                | 7 days ([limits][d1-limits])                           | go back with the old database, not with this                     |
| R2 storage                    | 10 GB-month ([pricing][r2-pricing])                    | all copies together                                              |
| R2 write operations (Class A) | 1 million per month ([pricing][r2-pricing])            | one per file, or more for a large one                            |
| R2 read operations (Class B)  | 10 million per month ([pricing][r2-pricing])           | the check of each file, and each view of a file                  |

[d1-limits]: https://developers.cloudflare.com/d1/platform/limits/
[d1-pricing]: https://developers.cloudflare.com/d1/platform/pricing/
[r2-pricing]: https://developers.cloudflare.com/r2/pricing/

- Over a daily D1 limit, D1 answers errors until 00:00 UTC, so **the copy in use stops too**. Load at most one copy per UTC day. A repeated load counts again, and so do the deletes of `--wipe-and-retry`.
- R2 has a price above the free amount, and its pricing page names no stop. So add up the `bytes=` that step 3 prints for each copy that you keep, and stay well under 10 GB. Paid storage needs a new decision of the owner.

## Each refresh

Do steps 1 to 7 of [REFRESH.md](REFRESH.md) first. Go on only when that comparison is good. Then, on the same machine and from the same checkout:

```sh
umask 077
WEEK=/srv/captures/2027-01-15
CAPTURED_AT=2027-01-15T03:02:11Z   # the same as in REFRESH.md
DAY=20270115                       # its day in UTC
export STAGING_URL=https://...     # the address of the staging Worker
export CLOUDFLARE_ACCOUNT_ID=...   # the expected account; the scripts refuse another one
export STAGING_FRONTEND_ORIGIN=... # as in the first staging run
unset CLOUDFLARE_API_TOKEN         # it could belong to another account
```

1. **Transform `barbara` alone**, from the capture of this week. Local, nothing is uploaded.

   ```sh
   npm run --silent migrate:rails:transform -- --bundle "$WEEK/bundle" \
     --output "$WEEK/barbara" --community barbara >"$WEEK/barbara.log" 2>&1 &&
     echo "transform: done"
   ```

   Go on only after `transform: done`. Add `--assign-users` with the list that you used in step 5 of REFRESH.md, if you used one, so that both copies hold the same users. Never add `--include-system-users` here: those accounts belong to no community. If it stops on MANUAL rows, the owner decides, as in REFRESH.md. `barbara.log` is private.

2. **Create the database, the bucket and the config. REQUIRES HUMAN APPROVAL.** The first command only prints the plan.

   ```sh
   scripts/staging/provision.sh --refresh "$DAY"
   scripts/staging/provision.sh --refresh "$DAY" --apply
   ```

   The Worker is not deployed and still serves the old copy.

3. **Check the size.** Nothing is uploaded. It needs the config of step 2.

   ```sh
   scripts/staging/load-community.sh --refresh "$DAY" --community barbara \
     --captured-at "$CAPTURED_AT" --transform-output "$WEEK/barbara" \
     --r2-via-wrangler
   ```

   Compare `bytes=` and `estimatedRowsWritten=` with the limits above. A warning about the budget means stop.

4. **Upload and verify. REQUIRES HUMAN APPROVAL** (data of `barbara` leaves the machine).

   ```sh
   scripts/staging/load-community.sh --refresh "$DAY" --community barbara \
     --captured-at "$CAPTURED_AT" --transform-output "$WEEK/barbara" \
     --r2-via-wrangler --apply
   ```

   It must print `one community only` before the first upload, and end with `load complete and verified`. "Verified" means, for the rows: the count of each table in D1 is right. For the files it depends on the way:

   - With `--r2-via-wrangler`, each file was downloaded again, and its size and the SHA-256 of its bytes are right.
   - With the S3 way, the size and the checksum that the upload stored beside the file are right. The bytes were not downloaded again.

   An object over 300 MiB cannot go with `--r2-via-wrangler`: the command says so before it writes anything to the copy, the rows included. Then leave out `--r2-via-wrangler` and give R2 credentials for the new bucket in the environment; `R2_ACCOUNT_ID` must be the same as `CLOUDFLARE_ACCOUNT_ID`.

   After a failure the Worker still serves the old copy. Read `$WEEK/barbara.d1-sql/wrangler.log`, correct the cause and run the same command again. It skips what is done. If it says that a file may be partially applied, add `--wipe-and-retry`. It continues only with the same transform output: **after a new transform, use a new day**, which means a new capture. A copy that was verified is never loaded again either. The command with `--apply` writes the day in the output folder, in `$WEEK/barbara/refresh-day`, and an output that was used for another day is refused from then on, also when that load never finished. When an earlier copy holds the same content, the command says so, which is right only when nothing changed in V1 since then.

5. **Switch. REQUIRES HUMAN APPROVAL.** The first command only prints the plan.

   ```sh
   scripts/staging/provision.sh --refresh "$DAY" --deploy
   scripts/staging/provision.sh --refresh "$DAY" --deploy --apply
   ```

   It refuses a copy that step 4 did not verify. The list of bindings that Wrangler prints must show the database **and** the bucket of `$DAY`.

   The real deploy also sets `WRANGLER_OUTPUT_FILE_PATH`, so Wrangler writes the address of the Worker to `wrangler.refresh-$DAY.deploy.ndjson`, beside the config. Git ignores it. Steps 6 and 7 need it: before a secret or a test run goes to the Worker, the scripts check that `STAGING_URL` is that address and that the Worker serves the database and the bucket of `$DAY`. So deploy with this command, not with `wrangler deploy` by hand. A second run is safe. The address must be the `https://…workers.dev` one: Wrangler reports only those hosts with `https://`, so a custom domain is not accepted. If a check later says that the record holds a broken line, move that file out of the checkout and deploy this copy again.

6. **Check.** All testers must sign in again, but **nobody signs in before the second command below accepts the copy**.

   ```sh
   for path in health ready dev/seed; do
     curl -sS -o /dev/null -w "$path %{http_code}\n" "$STAGING_URL/$path"
   done
   ```

   Expected: `health 200`, `ready 200`, `dev/seed 404`. `/ready` proves that the database answers, not which copy it is, and says nothing about the bucket. So ask Cloudflare which copy is served. The command only reads, and needs `DAY`, `STAGING_URL` and `CLOUDFLARE_ACCOUNT_ID` as set above:

   ```sh
   npx tsx scripts/staging/served-copy.ts --refresh "$DAY"
   ```

   Go on only after `the Worker serves the copy of refresh …`. **If it refuses, stop**: nobody signs in until the cause is corrected and it accepts. Then a tester signs in and opens a story with a photo.

7. **Prove it** with check 5 of the owner's decision: the `barbara` user signs in with their existing V1 password, and types it themselves. After that, a walkthrough writes to the copy. It needs a system administrator with a password, and a refreshed copy has none. So set up that account first, and run the walkthrough only at the end. In this order:

   **Make the account. REQUIRES HUMAN APPROVAL.** Make the code with the lines below, **not** with the first block of [SUPER-ADMIN-SETUP.md](../../docs/SUPER-ADMIN-SETUP.md#cloudflare-d1), which shows the code on the terminal. They keep it in a variable of this shell that is not exported, and print only its digest:

   ```sh
   unset CODE
   CODE=$(openssl rand -base64 16 | tr '+/' '-_' | tr -d '=')
   printf '%s' "$CODE" | openssl dgst -sha256 -r | cut -d' ' -f1
   ```

   Make `super-admin.sql` as that document says, with this digest, and run its first command on this copy, never before step 4 ends, because that step checks the number of users. Stay in the same shell until the password is set:

   ```sh
   npx wrangler d1 execute "terrastories-staging-db-$DAY" --remote --env staging \
     --config "wrangler.refresh-$DAY.jsonc" --file super-admin.sql
   ```

   **Check that the code is stored.** Run its second command. `stored` must be `1`.

   ```sh
   npx wrangler d1 execute "terrastories-staging-db-$DAY" --remote --env staging \
     --config "wrangler.refresh-$DAY.jsonc" --command "SELECT count(*) AS stored
       FROM login_codes WHERE code_hash = '{{CODE_HASH}}' AND superseded_at IS NULL"
   ```

   **Give the account a password.** The account has only the code, and the walkthrough signs in with a password. `scripts/staging/redeem-super-admin.ts` redeems the code and sets the password. It takes both from the environment, here of that one command only. The password is read without echo, so it stays out of the history of the shell. Before it sends them, the script checks that the Worker serves the copy of `$DAY`, so this comes after step 5:

   ```sh
   printf 'password of the system administrator: '; read -rs WT_SUPER_PASSWORD; echo
   WT_SUPER_PASSWORD="$WT_SUPER_PASSWORD" WT_SUPER_CODE="$CODE" \
     npx tsx scripts/staging/redeem-super-admin.ts --refresh "$DAY"
   ```

   When the password is set, or may be set, run `unset CODE`. After a line that starts with `refused:`, nothing was sent: correct the cause and run the command again.

   It prints `password set for the super admin` when the password is set, and otherwise one line on what was missing, refused or failed, never the code or the password. The code works once and expires 72 hours after it was made. `answered 401` means that the code is wrong, already used or expired. If it says that the password may be set, try to sign in with it before you make a new code.

   **Run the walkthrough** with that password ([CUTOVER-RUNBOOK.md, section 3](../../docs/CUTOVER-RUNBOOK.md#3-staging-rehearsal) says what it does). It stops if the Worker does not serve the copy of `$DAY`:

   ```sh
   export WT_SUPER_PASSWORD WT_SUPER_IDENTIFIER={{USERNAME}}   # as in super-admin.sql
   scripts/staging/smoke.sh --apply --skip-destructive --skip-r2-probe --refresh "$DAY"
   unset WT_SUPER_PASSWORD WT_SUPER_IDENTIFIER
   ```

   The walkthrough writes its transcripts to `walkthrough-out/`. That is **private output**: Git ignores it, and it stays on this machine.

   - `--refresh "$DAY"`: the marker of the day is kept per copy. The same copy is not walked twice in one UTC day, and another copy can be walked that day.
   - `--skip-destructive` leaves out withdrawal, erasure and the notices of a steward (rows V04, V05 and V06). So **this run proves nothing about them on the refreshed copy**. The walkthrough prints `FAIL` for that reason alone; the command accepts it only when nothing else is missing or failed.
   - `--skip-r2-probe`: the probe accepts only the first bucket. That R2 refuses damaged parts of a direct upload is not proven here either.

   **If the walkthrough failed** after the password was set, do not redeem again: the code is used. Correct the cause, then run the walkthrough alone with the same password. In a new shell, first set the variables at the start of this section.

   ```sh
   printf 'password of the system administrator: '; read -rs WT_SUPER_PASSWORD; echo
   export WT_SUPER_PASSWORD WT_SUPER_IDENTIFIER={{USERNAME}}
   scripts/staging/smoke.sh --apply --skip-destructive --skip-r2-probe --refresh "$DAY"
   unset WT_SUPER_PASSWORD WT_SUPER_IDENTIFIER
   ```

   A second run on the same UTC day works only if the failed run did not commit its import: D1 allows one committed import per database per UTC day, and after it the walkthrough's previews are refused too. If `results.json` of the failed run (in `walkthrough-out/staging-…/`) has a passed `POST /v2/imports/…/commit`, or you are not sure, **wait until after 00:00 UTC**.

   What each role sees (`shadow:signed-in`) is compared on the dedicated machine, not here: its made-up accounts exist only in the private copies.

## Go back

**REQUIRES HUMAN APPROVAL.** Deploy the config of the copy before, then do step 6 again, with `DAY` set to the day of that copy:

```sh
scripts/staging/provision.sh --refresh 20270115 --deploy --apply
```

To go back to the very first staging database, run `scripts/staging/provision.sh --apply` without `--refresh`. What testers wrote on the old copy is still there. What they wrote on the new one stays in the new one. That first copy has no day, so `served-copy.ts` cannot check it: check its bindings with the two commands under [Delete an old copy](#delete-an-old-copy) before anybody signs in. Set the R2 token for direct uploads back to the one of the old bucket.

This deploys the code of the checkout with the old data. If the release changed in between, use the checkout of the old release with its `wrangler.refresh-*` files. `wrangler rollback` would bring back old code and old bindings together, but [refuses](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/#bindings) when a bucket is gone, and does not check the copy.

## Delete an old copy

**REQUIRES HUMAN APPROVAL. It cannot be undone.** Keep the copy in use and the one before until the owner signs off. No script here deletes anything. First prove that the Worker does not use it: `npx wrangler deployments status --env staging --config "wrangler.refresh-$DAY.jsonc"` names the version in use, and `npx wrangler versions view VERSION --env staging --config "wrangler.refresh-$DAY.jsonc"` its bindings. Second, move `wrangler.refresh-DAY.jsonc`, `wrangler.refresh-DAY.jsonc.verified` and `wrangler.refresh-DAY.deploy.ndjson` of that day out of the checkout: with them, a new and empty bucket of the same name would pass as a verified copy. Only then the owner deletes the database and the bucket with exactly that day in the name, in the dashboard or with `wrangler d1 delete` and `wrangler r2 bucket delete`. A bucket must be empty first. Never delete `terrastories-staging-erasure-records`.

Delete `$WEEK/barbara` and `$WEEK/barbara.d1-sql` with the rest of `$WEEK` (step 8 of REFRESH.md).

## Tested, and not

With synthetic data only: a capture with several communities, the check of step 4, and the scripts with a stand-in for Wrangler. With a real Wrangler (4.169.0) in local mode: two copies loaded from the same SQL files, verified and served in turn, and a second load refused.

The form of the deploy record and of the answers of `wrangler deployments status` and `wrangler versions view`, which the check of steps 6 and 7 reads, was verified with Wrangler 4.151.1 and the live staging Worker. If another version answers differently, the check refuses.

Not tested: these scripts against Cloudflare. That includes creating the resources, the upload to R2, the time that a switch needs, the limits, and the commands for deletion.
