/**
 * Shared public-surface visibility predicates for Slice 4 (`/v2/public/communities*`)
 * and Slice 5 (`/v2/public/communities/:slug/stories|places|speakers|media/*`).
 *
 * Driven directly by `readRuleOutcome` (`src/policy/read-rules.ts`) and
 * `canonical-state.ts` (`communityToPhysical`, `storyVisibilityToPhysical`,
 * `userStatusToPhysical`) so public community, story, place, speaker, and
 * attachment gates stay fail-closed and single-sourced across all public routes.
 */
import {
  aliasedTable,
  and,
  eq,
  exists,
  gte,
  inArray,
  isNull,
  lte,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type { DialectTables } from '../db/dialect.js';
import {
  communityStatusToPhysical,
  communityToPhysical,
  storyVisibilityToPhysical,
  userStatusToPhysical,
  type StoryVisibility,
} from '../policy/canonical-state.js';
import {
  readRuleOutcome,
  type AssociatedReadAssociation,
  type MediaReadAssociation,
  type ReadRuleViewer,
  type StoryReadAssociation,
} from '../policy/read-rules.js';

const ANON_PUBLIC: ReadRuleViewer = 'anonymous-public';
const ASSOCIATED_VIA_READABLE_STORY: AssociatedReadAssociation =
  'via-readable-story';
const MEDIA_COMMUNITY_BRANDING: MediaReadAssociation = 'community-branding';
const MEDIA_STORY_PUBLIC: MediaReadAssociation = 'story-media-public';
const MEDIA_PLACE_SPEAKER_READABLE: MediaReadAssociation =
  'place-speaker-media-via-readable-story';

export const PLACE_ASSOCIATED_ALLOWED =
  readRuleOutcome({
    resource: 'place',
    association: ASSOCIATED_VIA_READABLE_STORY,
    viewer: ANON_PUBLIC,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  }) === 'with-readable-stories';

export const SPEAKER_ASSOCIATED_ALLOWED =
  readRuleOutcome({
    resource: 'speaker',
    association: ASSOCIATED_VIA_READABLE_STORY,
    viewer: ANON_PUBLIC,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  }) === 'with-readable-stories';

export const PUBLIC_BRANDING_MEDIA_ALLOWED =
  readRuleOutcome({
    resource: 'media',
    association: MEDIA_COMMUNITY_BRANDING,
    viewer: ANON_PUBLIC,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  }) === 'visible';

export const PUBLIC_STORY_MEDIA_ALLOWED =
  readRuleOutcome({
    resource: 'media',
    association: MEDIA_STORY_PUBLIC,
    viewer: ANON_PUBLIC,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  }) === 'visible';

export const PUBLIC_ASSOCIATED_MEDIA_ALLOWED =
  readRuleOutcome({
    resource: 'media',
    association: MEDIA_PLACE_SPEAKER_READABLE,
    viewer: ANON_PUBLIC,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  }) === 'with-readable-stories';

const FAIL_CLOSED_SQL: SQL = sql`1 = 0`;

export type OwnCommunityReadViewer =
  'own-viewer' | 'own-member' | 'own-editor' | 'own-admin';

/** Map an authenticated session role to a `ReadRuleViewer` for own-community reads. */
export function ownCommunityViewerForRole(
  role: string
): OwnCommunityReadViewer | null {
  switch (role) {
    case 'viewer':
      return 'own-viewer';
    case 'member':
      return 'own-member';
    case 'editor':
      return 'own-editor';
    case 'admin':
      return 'own-admin';
    default:
      return null;
  }
}

const STORY_VISIBILITY_ASSOCIATIONS: ReadonlyArray<{
  visibility: StoryVisibility;
  association: StoryReadAssociation;
}> = [
  { visibility: 'public', association: 'audience-public' },
  { visibility: 'community', association: 'audience-community' },
  { visibility: 'editors', association: 'audience-editors' },
];

/** Canonical story visibilities permitted for `viewer` under `SPEC-V2` §6.4a. */
export function allowedStoryVisibilitiesForViewer(
  viewer: ReadRuleViewer
): StoryVisibility[] {
  const allowed: StoryVisibility[] = [];
  for (const entry of STORY_VISIBILITY_ASSOCIATIONS) {
    if (
      readRuleOutcome({
        resource: 'story',
        association: entry.association,
        viewer,
        privacyEvidence: 'clear',
        viewerIsOwner: false,
      }) === 'visible'
    ) {
      allowed.push(entry.visibility);
    }
  }
  return allowed;
}

export function isValidCoordinates(
  latitude: number | null,
  longitude: number | null
): latitude is number {
  return (
    latitude !== null &&
    longitude !== null &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= -90 &&
    latitude <= 90 &&
    longitude >= -180 &&
    longitude <= 180
  );
}

/** Active community gate derived from canonical state (Slice 6). */
export function activeCommunityCondition(
  communities: DialectTables['communities']
): SQL {
  return eq(communities.isActive, communityStatusToPhysical('active'));
}

/** Active + public community gate derived from canonical state. */
export function publicCommunityCondition(
  communities: DialectTables['communities']
): SQL {
  const { publicStories, isActive } = communityToPhysical({
    visibility: 'public',
    status: 'active',
  });
  return and(
    eq(communities.publicStories, publicStories),
    eq(communities.isActive, isActive)
  )!;
}

/** Role-parameterised readable story gate in `communityId` (SPEC-V2 §6.3, §6.4a, #162). */
export function storyConditionForViewer(
  stories: DialectTables['stories'],
  communityId: number,
  viewer: ReadRuleViewer
): SQL {
  const allowed = allowedStoryVisibilitiesForViewer(viewer);
  if (allowed.length === 0) {
    return FAIL_CLOSED_SQL;
  }
  const privacyLevels = allowed.map(
    (visibility) => storyVisibilityToPhysical(visibility).privacyLevel
  );
  return and(
    eq(stories.communityId, communityId),
    inArray(stories.privacyLevel, privacyLevels),
    eq(stories.isRestricted, false)
  )!;
}

/** Publicly readable story gate in `communityId` (SPEC-V2 §6.3, §6.4a, #162). */
export function publicStoryCondition(
  stories: DialectTables['stories'],
  communityId: number
): SQL {
  return storyConditionForViewer(stories, communityId, ANON_PUBLIC);
}

/** Role-parameterised same-community unrestricted place base gate (#162). */
export function placeBaseConditionForViewer(
  places: DialectTables['places'],
  communityId: number,
  viewer: ReadRuleViewer
): SQL {
  const viaStoryOutcome = readRuleOutcome({
    resource: 'place',
    association: ASSOCIATED_VIA_READABLE_STORY,
    viewer,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  });
  const storyLessOutcome = readRuleOutcome({
    resource: 'place',
    association: 'story-less',
    viewer,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  });
  if (viaStoryOutcome === 'hidden' && storyLessOutcome === 'hidden') {
    return FAIL_CLOSED_SQL;
  }
  return and(
    eq(places.communityId, communityId),
    eq(places.isRestricted, false)
  )!;
}

/** Same-community unrestricted place base gate (#162). */
export function publicPlaceBaseCondition(
  places: DialectTables['places'],
  communityId: number
): SQL {
  return placeBaseConditionForViewer(places, communityId, ANON_PUBLIC);
}

/**
 * Whether `viewer` manages speakers and so sees withdrawn ones and their
 * `status` (SPEC-V2 Appendix A.4): own-community editors and admins only.
 */
export function withdrawnSpeakersVisibleToViewer(
  viewer: ReadRuleViewer
): boolean {
  return (
    readRuleOutcome({
      resource: 'speaker',
      association: 'story-less',
      viewer,
      privacyEvidence: 'clear',
      viewerIsOwner: false,
    }) === 'visible'
  );
}

/**
 * Role-parameterised same-community speaker base gate (§6.4a, §6.5).
 * Viewer/member/anonymous callers see only active (`isActive = true`) speakers;
 * own-community editors/admins (`story-less === 'visible'`) see withdrawn
 * speakers too while preserving community isolation.
 */
export function speakerBaseConditionForViewer(
  speakers: DialectTables['speakers'],
  communityId: number,
  viewer: ReadRuleViewer
): SQL {
  const viaStoryOutcome = readRuleOutcome({
    resource: 'speaker',
    association: ASSOCIATED_VIA_READABLE_STORY,
    viewer,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  });
  const storyLessOutcome = readRuleOutcome({
    resource: 'speaker',
    association: 'story-less',
    viewer,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  });
  if (viaStoryOutcome === 'hidden' && storyLessOutcome === 'hidden') {
    return FAIL_CLOSED_SQL;
  }
  if (storyLessOutcome === 'visible') {
    return eq(speakers.communityId, communityId);
  }
  const { isActive } = userStatusToPhysical('active');
  return and(
    eq(speakers.communityId, communityId),
    eq(speakers.isActive, isActive)
  )!;
}

/** Same-community active speaker base gate (§6.4a; withdrawn speakers are inactive). */
export function publicSpeakerBaseCondition(
  speakers: DialectTables['speakers'],
  communityId: number
): SQL {
  return speakerBaseConditionForViewer(speakers, communityId, ANON_PUBLIC);
}

/** WGS84 finite coordinate bounds for publishable map points. */
export function validPointCoordinatesCondition(
  places: DialectTables['places']
): SQL {
  return and(
    gte(places.latitude, -90),
    lte(places.latitude, 90),
    gte(places.longitude, -180),
    lte(places.longitude, 180)
  )!;
}

/** Active, unrestricted file gate (#162). */
export function activeUnrestrictedFileCondition(
  files: DialectTables['files'],
  communityId?: number
): SQL {
  return and(
    ...(communityId !== undefined ? [eq(files.communityId, communityId)] : []),
    eq(files.isActive, true),
    isNull(files.culturalRestrictions)
  )!;
}

/**
 * Withdrawn speaker photo gate (SPEC-V2 Appendix A.4). One file may have
 * several owners, so a withdrawn speaker's photo could still be served as the
 * media of a readable story, place or community. For every viewer who may not
 * see withdrawn speakers, the file is absent whichever owner names it.
 * Undefined (no condition) for own-community editors and admins.
 *
 * Constants are inlined rather than bound: callers already combine this with
 * id chunks close to D1's 100-parameter limit.
 */
export function withdrawnSpeakerPhotoGate(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  database: any,
  tables: DialectTables,
  viewer: ReadRuleViewer
): SQL | undefined {
  if (withdrawnSpeakersVisibleToViewer(viewer)) {
    return undefined;
  }
  const photo = aliasedTable(tables.attachments, 'withdrawn_photo');
  const owner = aliasedTable(tables.speakers, 'withdrawn_photo_speaker');
  return notExists(
    database
      .select({ one: sql`1` })
      .from(photo)
      .innerJoin(
        owner,
        and(
          eq(owner.id, photo.ownerId),
          eq(owner.communityId, photo.communityId)
        )
      )
      .where(
        and(
          eq(photo.fileId, tables.files.id),
          sql`${photo.ownerType} = 'speaker'`,
          sql`${photo.role} = 'speaker_photo'`,
          sql`not ${owner.isActive}`
        )
      )
  );
}

/**
 * SQL-level presence of a stored `cultural_restrictions` value, for gates
 * that must tell a stored JSON `null` from SQL NULL (#192 review).
 *
 * Both JSON columns decode a stored JSON null to the JS value `null` —
 * SQLite/D1 text `'null'` through the JSON-mode column, a PostgreSQL
 * jsonb `null` likewise — which is indistinguishable in JS from SQL NULL.
 * A JS `!== null` check therefore released rows a stored `'null'` was
 * meant to hold, while the SQL `isNull()` gates above still held them.
 * Selecting this CASE alongside the decoded column preserves the
 * distinction: it is 1 exactly when the column is not SQL NULL, on every
 * backend (SQLite/D1 and PostgreSQL both return the integer 1/0 here).
 */
export function culturalRestrictionsPresence(
  files: DialectTables['files']
): SQL<number> {
  return sql`case when ${files.culturalRestrictions} is not null then 1 else 0 end`;
}

/**
 * Whether a row carries a stored cultural-restrictions value: the
 * SQL-level presence flag when the query selected one, or — for callers
 * and test doubles that only supply the decoded value — any decoded
 * value other than null/undefined. SQL NULL (flag 0, decoded null) is the
 * only unrestricted shape; a stored JSON null (flag 1, decoded null) is
 * held.
 */
export function storedCulturalRestrictionsPresent(
  presenceFlag: unknown,
  decodedValue: unknown
): boolean {
  return (
    presenceFlag === true ||
    presenceFlag === 1 ||
    presenceFlag === 1n ||
    presenceFlag === '1' ||
    (decodedValue !== null && decodedValue !== undefined)
  );
}

/**
 * Whether `viewer` manages places and so reads a story-less place on its own:
 * own-community editors and admins only (§6.4a `story-less === 'visible'`).
 */
export function storyLessPlacesVisibleToViewer(
  viewer: ReadRuleViewer
): boolean {
  return (
    readRuleOutcome({
      resource: 'place',
      association: 'story-less',
      viewer,
      privacyEvidence: 'clear',
      viewerIsOwner: false,
    }) === 'visible'
  );
}

/**
 * Role-parameterised place predicate matching SPEC-V2 §6.4a + #162 + #494:
 * - When `story-less === 'visible'` (`own-editor`, `own-admin`): every
 *   same-community unrestricted place.
 * - When `via-readable-story === 'with-readable-stories'`: same-community
 *   unrestricted places referenced by >= 1 readable story via `story_places`.
 *
 * Only a `story_places` edge associates a place with a story (#494): a story's
 * `interview_location_id` makes no place readable.
 */
export function readablePlaceConditionForViewer(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  database: any,
  tables: DialectTables,
  communityId: number,
  viewer: ReadRuleViewer,
  placeTable: DialectTables['places'] = tables.places
): SQL {
  const storyLessOutcome = readRuleOutcome({
    resource: 'place',
    association: 'story-less',
    viewer,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  });
  const viaStoryOutcome = readRuleOutcome({
    resource: 'place',
    association: ASSOCIATED_VIA_READABLE_STORY,
    viewer,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  });
  if (storyLessOutcome === 'visible') {
    return placeBaseConditionForViewer(placeTable, communityId, viewer);
  }
  if (viaStoryOutcome !== 'with-readable-stories') {
    return FAIL_CLOSED_SQL;
  }
  const storyGate = storyConditionForViewer(
    tables.stories,
    communityId,
    viewer
  );
  const viaEdge = exists(
    database
      .select({ one: sql`1` })
      .from(tables.storyPlaces)
      .innerJoin(
        tables.stories,
        eq(tables.storyPlaces.storyId, tables.stories.id)
      )
      .where(
        and(
          eq(tables.storyPlaces.communityId, communityId),
          eq(tables.storyPlaces.placeId, placeTable.id),
          storyGate
        )
      )
  );
  return and(
    placeBaseConditionForViewer(placeTable, communityId, viewer),
    viaEdge
  )!;
}

/**
 * Map-point predicate for a place (#494): the place where an interview was
 * held is on no map, for editors and admins too, unless a story the viewer
 * can read has it as a story place. A place that no story names as its
 * interview place is not affected, so a story-less place stays on the map of
 * an editor or an admin. Every other viewer already needs a story place of a
 * readable story (`readablePlaceConditionForViewer`).
 */
export function mappedPlaceConditionForViewer(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  database: any,
  tables: DialectTables,
  communityId: number,
  viewer: ReadRuleViewer,
  placeTable: DialectTables['places'] = tables.places
): SQL {
  const readable = readablePlaceConditionForViewer(
    database,
    tables,
    communityId,
    viewer,
    placeTable
  );
  if (!storyLessPlacesVisibleToViewer(viewer)) {
    return readable;
  }
  const edgeStory = aliasedTable(
    tables.stories,
    'mapped_interview_place_story'
  );
  const interviewPlaceOfNoReadableStory = and(
    eq(tables.stories.communityId, communityId),
    eq(tables.stories.interviewLocationId, placeTable.id),
    notExists(
      database
        .select({ one: sql`1` })
        .from(tables.storyPlaces)
        .innerJoin(edgeStory, eq(tables.storyPlaces.storyId, edgeStory.id))
        .where(
          and(
            eq(tables.storyPlaces.communityId, communityId),
            eq(tables.storyPlaces.placeId, placeTable.id),
            storyConditionForViewer(edgeStory, communityId, viewer)
          )
        )
    )
  );
  return and(
    readable,
    notExists(
      database
        .select({ one: sql`1` })
        .from(tables.stories)
        .where(interviewPlaceOfNoReadableStory)
    )
  )!;
}

/**
 * Place predicate matching SPEC-V2 §6.4a `with readable stories`:
 * same community, unrestricted, and referenced by >= 1 publicly readable
 * story via `story_places`.
 */
export function readablePlaceCondition(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  database: any,
  tables: DialectTables,
  communityId: number,
  placeTable: DialectTables['places'] = tables.places
): SQL {
  return readablePlaceConditionForViewer(
    database,
    tables,
    communityId,
    ANON_PUBLIC,
    placeTable
  );
}

/**
 * Role-parameterised speaker predicate matching SPEC-V2 §6.4a + §6.5:
 * - When `story-less === 'visible'` (`own-editor`, `own-admin`): every
 *   same-community speaker.
 * - When `via-readable-story === 'with-readable-stories'`: same-community
 *   active speakers referenced by >= 1 readable story via `story_speakers`
 *   OR `stories.interviewer_id`.
 */
export function readableSpeakerConditionForViewer(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  database: any,
  tables: DialectTables,
  communityId: number,
  viewer: ReadRuleViewer,
  speakerTable: DialectTables['speakers'] = tables.speakers
): SQL {
  const storyLessOutcome = readRuleOutcome({
    resource: 'speaker',
    association: 'story-less',
    viewer,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  });
  const viaStoryOutcome = readRuleOutcome({
    resource: 'speaker',
    association: ASSOCIATED_VIA_READABLE_STORY,
    viewer,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  });
  if (storyLessOutcome === 'visible') {
    return speakerBaseConditionForViewer(speakerTable, communityId, viewer);
  }
  if (viaStoryOutcome !== 'with-readable-stories') {
    return FAIL_CLOSED_SQL;
  }
  const storyGate = storyConditionForViewer(
    tables.stories,
    communityId,
    viewer
  );
  const viaEdge = exists(
    database
      .select({ one: sql`1` })
      .from(tables.storySpeakers)
      .innerJoin(
        tables.stories,
        eq(tables.storySpeakers.storyId, tables.stories.id)
      )
      .where(
        and(
          eq(tables.storySpeakers.communityId, communityId),
          eq(tables.storySpeakers.speakerId, speakerTable.id),
          storyGate
        )
      )
  );
  const viaInterviewer = exists(
    database
      .select({ one: sql`1` })
      .from(tables.stories)
      .where(and(eq(tables.stories.interviewerId, speakerTable.id), storyGate))
  );
  return and(
    speakerBaseConditionForViewer(speakerTable, communityId, viewer),
    or(viaEdge, viaInterviewer)
  )!;
}

/** Whether `viewer` can read story media attachments on readable stories. */
export function storyMediaAllowedForViewer(viewer: ReadRuleViewer): boolean {
  return (
    readRuleOutcome({
      resource: 'media',
      association: MEDIA_STORY_PUBLIC,
      viewer,
      privacyEvidence: 'clear',
      viewerIsOwner: false,
    }) === 'visible'
  );
}

/** Whether `viewer` can read media attachments on readable places/speakers. */
export function associatedMediaAllowedForViewer(
  viewer: ReadRuleViewer
): boolean {
  const outcome = readRuleOutcome({
    resource: 'media',
    association: MEDIA_PLACE_SPEAKER_READABLE,
    viewer,
    privacyEvidence: 'clear',
    viewerIsOwner: false,
  });
  return outcome === 'with-readable-stories' || outcome === 'visible';
}

/**
 * Speaker predicate matching SPEC-V2 §6.4a `with readable stories`:
 * same community, active (`is_active = true`), and referenced by >= 1
 * publicly readable story via `story_speakers` OR `stories.interviewer_id`.
 */
export function readableSpeakerCondition(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  database: any,
  tables: DialectTables,
  communityId: number,
  speakerTable: DialectTables['speakers'] = tables.speakers
): SQL {
  return readableSpeakerConditionForViewer(
    database,
    tables,
    communityId,
    ANON_PUBLIC,
    speakerTable
  );
}
