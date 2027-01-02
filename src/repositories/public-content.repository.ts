/**
 * Read-only data access for canonical V2 Slice 5 public endpoints (#145):
 * - `/v2/public/communities/:slug/stories`
 * - `/v2/public/communities/:slug/stories/:storyId`
 * - `/v2/public/communities/:slug/places`
 * - `/v2/public/communities/:slug/places/:placeId`
 * - `/v2/public/communities/:slug/speakers`
 * - `/v2/public/communities/:slug/speakers/:speakerId`
 * - `/v2/public/communities/:slug/media/:fileId`
 *
 * Reuses `ExploreAdapterRepository` / `PublicCommunitiesRepository` community
 * and story gates (`public = true AND active = true`, `privacy_level = 'public'
 * AND is_restricted = false`, #162 option A) and enforces §6.4a `with readable
 * stories` semantics on places, speakers, and media.
 */
import {
  type AnyColumn,
  aliasedTable,
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  lte,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { DrizzleD1Database } from 'drizzle-orm/d1';
import type { Database } from '../db/index.js';
import {
  dialectOf,
  haversineRadiusThreshold,
  haversineTerm,
  orderText,
  tablesFor,
  type DialectTables,
} from '../db/dialect.js';
import {
  communityMediaPg,
  communityMediaSqlite,
} from '../db/schema/sessions.js';
import type { ReadRuleViewer } from '../policy/read-rules.js';
import { dedupeByKey } from '../shared/utils/dedupe-by-key.js';
import { deriveTopicNormalized } from '../shared/utils/derived-columns.js';
import {
  descriptionPlainText,
  sanitizeDescriptionForMigration,
} from '../shared/utils/safe-description.js';
import {
  containsNormalizedKey,
  normalizeSearchText,
} from '../shared/utils/search-normalize.js';
import { SpatialUtils } from '../shared/utils/spatial.js';
import type {
  CommunityBoundingBox,
  CommunityPlacesQuery,
  CommunitySpeakersQuery,
  CommunityStoriesQuery,
} from '../shared/schemas/community-reads.js';
import type {
  PublicPaginationQuery,
  PublicStoriesQuery,
  PublicStorySort,
} from '../shared/schemas/public-content.js';
import {
  MAX_POINTS,
  type ExplorePlaceRow,
} from './explore-adapter.repository.js';
import {
  PublicCommunitiesRepository,
  type PublicCommunityRow,
} from './public-communities.repository.js';
import {
  PUBLIC_ASSOCIATED_MEDIA_ALLOWED,
  PUBLIC_BRANDING_MEDIA_ALLOWED,
  PUBLIC_STORY_MEDIA_ALLOWED,
  activeUnrestrictedFileCondition,
  associatedMediaAllowedForViewer,
  isValidCoordinates,
  placeBaseConditionForViewer,
  publicStoryCondition,
  readablePlaceConditionForViewer,
  readableSpeakerConditionForViewer,
  speakerBaseConditionForViewer,
  storyConditionForViewer,
  storyMediaAllowedForViewer,
  validPointCoordinatesCondition,
  withdrawnSpeakerPhotoGate,
} from './public-visibility.js';

const IN_CHUNK_SIZE = 80;
/** Smaller chunk for id reloads, leaving D1 room for visibility parameters. */
const PAGE_CHUNK_SIZE = 50;
/** Candidate rows per search query; D1 allows few queries per request. */
const SCAN_BATCH_SIZE = 1000;
const ANON_PUBLIC: ReadRuleViewer = 'anonymous-public';
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PublicStoryRecord {
  id: number;
  communityId: number;
  title: string;
  description: string | null;
  descriptionPlain?: string | null;
  topic: string | null;
  language: string;
  privacyLevel: string;
  isRestricted: boolean;
  dateInterviewed: Date | null;
  interviewLocationId: number | null;
  interviewerId: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PublicPlaceRecord {
  id: number;
  communityId: number;
  name: string;
  description: string | null;
  typeOfPlace: string | null;
  region: string | null;
  latitude: number | null;
  longitude: number | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface PublicSpeakerRecord {
  id: number;
  communityId: number;
  name: string;
  birthDate: string | null;
  birthplaceId: number | null;
  affiliation: string | null;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface PublicStoryAttachmentRecord {
  id: number;
  storyId: number;
  fileId: string;
  role: 'story_media';
  ordinal: number;
  mimeType: string;
  byteSize: number;
  originalName: string;
}

/**
 * The interview place of a story (#494). Every caller who can read the story
 * gets its name; the record itself only a caller who may open the place: an
 * own-community editor or admin, or anybody the place is readable for through
 * a story place.
 */
export interface InterviewLocationRecord {
  name: string;
  /** Null for a caller who gets the name only. */
  place: PublicPlaceRecord | null;
}

export interface PublicPlaceMediaRecord {
  placeId: number;
  fileId: string;
  role: 'place_photo' | 'place_name_audio';
  ordinal: number;
}

export interface PublicSpeakerPhotoRecord {
  speakerId: number;
  fileId: string;
}

export interface PublicExternalMediaLinkRecord {
  id: number;
  storyId: number;
  url: string;
  ordinal: number;
  createdAt: Date;
}

export interface PublicMediaFileRecord {
  id: string;
  communityId: number;
  storageKey: string;
  mimeType: string;
  byteSize: number;
  originalName: string;
}

export interface PublicStoriesPageResult {
  community: PublicCommunityRow;
  total: number;
  stories: PublicStoryRecord[];
  points: ExplorePlaceRow[];
  placesByStoryId: Map<number, PublicPlaceRecord[]>;
  speakersByStoryId: Map<number, PublicSpeakerRecord[]>;
  interviewLocationsById: Map<number, InterviewLocationRecord>;
  interviewersById: Map<number, PublicSpeakerRecord>;
  birthplacesById: Map<number, PublicPlaceRecord>;
  speakerPhotosBySpeakerId: Map<number, string>;
  attachmentsByStoryId: Map<number, PublicStoryAttachmentRecord[]>;
  externalLinksByStoryId: Map<number, PublicExternalMediaLinkRecord[]>;
}

export interface PublicStoryDetailResult {
  community: PublicCommunityRow;
  story: PublicStoryRecord;
  places: PublicPlaceRecord[];
  points: ExplorePlaceRow[];
  speakers: PublicSpeakerRecord[];
  interviewLocation: InterviewLocationRecord | null;
  interviewer: PublicSpeakerRecord | null;
  birthplacesById: Map<number, PublicPlaceRecord>;
  speakerPhotosBySpeakerId: Map<number, string>;
  attachments: PublicStoryAttachmentRecord[];
  externalLinks: PublicExternalMediaLinkRecord[];
}

export interface PublicPlacesPageResult {
  community: PublicCommunityRow;
  total: number;
  places: PublicPlaceRecord[];
  photosByPlaceId: Map<number, string[]>;
  /** Stored MIME type per place photo file id. */
  photoMimeByFileId: Map<string, string>;
  placenameAudioByPlaceId: Map<number, string>;
}

export interface PublicPlaceDetailResult {
  community: PublicCommunityRow;
  place: PublicPlaceRecord;
  photos: string[];
  photoMimeByFileId: Map<string, string>;
  placenameAudioFileId: string | null;
}

export interface PublicSpeakersPageResult {
  community: PublicCommunityRow;
  total: number;
  speakers: PublicSpeakerRecord[];
  birthplacesById: Map<number, PublicPlaceRecord>;
  photosBySpeakerId: Map<number, string>;
}

export interface PublicSpeakerDetailResult {
  community: PublicCommunityRow;
  speaker: PublicSpeakerRecord;
  birthplace: PublicPlaceRecord | null;
  photoFileId: string | null;
}

function chunkValues<T>(values: readonly T[], size = IN_CHUNK_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += size) {
    chunks.push(values.slice(i, i + size));
  }
  return chunks;
}

function sanitizePlainTextForSearch(raw: string | null): string {
  if (raw === null) {
    return '';
  }
  try {
    return descriptionPlainText(sanitizeDescriptionForMigration(raw).html);
  } catch {
    return '';
  }
}

/** Stored plain text; `description` is only read for rows without it. */
interface SearchableDescription {
  description: string | null;
  descriptionPlain: string | null;
}

function searchableText(row: SearchableDescription): string {
  return row.descriptionPlain ?? sanitizePlainTextForSearch(row.description);
}

function storyMatchesNeedle(
  row: SearchableDescription & { title: string; topic: string | null },
  needleKey: string
): boolean {
  if (containsNormalizedKey(row.title, needleKey)) {
    return true;
  }
  const plain = searchableText(row);
  if (plain !== '' && containsNormalizedKey(plain, needleKey)) {
    return true;
  }
  if (row.topic !== null && containsNormalizedKey(row.topic, needleKey)) {
    return true;
  }
  return false;
}

/** Trimmed, normalized search needle; `null` means no search filter. */
function searchNeedleKey(search: string | undefined): string | null {
  const trimmed = search?.trim();
  return trimmed ? normalizeSearchText(trimmed) : null;
}

function placeMatchesNeedle(
  row: SearchableDescription & {
    name: string;
    region: string | null;
    typeOfPlace: string | null;
  },
  needleKey: string
): boolean {
  return [row.name, searchableText(row), row.region, row.typeOfPlace].some(
    (value) => value !== null && containsNormalizedKey(value, needleKey)
  );
}

function speakerMatchesNeedle(
  row: { name: string; affiliation: string | null },
  needleKey: string
): boolean {
  return [row.name, row.affiliation].some(
    (value) => value !== null && containsNormalizedKey(value, needleKey)
  );
}

/** `description` where no plain text is stored, otherwise NULL. */
function unstoredDescription(table: {
  description: AnyColumn;
  descriptionPlain: AnyColumn;
}): SQL<string | null> {
  return sql<
    string | null
  >`CASE WHEN ${table.descriptionPlain} IS NULL THEN ${table.description} END`;
}

// Search matches slim rows in application code and loads full rows for the
// requested page only. No SQL prefilter: LIKE cannot reproduce the NFC and
// Unicode case rules on every backend.

interface StoryCandidate extends SearchableDescription {
  id: number;
  title: string;
  topic: string | null;
}

interface PlaceCandidate extends SearchableDescription {
  id: number;
  name: string;
  region: string | null;
  typeOfPlace: string | null;
}

interface SpeakerCandidate {
  id: number;
  name: string;
  affiliation: string | null;
}

/**
 * Scan candidates in id-keyset batches, holding one batch of text at a time
 * and keeping only the matching ids.
 */
async function scanMatchingIds<C extends { id: number }>(
  loadBatch: (afterId: number, limit: number) => Promise<C[]>,
  matches: (row: C) => boolean
): Promise<number[]> {
  const ids: number[] = [];
  let afterId = 0;
  for (;;) {
    const batch = await loadBatch(afterId, SCAN_BATCH_SIZE);
    for (const row of batch) {
      if (matches(row)) ids.push(row.id);
    }
    if (batch.length < SCAN_BATCH_SIZE) return ids;
    afterId = batch[batch.length - 1]!.id;
  }
}

/** Load full rows for one page of ids, keeping the ids' order. */
async function loadInOrder<F extends { id: number }>(
  ids: number[],
  loadRows: (chunk: number[]) => Promise<F[]>
): Promise<F[]> {
  const byId = new Map<number, F>();
  for (const chunk of chunkValues(ids, PAGE_CHUNK_SIZE)) {
    for (const row of await loadRows(chunk)) {
      byId.set(row.id, row);
    }
  }
  return ids.flatMap((id) => byId.get(id) ?? []);
}

function boundingBoxClauses(
  places: DialectTables['places'],
  bounds: CommunityBoundingBox
): SQL[] {
  const clauses: SQL[] = [
    validPointCoordinatesCondition(places),
    gte(places.latitude, bounds.south),
    lte(places.latitude, bounds.north),
  ];
  if (bounds.west > bounds.east) {
    clauses.push(
      or(
        gte(places.longitude, bounds.west),
        lte(places.longitude, bounds.east)
      )!
    );
  } else {
    clauses.push(
      and(
        gte(places.longitude, bounds.west),
        lte(places.longitude, bounds.east)
      )!
    );
  }
  return clauses;
}

export class PublicContentRepository {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly database: any;
  private readonly tables: DialectTables;
  private readonly communityMedia: typeof communityMediaSqlite;
  private readonly communitiesRepo: PublicCommunitiesRepository;

  constructor(
    database: Database | DrizzleD1Database,
    communitiesRepo?: PublicCommunitiesRepository
  ) {
    this.database = database;
    this.tables = tablesFor(this.database);
    this.communityMedia = (
      dialectOf(this.database) === 'postgresql'
        ? communityMediaPg
        : communityMediaSqlite
    ) as typeof communityMediaSqlite;
    this.communitiesRepo =
      communitiesRepo ?? new PublicCommunitiesRepository(database);
  }

  get explore() {
    return this.communitiesRepo.explore;
  }

  /**
   * Place predicate matching §6.4a `with readable stories`:
   * delegates to shared `readablePlaceCondition` in `public-visibility.ts`.
   */
  private placeReadableConditions(
    communityId: number,
    viewer: ReadRuleViewer = ANON_PUBLIC,
    placeTable: DialectTables['places'] = this.tables.places
  ): SQL {
    return readablePlaceConditionForViewer(
      this.database,
      this.tables,
      communityId,
      viewer,
      placeTable
    );
  }

  /**
   * Speaker predicate matching §6.4a `with readable stories`:
   * delegates to shared `readableSpeakerConditionForViewer` in `public-visibility.ts`.
   */
  private speakerReadableConditions(
    communityId: number,
    viewer: ReadRuleViewer = ANON_PUBLIC,
    speakerTable: DialectTables['speakers'] = this.tables.speakers
  ): SQL {
    return readableSpeakerConditionForViewer(
      this.database,
      this.tables,
      communityId,
      viewer,
      speakerTable
    );
  }

  /**
   * Build story filter WHERE clauses.
   *
   * Uses aliased `places` / `speakers` tables inside EXISTS subqueries so outer
   * queries on `places` (e.g. map points) cannot suffer table-name shadowing, and
   * binds every filter value ONCE per clause to stay well below D1's 100-param
   * limit.
   */
  private buildStoryConditions(
    communityId: number,
    query: PublicStoriesQuery,
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): SQL {
    const conditions: SQL[] = [
      storyConditionForViewer(this.tables.stories, communityId, viewer),
    ];
    const filterPlaces = aliasedTable(this.tables.places, 'story_filter_place');
    const filterSpeakers = aliasedTable(
      this.tables.speakers,
      'story_filter_speaker'
    );

    // Only a `StoryPlace` edge associates a place with a story (#494): a
    // story's interview place selects no story, for an editor or an admin too.
    const placePred = (placeClause: SQL): SQL => {
      const viaEdge = exists(
        this.database
          .select({ one: sql`1` })
          .from(this.tables.storyPlaces)
          .where(
            and(
              eq(this.tables.storyPlaces.communityId, communityId),
              eq(this.tables.storyPlaces.storyId, this.tables.stories.id),
              eq(this.tables.storyPlaces.placeId, filterPlaces.id)
            )
          )
      );
      return exists(
        this.database
          .select({ one: sql`1` })
          .from(filterPlaces)
          .where(
            and(
              placeBaseConditionForViewer(filterPlaces, communityId, viewer),
              placeClause,
              viaEdge
            )
          )
      );
    };

    const speakerPred = (speakerClause: SQL): SQL => {
      const viaEdge = exists(
        this.database
          .select({ one: sql`1` })
          .from(this.tables.storySpeakers)
          .where(
            and(
              eq(this.tables.storySpeakers.communityId, communityId),
              eq(this.tables.storySpeakers.storyId, this.tables.stories.id),
              eq(this.tables.storySpeakers.speakerId, filterSpeakers.id)
            )
          )
      );
      return exists(
        this.database
          .select({ one: sql`1` })
          .from(filterSpeakers)
          .where(
            and(
              speakerBaseConditionForViewer(
                filterSpeakers,
                communityId,
                viewer
              ),
              speakerClause,
              or(
                eq(filterSpeakers.id, this.tables.stories.interviewerId),
                viaEdge
              )
            )
          )
      );
    };

    if (query.place?.length) {
      conditions.push(placePred(inArray(filterPlaces.id, query.place)));
    }
    if (query.region?.length) {
      conditions.push(placePred(inArray(filterPlaces.region, query.region)));
    }
    if (query.typeOfPlace?.length) {
      conditions.push(
        placePred(inArray(filterPlaces.typeOfPlace, query.typeOfPlace))
      );
    }
    if (query.topic?.length) {
      const normalized = Array.from(
        new Set(query.topic.map((t) => deriveTopicNormalized(t)))
      ).filter((t): t is string => t !== null && t.length > 0);
      if (normalized.length === 0) {
        conditions.push(sql`1 = 0`);
      } else {
        conditions.push(
          inArray(this.tables.stories.topicNormalized, normalized)
        );
      }
    }
    if (query.language?.length) {
      conditions.push(inArray(this.tables.stories.language, query.language));
    }
    if (query.speaker?.length) {
      conditions.push(speakerPred(inArray(filterSpeakers.id, query.speaker)));
    }
    if (query.affiliation?.length) {
      conditions.push(
        speakerPred(inArray(filterSpeakers.affiliation, query.affiliation))
      );
    }

    return and(...conditions)!;
  }

  private storyOrderClauses(sort: PublicStorySort): SQL[] {
    const dialect = dialectOf(this.database);
    if (sort === 'title_asc') {
      return orderText(
        dialect,
        this.tables.stories.title,
        this.tables.stories.id,
        'asc'
      );
    }
    if (sort === 'title_desc') {
      return orderText(
        dialect,
        this.tables.stories.title,
        this.tables.stories.id,
        'desc'
      );
    }
    return [desc(this.tables.stories.createdAt), desc(this.tables.stories.id)];
  }

  async listStories(
    slug: string,
    query: PublicStoriesQuery
  ): Promise<PublicStoriesPageResult | null> {
    const community = await this.explore.publicCommunityBySlug(slug);
    if (!community) {
      return null;
    }
    return this.listStoriesInCommunity(community, query, ANON_PUBLIC);
  }

  async listStoriesInCommunity(
    community: PublicCommunityRow,
    query: CommunityStoriesQuery,
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<PublicStoriesPageResult> {
    const whereClause = this.buildStoryConditions(community.id, query, viewer);
    const needleKey = searchNeedleKey(query.search);

    let total: number;
    let stories: PublicStoryRecord[];
    let points: ExplorePlaceRow[];

    if (needleKey === null) {
      // Materialise the filtered readable story IDs once per query so D1 never
      // exceeds its 100 bound-parameter cap even when every filter is full.
      const filteredStories = this.database
        .$with('filtered_stories')
        .as(
          this.database
            .select({ id: this.tables.stories.id })
            .from(this.tables.stories)
            .where(whereClause)
        );

      const [totalRow] = await this.database
        .with(filteredStories)
        .select({ total: count() })
        .from(filteredStories);
      total = Number(totalRow?.total ?? 0);

      stories = await this.database
        .with(filteredStories)
        .select({
          id: this.tables.stories.id,
          communityId: this.tables.stories.communityId,
          title: this.tables.stories.title,
          description: this.tables.stories.description,
          descriptionPlain: this.tables.stories.descriptionPlain,
          topic: this.tables.stories.topic,
          language: this.tables.stories.language,
          privacyLevel: this.tables.stories.privacyLevel,
          isRestricted: this.tables.stories.isRestricted,
          dateInterviewed: this.tables.stories.dateInterviewed,
          interviewLocationId: this.tables.stories.interviewLocationId,
          interviewerId: this.tables.stories.interviewerId,
          createdAt: this.tables.stories.createdAt,
          updatedAt: this.tables.stories.updatedAt,
        })
        .from(this.tables.stories)
        .innerJoin(
          filteredStories,
          eq(this.tables.stories.id, filteredStories.id)
        )
        .orderBy(...this.storyOrderClauses(query.sort))
        .limit(query.limit)
        .offset(query.offset);

      // Points are the story places of the listed stories (#494): the place
      // where an interview was held is on no map.
      const pointPlace = aliasedTable(this.tables.places, 'story_list_point');
      const pointViaEdge = exists(
        this.database
          .select({ one: sql`1` })
          .from(this.tables.storyPlaces)
          .innerJoin(
            filteredStories,
            eq(this.tables.storyPlaces.storyId, filteredStories.id)
          )
          .where(
            and(
              eq(this.tables.storyPlaces.communityId, community.id),
              eq(this.tables.storyPlaces.placeId, pointPlace.id)
            )
          )
      );

      const rawPoints: Array<{
        id: number;
        name: string;
        typeOfPlace: string | null;
        description: string | null;
        region: string | null;
        latitude: number | null;
        longitude: number | null;
      }> =
        total === 0
          ? []
          : await this.database
              .with(filteredStories)
              .select({
                id: pointPlace.id,
                name: pointPlace.name,
                typeOfPlace: pointPlace.typeOfPlace,
                description: pointPlace.description,
                region: pointPlace.region,
                latitude: pointPlace.latitude,
                longitude: pointPlace.longitude,
              })
              .from(pointPlace)
              .where(
                and(
                  placeBaseConditionForViewer(pointPlace, community.id, viewer),
                  validPointCoordinatesCondition(pointPlace),
                  pointViaEdge
                )
              )
              .orderBy(asc(pointPlace.id))
              .limit(MAX_POINTS);

      points = rawPoints.filter((row): row is ExplorePlaceRow =>
        isValidCoordinates(row.latitude, row.longitude)
      );
    } else {
      const candidates: StoryCandidate[] = await this.database
        .select({
          id: this.tables.stories.id,
          title: this.tables.stories.title,
          description: unstoredDescription(this.tables.stories),
          descriptionPlain: this.tables.stories.descriptionPlain,
          topic: this.tables.stories.topic,
        })
        .from(this.tables.stories)
        .where(whereClause)
        .orderBy(...this.storyOrderClauses(query.sort));

      const matched = candidates.filter((row) =>
        storyMatchesNeedle(row, needleKey)
      );
      total = matched.length;
      stories = await loadInOrder(
        matched
          .slice(query.offset, query.offset + query.limit)
          .map((row) => row.id),
        (ids): Promise<PublicStoryRecord[]> =>
          this.database
            .select({
              id: this.tables.stories.id,
              communityId: this.tables.stories.communityId,
              title: this.tables.stories.title,
              description: this.tables.stories.description,
              descriptionPlain: this.tables.stories.descriptionPlain,
              topic: this.tables.stories.topic,
              language: this.tables.stories.language,
              privacyLevel: this.tables.stories.privacyLevel,
              isRestricted: this.tables.stories.isRestricted,
              dateInterviewed: this.tables.stories.dateInterviewed,
              interviewLocationId: this.tables.stories.interviewLocationId,
              interviewerId: this.tables.stories.interviewerId,
              createdAt: this.tables.stories.createdAt,
              updatedAt: this.tables.stories.updatedAt,
            })
            .from(this.tables.stories)
            .where(
              and(
                storyConditionForViewer(
                  this.tables.stories,
                  community.id,
                  viewer
                ),
                inArray(this.tables.stories.id, ids)
              )
            )
      );

      if (total === 0) {
        points = [];
      } else {
        // Story places of the matching stories only (#494).
        const pointPlaceIds = new Set<number>();
        for (const chunk of chunkValues(matched.map((row) => row.id))) {
          const edgeRows: Array<{ placeId: number }> = await this.database
            .select({ placeId: this.tables.storyPlaces.placeId })
            .from(this.tables.storyPlaces)
            .where(
              and(
                eq(this.tables.storyPlaces.communityId, community.id),
                inArray(this.tables.storyPlaces.storyId, chunk)
              )
            );
          for (const edge of edgeRows) {
            pointPlaceIds.add(edge.placeId);
          }
        }
        const collectedPoints: ExplorePlaceRow[] = [];
        for (const chunk of chunkValues(Array.from(pointPlaceIds))) {
          const rows: Array<{
            id: number;
            name: string;
            typeOfPlace: string | null;
            description: string | null;
            region: string | null;
            latitude: number | null;
            longitude: number | null;
          }> = await this.database
            .select({
              id: this.tables.places.id,
              name: this.tables.places.name,
              typeOfPlace: this.tables.places.typeOfPlace,
              description: this.tables.places.description,
              region: this.tables.places.region,
              latitude: this.tables.places.latitude,
              longitude: this.tables.places.longitude,
            })
            .from(this.tables.places)
            .where(
              and(
                placeBaseConditionForViewer(
                  this.tables.places,
                  community.id,
                  viewer
                ),
                validPointCoordinatesCondition(this.tables.places),
                inArray(this.tables.places.id, chunk)
              )
            );
          for (const row of rows) {
            if (isValidCoordinates(row.latitude, row.longitude)) {
              collectedPoints.push({
                id: row.id,
                name: row.name,
                typeOfPlace: row.typeOfPlace,
                description: row.description,
                region: row.region,
                latitude: row.latitude,
                longitude: row.longitude!,
              });
            }
          }
        }
        collectedPoints.sort((a, b) => a.id - b.id);
        points = collectedPoints.slice(0, MAX_POINTS);
      }
    }

    const storyIds = stories.map((story) => story.id);
    const placesByStoryId = await this.loadStoryPlacesMap(
      community.id,
      storyIds,
      viewer
    );
    const speakersByStoryId = await this.loadStorySpeakersMap(
      community.id,
      storyIds,
      viewer
    );

    const interviewLocationIds = Array.from(
      new Set(
        stories
          .map((story) => story.interviewLocationId)
          .filter((id): id is number => id !== null)
      )
    );
    const interviewLocationsById = await this.loadInterviewLocationsById(
      community.id,
      interviewLocationIds,
      viewer
    );

    const interviewerIds = Array.from(
      new Set(
        stories
          .map((story) => story.interviewerId)
          .filter((id): id is number => id !== null)
      )
    );
    const interviewersById = await this.loadActiveSpeakersById(
      community.id,
      interviewerIds,
      viewer
    );

    const allSpeakers: PublicSpeakerRecord[] = [
      ...Array.from(speakersByStoryId.values()).flat(),
      ...Array.from(interviewersById.values()),
    ];
    const birthplacesById = await this.loadReadableBirthplacesMap(
      community.id,
      allSpeakers,
      viewer
    );
    const speakerPhotosBySpeakerId = await this.loadSpeakerPhotosMap(
      community.id,
      allSpeakers.map((s) => s.id),
      viewer
    );
    const attachmentsByStoryId = await this.loadStoryAttachmentsMap(
      community.id,
      storyIds,
      viewer
    );
    const externalLinksByStoryId = await this.loadStoryExternalLinksMap(
      community.id,
      storyIds
    );

    return {
      community,
      total,
      stories,
      points,
      placesByStoryId,
      speakersByStoryId,
      interviewLocationsById,
      interviewersById,
      birthplacesById,
      speakerPhotosBySpeakerId,
      attachmentsByStoryId,
      externalLinksByStoryId,
    };
  }

  async getStoryById(
    slug: string,
    storyId: number
  ): Promise<PublicStoryDetailResult | null> {
    const community = await this.explore.publicCommunityBySlug(slug);
    if (!community) {
      return null;
    }
    return this.getStoryByIdInCommunity(community, storyId, ANON_PUBLIC);
  }

  async getStoryByIdInCommunity(
    community: PublicCommunityRow,
    storyId: number,
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<PublicStoryDetailResult | null> {
    const [story] = await this.database
      .select({
        id: this.tables.stories.id,
        communityId: this.tables.stories.communityId,
        title: this.tables.stories.title,
        description: this.tables.stories.description,
        descriptionPlain: this.tables.stories.descriptionPlain,
        topic: this.tables.stories.topic,
        language: this.tables.stories.language,
        privacyLevel: this.tables.stories.privacyLevel,
        isRestricted: this.tables.stories.isRestricted,
        dateInterviewed: this.tables.stories.dateInterviewed,
        interviewLocationId: this.tables.stories.interviewLocationId,
        interviewerId: this.tables.stories.interviewerId,
        createdAt: this.tables.stories.createdAt,
        updatedAt: this.tables.stories.updatedAt,
      })
      .from(this.tables.stories)
      .where(
        and(
          storyConditionForViewer(this.tables.stories, community.id, viewer),
          eq(this.tables.stories.id, storyId)
        )
      )
      .limit(1);

    if (!story) {
      return null;
    }

    const placesMap = await this.loadStoryPlacesMap(
      community.id,
      [story.id],
      viewer
    );
    const places = placesMap.get(story.id) ?? [];

    const speakersMap = await this.loadStorySpeakersMap(
      community.id,
      [story.id],
      viewer
    );
    const speakers = speakersMap.get(story.id) ?? [];

    const interviewLocationsById =
      story.interviewLocationId !== null
        ? await this.loadInterviewLocationsById(
            community.id,
            [story.interviewLocationId],
            viewer
          )
        : new Map<number, InterviewLocationRecord>();
    const interviewLocation =
      story.interviewLocationId !== null
        ? (interviewLocationsById.get(story.interviewLocationId) ?? null)
        : null;

    const interviewersById =
      story.interviewerId !== null
        ? await this.loadActiveSpeakersById(
            community.id,
            [story.interviewerId],
            viewer
          )
        : new Map<number, PublicSpeakerRecord>();
    const interviewer =
      story.interviewerId !== null
        ? (interviewersById.get(story.interviewerId) ?? null)
        : null;

    const allSpeakers = interviewer ? [...speakers, interviewer] : speakers;
    const birthplacesById = await this.loadReadableBirthplacesMap(
      community.id,
      allSpeakers,
      viewer
    );
    const speakerPhotosBySpeakerId = await this.loadSpeakerPhotosMap(
      community.id,
      allSpeakers.map((s) => s.id),
      viewer
    );

    const attachmentsMap = await this.loadStoryAttachmentsMap(
      community.id,
      [story.id],
      viewer
    );
    const externalLinksMap = await this.loadStoryExternalLinksMap(
      community.id,
      [story.id]
    );

    // Points are the story places of the story (#494): the place where the
    // interview was held is on no map.
    const candidatePointPlaces = new Map<number, PublicPlaceRecord>();
    for (const place of places) {
      candidatePointPlaces.set(place.id, place);
    }
    const points: ExplorePlaceRow[] = Array.from(candidatePointPlaces.values())
      .sort((a, b) => a.id - b.id)
      .filter(
        (
          place
        ): place is PublicPlaceRecord & {
          latitude: number;
          longitude: number;
        } => isValidCoordinates(place.latitude, place.longitude)
      )
      .slice(0, MAX_POINTS);

    return {
      community,
      story,
      places,
      points,
      speakers,
      interviewLocation,
      interviewer,
      birthplacesById,
      speakerPhotosBySpeakerId,
      attachments: attachmentsMap.get(story.id) ?? [],
      externalLinks: externalLinksMap.get(story.id) ?? [],
    };
  }

  async listPlaces(
    slug: string,
    query: CommunityPlacesQuery
  ): Promise<PublicPlacesPageResult | null> {
    const community = await this.explore.publicCommunityBySlug(slug);
    if (!community) {
      return null;
    }
    return this.listPlacesInCommunity(community, query, ANON_PUBLIC);
  }

  async listPlacesInCommunity(
    community: PublicCommunityRow,
    query: CommunityPlacesQuery,
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<PublicPlacesPageResult> {
    const clauses: SQL[] = [this.placeReadableConditions(community.id, viewer)];
    if (query.bbox) {
      clauses.push(...boundingBoxClauses(this.tables.places, query.bbox));
    }
    if (query.near) {
      const { latitude, longitude, radiusKm } = query.near;
      const box = SpatialUtils.calculateBoundingBox(
        latitude,
        longitude,
        radiusKm
      );
      clauses.push(validPointCoordinatesCondition(this.tables.places));
      clauses.push(gte(this.tables.places.latitude, box.south));
      clauses.push(lte(this.tables.places.latitude, box.north));
      if (!box.includesAllLongitudes) {
        clauses.push(
          box.crossesAntimeridian
            ? or(
                gte(this.tables.places.longitude, box.west),
                lte(this.tables.places.longitude, box.east)
              )!
            : and(
                gte(this.tables.places.longitude, box.west),
                lte(this.tables.places.longitude, box.east)
              )!
        );
      }
      // Exact radius predicate in SQL: the bbox above only prefilters, and
      // distance filtering, ordering and paging stay in the database
      // (#192 S22). Id order is the established list order and is kept.
      clauses.push(
        lte(
          haversineTerm(
            this.tables.places.latitude,
            this.tables.places.longitude,
            latitude,
            longitude
          ),
          haversineRadiusThreshold(radiusKm * 1000)
        )
      );
    }

    const whereClause = and(...clauses)!;
    const needleKey = searchNeedleKey(query.search);
    const selectRows = (where: SQL) =>
      this.database
        .select({
          id: this.tables.places.id,
          communityId: this.tables.places.communityId,
          name: this.tables.places.name,
          description: this.tables.places.description,
          typeOfPlace: this.tables.places.typeOfPlace,
          region: this.tables.places.region,
          latitude: this.tables.places.latitude,
          longitude: this.tables.places.longitude,
          createdAt: this.tables.places.createdAt,
          updatedAt: this.tables.places.updatedAt,
        })
        .from(this.tables.places)
        .where(where)
        .orderBy(asc(this.tables.places.id));

    let total: number;
    let places: PublicPlaceRecord[];
    if (needleKey === null) {
      const [totalRow] = await this.database
        .select({ total: count() })
        .from(this.tables.places)
        .where(whereClause);
      total = Number(totalRow?.total ?? 0);
      places = await selectRows(whereClause)
        .limit(query.limit)
        .offset(query.offset);
    } else {
      // Matched in application code (as story search) over readable rows only,
      // so totals never count a hidden place.
      const matchedIds = await scanMatchingIds(
        (afterId, limit): Promise<PlaceCandidate[]> =>
          this.database
            .select({
              id: this.tables.places.id,
              name: this.tables.places.name,
              description: unstoredDescription(this.tables.places),
              descriptionPlain: this.tables.places.descriptionPlain,
              region: this.tables.places.region,
              typeOfPlace: this.tables.places.typeOfPlace,
            })
            .from(this.tables.places)
            .where(and(whereClause, gt(this.tables.places.id, afterId)))
            .orderBy(asc(this.tables.places.id))
            .limit(limit),
        (row) => placeMatchesNeedle(row, needleKey)
      );
      total = matchedIds.length;
      places = await loadInOrder(
        matchedIds.slice(query.offset, query.offset + query.limit),
        (ids): Promise<PublicPlaceRecord[]> =>
          selectRows(
            and(
              this.placeReadableConditions(community.id, viewer),
              inArray(this.tables.places.id, ids)
            )!
          )
      );
    }

    const { photosByPlaceId, photoMimeByFileId, placenameAudioByPlaceId } =
      await this.loadPlaceMediaMaps(
        community.id,
        places.map((p) => p.id),
        viewer
      );

    return {
      community,
      total,
      places,
      photosByPlaceId,
      photoMimeByFileId,
      placenameAudioByPlaceId,
    };
  }

  async getPlaceById(
    slug: string,
    placeId: number
  ): Promise<PublicPlaceDetailResult | null> {
    const community = await this.explore.publicCommunityBySlug(slug);
    if (!community) {
      return null;
    }
    return this.getPlaceByIdInCommunity(community, placeId, ANON_PUBLIC);
  }

  async getPlaceByIdInCommunity(
    community: PublicCommunityRow,
    placeId: number,
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<PublicPlaceDetailResult | null> {
    const [place] = await this.database
      .select({
        id: this.tables.places.id,
        communityId: this.tables.places.communityId,
        name: this.tables.places.name,
        description: this.tables.places.description,
        typeOfPlace: this.tables.places.typeOfPlace,
        region: this.tables.places.region,
        latitude: this.tables.places.latitude,
        longitude: this.tables.places.longitude,
        createdAt: this.tables.places.createdAt,
        updatedAt: this.tables.places.updatedAt,
      })
      .from(this.tables.places)
      .where(
        and(
          this.placeReadableConditions(community.id, viewer),
          eq(this.tables.places.id, placeId)
        )
      )
      .limit(1);

    if (!place) {
      return null;
    }

    const { photosByPlaceId, photoMimeByFileId, placenameAudioByPlaceId } =
      await this.loadPlaceMediaMaps(community.id, [place.id], viewer);

    return {
      community,
      place,
      photos: photosByPlaceId.get(place.id) ?? [],
      photoMimeByFileId,
      placenameAudioFileId: placenameAudioByPlaceId.get(place.id) ?? null,
    };
  }

  async listSpeakers(
    slug: string,
    pagination: PublicPaginationQuery
  ): Promise<PublicSpeakersPageResult | null> {
    const community = await this.explore.publicCommunityBySlug(slug);
    if (!community) {
      return null;
    }
    return this.listSpeakersInCommunity(community, pagination, ANON_PUBLIC);
  }

  async listSpeakersInCommunity(
    community: PublicCommunityRow,
    pagination: CommunitySpeakersQuery,
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<PublicSpeakersPageResult> {
    const whereClause = this.speakerReadableConditions(community.id, viewer);
    const needleKey = searchNeedleKey(pagination.search);
    const selectRows = (where: SQL) =>
      this.database
        .select({
          id: this.tables.speakers.id,
          communityId: this.tables.speakers.communityId,
          name: this.tables.speakers.name,
          birthDate: this.tables.speakers.birthDate,
          birthplaceId: this.tables.speakers.birthplaceId,
          affiliation: this.tables.speakers.affiliation,
          isActive: this.tables.speakers.isActive,
          createdAt: this.tables.speakers.createdAt,
          updatedAt: this.tables.speakers.updatedAt,
        })
        .from(this.tables.speakers)
        .where(where)
        .orderBy(asc(this.tables.speakers.id));

    let total: number;
    let speakers: PublicSpeakerRecord[];
    if (needleKey === null) {
      const [totalRow] = await this.database
        .select({ total: count() })
        .from(this.tables.speakers)
        .where(whereClause);
      total = Number(totalRow?.total ?? 0);
      speakers = await selectRows(whereClause)
        .limit(pagination.limit)
        .offset(pagination.offset);
    } else {
      // Readable (active, role-visible) rows only, so totals never leak.
      const matchedIds = await scanMatchingIds(
        (afterId, limit): Promise<SpeakerCandidate[]> =>
          this.database
            .select({
              id: this.tables.speakers.id,
              name: this.tables.speakers.name,
              affiliation: this.tables.speakers.affiliation,
            })
            .from(this.tables.speakers)
            .where(and(whereClause, gt(this.tables.speakers.id, afterId)))
            .orderBy(asc(this.tables.speakers.id))
            .limit(limit),
        (row) => speakerMatchesNeedle(row, needleKey)
      );
      total = matchedIds.length;
      speakers = await loadInOrder(
        matchedIds.slice(
          pagination.offset,
          pagination.offset + pagination.limit
        ),
        (ids): Promise<PublicSpeakerRecord[]> =>
          selectRows(and(whereClause, inArray(this.tables.speakers.id, ids))!)
      );
    }

    const birthplacesById = await this.loadReadableBirthplacesMap(
      community.id,
      speakers,
      viewer
    );
    const photosBySpeakerId = await this.loadSpeakerPhotosMap(
      community.id,
      speakers.map((s) => s.id),
      viewer
    );

    return {
      community,
      total,
      speakers,
      birthplacesById,
      photosBySpeakerId,
    };
  }

  async getSpeakerById(
    slug: string,
    speakerId: number
  ): Promise<PublicSpeakerDetailResult | null> {
    const community = await this.explore.publicCommunityBySlug(slug);
    if (!community) {
      return null;
    }
    return this.getSpeakerByIdInCommunity(community, speakerId, ANON_PUBLIC);
  }

  async getSpeakerByIdInCommunity(
    community: PublicCommunityRow,
    speakerId: number,
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<PublicSpeakerDetailResult | null> {
    const [speaker] = await this.database
      .select({
        id: this.tables.speakers.id,
        communityId: this.tables.speakers.communityId,
        name: this.tables.speakers.name,
        birthDate: this.tables.speakers.birthDate,
        birthplaceId: this.tables.speakers.birthplaceId,
        affiliation: this.tables.speakers.affiliation,
        isActive: this.tables.speakers.isActive,
        createdAt: this.tables.speakers.createdAt,
        updatedAt: this.tables.speakers.updatedAt,
      })
      .from(this.tables.speakers)
      .where(
        and(
          this.speakerReadableConditions(community.id, viewer),
          eq(this.tables.speakers.id, speakerId)
        )
      )
      .limit(1);

    if (!speaker) {
      return null;
    }

    const birthplacesById = await this.loadReadableBirthplacesMap(
      community.id,
      [speaker],
      viewer
    );
    const photosBySpeakerId = await this.loadSpeakerPhotosMap(
      community.id,
      [speaker.id],
      viewer
    );

    return {
      community,
      speaker,
      birthplace:
        speaker.birthplaceId !== null
          ? (birthplacesById.get(speaker.birthplaceId) ?? null)
          : null,
      photoFileId: photosBySpeakerId.get(speaker.id) ?? null,
    };
  }

  async getAuthorizedPublicMediaFile(
    slug: string,
    fileId: string
  ): Promise<PublicMediaFileRecord | null> {
    if (!UUID_PATTERN.test(fileId)) {
      return null;
    }
    const community = await this.explore.publicCommunityBySlug(slug);
    if (!community) {
      return null;
    }

    const [fileRow] = await this.database
      .select({
        id: this.tables.files.id,
        communityId: this.tables.files.communityId,
        storageKey: this.tables.files.storageKey,
        path: this.tables.files.path,
        mimeType: this.tables.files.mimeType,
        byteSize: this.tables.files.byteSize,
        size: this.tables.files.size,
        originalName: this.tables.files.originalName,
      })
      .from(this.tables.files)
      .where(
        and(
          eq(this.tables.files.id, fileId),
          activeUnrestrictedFileCondition(this.tables.files, community.id),
          withdrawnSpeakerPhotoGate(this.database, this.tables, ANON_PUBLIC)
        )
      )
      .limit(1);

    if (!fileRow || fileRow.communityId !== community.id) {
      return null;
    }

    const resolved: PublicMediaFileRecord = {
      id: fileRow.id,
      communityId: fileRow.communityId,
      storageKey: fileRow.storageKey ?? fileRow.path,
      mimeType: fileRow.mimeType,
      byteSize: Number(fileRow.byteSize ?? fileRow.size),
      originalName: fileRow.originalName,
    };

    const [staticMapRow] = await this.database
      .select({ communityId: this.tables.communityMapConfigs.communityId })
      .from(this.tables.communityMapConfigs)
      .where(
        and(
          eq(this.tables.communityMapConfigs.communityId, community.id),
          eq(this.tables.communityMapConfigs.staticMapFileId, fileId)
        )
      )
      .limit(1);

    if (staticMapRow) {
      return resolved;
    }

    const attachmentRows = await this.database
      .select({
        ownerType: this.tables.attachments.ownerType,
        ownerId: this.tables.attachments.ownerId,
        role: this.tables.attachments.role,
      })
      .from(this.tables.attachments)
      .where(
        and(
          eq(this.tables.attachments.communityId, community.id),
          eq(this.tables.attachments.fileId, fileId)
        )
      );

    for (const att of attachmentRows) {
      if (
        PUBLIC_BRANDING_MEDIA_ALLOWED &&
        att.ownerType === 'community' &&
        att.ownerId === community.id &&
        (att.role === 'community_display_image' ||
          att.role === 'community_background_image' ||
          att.role === 'sponsor_logo')
      ) {
        return resolved;
      }

      if (
        PUBLIC_STORY_MEDIA_ALLOWED &&
        att.ownerType === 'story' &&
        att.role === 'story_media' &&
        att.ownerId !== null
      ) {
        const [storyRow] = await this.database
          .select({ id: this.tables.stories.id })
          .from(this.tables.stories)
          .where(
            and(
              publicStoryCondition(this.tables.stories, community.id),
              eq(this.tables.stories.id, att.ownerId)
            )
          )
          .limit(1);
        if (storyRow) {
          return resolved;
        }
      }

      if (
        PUBLIC_ASSOCIATED_MEDIA_ALLOWED &&
        att.ownerType === 'place' &&
        (att.role === 'place_photo' || att.role === 'place_name_audio') &&
        att.ownerId !== null
      ) {
        const [placeRow] = await this.database
          .select({ id: this.tables.places.id })
          .from(this.tables.places)
          .where(
            and(
              this.placeReadableConditions(community.id),
              eq(this.tables.places.id, att.ownerId)
            )
          )
          .limit(1);
        if (placeRow) {
          return resolved;
        }
      }

      if (
        PUBLIC_ASSOCIATED_MEDIA_ALLOWED &&
        att.ownerType === 'speaker' &&
        att.role === 'speaker_photo' &&
        att.ownerId !== null
      ) {
        const [speakerRow] = await this.database
          .select({ id: this.tables.speakers.id })
          .from(this.tables.speakers)
          .where(
            and(
              this.speakerReadableConditions(community.id),
              eq(this.tables.speakers.id, att.ownerId)
            )
          )
          .limit(1);
        if (speakerRow) {
          return resolved;
        }
      }
    }

    if (!PUBLIC_BRANDING_MEDIA_ALLOWED) {
      return null;
    }

    const [brandingFallback] = await this.database
      .select({ fileId: this.communityMedia.fileId })
      .from(this.communityMedia)
      .where(
        and(
          eq(this.communityMedia.communityId, community.id),
          eq(this.communityMedia.fileId, fileId),
          eq(this.communityMedia.kind, 'branding')
        )
      )
      .limit(1);

    return brandingFallback ? resolved : null;
  }

  private async loadStoryPlacesMap(
    communityId: number,
    storyIds: number[],
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<Map<number, PublicPlaceRecord[]>> {
    const result = new Map<number, PublicPlaceRecord[]>();
    if (storyIds.length === 0) {
      return result;
    }

    for (const chunk of chunkValues(storyIds)) {
      const rows = await this.database
        .select({
          storyId: this.tables.storyPlaces.storyId,
          id: this.tables.places.id,
          communityId: this.tables.places.communityId,
          name: this.tables.places.name,
          description: this.tables.places.description,
          typeOfPlace: this.tables.places.typeOfPlace,
          region: this.tables.places.region,
          latitude: this.tables.places.latitude,
          longitude: this.tables.places.longitude,
          createdAt: this.tables.places.createdAt,
          updatedAt: this.tables.places.updatedAt,
        })
        .from(this.tables.storyPlaces)
        .innerJoin(
          this.tables.places,
          eq(this.tables.storyPlaces.placeId, this.tables.places.id)
        )
        .where(
          and(
            eq(this.tables.storyPlaces.communityId, communityId),
            placeBaseConditionForViewer(
              this.tables.places,
              communityId,
              viewer
            ),
            inArray(this.tables.storyPlaces.storyId, chunk)
          )
        )
        .orderBy(
          asc(sql`COALESCE(${this.tables.storyPlaces.sortOrder}, 0)`),
          asc(this.tables.storyPlaces.id)
        );

      // The query gives deterministic (sortOrder, id) order. Stored rows keep
      // edge multiplicity, but the answer shows each place once (SPEC-V2 §6.3).
      for (const row of rows) {
        const list = result.get(row.storyId) ?? [];
        list.push({
          id: row.id,
          communityId: row.communityId,
          name: row.name,
          description: row.description,
          typeOfPlace: row.typeOfPlace,
          region: row.region,
          latitude: row.latitude,
          longitude: row.longitude,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        });
        result.set(row.storyId, list);
      }
      for (const [storyId, list] of result) {
        result.set(
          storyId,
          dedupeByKey(list, (place) => place.id)
        );
      }
    }

    return result;
  }

  private async loadStorySpeakersMap(
    communityId: number,
    storyIds: number[],
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<Map<number, PublicSpeakerRecord[]>> {
    const result = new Map<number, PublicSpeakerRecord[]>();
    if (storyIds.length === 0) {
      return result;
    }

    for (const chunk of chunkValues(storyIds)) {
      const rows = await this.database
        .select({
          storyId: this.tables.storySpeakers.storyId,
          id: this.tables.speakers.id,
          communityId: this.tables.speakers.communityId,
          name: this.tables.speakers.name,
          birthDate: this.tables.speakers.birthDate,
          birthplaceId: this.tables.speakers.birthplaceId,
          affiliation: this.tables.speakers.affiliation,
          isActive: this.tables.speakers.isActive,
          createdAt: this.tables.speakers.createdAt,
          updatedAt: this.tables.speakers.updatedAt,
        })
        .from(this.tables.storySpeakers)
        .innerJoin(
          this.tables.speakers,
          eq(this.tables.storySpeakers.speakerId, this.tables.speakers.id)
        )
        .where(
          and(
            eq(this.tables.storySpeakers.communityId, communityId),
            speakerBaseConditionForViewer(
              this.tables.speakers,
              communityId,
              viewer
            ),
            inArray(this.tables.storySpeakers.storyId, chunk)
          )
        )
        .orderBy(
          asc(sql`COALESCE(${this.tables.storySpeakers.sortOrder}, 0)`),
          asc(this.tables.storySpeakers.id)
        );

      // Preserve edge multiplicity and deterministic (sortOrder, id) order (SPEC-V2 §6.3).
      for (const row of rows) {
        const list = result.get(row.storyId) ?? [];
        list.push({
          id: row.id,
          communityId: row.communityId,
          name: row.name,
          birthDate: row.birthDate,
          birthplaceId: row.birthplaceId,
          affiliation: row.affiliation,
          isActive: row.isActive,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        });
        result.set(row.storyId, list);
      }
    }

    return result;
  }

  /**
   * Interview places by id (#494). A restricted place is absent, so the
   * story shows no interview place at all (#162). Every other place gives
   * its name; the record comes with it only when the caller may open the
   * place, which `readablePlaceConditionForViewer` decides: an own-community
   * editor or admin always, anybody else through a story place of a story
   * they can read.
   */
  private async loadInterviewLocationsById(
    communityId: number,
    placeIds: number[],
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<Map<number, InterviewLocationRecord>> {
    const result = new Map<number, InterviewLocationRecord>();
    if (placeIds.length === 0) {
      return result;
    }
    const places = this.tables.places;
    const openable = sql<number>`case when (${readablePlaceConditionForViewer(
      this.database,
      this.tables,
      communityId,
      viewer
    )}) then 1 else 0 end`;

    for (const chunk of chunkValues(Array.from(new Set(placeIds)))) {
      const rows = await this.database
        .select({
          id: places.id,
          communityId: places.communityId,
          name: places.name,
          description: places.description,
          typeOfPlace: places.typeOfPlace,
          region: places.region,
          latitude: places.latitude,
          longitude: places.longitude,
          createdAt: places.createdAt,
          updatedAt: places.updatedAt,
          openable,
        })
        .from(places)
        .where(
          and(
            placeBaseConditionForViewer(places, communityId, viewer),
            inArray(places.id, chunk)
          )
        );
      for (const { openable: mayOpen, ...place } of rows) {
        result.set(place.id, {
          name: place.name,
          place: Number(mayOpen) === 1 ? place : null,
        });
      }
    }

    return result;
  }

  async loadReadableBirthplacesMap(
    communityId: number,
    speakers: Pick<PublicSpeakerRecord, 'birthplaceId'>[],
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<Map<number, PublicPlaceRecord>> {
    const birthplaceIds = Array.from(
      new Set(
        speakers
          .map((speaker) => speaker.birthplaceId)
          .filter((id): id is number => id !== null)
      )
    );
    const result = new Map<number, PublicPlaceRecord>();
    if (birthplaceIds.length === 0) {
      return result;
    }

    for (const chunk of chunkValues(birthplaceIds)) {
      const rows = await this.database
        .select({
          id: this.tables.places.id,
          communityId: this.tables.places.communityId,
          name: this.tables.places.name,
          description: this.tables.places.description,
          typeOfPlace: this.tables.places.typeOfPlace,
          region: this.tables.places.region,
          latitude: this.tables.places.latitude,
          longitude: this.tables.places.longitude,
          createdAt: this.tables.places.createdAt,
          updatedAt: this.tables.places.updatedAt,
        })
        .from(this.tables.places)
        .where(
          and(
            this.placeReadableConditions(communityId, viewer),
            inArray(this.tables.places.id, chunk)
          )
        );
      for (const row of rows) {
        result.set(row.id, row);
      }
    }

    return result;
  }

  private async loadActiveSpeakersById(
    communityId: number,
    speakerIds: number[],
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<Map<number, PublicSpeakerRecord>> {
    const result = new Map<number, PublicSpeakerRecord>();
    if (speakerIds.length === 0) {
      return result;
    }

    for (const chunk of chunkValues(Array.from(new Set(speakerIds)))) {
      const rows = await this.database
        .select({
          id: this.tables.speakers.id,
          communityId: this.tables.speakers.communityId,
          name: this.tables.speakers.name,
          birthDate: this.tables.speakers.birthDate,
          birthplaceId: this.tables.speakers.birthplaceId,
          affiliation: this.tables.speakers.affiliation,
          isActive: this.tables.speakers.isActive,
          createdAt: this.tables.speakers.createdAt,
          updatedAt: this.tables.speakers.updatedAt,
        })
        .from(this.tables.speakers)
        .where(
          and(
            speakerBaseConditionForViewer(
              this.tables.speakers,
              communityId,
              viewer
            ),
            inArray(this.tables.speakers.id, chunk)
          )
        );
      for (const row of rows) {
        result.set(row.id, row);
      }
    }

    return result;
  }

  async loadStoryAttachmentsMap(
    communityId: number,
    storyIds: number[],
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<Map<number, PublicStoryAttachmentRecord[]>> {
    const result = new Map<number, PublicStoryAttachmentRecord[]>();
    if (!storyMediaAllowedForViewer(viewer) || storyIds.length === 0) {
      return result;
    }

    for (const chunk of chunkValues(storyIds)) {
      const rows = await this.database
        .select({
          id: this.tables.attachments.id,
          storyId: this.tables.attachments.ownerId,
          fileId: this.tables.files.id,
          ordinal: this.tables.attachments.ordinal,
          mimeType: this.tables.files.mimeType,
          byteSize: this.tables.files.byteSize,
          size: this.tables.files.size,
          originalName: this.tables.files.originalName,
        })
        .from(this.tables.attachments)
        .innerJoin(
          this.tables.files,
          eq(this.tables.attachments.fileId, this.tables.files.id)
        )
        .where(
          and(
            eq(this.tables.attachments.communityId, communityId),
            eq(this.tables.attachments.ownerType, 'story'),
            eq(this.tables.attachments.role, 'story_media'),
            activeUnrestrictedFileCondition(this.tables.files, communityId),
            withdrawnSpeakerPhotoGate(this.database, this.tables, viewer),
            inArray(this.tables.attachments.ownerId, chunk)
          )
        )
        .orderBy(
          asc(this.tables.attachments.ordinal),
          asc(this.tables.attachments.id)
        );

      for (const row of rows) {
        if (row.storyId === null) continue;
        const list = result.get(row.storyId) ?? [];
        list.push({
          id: row.id,
          storyId: row.storyId,
          fileId: row.fileId,
          role: 'story_media',
          ordinal: row.ordinal ?? 0,
          mimeType: row.mimeType,
          byteSize: Number(row.byteSize ?? row.size),
          originalName: row.originalName,
        });
        result.set(row.storyId, list);
      }
    }

    return result;
  }

  private async loadStoryExternalLinksMap(
    communityId: number,
    storyIds: number[]
  ): Promise<Map<number, PublicExternalMediaLinkRecord[]>> {
    const result = new Map<number, PublicExternalMediaLinkRecord[]>();
    if (storyIds.length === 0) {
      return result;
    }

    for (const chunk of chunkValues(storyIds)) {
      const rows = await this.database
        .select({
          id: this.tables.externalMediaLinks.id,
          storyId: this.tables.externalMediaLinks.storyId,
          url: this.tables.externalMediaLinks.url,
          ordinal: this.tables.externalMediaLinks.ordinal,
          createdAt: this.tables.externalMediaLinks.createdAt,
        })
        .from(this.tables.externalMediaLinks)
        .where(
          and(
            eq(this.tables.externalMediaLinks.communityId, communityId),
            inArray(this.tables.externalMediaLinks.storyId, chunk)
          )
        )
        .orderBy(
          asc(this.tables.externalMediaLinks.ordinal),
          asc(this.tables.externalMediaLinks.id)
        );

      for (const row of rows) {
        const list = result.get(row.storyId) ?? [];
        list.push(row);
        result.set(row.storyId, list);
      }
    }

    return result;
  }

  async loadPlaceMediaMaps(
    communityId: number,
    placeIds: number[],
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<{
    photosByPlaceId: Map<number, string[]>;
    photoMimeByFileId: Map<string, string>;
    placenameAudioByPlaceId: Map<number, string>;
  }> {
    const photosByPlaceId = new Map<number, string[]>();
    const photoMimeByFileId = new Map<string, string>();
    const placenameAudioByPlaceId = new Map<number, string>();
    if (!associatedMediaAllowedForViewer(viewer) || placeIds.length === 0) {
      return { photosByPlaceId, photoMimeByFileId, placenameAudioByPlaceId };
    }

    for (const chunk of chunkValues(Array.from(new Set(placeIds)))) {
      const rows = await this.database
        .select({
          placeId: this.tables.attachments.ownerId,
          fileId: this.tables.files.id,
          mimeType: this.tables.files.mimeType,
          role: this.tables.attachments.role,
          ordinal: this.tables.attachments.ordinal,
        })
        .from(this.tables.attachments)
        .innerJoin(
          this.tables.files,
          eq(this.tables.attachments.fileId, this.tables.files.id)
        )
        .where(
          and(
            eq(this.tables.attachments.communityId, communityId),
            eq(this.tables.attachments.ownerType, 'place'),
            inArray(this.tables.attachments.role, [
              'place_photo',
              'place_name_audio',
            ]),
            activeUnrestrictedFileCondition(this.tables.files, communityId),
            withdrawnSpeakerPhotoGate(this.database, this.tables, viewer),
            inArray(this.tables.attachments.ownerId, chunk)
          )
        )
        .orderBy(
          asc(this.tables.attachments.ordinal),
          asc(this.tables.attachments.id)
        );

      for (const row of rows) {
        if (row.placeId === null) continue;
        if (row.role === 'place_photo') {
          const list = photosByPlaceId.get(row.placeId) ?? [];
          list.push(row.fileId);
          photosByPlaceId.set(row.placeId, list);
          photoMimeByFileId.set(row.fileId, row.mimeType);
        } else if (
          row.role === 'place_name_audio' &&
          !placenameAudioByPlaceId.has(row.placeId)
        ) {
          placenameAudioByPlaceId.set(row.placeId, row.fileId);
        }
      }
    }

    return { photosByPlaceId, photoMimeByFileId, placenameAudioByPlaceId };
  }

  async loadSpeakerPhotosMap(
    communityId: number,
    speakerIds: number[],
    viewer: ReadRuleViewer = ANON_PUBLIC
  ): Promise<Map<number, string>> {
    const result = new Map<number, string>();
    if (!associatedMediaAllowedForViewer(viewer) || speakerIds.length === 0) {
      return result;
    }

    for (const chunk of chunkValues(Array.from(new Set(speakerIds)))) {
      const rows = await this.database
        .select({
          speakerId: this.tables.attachments.ownerId,
          fileId: this.tables.files.id,
        })
        .from(this.tables.attachments)
        .innerJoin(
          this.tables.files,
          eq(this.tables.attachments.fileId, this.tables.files.id)
        )
        .where(
          and(
            eq(this.tables.attachments.communityId, communityId),
            eq(this.tables.attachments.ownerType, 'speaker'),
            eq(this.tables.attachments.role, 'speaker_photo'),
            activeUnrestrictedFileCondition(this.tables.files, communityId),
            withdrawnSpeakerPhotoGate(this.database, this.tables, viewer),
            inArray(this.tables.attachments.ownerId, chunk)
          )
        )
        .orderBy(
          asc(this.tables.attachments.ordinal),
          asc(this.tables.attachments.id)
        );

      for (const row of rows) {
        if (row.speakerId !== null && !result.has(row.speakerId)) {
          result.set(row.speakerId, row.fileId);
        }
      }
    }

    return result;
  }
}
