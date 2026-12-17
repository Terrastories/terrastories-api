/**
 * Dialect-aware table selection and portable query helpers.
 *
 * SQLite/D1 and PostgreSQL are equal required targets (docs/SPEC-V2.md §8).
 * Repositories must pick tables from the database instance they were given,
 * never from a single-dialect schema alias, and must express shared search and
 * ordering behavior through these helpers so both backends return the same
 * rows in the same order.
 */
import { asc, desc, is, sql, type AnyColumn, type SQL } from 'drizzle-orm';
import { PgDatabase } from 'drizzle-orm/pg-core';
import { attachmentsPg, attachmentsSqlite } from './schema/attachments.js';
import { auditEntriesPg, auditEntriesSqlite } from './schema/audit_entries.js';
import { communitiesPg, communitiesSqlite } from './schema/communities.js';
import {
  communityMapConfigsPg,
  communityMapConfigsSqlite,
} from './schema/community_map_configs.js';
import {
  externalMediaLinksPg,
  externalMediaLinksSqlite,
} from './schema/external_media_links.js';
import { filesPg, filesSqlite } from './schema/files.js';
import { placesPg, placesSqlite } from './schema/places.js';
import { speakersPg, speakersSqlite } from './schema/speakers.js';
import { storiesPg, storiesSqlite } from './schema/stories.js';
import { storyPlacesPg, storyPlacesSqlite } from './schema/story_places.js';
import {
  storySpeakersPg,
  storySpeakersSqlite,
} from './schema/story_speakers.js';
import { themesPg, themesSqlite } from './schema/themes.js';
import { usersPg, usersSqlite } from './schema/users.js';
import {
  loginCodesPg,
  loginCodesSqlite,
  claimTokensPg,
  claimTokensSqlite,
  installationBootstrapPg,
  installationBootstrapSqlite,
} from './schema/login_codes.js';
import {
  authThrottlePg,
  authThrottleSqlite,
  sessionsPg,
  sessionsSqlite,
} from './schema/sessions.js';
import {
  exportJobsPg,
  exportJobsSqlite,
  exportTokensPg,
  exportTokensSqlite,
} from './schema/community_exports.js';
import {
  communityArchiveCustodyPg,
  communityArchiveCustodySqlite,
  communitySovereigntyRequestsPg,
  communitySovereigntyRequestsSqlite,
  communityStewardsPg,
  communityStewardsSqlite,
} from './schema/community_sovereignty.js';
import {
  importManifestsPg,
  importManifestsSqlite,
} from './schema/import_manifests.js';

export type Dialect = 'postgresql' | 'sqlite';

const sqliteTables = {
  attachments: attachmentsSqlite,
  auditEntries: auditEntriesSqlite,
  authThrottle: authThrottleSqlite,
  claimTokens: claimTokensSqlite,
  communityArchiveCustody: communityArchiveCustodySqlite,
  communitySovereigntyRequests: communitySovereigntyRequestsSqlite,
  communityStewards: communityStewardsSqlite,
  exportJobs: exportJobsSqlite,
  exportTokens: exportTokensSqlite,
  loginCodes: loginCodesSqlite,
  communities: communitiesSqlite,
  communityMapConfigs: communityMapConfigsSqlite,
  externalMediaLinks: externalMediaLinksSqlite,
  files: filesSqlite,
  importManifests: importManifestsSqlite,
  installationBootstrap: installationBootstrapSqlite,
  places: placesSqlite,
  sessions: sessionsSqlite,
  speakers: speakersSqlite,
  stories: storiesSqlite,
  storyPlaces: storyPlacesSqlite,
  storySpeakers: storySpeakersSqlite,
  themes: themesSqlite,
  users: usersSqlite,
};

const postgresTables = {
  attachments: attachmentsPg,
  auditEntries: auditEntriesPg,
  authThrottle: authThrottlePg,
  claimTokens: claimTokensPg,
  communityArchiveCustody: communityArchiveCustodyPg,
  communitySovereigntyRequests: communitySovereigntyRequestsPg,
  communityStewards: communityStewardsPg,
  exportJobs: exportJobsPg,
  exportTokens: exportTokensPg,
  loginCodes: loginCodesPg,
  communities: communitiesPg,
  communityMapConfigs: communityMapConfigsPg,
  externalMediaLinks: externalMediaLinksPg,
  files: filesPg,
  importManifests: importManifestsPg,
  installationBootstrap: installationBootstrapPg,
  places: placesPg,
  sessions: sessionsPg,
  speakers: speakersPg,
  stories: storiesPg,
  storyPlaces: storyPlacesPg,
  storySpeakers: storySpeakersPg,
  themes: themesPg,
  users: usersPg,
};

/**
 * Both table sets share column names. Repositories query through a widened
 * Drizzle instance, so the SQLite shape is used as the static column surface.
 */
export type DialectTables = typeof sqliteTables;

/** Detect the dialect from the Drizzle instance itself, not from config. */
export function dialectOf(database: unknown): Dialect {
  return is(database, PgDatabase) ? 'postgresql' : 'sqlite';
}

/** The table set that matches the given Drizzle instance. */
export function tablesFor(database: unknown): DialectTables {
  return (
    dialectOf(database) === 'postgresql' ? postgresTables : sqliteTables
  ) as DialectTables;
}

/** Escape LIKE wildcards so user input is matched literally. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/**
 * Case-insensitive substring match with the same result on both backends.
 *
 * PostgreSQL uses ILIKE; SQLite uses LIKE on lower() of both sides. Both escape
 * wildcards with a backslash. Folding is ASCII-reliable on both; non-ASCII case
 * folding is an intentional difference (SQLite lower() folds ASCII only) until
 * V2 application-normalized columns replace database folding (SPEC-V2 §6.2/§6.3).
 *
 * V2 Explore community-name search no longer uses this helper (#192): that
 * surface filters the unpaginated public community list (Rails parity) in
 * application code under the application-defined contract stated in
 * src/shared/utils/search-normalize.ts, not database folding.
 * V1 repositories keep it; do not adopt it for new V2 search surfaces.
 */
export function containsInsensitive(
  dialect: Dialect,
  column: AnyColumn | SQL,
  term: string
): SQL {
  const pattern = `%${escapeLikePattern(term)}%`;
  return dialect === 'postgresql'
    ? sql`${column} ILIKE ${pattern} ESCAPE '\\'`
    : sql`lower(${column}) LIKE lower(${pattern}) ESCAPE '\\'`;
}

/**
 * The column as a text value in collation-independent byte order (no
 * direction). PostgreSQL is pinned to `COLLATE "C"`; SQLite's default BINARY
 * collation already compares bytes.
 *
 * Use the same expression in the select list and the ORDER BY when the query
 * is `SELECT DISTINCT`: PostgreSQL rejects an ORDER BY expression that does
 * not appear in the select list.
 */
export function textValue<T = string>(
  dialect: Dialect,
  column: AnyColumn
): SQL<T> {
  return (
    dialect === 'postgresql' ? sql`${column} COLLATE "C"` : sql`${column}`
  ) as SQL<T>;
}

/**
 * Collation-independent text ordering: byte (code point) order on both
 * backends. PostgreSQL otherwise sorts by the server locale (glibc and musl
 * differ), while SQLite's default BINARY collation is byte order.
 */
export function textOrder(
  dialect: Dialect,
  column: AnyColumn,
  direction: 'asc' | 'desc' = 'asc'
): SQL {
  const ordered = textValue(dialect, column);
  return direction === 'desc' ? sql`${ordered} DESC` : sql`${ordered} ASC`;
}

/** Order by a column, then by id, so equal values have a stable order. */
export function orderWithTiebreak(
  primary: SQL,
  idColumn: AnyColumn,
  direction: 'asc' | 'desc' = 'asc'
): SQL[] {
  return [primary, direction === 'desc' ? desc(idColumn) : asc(idColumn)];
}

/**
 * Case-insensitive text ordering that is identical on SQLite/D1 and
 * PostgreSQL, with explicit NULL placement and a final id tie-break (#192 S26).
 *
 * - `lower(column)` folds case before comparing. PostgreSQL folds under
 *   `COLLATE "C"` too, so both backends fold ASCII only: a non-ASCII letter
 *   keeps its case and compares by code point (`Álamo` before `ábaco`, both
 *   after the ASCII letters). Accents themselves are not stripped: `é` sorts
 *   after every ASCII letter at the same position.
 * - The folded value compares under `COLLATE "C"` on PostgreSQL so the
 *   server locale (glibc vs musl) cannot change the order. SQLite's default
 *   BINARY collation already compares bytes.
 * - NULLs get an explicit rank instead of relying on the backend: SQLite
 *   treats NULL as smallest (first ascending, last descending) while
 *   PostgreSQL treats it as largest. The rank makes `nulls` authoritative in
 *   both directions.
 * - The raw column breaks `lower()` ties (for example `Apple` before `apple`)
 *   and the id makes the order total, so equal names never swap between pages.
 */
export function orderText(
  dialect: Dialect,
  column: AnyColumn,
  idColumn: AnyColumn,
  direction: 'asc' | 'desc' = 'asc',
  nulls: 'first' | 'last' = 'last'
): SQL[] {
  const collation = dialect === 'postgresql' ? sql` COLLATE "C"` : sql``;
  const order = direction === 'desc' ? sql` DESC` : sql` ASC`;
  // PostgreSQL lower() folds non-ASCII letters using the database locale;
  // giving it the C collation folds ASCII only, exactly like SQLite's lower().
  const folded =
    dialect === 'postgresql'
      ? sql`lower(${column} COLLATE "C") COLLATE "C"`
      : sql`lower(${column})`;
  const nullRank =
    nulls === 'last'
      ? sql`(${column} IS NULL) ASC`
      : sql`(${column} IS NULL) DESC`;
  return [
    nullRank,
    sql`${folded}${order}`,
    sql`${column}${collation}${order}`,
    direction === 'desc' ? desc(idColumn) : asc(idColumn),
  ];
}

/** Mean Earth radius in meters, matching `SpatialUtils`' 6371 km. */
const EARTH_RADIUS_METERS = 6_371_000;

/**
 * Haversine `a` term between a row's coordinates and an origin point, as
 * portable SQL (#192 S22).
 *
 * Both backends provide the same radian math scalars (`radians`, `sin`,
 * `cos`), so one expression serves SQLite/D1 and PostgreSQL:
 * `a = sin²(Δφ/2) + cos φ1 · cos φ2 · sin²(Δλ/2)`.
 *
 * `a` is monotonic in great-circle distance (`a = sin²(d / 2R)`), so ordering
 * by it orders by distance, and a radius predicate compares it against
 * {@link haversineRadiusThreshold} instead of materialising `atan2`, whose
 * `sqrt(1 - a)` can leave its domain on rounding for antipodal points.
 */
export function haversineTerm(
  latitude: AnyColumn,
  longitude: AnyColumn,
  originLatitude: number,
  originLongitude: number
): SQL {
  const originLatRadians = (originLatitude * Math.PI) / 180;
  const latitudeRadians = sql`radians(${latitude})`;
  // Convert the DEGREE difference, not each endpoint, so a pair that is
  // symmetric around the origin keeps the same half-delta magnitude and ties
  // exactly (as the previous in-memory formula did). Rounding radians(first)
  // - radians(origin) can differ by an ulp between the two sides.
  const halfLatitudeDelta = sql`radians(${latitude} - ${originLatitude}) / 2`;
  const halfLongitudeDelta = sql`radians(${longitude} - ${originLongitude}) / 2`;
  return sql`(sin(${halfLatitudeDelta}) * sin(${halfLatitudeDelta}) + cos(${originLatRadians}) * cos(${latitudeRadians}) * sin(${halfLongitudeDelta}) * sin(${halfLongitudeDelta}))`;
}

/**
 * The `a` threshold for {@link haversineTerm}: a point is within
 * `radiusMeters` exactly when its term is at most `sin²(radiusMeters / 2R)`.
 * Returns 1 (every point) from half the planet's circumference, where the
 * sine starts to decrease again.
 */
export function haversineRadiusThreshold(radiusMeters: number): number {
  if (radiusMeters >= Math.PI * EARTH_RADIUS_METERS) return 1;
  const sine = Math.sin(radiusMeters / (2 * EARTH_RADIUS_METERS));
  return sine * sine;
}
