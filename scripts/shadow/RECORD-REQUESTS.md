# Record real V1 requests (operator guide)

For the person who owns the Heroku account. No knowledge of this project is needed.

Terrastories is moving from the live app ("V1", on Heroku) to a new API ("V2"). To test V2, we want the list of public read requests that real visitors send to V1. Later, the same requests are sent to private copies of both and the answers are compared ([issue #434](https://github.com/Terrastories/terrastories-api/issues/434)).

The recorder reads the Heroku router log that you pipe into it. It does not log in to Heroku, call it, or change V1.

**What it stores**, one line per request: time, path with query, and response status. Only `GET` requests to the five public `/api/communities...` routes are stored. IP addresses, host names and request ids are never written.

**The file is sensitive.** Queries contain the words people searched for. Do not email it, upload it, paste it into an issue or chat, or put it in a git repository.

## Before you start

The owner's approval to read the production log must be recorded ([issue #427](https://github.com/Terrastories/terrastories-api/issues/427)).

1. Install [Node.js](https://nodejs.org) 22.20 or newer, and git.
2. Install the [Heroku CLI](https://devcenter.heroku.com/articles/heroku-cli):
   - macOS: `brew install heroku/brew/heroku`
   - Debian or Ubuntu: `curl https://cli-assets.heroku.com/install-ubuntu.sh | sh`
   - Windows: use WSL, and follow the Ubuntu line inside it.
3. Log in: `heroku login` (opens your browser). Check with `heroku apps` and note the name of the V1 app.
4. Get the code:

   ```sh
   git clone https://github.com/Terrastories/terrastories-api.git
   cd terrastories-api
   npm ci
   ```

5. Use a computer that stays awake and online for the whole recording (at least one full day).

## Start

Run this in the `terrastories-api` folder. Replace `APP` with the app name.

```sh
heroku logs --tail --num 1500 --source heroku -d router -a APP \
  | npm run --silent shadow:record -- --output ~/shadow-requests.jsonl
```

`--num 1500` also reads the recent history that Heroku keeps. The file must be outside the code folder; your home folder is fine unless it is itself a git repository.

## Check that it works

Every 60 seconds a counter line appears:

```text
record-requests: [running] seen=812 kept=40 alreadyStored=0 unparseable=0 logLossWarnings=0 ignored: notRouterLine=0 methodNotGet=31 otherApiPath=2 otherPath=739 redactedByHeroku=0 | gap after restart: none (new file)
```

- `seen` must grow. If it stays at 0, the `heroku` command printed an error above, or the site has no traffic.
- `kept` grows when someone uses the public Explore pages. To test, open one yourself and wait a minute.
- `unparseable` should stay near 0. If it is close to `seen`, stop and report the counters (not the log).
- `redactedByHeroku` above 0 means the app has the `http-router-no-log-query` feature on, so queries are hidden. Report it. Do not change the setting yourself.
- `otherApiPath` counts `/api/` requests that are not one of the five routes. Report it if it is large.

## Stop

Press `Ctrl+C` once. A `[final]` counter line is printed. Keep a copy of that line: it is safe to share.

## Restart

The connection to Heroku can drop, and Heroku ends a tail after an hour without log lines. The recorder then prints `[final]` and exits. Run the same command again with `--append`:

```sh
heroku logs --tail --num 1500 --source heroku -d router -a APP \
  | npm run --silent shadow:record -- --output ~/shadow-requests.jsonl --append
```

Requests already in the file are not stored twice. Look at `gap after restart`:

- `none`: the history Heroku kept reaches back to your file.
- `up to Ns may be missing`: up to N seconds were lost. Note the number with your final counters.

## What the counters cannot show

Heroku can drop log lines when there are many, and does not always say so. Requests made while the recorder was stopped, and older than the 1500-line history, are gone. A `logLossWarnings` count of 0 does not prove that nothing was lost.

## Where the file is, and how to delete it

The file is `shadow-requests.jsonl` in your home folder (or the path you gave to `--output`). Only your user account can read it.

After the replay is finished, delete it, and any copy you made:

```sh
rm ~/shadow-requests.jsonl
```

For the replay developer: the first line is a format header, and each following line is `{"time","path","status"}`.
