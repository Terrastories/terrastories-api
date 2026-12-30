/**
 * Read-only data access for the transitional Explore read adapter (#198).
 *
 * Every query here serves the anonymous public projection only, applying the
 * same sovereignty gates as the canonical API (docs/SPEC-V2.md §4, §6.1,
 * §6.3, §6.4a) on the transitional Fastify-era physical schema:
 *
 * - Community gate: `publicStories = true` AND `isActive = true` (the SQL
 *   transcription of `fastifyCommunityToGates`; a private or disabled
 *   community is invisible to every Explore request).
 * - Story gate: `privacyLevel = 'public'` AND `isRestricted = false` (the SQL
 *   transcription of `fastifyStoryToAudience` -> `public`). Restricted rows
 *   and unknown privacy levels are `unavailable` to every role and never
 *   reach a response; direct reads answer the same 404 as missing ids.
 * - Place/speaker visibility follows the §6.4a decision table: a place or
 *   speaker appears only through its association (story_places/story_speakers
 *   edge, interview location/interviewer) with a publicly readable story.
 *   Restricted places are never exposed (SPEC Appendix A.3), and speakers
 *   withdrawn via `isActive = false` stay absent from public projections.
 *   These conditions are applied in EVERY joined relation — including filter
 *   probes — so a filter value can never confirm the existence of a
 *   restricted place, an inactive speaker, or another community's row, and
 *   `meta.total` counts only stories reachable through visible associations.
 * - Places are additionally scoped to the owning community on every join;
 *   a cross-tenant story_places edge cannot project another community's
 *   place.
 * - No query builds an unbounded `IN (...)` list: D1/SQLite bound-parameter
 *   limits (~100) rule that out. Story-set queries are expressed as joins;
 *   user-supplied filter lists are bounded by the query parser.
 *
 * No writes, no interactive transactions, Workers-portable queries only.
 */
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  type AnyColumn,
  type SQL,
  isNull,
  lte,
  ne,
  sql,
} from 'drizzle-orm';
import { deriveTopicNormalized } from '../shared/utils/derived-columns.js';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { Database } from '../db/index.js';
import { dialectOf, tablesFor } from '../db/dialect.js';
import {
  communityMediaPg,
  communityMediaSqlite,
} from '../db/schema/sessions.js';
import {
  containsNormalizedKey,
  normalizeSearchText,
} from '../shared/utils/search-normalize.js';
import { sortByText } from '../shared/utils/text-sort.js';
import {
  communityToPhysical,
  storyVisibilityToPhysical,
} from '../policy/canonical-state.js';
import { withdrawnSpeakerPhotoGate } from './public-visibility.js';

export interface ExploreCommunityRow {
  id: number;
  name: string;
  description: string | null;
  slug: string;
  locale: string;
  country: string | null;
  publicStories: boolean;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ExploreThemeRow {
  styleUrl: string | null;
  mapboxStyleUrl: string | null;
  mapboxAccessToken: string | null;
  exposeMapboxCredentials: boolean;
  /** null: not set. Rails sends null for that, and false for off. */
  mapbox3d: boolean | null;
  protomapsApiKey: string | null;
  protomapsBasemapStyle: string | null;
  mapProjection: string | null;
  centerLat: number | null;
  centerLong: number | null;
  swBoundaryLat: number | null;
  swBoundaryLong: number | null;
  neBoundaryLat: number | null;
  neBoundaryLong: number | null;
  zoom: number | null;
  pitch: number | null;
  bearing: number | null;
}

export interface ExplorePlaceRow {
  id: number;
  name: string;
  typeOfPlace: string | null;
  description: string | null;
  region: string | null;
  latitude: number;
  longitude: number;
}

/** A place read by itself or named by a story: coordinates are optional. */
export type ExploreReadablePlaceRow = Omit<
  ExplorePlaceRow,
  'latitude' | 'longitude'
> & { latitude: number | null; longitude: number | null };

export interface ExploreSpeakerRow {
  id: number;
  name: string;
}

/** A story's speaker with the biography fields the story detail serves. */
export interface ExploreStorySpeakerRow extends ExploreSpeakerRow {
  birthDate: string | null;
  birthplaceId: number | null;
  affiliation: string | null;
}

export interface ExploreStoryListRow {
  id: number;
  title: string;
  topic: string | null;
  description: string | null;
  language: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface ExploreStoryDetailRow {
  id: number;
  title: string;
  topic: string | null;
  description: string | null;
  language: string;
  interviewerId: number | null;
  interviewLocationId: number | null;
}

/** Applied filters for the Rails-shaped stories page. */
export interface ExploreStoryQuery {
  placeIds?: number[];
  regions?: string[];
  languages?: string[];
  speakerIds?: number[];
  topics?: string[];
  typesOfPlace?: string[];
  speakerCommunities?: string[];
  sortBy: 'created_at' | 'title' | 'updated_at';
  sortDir: 'asc' | 'desc';
  limit: number;
  offset: number;
}

/**
 * Cap on any unpaged points projection (docs/EXPLORE-ADAPTER.md): map
 * points are the whole relation by design, so the projection itself is
 * bounded to keep responses and query work finite on every profile.
 */
export const MAX_POINTS = 2000;

export class ExploreAdapterRepository {
  private readonly tables;
  private readonly communityMedia;
  // Both dialects expose the same surface with incompatible TS overloads.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly database: any;
  private readonly dialect: ReturnType<typeof dialectOf>;

  constructor(database: Database | DrizzleD1Database) {
    this.database = database;
    this.dialect = dialectOf(database);
    this.tables = tablesFor(database);
    this.communityMedia = (
      this.dialect === 'postgresql' ? communityMediaPg : communityMediaSqlite
    ) as typeof communityMediaSqlite;
  }

  /** The underlying database handle, for the shared public read repositories. */
  get connection(): Database | DrizzleD1Database {
    return this.database as Database | DrizzleD1Database;
  }

  /**
   * Public active communities, newest update first (Rails index order).
   *
   * The projection is the whole public community list — unpaginated
   * (Rails parity), so filtering it costs no more than serving the
   * unfiltered list — with name search applied in application code under
   * the application-defined case-comparison contract stated in
   * src/shared/utils/search-normalize.ts: NFC-composed, default ECMAScript
   * lowercase, final sigma folded, re-composed; accent-sensitive (a base
   * letter without its mark does not match); no other case folding. Unicode-correct on both
   * backends (SQLite/D1 `lower()` folds ASCII only; the old PostgreSQL
   * path folded with collation-dependent ILIKE), and literal (`%`/`_` are
   * plain characters, not LIKE wildcards). The needle key is normalized
   * once, before the row loop.
   */
  /** Active public community gate derived from the single-source state mapping. */
  publicCommunityGate() {
    const { communities } = this.tables;
    const { publicStories, isActive } = communityToPhysical({
      visibility: 'public',
      status: 'active',
    });
    return and(
      eq(communities.publicStories, publicStories),
      eq(communities.isActive, isActive)
    );
  }

  async publicCommunities(search?: string): Promise<ExploreCommunityRow[]> {
    const { communities } = this.tables;
    const gate = this.publicCommunityGate();
    const rows: ExploreCommunityRow[] = await this.database
      .select({
        id: communities.id,
        name: communities.name,
        description: communities.description,
        slug: communities.slug,
        locale: communities.locale,
        country: communities.country,
        publicStories: communities.publicStories,
        isActive: communities.isActive,
        createdAt: communities.createdAt,
        updatedAt: communities.updatedAt,
      })
      .from(communities)
      .where(gate)
      .orderBy(desc(communities.updatedAt), desc(communities.id));
    const needleKey =
      search && search !== '' ? normalizeSearchText(search) : null;
    return needleKey === null
      ? rows
      : rows.filter((row) => containsNormalizedKey(row.name, needleKey));
  }

  /** The community named by a public Explore slug, or null (withheld = null). */
  async publicCommunityBySlug(
    slug: string
  ): Promise<ExploreCommunityRow | null> {
    const { communities } = this.tables;
    const rows: ExploreCommunityRow[] = await this.database
      .select({
        id: communities.id,
        name: communities.name,
        description: communities.description,
        slug: communities.slug,
        locale: communities.locale,
        country: communities.country,
        publicStories: communities.publicStories,
        isActive: communities.isActive,
        createdAt: communities.createdAt,
        updatedAt: communities.updatedAt,
      })
      .from(communities)
      .where(and(eq(communities.slug, slug), this.publicCommunityGate()))
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * The community's canonical map configuration, falling back to the legacy
   * active theme row when no `community_map_configs` row exists. Multiple
   * active theme rows resolve deterministically to the lowest theme id; zero
   * rows yield null (the service then serves the Rails defaults).
   */
  async activeTheme(communityId: number): Promise<ExploreThemeRow | null> {
    return (await this.activeThemes(communityId)).get(communityId) ?? null;
  }

  /**
   * The same resolution for one community, or for every public active
   * community at once. The list uses a fixed number of queries: D1 caps the
   * queries of one request, and an id list would hit its parameter limit.
   */
  async activeThemes(
    communityId?: number
  ): Promise<Map<number, ExploreThemeRow>> {
    const { communities, communityMapConfigs, themes } = this.tables;
    const scope = (column: AnyColumn) =>
      communityId === undefined
        ? this.publicCommunityGate()
        : eq(column, communityId);
    const mapConfigRows = await this.database
      .select({
        communityId: communityMapConfigs.communityId,
        styleUrl: communityMapConfigs.styleUrl,
        mapboxStyleUrl: communityMapConfigs.mapboxStyleUrl,
        mapboxAccessToken: communityMapConfigs.mapboxAccessToken,
        exposeMapboxCredentials: communityMapConfigs.exposeMapboxCredentials,
        mapbox3d: communityMapConfigs.mapbox3d,
        threeDimensional: communityMapConfigs.threeDimensional,
        protomapsApiKey: communityMapConfigs.protomapsApiKey,
        protomapsBasemapStyle: communityMapConfigs.protomapsBasemapStyle,
        mapProjection: communityMapConfigs.projection,
        centerLat: communityMapConfigs.centerLatitude,
        centerLong: communityMapConfigs.centerLongitude,
        swBoundaryLat: communityMapConfigs.southWestLatitude,
        swBoundaryLong: communityMapConfigs.southWestLongitude,
        neBoundaryLat: communityMapConfigs.northEastLatitude,
        neBoundaryLong: communityMapConfigs.northEastLongitude,
        zoom: communityMapConfigs.zoom,
        pitch: communityMapConfigs.pitch,
        bearing: communityMapConfigs.bearing,
      })
      .from(communityMapConfigs)
      .innerJoin(
        communities,
        eq(communities.id, communityMapConfigs.communityId)
      )
      .where(scope(communityMapConfigs.communityId));
    const resolved = new Map<number, ExploreThemeRow>();
    // Rows with a canonical style are final; the rest may borrow a legacy one.
    const unstyled = new Set<number>();
    for (const row of mapConfigRows) {
      resolved.set(row.communityId, {
        styleUrl: row.styleUrl,
        mapboxStyleUrl: row.mapboxStyleUrl,
        mapboxAccessToken: row.mapboxAccessToken,
        exposeMapboxCredentials: Boolean(row.exposeMapboxCredentials),
        // mapbox_3d cannot be null; the migration keeps a Rails NULL in
        // three_dimensional.
        mapbox3d:
          !row.mapbox3d && row.threeDimensional === null
            ? null
            : Boolean(row.mapbox3d),
        protomapsApiKey: row.protomapsApiKey,
        protomapsBasemapStyle: row.protomapsBasemapStyle,
        mapProjection: row.mapProjection,
        centerLat: row.centerLat,
        centerLong: row.centerLong,
        swBoundaryLat: row.swBoundaryLat,
        swBoundaryLong: row.swBoundaryLong,
        neBoundaryLat: row.neBoundaryLat,
        neBoundaryLong: row.neBoundaryLong,
        zoom: row.zoom,
        pitch: row.pitch,
        bearing: row.bearing,
      });
      // A canonical style on the row wins; otherwise fall back to the legacy
      // theme style below (null mapboxStyleUrl/styleUrl rows keep other fields).
      if (row.styleUrl === null && row.mapboxStyleUrl === null)
        unstyled.add(row.communityId);
    }

    const rows = await this.database
      .select({
        communityId: themes.communityId,
        mapboxStyleUrl: themes.mapboxStyleUrl,
        centerLat: themes.centerLat,
        centerLong: themes.centerLong,
        swBoundaryLat: themes.swBoundaryLat,
        swBoundaryLong: themes.swBoundaryLong,
        neBoundaryLat: themes.neBoundaryLat,
        neBoundaryLong: themes.neBoundaryLong,
      })
      .from(themes)
      .innerJoin(communities, eq(communities.id, themes.communityId))
      .where(and(scope(themes.communityId), eq(themes.active, true)))
      .orderBy(asc(themes.id));
    const seen = new Set<number>();
    for (const legacy of rows) {
      // Lowest theme id wins.
      if (seen.has(legacy.communityId)) continue;
      seen.add(legacy.communityId);
      const fromRow = resolved.get(legacy.communityId);
      if (fromRow) {
        if (unstyled.has(legacy.communityId))
          fromRow.styleUrl = legacy.mapboxStyleUrl;
        continue;
      }
      resolved.set(legacy.communityId, {
        styleUrl: legacy.mapboxStyleUrl,
        mapboxStyleUrl: null,
        mapboxAccessToken: null,
        exposeMapboxCredentials: false,
        mapbox3d: false,
        protomapsApiKey: null,
        protomapsBasemapStyle: null,
        mapProjection: null,
        centerLat: legacy.centerLat,
        centerLong: legacy.centerLong,
        swBoundaryLat: legacy.swBoundaryLat,
        swBoundaryLong: legacy.swBoundaryLong,
        neBoundaryLat: legacy.neBoundaryLat,
        neBoundaryLong: legacy.neBoundaryLong,
        zoom: null,
        pitch: null,
        bearing: null,
      });
    }
    return resolved;
  }

  /** Publicly readable stories of the community (Rails `anonymous` audience). */
  publicStoryGate(communityId: number) {
    const { stories } = this.tables;
    const { privacyLevel, isRestricted } = storyVisibilityToPhysical('public');
    return and(
      eq(stories.communityId, communityId),
      eq(stories.privacyLevel, privacyLevel),
      eq(stories.isRestricted, isRestricted)
    );
  }

  /**
   * Joined place/speaker rows must themselves be visible to an anonymous
   * caller (§6.4a) and belong to the same community: unrestricted same-
   * community places and active same-community speakers. Applied to every
   * joined relation so filter probes cannot confirm hidden rows. The place
   * must also have valid coordinates (Rails `Story#places` is scoped
   * `with_valid_coordinates`), so an unmapped place lists no story.
   */
  private visibleJoinConditions(communityId: number) {
    const { speakers } = this.tables;
    return and(
      this.visiblePlaceConditions(communityId),
      eq(speakers.communityId, communityId),
      eq(speakers.isActive, true)
    );
  }

  /**
   * Where-clause of the Rails-shaped story relation: publicly readable
   * stories with at least one visible, mapped place edge and one visible speaker
   * edge, plus the caller's bounded filters.
   */
  storyRelationConditions(communityId: number, query?: ExploreStoryQuery) {
    const { places, speakers, stories } = this.tables;
    const conditions = [
      this.publicStoryGate(communityId),
      this.visibleJoinConditions(communityId),
    ];
    if (query?.placeIds?.length)
      conditions.push(inArray(places.id, query.placeIds));
    if (query?.regions?.length)
      conditions.push(inArray(places.region, query.regions));
    if (query?.speakerIds?.length)
      conditions.push(inArray(speakers.id, query.speakerIds));
    if (query?.languages?.length)
      conditions.push(inArray(stories.language, query.languages));
    if (query?.topics?.length) {
      // SPEC-V2 6.3: topics match on topicNormalized, as on /v2/public.
      const normalized = query.topics
        .map((topic) => deriveTopicNormalized(topic))
        .filter((topic): topic is string => topic !== null);
      // A blank-only filter matches nothing; it must not widen the result.
      conditions.push(
        normalized.length
          ? inArray(stories.topicNormalized, normalized)
          : sql`1 = 0`
      );
    }
    if (query?.typesOfPlace?.length)
      conditions.push(inArray(places.typeOfPlace, query.typesOfPlace));
    if (query?.speakerCommunities?.length)
      conditions.push(inArray(speakers.affiliation, query.speakerCommunities));
    return and(...conditions);
  }

  /** Count of publicly readable stories, without join requirements. */
  async publicStoriesCount(communityId: number): Promise<number> {
    const { stories } = this.tables;
    const rows = await this.database
      .select({ count: sql<number>`count(*)` })
      .from(stories)
      .where(this.publicStoryGate(communityId));
    return Number(rows[0]?.count ?? 0);
  }

  /** The sort key of one client sort; a new sort value must get a case. */
  private storySortExpression(
    sortBy: Exclude<ExploreStoryQuery['sortBy'], 'title'>
  ): SQL {
    const { stories } = this.tables;
    switch (sortBy) {
      case 'created_at':
        return sql`(${stories.createdAt})`;
      case 'updated_at':
        return sql`(${stories.updatedAt})`;
      default: {
        const unknown: never = sortBy;
        throw new Error(`Unsupported story sort: ${String(unknown)}`);
      }
    }
  }

  /**
   * One page of the Rails-shaped story relation (Rails `joins(:places,
   * :speakers)` with §6.4a-hardened joins), sorted with a stable id
   * tie-breaker. `total` counts the same relation, so filter probes report
   * only visibly reachable stories.
   *
   * PostgreSQL requires every DISTINCT ORDER BY expression to appear in the
   * select list, so the sort key is selected under the `sort_key` alias and
   * stripped before returning; the tie-break column `stories.id` is already in
   * the select list. Title order is computed in application code instead
   * (`publicStoryPageByTitle`).
   */
  async publicStoryPage(
    communityId: number,
    query: ExploreStoryQuery
  ): Promise<{ rows: ExploreStoryListRow[]; total: number }> {
    const { stories, places, speakers, storyPlaces, storySpeakers } =
      this.tables;
    if (query.sortBy === 'title')
      return this.publicStoryPageByTitle(communityId, query);
    const where = this.storyRelationConditions(communityId, query);
    const sortExpression = this.storySortExpression(query.sortBy);
    const rows = await this.database
      .selectDistinct({
        id: stories.id,
        title: stories.title,
        topic: stories.topic,
        description: stories.description,
        language: stories.language,
        createdAt: stories.createdAt,
        updatedAt: stories.updatedAt,
        sortKey: sql<string>`${sortExpression}`.as('sort_key'),
      })
      .from(stories)
      .innerJoin(storyPlaces, eq(storyPlaces.storyId, stories.id))
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .innerJoin(storySpeakers, eq(storySpeakers.storyId, stories.id))
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(where)
      .orderBy(
        query.sortDir === 'desc' ? sql`sort_key desc` : sql`sort_key asc`,
        query.sortDir === 'desc' ? desc(stories.id) : asc(stories.id)
      )
      .limit(query.limit)
      .offset(query.offset);
    const page: ExploreStoryListRow[] = rows.map(
      (row: ExploreStoryListRow & { sortKey: unknown }) => ({
        id: row.id,
        title: row.title,
        topic: row.topic,
        description: row.description,
        language: row.language,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })
    );
    const totals = await this.database
      .select({ count: sql<number>`count(distinct ${stories.id})` })
      .from(stories)
      .innerJoin(storyPlaces, eq(storyPlaces.storyId, stories.id))
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .innerJoin(storySpeakers, eq(storySpeakers.storyId, stories.id))
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(where);
    return { rows: page, total: Number(totals[0]?.count ?? 0) };
  }

  /**
   * The same page sorted by title, accent- and case-insensitively. No SQL both
   * backends share can express that order, so the id and title of the whole
   * filtered relation are sorted here and only the page's rows are then read.
   * Two queries, like the SQL-sorted page; the key list also gives `total`.
   */
  private async publicStoryPageByTitle(
    communityId: number,
    query: ExploreStoryQuery
  ): Promise<{ rows: ExploreStoryListRow[]; total: number }> {
    const { stories, places, speakers, storyPlaces, storySpeakers } =
      this.tables;
    const keys: { id: number; title: string }[] = await this.database
      .selectDistinct({ id: stories.id, title: stories.title })
      .from(stories)
      .innerJoin(storyPlaces, eq(storyPlaces.storyId, stories.id))
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .innerJoin(storySpeakers, eq(storySpeakers.storyId, stories.id))
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(this.storyRelationConditions(communityId, query));
    const ids = sortByText(
      keys,
      (key) => key.title,
      (key) => key.id,
      query.sortDir
    )
      .slice(query.offset, query.offset + query.limit)
      .map((key) => key.id);
    if (ids.length === 0) return { rows: [], total: keys.length };
    // The ids are integers the database just returned. They are inlined
    // because a full page of bound ids would exceed D1's parameter limit.
    // The whole relation is applied again, in case a row changed in between.
    const found: ExploreStoryListRow[] = await this.database
      .selectDistinct({
        id: stories.id,
        title: stories.title,
        topic: stories.topic,
        description: stories.description,
        language: stories.language,
        createdAt: stories.createdAt,
        updatedAt: stories.updatedAt,
      })
      .from(stories)
      .innerJoin(storyPlaces, eq(storyPlaces.storyId, stories.id))
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .innerJoin(storySpeakers, eq(storySpeakers.storyId, stories.id))
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(
        and(
          sql`${stories.id} in (${sql.raw(ids.map(Number).join(','))})`,
          this.storyRelationConditions(communityId, query)
        )
      );
    const byId = new Map(found.map((row) => [row.id, row]));
    return {
      rows: ids.flatMap((id) => byId.get(id) ?? []),
      total: keys.length,
    };
  }

  /**
   * Publishable places of the community's public stories, expressed as a
   * join (never an id list, which would hit D1 bound-parameter limits).
   * Places are community-scoped and unrestricted with a valid coordinate
   * pair; the community gate is the caller's `publicCommunityBySlug` result.
   */
  private visiblePlaceColumns() {
    const { places } = this.tables;
    return {
      id: places.id,
      name: places.name,
      typeOfPlace: places.typeOfPlace,
      description: places.description,
      region: places.region,
      latitude: places.latitude,
      longitude: places.longitude,
    };
  }

  /** An unrestricted same-community place, mapped or not. */
  private readablePlaceConditions(communityId: number) {
    const { places } = this.tables;
    return and(
      eq(places.communityId, communityId),
      eq(places.isRestricted, false)
    );
  }

  /** A readable place that can be published as a map point. */
  visiblePlaceConditions(communityId: number) {
    const { places } = this.tables;
    return and(
      this.readablePlaceConditions(communityId),
      gte(places.latitude, -90),
      lte(places.latitude, 90),
      gte(places.longitude, -180),
      lte(places.longitude, 180)
    );
  }

  /**
   * Places of every publicly readable story of the community (edges only),
   * capped at MAX_POINTS entries (deterministic lowest place ids) so the
   * unpaged points projection stays bounded on every profile.
   */
  async publicPlacesOfCommunityStories(
    communityId: number
  ): Promise<ExplorePlaceRow[]> {
    const { places, stories, storyPlaces } = this.tables;
    return this.database
      .selectDistinct(this.visiblePlaceColumns())
      .from(storyPlaces)
      .innerJoin(stories, eq(stories.id, storyPlaces.storyId))
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .where(
        and(
          this.visiblePlaceConditions(communityId),
          this.publicStoryGate(communityId)
        )
      )
      .orderBy(asc(places.id))
      .limit(MAX_POINTS);
  }

  /**
   * Places of the filtered story relation — the whole relation, unpaged but
   * capped at MAX_POINTS entries (deterministic lowest place ids).
   */
  async publicPlacesOfFilteredStories(
    communityId: number,
    query: ExploreStoryQuery
  ): Promise<ExplorePlaceRow[]> {
    const { places, speakers, stories, storyPlaces, storySpeakers } =
      this.tables;
    // Rails mapped every place of each matching story (`preload(:places)`),
    // so the filters select stories, never which of their places show.
    const matching = this.database
      .select({ id: stories.id })
      .from(stories)
      .innerJoin(storyPlaces, eq(storyPlaces.storyId, stories.id))
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .innerJoin(storySpeakers, eq(storySpeakers.storyId, stories.id))
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(this.storyRelationConditions(communityId, query));
    return this.database
      .selectDistinct(this.visiblePlaceColumns())
      .from(storyPlaces)
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .where(
        and(
          this.visiblePlaceConditions(communityId),
          inArray(storyPlaces.storyId, matching)
        )
      )
      .orderBy(asc(places.id))
      .limit(MAX_POINTS);
  }

  /** A publicly readable story of the community, or null (withheld = null). */
  async publicStoryById(
    communityId: number,
    storyId: number
  ): Promise<ExploreStoryDetailRow | null> {
    const { stories } = this.tables;
    const rows: ExploreStoryDetailRow[] = await this.database
      .select({
        id: stories.id,
        title: stories.title,
        topic: stories.topic,
        description: stories.description,
        language: stories.language,
        interviewerId: stories.interviewerId,
        interviewLocationId: stories.interviewLocationId,
      })
      .from(stories)
      .where(and(eq(stories.id, storyId), this.publicStoryGate(communityId)))
      .limit(1);
    return rows[0] ?? null;
  }

  /** Publishable same-community places of one story, ordered by place id. */
  async storyPlaces(
    communityId: number,
    storyId: number
  ): Promise<ExplorePlaceRow[]> {
    const { places, storyPlaces } = this.tables;
    return this.database
      .selectDistinct(this.visiblePlaceColumns())
      .from(storyPlaces)
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .where(
        and(
          eq(storyPlaces.storyId, storyId),
          this.visiblePlaceConditions(communityId)
        )
      )
      .orderBy(asc(places.id));
  }

  /** Active same-community speakers of one story, ordered by speaker id. */
  async storySpeakers(
    communityId: number,
    storyId: number
  ): Promise<ExploreStorySpeakerRow[]> {
    const { speakers, storySpeakers } = this.tables;
    return this.database
      .selectDistinct({
        id: speakers.id,
        name: speakers.name,
        birthDate: speakers.birthDate,
        birthplaceId: speakers.birthplaceId,
        affiliation: speakers.affiliation,
      })
      .from(storySpeakers)
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(
        and(
          eq(storySpeakers.storyId, storyId),
          eq(speakers.communityId, communityId),
          eq(speakers.isActive, true)
        )
      )
      .orderBy(asc(speakers.id));
  }

  /** An active same-community interviewer, or null (withdrawn = absent). */
  async interviewer(
    communityId: number,
    speakerId: number
  ): Promise<ExploreSpeakerRow | null> {
    const { speakers } = this.tables;
    const rows: ExploreSpeakerRow[] = await this.database
      .select({ id: speakers.id, name: speakers.name })
      .from(speakers)
      .where(
        and(
          eq(speakers.id, speakerId),
          eq(speakers.communityId, communityId),
          eq(speakers.isActive, true)
        )
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * An unrestricted same-community place by id, with or without coordinates,
   * or null. Callers establish the story association.
   */
  async readablePlace(
    communityId: number,
    placeId: number
  ): Promise<ExploreReadablePlaceRow | null> {
    const { places } = this.tables;
    const rows: ExploreReadablePlaceRow[] = await this.database
      .select(this.visiblePlaceColumns())
      .from(places)
      .where(
        and(eq(places.id, placeId), this.readablePlaceConditions(communityId))
      )
      .limit(1);
    return rows[0] ?? null;
  }

  /**
   * A place readable by an anonymous caller per SPEC §6.4a: unrestricted,
   * in a public community, and associated with at least one publicly readable
   * story through a story_places edge or as that story's interview location.
   * Coordinates are not required. Null otherwise (withheld = missing).
   */
  async publicPlaceById(
    communityId: number,
    placeId: number
  ): Promise<ExploreReadablePlaceRow | null> {
    const { places, stories, storyPlaces } = this.tables;
    const rows: ExploreReadablePlaceRow[] = await this.database
      .selectDistinct(this.visiblePlaceColumns())
      .from(places)
      .innerJoin(storyPlaces, eq(storyPlaces.placeId, places.id))
      .innerJoin(stories, eq(stories.id, storyPlaces.storyId))
      .where(
        and(
          eq(places.id, placeId),
          this.readablePlaceConditions(communityId),
          this.publicStoryGate(communityId)
        )
      )
      .limit(1);
    const row = rows[0];
    if (row) return row;
    // Interview-location-only association (no story_places edge).
    const interview = await this.database
      .select({ value: sql<number>`1` })
      .from(stories)
      .where(
        and(
          eq(stories.interviewLocationId, placeId),
          this.publicStoryGate(communityId)
        )
      )
      .limit(1);
    if (!interview.length) return null;
    return this.readablePlace(communityId, placeId);
  }

  /**
   * Place options for the filter panel. Same visibility as the story
   * relation itself: places reachable from visibly qualifying stories
   * (public, unrestricted, visible place and active same-community speaker
   * edges) and publishable as points (valid coordinate pair).
   */
  async filterPlaces(
    communityId: number
  ): Promise<Array<{ id: number; name: string }>> {
    const { places, speakers, stories, storyPlaces, storySpeakers } =
      this.tables;
    const rows: { id: number; name: string }[] = await this.database
      .selectDistinct({ id: places.id, name: places.name })
      .from(places)
      .innerJoin(storyPlaces, eq(storyPlaces.placeId, places.id))
      .innerJoin(stories, eq(stories.id, storyPlaces.storyId))
      .innerJoin(storySpeakers, eq(storySpeakers.storyId, stories.id))
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(this.storyRelationConditions(communityId));
    return sortByText(
      rows,
      (row) => row.name,
      (row) => row.id
    );
  }

  /**
   * Non-blank distinct regions of places reachable from visibly qualifying
   * stories (same visibility as the story relation).
   */
  async filterRegions(communityId: number): Promise<string[]> {
    const { places, speakers, stories, storyPlaces, storySpeakers } =
      this.tables;
    const rows: { region: string | null }[] = await this.database
      .selectDistinct({ region: places.region })
      .from(places)
      .innerJoin(storyPlaces, eq(storyPlaces.placeId, places.id))
      .innerJoin(stories, eq(stories.id, storyPlaces.storyId))
      .innerJoin(storySpeakers, eq(storySpeakers.storyId, stories.id))
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(
        and(this.storyRelationConditions(communityId), ne(places.region, ''))
      );
    return sortByText(
      rows
        .map((row) => row.region)
        .filter(
          (region): region is string => region !== null && region.trim() !== ''
        ),
      (region) => region
    );
  }

  /**
   * Active speakers edge-associated with visibly qualifying stories (same
   * visibility as the story relation).
   */
  async filterSpeakers(communityId: number): Promise<ExploreSpeakerRow[]> {
    const { places, speakers, stories, storyPlaces, storySpeakers } =
      this.tables;
    const rows: ExploreSpeakerRow[] = await this.database
      .selectDistinct({ id: speakers.id, name: speakers.name })
      .from(speakers)
      .innerJoin(storySpeakers, eq(storySpeakers.speakerId, speakers.id))
      .innerJoin(stories, eq(stories.id, storySpeakers.storyId))
      .innerJoin(storyPlaces, eq(storyPlaces.storyId, stories.id))
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .where(this.storyRelationConditions(communityId));
    return sortByText(
      rows,
      (row) => row.name,
      (row) => row.id
    );
  }

  /**
   * Distinct non-blank languages of visibly qualifying stories — the same
   * relation the list serves, so a language option always implies at least
   * one listable story.
   */
  async filterLanguages(communityId: number): Promise<string[]> {
    const { places, speakers, stories, storyPlaces, storySpeakers } =
      this.tables;
    const rows: { language: string }[] = await this.database
      .selectDistinct({ language: stories.language })
      .from(stories)
      .innerJoin(storyPlaces, eq(storyPlaces.storyId, stories.id))
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .innerJoin(storySpeakers, eq(storySpeakers.storyId, stories.id))
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(
        and(ne(stories.language, ''), this.storyRelationConditions(communityId))
      );
    return sortByText(
      rows
        .map((row) => row.language)
        .filter((language) => language.trim() !== ''),
      (language) => language
    );
  }

  /** Distinct non-blank topics of visibly qualifying stories. */
  async filterTopics(communityId: number): Promise<string[]> {
    const { places, speakers, stories, storyPlaces, storySpeakers } =
      this.tables;
    const rows: { value: string | null }[] = await this.database
      .selectDistinct({ value: stories.topic })
      .from(stories)
      .innerJoin(storyPlaces, eq(storyPlaces.storyId, stories.id))
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .innerJoin(storySpeakers, eq(storySpeakers.storyId, stories.id))
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(
        and(this.storyRelationConditions(communityId), ne(stories.topic, ''))
      );
    return sortByText(
      rows
        .map((row) => row.value)
        .filter(
          (value): value is string => value !== null && value.trim() !== ''
        ),
      (value) => value
    );
  }

  /** Distinct non-blank types of the places of visibly qualifying stories. */
  async filterTypesOfPlace(communityId: number): Promise<string[]> {
    const { places, speakers, stories, storyPlaces, storySpeakers } =
      this.tables;
    const rows: { value: string | null }[] = await this.database
      .selectDistinct({ value: places.typeOfPlace })
      .from(stories)
      .innerJoin(storyPlaces, eq(storyPlaces.storyId, stories.id))
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .innerJoin(storySpeakers, eq(storySpeakers.storyId, stories.id))
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(
        and(
          this.storyRelationConditions(communityId),
          ne(places.typeOfPlace, '')
        )
      );
    return sortByText(
      rows
        .map((row) => row.value)
        .filter(
          (value): value is string => value !== null && value.trim() !== ''
        ),
      (value) => value
    );
  }

  /** Distinct non-blank affiliations of speakers of visibly qualifying stories. */
  async filterSpeakerCommunities(communityId: number): Promise<string[]> {
    const { places, speakers, stories, storyPlaces, storySpeakers } =
      this.tables;
    const rows: { value: string | null }[] = await this.database
      .selectDistinct({ value: speakers.affiliation })
      .from(stories)
      .innerJoin(storyPlaces, eq(storyPlaces.storyId, stories.id))
      .innerJoin(places, eq(places.id, storyPlaces.placeId))
      .innerJoin(storySpeakers, eq(storySpeakers.storyId, stories.id))
      .innerJoin(speakers, eq(speakers.id, storySpeakers.speakerId))
      .where(
        and(
          this.storyRelationConditions(communityId),
          ne(speakers.affiliation, '')
        )
      );
    return sortByText(
      rows
        .map((row) => row.value)
        .filter(
          (value): value is string => value !== null && value.trim() !== ''
        ),
      (value) => value
    );
  }

  /**
   * A branding file readable anonymously (community_media kind 'branding':
   * active, unrestricted, community-scoped, public active community),
   * resolved by file id for GET /explore/media/:fileId.
   */
  async publicBrandingFile(fileId: string): Promise<{
    communityId: number;
    storageKey: string;
    mimeType: string;
  } | null> {
    const { communities, files } = this.tables;
    const media = this.communityMedia;
    const rows: {
      communityId: number;
      storageKey: string;
      mimeType: string;
    }[] = await this.database
      .select({
        communityId: media.communityId,
        storageKey: files.path,
        mimeType: files.mimeType,
      })
      .from(media)
      .innerJoin(files, eq(files.id, media.fileId))
      .innerJoin(communities, eq(communities.id, media.communityId))
      .where(
        and(
          eq(files.id, fileId),
          eq(media.kind, 'branding'),
          eq(files.communityId, media.communityId),
          eq(files.isActive, true),
          isNull(files.culturalRestrictions),
          withdrawnSpeakerPhotoGate(
            this.database,
            this.tables,
            'anonymous-public'
          ),
          this.publicCommunityGate()
        )
      )
      .limit(1);
    return rows[0] ?? null;
  }
}
