# Explore read adapter (#198)

Transitional, read-only path set that serves the Rails-shaped JSON the current
Explore client (`explore-terrastories`) requests, mapped from V2 data on the
Hono app. Registered under `/explore/*` (point the client's `VITE_API_BASE` at
`{origin}/explore`). It applies the same sovereignty rules as the canonical API
(docs/SPEC-V2.md §9) and is **removed once the V2 frontend uses the canonical
API**; it is not a second canonical namespace.

- Implementation: `src/explore-adapter.ts` (routes, mounted by
  `src/hono-app.ts`), `src/services/explore-adapter.service.ts` (Rails shapes),
  `src/repositories/explore-adapter.repository.ts` (read-only queries).
- Description text: `src/shared/utils/explore-description.ts`.
- Contract tests: `tests/hono/explore-adapter.test.ts` (SQLite), `tests/hono/explore-adapter-media.test.ts`,
  `tests/migration/explore-adapter.integration.test.ts`, using request
  shapes recorded from the Explore client's `src/api/*`.
- Legacy evidence: `rails/config/routes.rb` namespace `:api`,
  `rails/app/controllers/api/*`, `rails/app/views/api/**/*.jbuilder`.

## Browser test with the real client

```bash
npm ci
npm run e2e:explore
```

The command builds
[explore-terrastories](https://github.com/Terrastories/explore-terrastories)
at the commit pinned in `scripts/explore-e2e/client.json`, with
`VITE_API_BASE` set to `{V2 origin}/explore`. It runs V2 on SQLite with
synthetic data and drives the client in headless Google Chrome. The client
source is not edited.

It needs Node 22, Google Chrome (or `EXPLORE_E2E_BROWSER` set to a Chromium
binary), and access to GitHub and npm to fetch the client and its packages.
Ports 4600 (API) and 4601 (client) must be free; `EXPLORE_E2E_API_PORT` and
`EXPLORE_E2E_CLIENT_PORT` change them. Each run fetches the client into a new
temporary directory and deletes it at the end; set `EXPLORE_E2E_CLIENT_DIR` to
keep and reuse one. A failed check saves a screenshot, and the command prints
where.

The client sends an `Axios: application/json` header on every request, so a
browser on another origin sends a CORS preflight even for a plain read. V2
allows that header; `tests/hono/explore-adapter-cors.test.ts` covers it.

The two servers use different host names, so the browser treats them as two
sites. The test runs the client twice:

1. A short pass without request interception. The browser sends real preflights
   to V2 and enforces CORS and `Cross-Origin-Resource-Policy` on the answers. It
   opens the community list, the story list and one story with image and audio.
2. The full pass, with interception. It answers map tile, map font and media
   player CDN requests with stubs, and any other address fails the run.
   Playwright answers preflights itself here, so this pass says nothing about
   CORS.

In both passes no outside host name resolves. No map token is used. The Node
server reads `HONO_CORS_ORIGINS`; a Workers deployment reads `CORS_ORIGINS`.
The API server runs in the test's temporary directory, so it reads no `.env`
file of the checkout.

It checks:

- the community list and search;
- the community page: branding, map and map points (each on the right side of
  the others), the point popup with photo and audio;
- the story list, all four sort orders and all seven filter categories;
- a story with image, audio and video that play, and its speaker details;
- the place page;
- that private, disabled and restricted rows do not appear in a list, on a
  page or in an `/explore` answer;
- that the client page of a private or disabled community is "not found", and
  that the API answers 404 for hidden communities, stories, places and media by
  direct address (the client has no address of its own for a story or place);
- that there are no console errors or failed requests, except the expected 404
  answers for those community pages.

It does not check:

- the look of the map, because the tiles are empty stubs;
- Mapbox maps, 3D terrain, mobile layouts, other browsers and other languages
  than English;
- data that went through the Rails migration (see the
  [sandbox](../scripts/shadow/sandbox/README.md)) or a Workers deployment;
- a side-by-side comparison with the V1-backed public client.

The client loads its media player icons from `cdn.plyr.io`. That happens with
any server, so it is not a V2 difference.

## Rules enforced on every route

| Rule                             | Enforcement                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Public projections only          | Anonymous caller semantics regardless of cookies; no session widens access                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Community gate (§4/§6.1)         | `communities.public_stories = true` AND `communities.is_active = true` in SQL before any projection                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Story gate (§6.3, option A)      | Only `privacy_level = 'public'` AND `is_restricted = false` rows (the SQL transcription of `fastifyStoryToAudience` → `public`). `is_restricted` rows, unknown privacy levels, and every other audience are **never** exposed                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Same-404 (§6.4a)                 | Unknown, withheld, malformed, and out-of-range ids answer the identical 404 body as missing ids                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Place/speaker visibility (§6.4a) | Places/speakers appear only through association (story edge or interview location/interviewer) with a publicly readable story; restricted places never; speakers with `is_active = false` (withdrawal) never. This is the §6.4a rule as it stood before #494: the canonical routes no longer let an interview location make a place readable, and Explore keeps the rule and its answers. These conditions hold in **every** joined relation, so filter probes (`places[]`, `region[]`, `speakers[]`) and `meta.total` can never confirm a restricted place, an inactive speaker, or another community's row; joined place/speaker rows are also community-scoped, so a cross-tenant `story_places` edge projects nothing |
| Map credentials (§6.6)           | `mapboxAccessToken` and `mapbox://` `mapboxStyleUrl` are served publicly only when `exposeMapboxCredentials = true` on a public active community (online mode); otherwise `null`; secret `sk.*` tokens are never exposed; `protomapsApiKey` (origin-restricted public key) and `protomapsBasemapStyle` are served when set and online, matching Rails `map_style_url`                                                                                                                                                                                                                                                                                                                                                     |
| Transport                        | `(req: Request) => Promise<Response>` via Hono `app.fetch`; GET only; no Node-only APIs in the request path (Workers-compatible, covered by `tests/hono/worker.test.ts` bundling); no interactive transactions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Logging                          | The adapter logs nothing and puts no cultural content in any response (`cultural_settings`, `cultural_significance`, `cultural_context`, `cultural_restrictions` are never projected)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## Endpoints served

All responses use the Rails jbuilder envelopes. Withheld/unknown resources
answer Rails' exact error bodies.

| Adapter route                                     | Rails route               | Response                                                     |
| ------------------------------------------------- | ------------------------- | ------------------------------------------------------------ |
| `GET /explore/communities?search=`                | `api/communities#index`   | `{ data: [card] }`                                           |
| `GET /explore/communities/:slug`                  | `api/communities#show`    | `{ data: detail }` or 404 `{ error: "Community Not Found" }` |
| `GET /explore/communities/:slug/stories`          | `api/stories#index`       | `{ data: { points, stories }, meta }` or 404 base            |
| `GET /explore/communities/:slug/stories/:storyId` | `api/stories#show`        | `{ data: story }` or 404 base                                |
| `GET /explore/communities/:slug/places/:placeId`  | `api/places#show`         | `{ data: place }` or 404 base                                |
| `GET /explore/media/:fileId`                      | (ActiveStorage blob URLs) | legacy branding bytes or 404 base                            |

The 404 base body is Rails' `Api::BaseController#not_found`:
`{ "error": "Not Found", "message": "The requested resource could not be found." }`.

### Communities index (`?search=`)

Rails field → V2 source:

| Rails field                                                    | V2 mapping                                                                                                                                                                                  |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`, `description`, `slug`                                  | `communities` columns                                                                                                                                                                       |
| `createdAt`, `updatedAt`                                       | `communities` timestamps, ISO 8601                                                                                                                                                          |
| `displayImage`                                                 | community display image (`attachments` role `community_display_image`, else `community_media` branding) → `{origin}/v2/public/communities/{slug}/media/{fileId}`; omitted when none         |
| `staticMapUrl`                                                 | `community_map_configs.static_map_file_id` when the file is active and unrestricted; omitted otherwise                                                                                      |
| `mapConfig.pmBasemapStyle`                                     | `protomapsBasemapStyle` under the name the Explore client reads; omitted when unset                                                                                                         |
| `mapConfig.mapboxAccessToken`                                  | `pk.*` token from `community_map_configs` when `exposeMapboxCredentials = true` (online mode); otherwise `null` (§6.6)                                                                      |
| `mapConfig.mapboxStyle`                                        | `mapboxStyleUrl` when `exposeMapboxCredentials = true` and valid `pk.*` token is present (online mode), else credential-free `http(s)` `styleUrl` (or legacy active theme URL), else `null` |
| `mapConfig.mapboxStyleUrl`, `mapConfig.mapboxStyleAccessToken` | `mapboxStyleUrl` and its `pk.*` token under the same rule as `mapboxAccessToken`; otherwise `null`. V1 has sent this pair since 2025-11-20, and the client reads it first                   |
| `mapConfig.mapbox3dEnabled`                                    | `community_map_configs.mapbox_3d`; `null` when 3D was never set, `false` without settings                                                                                                   |
| `mapConfig.mapProjection`                                      | `community_map_configs.projection`; `mercator` when unset, see "Map defaults"                                                                                                               |
| `mapConfig.center`                                             | `[centerLong, centerLat]`, each with its default when unset                                                                                                                                 |
| `mapConfig.zoom` / `pitch` / `bearing`                         | `community_map_configs` values, each with its default when unset                                                                                                                            |
| `search`                                                       | case-insensitive name substring (`containsInsensitive`, portable across SQLite/D1 and PostgreSQL); ordering `updated_at DESC` with id tie-break                                             |

### Community show (`:slug`)

| Rails field                                                          | V2 mapping                                                                                                                                                                            |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `name`, `slug`, `description`, `details.name`, `details.description` | `communities`                                                                                                                                                                         |
| `details.sponsorLogos`                                               | `sponsor_logo` attachments as `{ url, blobId: fileId }`, ordinal order                                                                                                                |
| `details.displayImage`                                               | same branding File as above                                                                                                                                                           |
| `storiesCount`                                                       | count of publicly readable stories (no join requirement, matching Rails `.size`)                                                                                                      |
| `points`                                                             | distinct publishable places of all publicly readable stories via `story_places` edges (Rails `public_points.uniq`): unrestricted, valid coordinate pair                               |
| `categories`                                                         | Rails `Community::FILTERABLE_ATTRIBUTES` verbatim: `places, region, type_of_place, speakers, topic, language, speaker_community`                                                      |
| `filters[].places`                                                   | publishable places (valid coordinate pair, unrestricted, same community) reachable from visibly qualifying stories — the exact relation the list serves (`{label: name, value: id}`)  |
| `filters[].region`                                                   | non-blank distinct regions of those places                                                                                                                                            |
| `filters[].language`                                                 | distinct non-blank languages of visibly qualifying stories — an option always implies at least one listable story                                                                     |
| `filters[].speakers`                                                 | active same-community speakers of visibly qualifying stories                                                                                                                          |
| `filters[].type_of_place` / `topic` / `speaker_community`            | distinct non-blank `places.type_of_place`, `stories.topic`, `speakers.affiliation` of visibly qualifying stories                                                                      |
| `mapConfig.*`                                                        | index shape plus `centerLat`, `centerLong`, `swBoundaryLat/Long`, `neBoundaryLat/Long`, `maxBounds` (`[[swLong, swLat],[neLong, neLat]]` or `null`, exactly Rails `Theme#boundaries`) |

Point features are Rails `public_point_feature`: `{ type: "Feature", id, geometry: { coordinates: [long, lat] }, properties: { name, description, placenameAudio, photo, thumbnail, region, typeOfPlace } }`. `photo` is the first browser-renderable `place_photo`; `thumbnail` is the same URL (V2 stores no variants).

Multiple active themes (a V1 state) resolve deterministically to the lowest
theme id; with no active theme every value has its default below.

#### Map defaults

A value that is not set is sent as Rails sends it. `Theme` fills in each empty
value when it is loaded (`set_map_defaults` in
`rails/app/models/concerns/map_configurable.rb`): center latitude 15, center
longitude 0, zoom 2, pitch 0, bearing 0, projection `mercator`. `mapbox_3d` is
`false` by its column default. Where a Rails row holds NULL, Rails sends `null`,
and so does V2: the migration keeps that NULL in `three_dimensional`. Settings
saved in V2 with 3D off and no `three_dimensional` value are also sent as
`null`; the client treats `null` as off. Bounds have no default and stay `null`.

Only the `/explore` answers do this. The stored settings and the `/v2` answers
stay empty.

### Stories index

Query (Rails `story_params`; arrays accepted as `key[]=` and `key=`):

| Param                                                                                                           | Mapping                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `limit` (default 10, 1–100), `offset` (default 0)                                                               | pagination                                                                                                                                                                                                                                                                                                                                                              |
| `sort_by` `created_at`\|`title`\|`updated_at` (default `created_at`), `sort_dir` `asc`\|`desc` (default `desc`) | ordering (the client sorts: newest, A-Z, Z-A, recently updated) with a stable id tie-break in the same direction; `title` is accent- and case-insensitive, see "Text order" below                                                                                                                                                                                       |
| `places` (ids), `region`, `language`, `speakers` (ids)                                                          | SQL filters; a story must have ≥1 place edge with valid coordinates and ≥1 speaker edge (Rails `joins(:places, :speakers)`, `distinct`; Rails `Story#places` is `with_valid_coordinates`). Story show still serves a story outside this list                                                                                                                            |
| `topic`, `type_of_place`, `speaker_community`                                                                   | SQL filters on `stories.topicNormalized` (input normalized as on `/v2/public`), `places.type_of_place`, `speakers.affiliation`                                                                                                                                                                                                                                          |
| id bounds and list caps                                                                                         | id filters are bounded to `1..MAX_DATABASE_ID`, every filter list to 50 values, and the **combined** filter payload to 60 values across all categories (every value is a bound parameter of one query, and D1 caps a query at ~100); anything else answers 400, and no query ever builds an unbounded `IN (...)` list — story-set place queries are joins, not id lists |

#### Text order

The title sort and every filter option list (`filters[]`, places and speakers
by name) use one order, computed in application code
(`src/shared/utils/text-sort.ts`) so SQLite, D1 and PostgreSQL agree:

1. the text decomposed (NFD), combining marks removed, lowercased, compared by
   code point, so `Água` and `agua` sort together and before `Zulu`;
2. then the original text by code point (decides between `agua` and `Água`,
   and between composed and decomposed spellings);
3. then the id. `desc` reverses the whole order.

Limits:

- Removing combining marks also removes the vowel signs of Indic and similar
  scripts, so words that differ only in those signs sort together and the
  original text decides.
- Explore title order differs from canonical `/v2/public`, which ignores case
  (ASCII only) but not accents.
- This is not locale collation and will not match every order Rails produced.
  `ñ` sorts with `n`. Letters with no decomposition (`ø`, `ł`, `đ`, `ɨ`, `ŋ`,
  `æ`) sort after `z`. Punctuation, spaces and apostrophes count as characters,
  and digits compare one by one (`10` before `2`).
- A title-sorted page reads the id and title of every story matching the
  filters, then loads the page's rows. Cost and Worker memory grow with that
  number. Past a few thousand stories in one community, store a sort key in a
  column instead.

Response: `data.points` are the distinct places of the **whole filtered
relation** (not just the page — Rails comment: "all points in the data relation
should be returned"), capped at 2000 entries (deterministic lowest place ids)
so the unpaged projection stays bounded on every profile; `data.stories[]`
carry `id`, `title`, `topic`,
`desc`, `language`, `mediaContentTypes`, `mediaPreviewUrl` (first inline image,
else `null`), `createdAt`, `updatedAt`. `meta` is Rails `Page`:
`{ total, hasNextPage, nextPageMeta }` where `nextPageMeta` echoes received
filters plus `sort_by`, `sort_dir`, `limit`, and `offset` (next offset or
`null`). Community-show `points` carry the same 2000-entry cap.

### Story show

| Rails field                                | V2 mapping                                                                                                                                                                       |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `title`, `desc`, `language`, `topic` | story columns (`description` → `desc`)                                                                                                                                           |
| `media`                                    | `story_media` attachments in ordinal order: `{ contentType, blob: fileId, url }`                                                                                                 |
| `interviewer.name`                         | active same-community speaker named by `interviewer_id`; key omitted when withdrawn/absent                                                                                       |
| `interviewLocation.name`                   | unrestricted same-community place named by `interview_location_id`; key omitted otherwise                                                                                        |
| `speakers[]`                               | active speakers with a `story_speakers` edge: `{ id, name, speakerCommunity, birthdate, photoUrl?, birthplace? }`; `birthplace` only when that place is itself publicly readable |
| `places[]`                                 | publishable places with a `story_places` edge: `{ id, name, description, region, placenameAudio, photoUrl, typeOfPlace, center: <GeoJSON feature, properties null> }`            |
| `points`                                   | point features of those places                                                                                                                                                   |

### Topic filter

Rails matches a topic exactly, so `Water`, `water` and `water ` are three
filters there. V2 joins topics that differ only in capitals or in spaces at the
start or end: each of the three lists the stories of all of them (SPEC-V2
§6.3, `topicNormalized`). The options still show every spelling.
For each topic it samples, `shadow:compare` therefore asks Rails for all
spellings that V2 joins, and V2 for one. Stories, totals and points must then
be equal; only the echoed filter may be shorter (`joinedTopic`). Topics that
differ in a letter, an accent or an inner space are compared one by one.
Confirmed by the owner on 2026-12-30.

V2 also joins two topics that look the same but store a letter in different
Unicode forms. The owner has not been asked about these, so `shadow:compare`
reports the spellings of a topic when any of them is not in the usual form
(NFC). It also reports spellings that differ by a tab, line break or other blank
sign at the start or end, which V2 drops like a space.

### Place show

`{ id, name, description, region, placenameAudio, typeOfPlace, points: [pointFeature] }`.
Unlike Rails (which served **any** place of a public community), a place is
served only when SPEC §6.4a made it visible to an anonymous caller before
#494: it must be associated with a publicly readable story through a
`story_places` edge or as that story's `interview_location_id`. #494 removed
the second path from the canonical routes, where an interview place opens for
nobody through its story; Explore keeps it and its answers (owner decision
2027-01-02). Otherwise the same 404 as a missing id.
Coordinates are not required: a place without a valid pair is served with
`points: []`. Rails sends one point there, because RGeo reads an empty
coordinate as 0: at 0,0 when both are empty, and at 0 beside the other value
when one is. V2 leaves the point out on purpose, since 0,0 is a real position
in the Atlantic. `shadow:compare` allows the 0,0 point only
(`unmappedPlace`), and only when V1's community answer offers the place as a
filter option but does not map it, which proves that it has no coordinates. A
place at 0,0 and a place with one coordinate stay unexplained. Confirmed by the
owner on 2026-12-30.

### Descriptions

Rails sends a description exactly as stored (Jbuilder adds no HTML escaping),
and the client prints it as text, not as HTML. V2 stores sanitised HTML
(SPEC-V2 §6.9), in which `&` is `&amp;` and `<` is `&lt;`, so people would
read `fish &amp; water`. The adapter sends the plain character again
(`src/shared/utils/explore-description.ts`):

- `&`, unless the text after it could make it an entity (`&amp;lt;`,
  `&amp;#60;`, `&amp;copy;`) or a markup sign (`&amp;lt`, `&amp;gt`, `&amp;amp`,
  `&amp;quot`, also without `;`), which stay as they are;
- `<`, only before a space, a line break, a digit or `=`, where HTML cannot
  read it as a tag.

Read as HTML, the answer has exactly the markup of the stored HTML:
`&lt;script&gt;` stays escaped, attributes are not changed, and nothing that was
removed comes back. `/v2` answers are not changed. A plain `&copy` or `&para`
is sent as typed, byte for byte as Rails does. The client prints it as text; a
client that read the answer as HTML would show the sign instead.

These descriptions therefore still differ from Rails:

- removed or rewritten markup: scripts, images, headings, attributes, unsafe
  links, unclosed tags, and links, which get a `rel`;
- `&` before `#` or before a word that ends in `;` (`&#x`, `&foo;`), and
  before `lt`, `gt`, `amp` or `quot`, which stays `&amp;`;
- `<` before a letter, `/`, `!`, `?` or other sign, or at the end;
- text that Rails holds with entities: `&amp;` is sent as `&`, `&gt;` as `>`,
  and `&eacute;` or `&nbsp;` as the character HTML reads. Without the `;`, as in
  `?a=1&copy=2`, it stays as typed only in a text without markup; beside a tag
  or comment, HTML reads it as usual, and `shadow:compare` reports the change. V2 stores the same HTML for `&` and `&amp;`, so it
  cannot tell them apart;
- Windows line ends, which HTML reads as one line break.

Removing unsafe HTML is intended. `shadow:compare` allows a changed description
(`sanitizedHtml`) only when Rails' text is well-formed, holds real markup or a complete entity,
and V2 sends exactly what its own code makes of that text. The summary counts
the changed texts. A change in a text without markup (except line ends, below), a cut text, and a word or
address in angle brackets that was removed, closed or not, stay unexplained. Confirmed by the
owner on 2026-12-30.

An empty description is `null` in V2 and `""` in Rails. This is intended: the
migration stores a blank description as no description, and the client shows
nothing for either. `shadow:compare` allows `""` against `null` in description
fields only (`emptyDescription`), not the reverse. Confirmed by the owner on
2026-12-30.

Windows line ends arrive in V2 as plain ones. Both are one line break to a
reader. `shadow:compare` allows it in description fields only (`lineEnds`),
only when every other character is equal, not the reverse and not a lone
carriage return. Where `sanitizedHtml` allows a text, it comes first and
covers the line ends too. Confirmed by the owner on 2026-12-31.

### Media

Every media URL in a payload points at the canonical
`GET /v2/public/communities/:slug/media/:fileId`, which re-authorizes each
read: public active community, active unrestricted file, and an attachment
whose owner is publicly visible (§6.4a). Anything else is 404. It answers byte
ranges and sends `nosniff`, a sandbox CSP and
`Content-Disposition: attachment`, so `img`/`audio`/`video` elements render
the bytes while direct navigation downloads them.

`GET /explore/media/:fileId` remains for previously issued branding URLs
(`community_media` kind `branding` only, same headers).

## Deliberately not served

| Legacy field                                                                     | Treatment               | Reason                                                                                                                        |
| -------------------------------------------------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Video and PDF thumbnails                                                         | `mediaPreviewUrl: null` | V2 stores no derived variants; the client shows a type icon                                                                   |
| External media links                                                             | not in `media`          | Rails `api/stories#show` did not serve them either                                                                            |
| `mapboxAccessToken`, `mapbox://` styles (when unexposed)                         | `null`                  | withheld unless `exposeMapboxCredentials = true` on a public community (online mode, §6.6); secret `sk.*` tokens never served |
| `mapConfig` values of legacy `themes` rows without a `community_map_configs` row | defaults / `false`      | only center, bounds and style are read from a legacy row; see "Map defaults"                                                  |
| Rails routes outside `namespace :api`                                            | none                    | member/super-admin/session routes are not public Explore surfaces                                                             |

## Intentional divergences from Rails (IMPROVE)

- Disabled/private communities are invisible everywhere (Rails `where(public:
true)` only; V2 adds the lifecycle gate, §4).
- Restricted places and withdrawn speakers never appear in any projection
  (Rails had no such concepts).
- Place show requires a §6.4a story association (Rails served every place of a
  public community).
- Topics that differ only in capitals or outer spaces are one filter
  ([Topic filter](#topic-filter)); Rails matches the exact text.
- Points require a valid coordinate pair (Rails only required non-null), and
  unpaged points projections are capped at 2000 deterministic entries.
- Filter options derive from the same hardened relation as the story list, so
  an option always corresponds to at least one listable story (Rails derived
  them from looser joins).
- Invalid query values answer 400 instead of Rails' coercion/500; `limit` is
  capped at 100.
- Ordering has a stable id tie-breaker on every sort (§4).
- Media is served from the V2 File model + storage adapter with tenant and
  visibility checks, not from ActiveStorage URLs.

## Removal

Delete `src/explore-adapter.ts`, the two adapter modules,
`src/shared/utils/explore-description.ts` and its test, the
`registerExploreAdapter` call in `src/hono-app.ts`, the `connection` getter on
`HonoFoundationRepository`, this document, and the contract test when the V2
frontend consumes the canonical API (#185). The route set is also registered in
the #134 route registry discussion as a transitional path set.
