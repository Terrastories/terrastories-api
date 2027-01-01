# QA prototype: a small website for human testing of the V2 API

Plain HTML, CSS and JavaScript modules in `public/`: no framework, no build
step, no new npm dependency. It is for human QA and is thrown away later.
English only.

- `public/config.js`: the address of the API (`API`) for each address of the
  page. Any other address of the page has the API at the same address.
- `public/js/`: the page, in nine modules (`api`, `dom`, `kdf`, `kdf-worker`,
  `session`, `content`, `admin`, `checklist`, `app`).
- `public/vendor/`: `hash-wasm` (MIT) and `maplibre-gl` 6.23.1 (BSD-3), as they
  came, with their licences.
- `serve.ts`, `site.ts`, `synthetic.ts`: the local start.
- `test/`, `vitest.config.ts`, `tsconfig.json`: `npm run test:prototype` and
  a one-off type-check.
- `wrangler.jsonc`, `public/_headers`: the Worker with the page as static files.

## Start it

```sh
npm run qa:prototype
```

This starts the synthetic API (an in-memory database: everything is gone when
it stops) and the page on one address, on 127.0.0.1 only, and prints the
address and an account for each role: viewer, member, editor and admin. The
passwords are made for that one run. The admin has an old V1 password, so the
first sign-in shows the recovery-code gate.

The synthetic community is small and made up: two places on the map, one
without coordinates, two speakers, a story of each audience and 24 more
public stories, so that every list has a second page.

The same start can serve only the page, in front of a V2 that already runs.
A small proxy puts the API behind the address of the page:

```sh
npm run qa:prototype -- --api http://127.0.0.1:3311
```

That V2 must take its own address as `Origin` (no `PUBLIC_ORIGIN`, or one
equal to the address given here) and must not mark its session cookie
`Secure` on plain http (`NODE_ENV=development` does that, see
`src/config/v2-runtime.ts`). Sign in with an account of that V2.

## Test it

```sh
npm run test:prototype
```

It is not part of the normal CI test run. It needs Google Chrome (the
Playwright channel `chrome`, headless); without one it is skipped and says so.

- `test/kdf.test.ts`: the keys the page derives equal those of
  `scripts/walkthrough/kdf.ts`, for Argon2id and for bcrypt, also with a
  password over 72 bytes, with accents, and one cut inside a character.
- `test/page.test.ts`: in the browser, as viewer, member, editor and admin:
  the lists and their pages, search, filters, sort, a story with its picture
  and audio, a place, a speaker, the map, the audiences a role may not read,
  the checklist and its copy; an editor makes a place, a speaker and a story
  with a picture and an audio file, edits and deletes them; an admin with a V1
  password passes the recovery-code gate, makes a user, and that user signs in
  with the code; a title with `<img onerror>` stays text.

`QA_PROTOTYPE_SHOTS=<folder> npm run test:prototype` also saves screenshots
of the story list, a story and the checklist, at the width of a phone and of a
laptop, into that folder.

The test reaches no host outside the machine: the map gets a style without
tiles, which proves the places and the click, not real tiles.

## Put it on a staging address (a person decides; never an agent)

1. The staging address and its API are already in `public/config.js` and
   `public/_headers`. For another address, add the page and its API to
   `config.js`, and the API to `img-src`, `media-src` and `connect-src` in
   `_headers`: the pictures and the sound come from there.
2. Check that `compatibility_date` and the name in `wrangler.jsonc` are right.
3. The API must allow the address of the page (`CORS_ORIGINS`), and both must
   be on the same site, because the session cookie is `SameSite=Strict`
   (`docs/V2-FRONTEND-HANDOFF.md`, sections 7.1 and 9).
4. `npx wrangler deploy --config qa-prototype/wrangler.jsonc`. The Worker has
   static files only: no code, no account id, no secret.

## Check the TypeScript of the prototype

`npm run type-check` does not look at this folder (as at `tests/` and
`scripts/walkthrough`). For a one-off check:

```sh
npx tsc --noEmit -p qa-prototype/tsconfig.json
```

Read only the lines under `qa-prototype/`: the command also reaches
`tests/helpers/database.ts` (through `scripts/walkthrough/local-app.ts`),
which no project of the repository type-checks and which has type errors of
its own.

## How the page keeps the rules

- The addresses of the API are in `config.js` only. The name of the
  community comes from the session and is written nowhere in the code.
- Every list follows the pages of the API with a "More" button. The filters
  are those the API offers in `GET /v2/community`. Pictures load only when
  they are seen (`loading="lazy"`).
- Every request goes with `credentials: 'include'`. Nothing goes to
  localStorage except the answers of the checklist, under
  `qa-prototype-checklist`. Passwords, keys and codes stay in memory.
- The passwords are stretched in a web worker with hash-wasm (Argon2id; bcrypt
  for an old V1 password, with the salt in its 22-character Rails form). With
  no worker, the page itself does it.
- A text of the API comes into the page as text only. A description shows only
  the tags that the API allows, made again one by one (`rich` in `dom.js`).
- An error of the API shows as its status and its `error` text, in a bar
  that stays until it is closed or until the next action. Buttons are
  disabled while a request runs. A delete asks first.
- A role gets only its own pages: a viewer and a member get no button to
  change anything and no page for users or settings, and the page makes no
  request for them.
- `_headers` sends a Content-Security-Policy with only what the page needs
  (`'wasm-unsafe-eval'` is for hash-wasm; nothing is evaluated as script),
  `nosniff`, `no-referrer` and `noindex`. The local start sends the same
  headers.

## What the page does not do

Left out on purpose: CSV import, export, withdrawal, erasure, offline use,
system administration and map settings. Also not built: links to other sites
of a story, the order of the files of a story, a password set by an admin for
another user, sessions, the own profile (name, email, photo), taking a
speaker back, and the search of places near a point.

What the API makes impossible, or hard:

- A file over 90 MB is not sent: the page says so. The direct upload in parts
  (`/v2/media/uploads`) is not built.
- A photo of a place, the spoken name of a place and the photo of a speaker
  can be removed only right after they were attached on the same page. The
  answers of the API for a place and a speaker give no attachment id, and
  `DELETE /v2/media/:id` refuses a file that is still attached.
- The API has no smaller pictures: a list that shows pictures loads the whole
  file of each picture that is seen.
- Without a session there is nothing to see: the page has no anonymous map,
  because the public routes need the short name of the community.
- The map uses the style of the map settings (`styleUrl`) or else OpenFreeMap
  "liberty". A style on another host, and Mapbox or Protomaps, need that host
  in the policy of `_headers`.

Not in the automatic test, left for a person: a video, a file the API
refuses for its content, real tiles, and a browser on a telephone.

`public/vendor/maplibre-gl/maplibre-gl-shared.mjs` is empty (0 bytes) as it
came with the vendor files. Nothing loads it.
