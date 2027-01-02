# Terrastories API

Terrastories API is the backend for Terrastories, an offline-capable geostorytelling platform for Indigenous and local communities.

The current development goal is **API V2**: complete production-readiness proof for the Hono backend while preserving legacy Rails feature parity, community data sovereignty, offline field-kit support, and one shared codebase across Cloudflare and self-hosted deployments.

## Canonical project context

For product and architecture decisions, the source of truth is:

1. [`docs/SOURCE-OF-TRUTH.md`](docs/SOURCE-OF-TRUTH.md) — authority, navigation, and change-control rules.
2. [`docs/SPEC-V2.md`](docs/SPEC-V2.md) — canonical V2 product/architecture specification.
3. [`docs/V2-ROUTE-REGISTRY.md`](docs/V2-ROUTE-REGISTRY.md) and [`docs/CONTRACTS.md`](docs/CONTRACTS.md) — current route inventory and contract gates.
4. [`docs/PRODUCTION-READINESS-ROADMAP-2026.md`](docs/PRODUCTION-READINESS-ROADMAP-2026.md) — current production-hardening and release roadmap.
5. [`AGENTS.md`](AGENTS.md) — repository-wide development and agent execution rules.

Do not infer intended product behavior from historical code or old issues when it conflicts with `SPEC-V2.md`.

## V2 deployment targets

| Mode        | Runtime | Database    | Storage                   | Purpose                     |
| ----------- | ------- | ----------- | ------------------------- | --------------------------- |
| Cloudflare  | Workers | D1 (SQLite) | R2                        | Hosted production           |
| Self-hosted | Node.js | PostgreSQL  | Local/self-hosted storage | Existing/server deployments |
| Field kit   | Node.js | SQLite      | Local filesystem          | Fully offline deployments   |

Shared behavior must remain portable across these targets. **PostGIS is not a V2 dependency**; spatial behavior is application-level latitude/longitude logic.

Field-kit Compose does not provide a synchronization service or a `sync-enabled`
profile. Hosted/field-kit synchronization is outside launch requirements
([SPEC-V2 §5](docs/SPEC-V2.md#offline-profile)); its protocol and community authorization
remain undefined ([tracking issue #182](https://github.com/Terrastories/terrastories-api/issues/182)).
The former nonfunctional service and unused queue declaration were removed; existing
Docker volumes are not deleted by this configuration change.

When upgrading a deployment that previously enabled sync, remove its orphaned
`sync-service` container while starting the supported services:

```bash
docker compose -f docker-compose.yml -f docker-compose.field-kit.yml up -d --build --remove-orphans
```

This also removes other orphaned containers in the same Compose project; named
volumes remain intact.

### Field kit: first start

Set `HONO_PUBLIC_ORIGIN`, `AUTH_SERVER_SECRET`, `BOOTSTRAP_SECRET`, `JWT_SECRET` and `SESSION_SECRET` in `.env` or the shell, set the device date and time, then run these from the repository root. HTTPS is published on port 443; to use another, set `FIELD_KIT_HTTPS_PORT` and include the port in `HONO_PUBLIC_ORIGIN`. With another port, people must open the full address with the port: once a browser has visited the kit by host name, it always goes to 443 when the port is left out. Do not run another HTTPS service on the same host name, because browsers send it the kit's session cookie. CI runs this block as written (`scripts/ci/field-kit-compose-check.sh`).

<!-- field-kit-first-start -->

```bash
# Build the image (on a kit without internet, `docker load` it and skip this line).
docker compose -f docker-compose.yml -f docker-compose.field-kit.yml build api
# Create the device CA and record its fingerprint for the recovery sheet.
export FIELD_KIT_CA_FINGERPRINT="$(docker compose -f docker-compose.yml -f docker-compose.field-kit.yml run --rm -T tls-init | sed -n 's/.*Fingerprint=//p')"
# Start the kit and wait until it is healthy. Bootstrap after this.
docker compose -f docker-compose.yml -f docker-compose.field-kit.yml up -d --remove-orphans --wait --wait-timeout 240
```

### Field kit: offline maps

Map files go in `tiles/` in the repository folder on the kit. No config file needs editing.

**Everyone on the kit's network can read everything served from `tiles/`, without signing in: the map contents and the file and style names.** It is for background maps only, never community places, stories or other protected content, which the API serves under its access rules. Do not put sensitive places in a map file, a style or a name. See [SPEC-V2, offline profile](docs/SPEC-V2.md#offline-profile).

| Copy                          | To                               | Served as                         |
| ----------------------------- | -------------------------------- | --------------------------------- |
| A map                         | `tiles/mbtiles/<name>.mbtiles`   | `/tiles/data/<name>.json`         |
| A style, if the map has one   | `tiles/styles/<name>/style.json` | `/tiles/styles/<name>/style.json` |
| The style's fonts and sprites | `tiles/fonts/`, `tiles/sprites/` | Where the style names them        |

Only `.mbtiles` maps are supported for now (lower case; not `.pmtiles`). Use only letters, digits, `-` and `_` in `<name>`. A style names its map as `mbtiles://{<name>}`. A half-copied file is not always detected: copy it as `<name>.mbtiles.part` and rename it when the copy is complete. Files must be readable by all users (`chmod -R a+rX tiles`). Then restart the tile server:

```bash
docker compose -f docker-compose.yml -f docker-compose.field-kit.yml restart tileserver
docker compose -f docker-compose.yml -f docker-compose.field-kit.yml logs tileserver | grep -E 'field-kit maps|WARN:|ERROR|not a valid'
```

Each map served is logged as `field-kit maps: data <name>` or `style <name>`. Anything left out is logged as `skipped` with the reason, and the others are still served. A style that names an internet address (sources, sprite or glyphs) is served with a `warning`: those parts do not load offline, so put the files in `tiles/`. If the log says `listing failed`, only the maps named in `config/tileserver/config.field-kit.json` are served; run the `logs` command without `grep` to see why. `https://<kit>/tiles/data.json` and `/tiles/styles.json` list what is served. A community admin can point the community at a style by storing its full address as `styleUrl` (`PUT /v2/community/map-config` with `"styleUrl": "https://<kit>/tiles/styles/<name>/style.json"`). Send the other map settings in the same request: those you leave out are cleared, except the Mapbox and Protomaps ones. Do not use `mapboxStyleUrl`: it needs a Mapbox token, and offline it is hidden from public, `/explore` and `render` answers. The API returns the address as `styleUrl`, and as `mapConfig.mapboxStyle` under `/explore`, but not in the `render` block. Whether your map client draws it has not been tested here.

The kit serves vector tiles, which the browser draws. It does not render raster (`.png`) tiles from a style found in `tiles/`: that needs more memory than the tile server has (128 MB). A style entry added to `config/tileserver/config.field-kit.json` turns rendering on for that style, and a few requests can then stop the tile server.

**Maps are not in the kit's backups. Keep the original of every file you put in `tiles/` somewhere other than the kit.** A backup holds only `tiles_manifest.txt`, a list of the files that were in `tiles/`: one line per file, with its size in bytes, a tab and its path inside `tiles/`. After a restore, copy the originals into `tiles/` again and check them against the list. In the repository folder on the kit, with the name of the backup you restored:

```bash
BACKUP=fieldkit_backup_YYYYMMDD_HHMMSS
docker compose -f docker-compose.yml -f docker-compose.field-kit.yml exec -T field-backup tar -xzOf "/backups/$BACKUP.tar.gz" "$BACKUP/tiles_manifest.txt" > tiles_manifest.txt
while IFS="$(printf '\t')" read -r size file; do
  [ "$(stat -L -c %s "tiles/$file" 2>/dev/null)" = "$size" ] || echo "missing or different: $file ($size)"
done < tiles_manifest.txt
```

It prints one line for each file that is missing or has another size, and nothing when all are there. The size shows a missing or half-copied file, not a changed one. An entry with `link` instead of a size was a link that did not lead to a file: check it by hand. When the files are back, restart the tile server as above.

## Container deployment (V2)

The `production` image target and the production and field-kit Compose profiles run the V2 Hono server (`dist/hono-server.js`), not Fastify:

- Listener: `HONO_PORT` (default `3001`), bound to `HONO_HOST` (`0.0.0.0` in the image; `127.0.0.1` when unset outside a container). Health: `GET /health` returns `{"status":"ok"}`; `GET /v2/bootstrap` returns JSON.
- Startup: the image runs `node dist/db/migrate.js` (SQLite for a file path such as `/app/data/terrastories.sqlite`, PostgreSQL for a `postgresql://` URL) and then the server, so a fresh volume is migrated before it serves.
- Required in `production`, `field-kit` and `offline` modes: `HONO_PUBLIC_ORIGIN`, `AUTH_SERVER_SECRET`, `BOOTSTRAP_SECRET` (see [OPERATIONS-GOVERNANCE](docs/OPERATIONS-GOVERNANCE.md)). `JWT_SECRET` and `SESSION_SECRET` are still required because the shared config loader validates them at startup. Media lives under `HONO_STORAGE_ROOT` (`/app/uploads`, a volume).
- Field kit: SQLite only (no PostgreSQL container) and HTTPS by default. The API port is not published; nginx on :443 is the entry (:80 redirects), and the API trusts `X-Real-IP` from nginx. Set `HONO_PUBLIC_ORIGIN` to the `https://` address clients use and list any extra host names or IPs in `FIELD_KIT_TLS_HOSTS`. Set the device date and time before the first start: `tls-init` creates a device-local CA and server certificate (keys mode `0600`, never leaving the device's volumes). On each device, download `https://<kit>/ca.crt` (also on :80), compare its SHA-256 fingerprint with `docker compose ... logs tls-init`, then trust it. For a new kit follow [Field kit: first start](#field-kit-first-start), which also records the fingerprint for the recovery sheet. An upgrade must rebuild the image (`up -d --build`) or load the new one first: an older `terrastories-api:field-kit` image has no `openssl`. After an upgrade that changes mounted config, run `docker compose ... up -d --force-recreate nginx tileserver`: Compose does not recreate a container because a mounted file changed. Plain HTTP on a trusted LAN is an explicit opt-in: `HONO_ALLOW_PLAIN_HTTP=true` with an `http://` origin. To upgrade an `http://` installation, either switch to an `https://` origin **and** set `HONO_ALLOW_PLAIN_HTTP=false` (older env files carry `true`), or keep `http://` with `true`; `tls-init` refuses any other combination. An offline kit needs the `terrastories-api:field-kit`, `nginx:1.30-alpine` and tile server images loaded (`docker save` / `docker load`); the database path stays `./data/field-kit.db`. A `db` container left from an earlier version keeps port 5432 open: remove it with `docker compose ... --profile postgres rm -sf db` (its volume is kept).
- nginx never mounts the media or erasure volumes: media is served only by the authenticated `/v2/` routes. `ERASURE_RECORDS_ROOT=/app/erasure-records` is a dedicated `erasure_records` volume that backups must never include or restore (`src/services/ERASURE-OPERATIONS.md`); the field-kit backup job does not mount it.
- Run a single API replica: startup migrations take no cross-replica lock.
- PostgreSQL TLS: production mode requires TLS by default. `DATABASE_SSL=disable|require|verify-full` overrides it for both the V2 and legacy entrypoints; `docker-compose.prod.yml` has no default and refuses to start without it: set `disable` only for its bundled in-network database (no TLS), and `require` or `verify-full` for an external `DATABASE_URL_PROD`. The prod backup service dumps the same selected database (it derives `BACKUP_DATABASE_URL` from `DATABASE_URL_PROD` and requires the same `DATABASE_SSL`).
- Smoke test of a local image:

```bash
docker build --target production -t terrastories-api:local .
docker run -d -p 3001:3001 -e NODE_ENV=production -e DATABASE_URL=/app/data/terrastories.sqlite \
  -e HONO_PUBLIC_ORIGIN=https://stories.your-domain.org -e AUTH_SERVER_SECRET -e BOOTSTRAP_SECRET \
  -e JWT_SECRET -e SESSION_SECRET terrastories-api:local   # export the secrets first
curl -fsS localhost:3001/health && curl -fsS localhost:3001/v2/bootstrap
```

The Fastify server (`dist/server.js`, `npm start`) is retained only for the `development` image target, `docker-compose.dev.yml` and the legacy user-workflow/integration CI jobs; it is not a production entrypoint. nginx (`config/nginx`) proxies `/v2/`, `/explore/` and `/health` to the API on port 3001.

## Current migration state

`main` contains the V2 Hono implementation; production and field-kit images run Hono. The domain build slices through administration have landed, with the transitional Explore adapter retained until frontend cutover. Fastify V1 remains a development and legacy comparison surface, not a supported production writer. PR #132 was closed on 2026-11-11 and superseded (#193). This is implementation progress, not a production-readiness claim: the remaining profile-specific gates and release evidence (#147) still apply. See the [route registry](docs/V2-ROUTE-REGISTRY.md), [domain build plan](docs/V2-DOMAIN-BUILD-PLAN.md), and [frontend handoff](docs/V2-FRONTEND-HANDOFF.md).

The production-readiness backlog is organized in GitHub with:

- `priority:p0`, `priority:p1`, `priority:p2`;
- `lane:A-ci` through `lane:I-release`;
- `status:ready`, `status:blocked`, `status:needs-decision`.

## Development

Requirements are Node.js 22.20+ and npm 9+.

```bash
npm install
npm run dev
```

Common terminating validation commands:

```bash
npm run validate:ci
npm run test:coverage
npm run test:compatibility
```

Database commands:

```bash
npm run db:generate
npm run db:migrate
npm run db:seed
```

See `package.json` for the exact current scripts. Issue #133 landed in PR #152: `validate:ci` is the canonical terminating aggregate gate, with the deterministic bounded full suite in `test:ci`; coverage and compatibility remain separate explicit gates. A configured command is not evidence until it successfully runs on the revision being reviewed.

## Core architecture

```text
src/
├── routes/          Hono V2 and legacy Fastify transport handlers
├── services/        business logic
├── repositories/    data access
├── db/              Drizzle schema/migrations/adapters
├── shared/          config, middleware, sessions, schemas, types
└── server.ts        legacy Fastify development entrypoint
```

The Hono application and V2 domain routes are on `main`; the Phase 1 thin slice superseded PR #132 (#193). Use the current registry and code for implementation status.

The intended dependency direction is Route → Service → Repository → Database.

## Security and data sovereignty

Community isolation is a product invariant, not an optional hardening layer. Protected community content must not leak across communities or become accessible to super admins through privileged system administration. High-risk auth, session, file, export, migration, and community-boundary changes require explicit negative/adversarial tests.

V2 intentionally removes V1 scope creep such as the elder role/elder-only content rules and cultural-significance metadata. Those concepts must not be reintroduced by compatibility or security work without an explicit spec change.

## Contributing

Read [`CONTRIBUTING.md`](CONTRIBUTING.md), [`AGENTS.md`](AGENTS.md), and the governing spec sections before changing code. Repository-local agent workflows live in `.agents/skills/`.
