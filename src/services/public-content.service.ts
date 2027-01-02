/**
 * Canonical V2 service layer for Slice 5 unauthenticated public read routes (#145).
 *
 * Enforces:
 * - Registry error envelopes (`404 { error: 'Not found' }`, `400 { error: 'Invalid request' }`)
 * - Identical anonymous §6.4a projections for every caller (no privilege widening)
 * - Bounded Explore-compatible `limit`/`offset` pagination & multi-value filters
 * - §6.9 runtime-safe sanitised HTML descriptions on output
 * - §6.7 storage-key scoping, safe download headers, and HTTP `Range` serving
 */
import { z } from 'zod';
import { storyVisibilityFromPhysical } from '../policy/canonical-state.js';
import { streamAuthorizedMediaResponse } from '../shared/utils/media-stream-response.js';
import type { FoundationStorage } from './hono-foundation.service.js';
import {
  DEFAULT_PUBLIC_PAGE_LIMIT,
  MAX_PUBLIC_FILTER_VALUES,
  MAX_PUBLIC_PAGE_LIMIT,
  MAX_PUBLIC_TOTAL_FILTER_VALUES,
  PUBLIC_STORY_SORTS,
  PublicExternalMediaLinkSchema,
  PublicPlaceDetailResponseSchema,
  PublicPlacesListResponseSchema,
  PublicSpeakerDetailResponseSchema,
  PublicSpeakersListResponseSchema,
  PublicStoriesListResponseSchema,
  PublicStoryDetailResponseSchema,
  isSafeExternalMediaUrl,
  type PublicExternalMediaLink,
  type PublicPaginationQuery,
  type PublicPlaceDetail,
  type PublicPlaceDetailResponse,
  type PublicPlacesListResponse,
  type PublicPlaceSummary,
  type PublicSpeakerDetailResponse,
  type PublicSpeakersListResponse,
  type PublicSpeakerSummary,
  type PublicStoriesListResponse,
  type PublicStoriesQuery,
  type PublicStoryAttachment,
  type PublicStoryDetailResponse,
  type PublicStorySort,
  type PublicStorySummary,
  type StoryInterviewLocation,
} from '../shared/schemas/public-content.js';
import type {
  CommunityBoundingBox,
  CommunityNearFilter,
  CommunityPlacesQuery,
} from '../shared/schemas/community-reads.js';
import { isBrowserRenderableMime } from '../shared/schemas/media-v2.js';
import { toPublicPlacePhotoRef } from '../shared/schemas/public-communities.js';
import { isDatabaseIdString, MAX_DATABASE_ID } from '../shared/types/public.js';
import {
  INTERNAL_ERROR_BODY,
  NOT_FOUND_BODY,
  projectPointFeature,
  publicMediaUrl,
  sanitizePublicDescription,
} from './public-communities.service.js';
import {
  PublicContentRepository,
  type InterviewLocationRecord,
  type PublicExternalMediaLinkRecord,
  type PublicPlaceRecord,
  type PublicSpeakerRecord,
  type PublicStoryAttachmentRecord,
  type PublicStoryRecord,
} from '../repositories/public-content.repository.js';

export type PublicContentJsonResult<T = unknown> =
  | { status: 200; body: T }
  | { status: 400; body: { error: string } }
  | { status: 404; body: { error: string } }
  | { status: 500; body: { error: string } };

export const INVALID_REQUEST_BODY = Object.freeze({
  error: 'Invalid request',
}) as { error: string };

export const notFoundJson = (): PublicContentJsonResult<never> => ({
  status: 404,
  body: NOT_FOUND_BODY,
});

export const badRequestJson = (): PublicContentJsonResult<never> => ({
  status: 400,
  body: INVALID_REQUEST_BODY,
});

export function validatePublicResponse<T>(
  schema: z.ZodType<T>,
  payload: unknown
): PublicContentJsonResult<T> {
  const parsed = schema.safeParse(payload);
  if (!parsed.success) {
    // Fail closed without logging candidate payloads or cultural content (SPEC-V2 §6.9).
    return { status: 500, body: { ...INTERNAL_ERROR_BODY } };
  }
  return { status: 200, body: parsed.data };
}

function iso(value: Date): string {
  return value.toISOString();
}

export function projectPlaceSummary(
  row: PublicPlaceRecord
): PublicPlaceSummary {
  return {
    id: row.id,
    name: row.name,
    description: sanitizePublicDescription(row.description),
    typeOfPlace: row.typeOfPlace,
    region: row.region,
    latitude: row.latitude,
    longitude: row.longitude,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

/**
 * A story's interview place (#494): the place summary for a caller who may
 * open the place, and its name only for everybody else.
 */
export function projectInterviewLocation(
  location: InterviewLocationRecord | null
): StoryInterviewLocation | null {
  if (location === null) {
    return null;
  }
  return location.place
    ? projectPlaceSummary(location.place)
    : { name: location.name };
}

export function projectSpeakerSummary(
  row: PublicSpeakerRecord,
  slug: string,
  origin: string,
  birthplacesById: Map<number, PublicPlaceRecord>,
  photosBySpeakerId: Map<number, string>,
  mediaUrlFor: (fileId: string) => string = (fileId) =>
    publicMediaUrl(origin, slug, fileId)
): PublicSpeakerSummary {
  const birthplaceRow =
    row.birthplaceId !== null
      ? (birthplacesById.get(row.birthplaceId) ?? null)
      : null;
  const photoFileId = photosBySpeakerId.get(row.id) ?? null;

  return {
    id: row.id,
    name: row.name,
    birthDate: row.birthDate,
    birthplace: birthplaceRow ? projectPlaceSummary(birthplaceRow) : null,
    affiliation: row.affiliation,
    photo: photoFileId
      ? {
          fileId: photoFileId,
          url: mediaUrlFor(photoFileId),
        }
      : null,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function projectStoryAttachment(
  row: PublicStoryAttachmentRecord,
  slug: string,
  origin: string,
  mediaUrlFor: (fileId: string) => string = (fileId) =>
    publicMediaUrl(origin, slug, fileId)
): PublicStoryAttachment {
  return {
    id: row.id,
    fileId: row.fileId,
    role: row.role,
    ordinal: row.ordinal,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    originalName: row.originalName,
    url: mediaUrlFor(row.fileId),
  };
}

export function projectExternalMediaLink(
  row: PublicExternalMediaLinkRecord
): PublicExternalMediaLink | null {
  if (
    !isSafeExternalMediaUrl(row.url) ||
    !PublicExternalMediaLinkSchema.shape.url.safeParse(row.url).success
  ) {
    return null;
  }
  return {
    id: row.id,
    url: row.url,
    ordinal: row.ordinal,
    createdAt: iso(row.createdAt),
  };
}

export function parsePublicPaginationQuery(
  params: URLSearchParams
): PublicPaginationQuery | null {
  const limitRaw = params.get('limit');
  const offsetRaw = params.get('offset');

  let limit = DEFAULT_PUBLIC_PAGE_LIMIT;
  if (limitRaw !== null) {
    if (!/^\d+$/.test(limitRaw)) {
      return null;
    }
    limit = Number(limitRaw);
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > MAX_PUBLIC_PAGE_LIMIT
    ) {
      return null;
    }
  }

  let offset = 0;
  if (offsetRaw !== null) {
    if (!/^\d+$/.test(offsetRaw)) {
      return null;
    }
    offset = Number(offsetRaw);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset > MAX_DATABASE_ID
    ) {
      return null;
    }
  }

  return { limit, offset };
}

const MAX_NEAR_RADIUS_KM = 20_050;

function parseFiniteNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

export function parseBboxParam(
  params: URLSearchParams
): CommunityBoundingBox | undefined | null {
  const values = params.getAll('bbox');
  if (values.length === 0) {
    return undefined;
  }
  if (values.length > 1) {
    return null;
  }
  const parts = values[0]!.split(',');
  if (parts.length !== 4) {
    return null;
  }
  const nums = parts.map(parseFiniteNumber);
  if (nums.some((value) => value === null)) {
    return null;
  }
  const [west, south, east, north] = nums as [number, number, number, number];
  if (
    west < -180 ||
    west > 180 ||
    east < -180 ||
    east > 180 ||
    south < -90 ||
    south > 90 ||
    north < -90 ||
    north > 90 ||
    south > north
  ) {
    return null;
  }
  return { west, south, east, north };
}

export function parseNearParam(
  params: URLSearchParams
): CommunityNearFilter | undefined | null {
  const values = params.getAll('near');
  if (values.length === 0) {
    return undefined;
  }
  if (values.length > 1) {
    return null;
  }
  const parts = values[0]!.split(',');
  if (parts.length !== 3) {
    return null;
  }
  const nums = parts.map(parseFiniteNumber);
  if (nums.some((value) => value === null)) {
    return null;
  }
  const [latitude, longitude, radiusKm] = nums as [number, number, number];
  if (
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180 ||
    radiusKm <= 0 ||
    radiusKm > MAX_NEAR_RADIUS_KM
  ) {
    return null;
  }
  return { latitude, longitude, radiusKm };
}

export function parseCommunityPlacesQuery(
  params: URLSearchParams
): CommunityPlacesQuery | null {
  const pagination = parsePublicPaginationQuery(params);
  if (!pagination) {
    return null;
  }
  const bbox = parseBboxParam(params);
  if (bbox === null) {
    return null;
  }
  const near = parseNearParam(params);
  if (near === null) {
    return null;
  }
  return {
    ...pagination,
    ...(bbox !== undefined ? { bbox } : {}),
    ...(near !== undefined ? { near } : {}),
  };
}

export function parsePublicStoriesQuery(
  params: URLSearchParams
): PublicStoriesQuery | null {
  const pagination = parsePublicPaginationQuery(params);
  if (!pagination) {
    return null;
  }

  const readStrings = (keys: string[]): string[] | null => {
    const raw: string[] = [];
    for (const key of keys) {
      raw.push(...params.getAll(key), ...params.getAll(`${key}[]`));
    }
    if (raw.length > MAX_PUBLIC_FILTER_VALUES) {
      return null;
    }
    for (const value of raw) {
      if (value.trim().length === 0 || value.length > 500) {
        return null;
      }
    }
    return raw;
  };

  const readIds = (key: string): number[] | null => {
    const raw = readStrings([key]);
    if (raw === null) {
      return null;
    }
    const parsed: number[] = [];
    for (const value of raw) {
      if (!isDatabaseIdString(value)) {
        return null;
      }
      parsed.push(Number(value));
    }
    return parsed;
  };

  const place = readIds('place');
  const speaker = readIds('speaker');
  const region = readStrings(['region']);
  const typeOfPlace = readStrings(['typeOfPlace']);
  const topic = readStrings(['topic', 'topicNormalized']);
  const language = readStrings(['language']);
  const affiliation = readStrings(['affiliation']);

  if (
    place === null ||
    speaker === null ||
    region === null ||
    typeOfPlace === null ||
    topic === null ||
    language === null ||
    affiliation === null
  ) {
    return null;
  }

  const totalFilters =
    place.length +
    speaker.length +
    region.length +
    typeOfPlace.length +
    topic.length +
    language.length +
    affiliation.length;
  if (totalFilters > MAX_PUBLIC_TOTAL_FILTER_VALUES) {
    return null;
  }

  const sortRaw = params.get('sort');
  let sort: PublicStorySort = 'newest';
  if (sortRaw !== null) {
    if (!PUBLIC_STORY_SORTS.includes(sortRaw as PublicStorySort)) {
      return null;
    }
    sort = sortRaw as PublicStorySort;
  }

  return {
    ...(place.length > 0 ? { place } : {}),
    ...(region.length > 0 ? { region } : {}),
    ...(typeOfPlace.length > 0 ? { typeOfPlace } : {}),
    ...(topic.length > 0 ? { topic } : {}),
    ...(language.length > 0 ? { language } : {}),
    ...(speaker.length > 0 ? { speaker } : {}),
    ...(affiliation.length > 0 ? { affiliation } : {}),
    sort,
    limit: pagination.limit,
    offset: pagination.offset,
  };
}

export class PublicContentService {
  constructor(
    private readonly repository: PublicContentRepository,
    private readonly storage: FoundationStorage
  ) {}

  private projectStorySummary(
    story: PublicStoryRecord,
    slug: string,
    origin: string,
    deps: {
      places: PublicPlaceRecord[];
      speakers: PublicSpeakerRecord[];
      interviewLocation: InterviewLocationRecord | null;
      interviewer: PublicSpeakerRecord | null;
      birthplacesById: Map<number, PublicPlaceRecord>;
      speakerPhotosBySpeakerId: Map<number, string>;
      attachments: PublicStoryAttachmentRecord[];
      externalLinks: PublicExternalMediaLinkRecord[];
    }
  ): PublicStorySummary {
    const visibility = storyVisibilityFromPhysical(
      story.privacyLevel,
      story.isRestricted
    );
    if (visibility !== 'public') {
      throw new Error('Non-public story reached public summary');
    }

    return {
      id: story.id,
      title: story.title,
      description: sanitizePublicDescription(story.description),
      visibility,
      topic: story.topic,
      language: story.language,
      dateInterviewed: story.dateInterviewed
        ? iso(story.dateInterviewed)
        : null,
      interviewLocation: projectInterviewLocation(deps.interviewLocation),
      interviewer: deps.interviewer
        ? projectSpeakerSummary(
            deps.interviewer,
            slug,
            origin,
            deps.birthplacesById,
            deps.speakerPhotosBySpeakerId
          )
        : null,
      places: deps.places.map(projectPlaceSummary),
      speakers: deps.speakers.map((speaker) =>
        projectSpeakerSummary(
          speaker,
          slug,
          origin,
          deps.birthplacesById,
          deps.speakerPhotosBySpeakerId
        )
      ),
      attachments: deps.attachments.map((att) =>
        projectStoryAttachment(att, slug, origin)
      ),
      externalMediaLinks: deps.externalLinks
        .map(projectExternalMediaLink)
        .filter((link): link is PublicExternalMediaLink => link !== null),
      createdAt: iso(story.createdAt),
      updatedAt: iso(story.updatedAt),
    };
  }

  async listStories(
    slug: string,
    searchParams: URLSearchParams,
    origin: string
  ): Promise<PublicContentJsonResult<PublicStoriesListResponse>> {
    const query = parsePublicStoriesQuery(searchParams);
    if (!query) {
      return badRequestJson();
    }

    const page = await this.repository.listStories(slug, query);
    if (!page) {
      return notFoundJson();
    }

    const stories = page.stories.map((story) =>
      this.projectStorySummary(story, page.community.slug, origin, {
        places: page.placesByStoryId.get(story.id) ?? [],
        speakers: page.speakersByStoryId.get(story.id) ?? [],
        interviewLocation:
          story.interviewLocationId !== null
            ? (page.interviewLocationsById.get(story.interviewLocationId) ??
              null)
            : null,
        interviewer:
          story.interviewerId !== null
            ? (page.interviewersById.get(story.interviewerId) ?? null)
            : null,
        birthplacesById: page.birthplacesById,
        speakerPhotosBySpeakerId: page.speakerPhotosBySpeakerId,
        attachments: page.attachmentsByStoryId.get(story.id) ?? [],
        externalLinks: page.externalLinksByStoryId.get(story.id) ?? [],
      })
    );

    const points = page.points.map((point) => projectPointFeature(point));

    return validatePublicResponse(PublicStoriesListResponseSchema, {
      data: {
        points,
        stories,
      },
      meta: {
        total: page.total,
        limit: query.limit,
        offset: query.offset,
        hasNextPage: query.offset + stories.length < page.total,
      },
    });
  }

  async getStoryById(
    slug: string,
    rawStoryId: string,
    origin: string
  ): Promise<PublicContentJsonResult<PublicStoryDetailResponse>> {
    if (!isDatabaseIdString(rawStoryId)) {
      return notFoundJson();
    }

    const detail = await this.repository.getStoryById(slug, Number(rawStoryId));
    if (!detail) {
      return notFoundJson();
    }

    const summary = this.projectStorySummary(
      detail.story,
      detail.community.slug,
      origin,
      {
        places: detail.places,
        speakers: detail.speakers,
        interviewLocation: detail.interviewLocation,
        interviewer: detail.interviewer,
        birthplacesById: detail.birthplacesById,
        speakerPhotosBySpeakerId: detail.speakerPhotosBySpeakerId,
        attachments: detail.attachments,
        externalLinks: detail.externalLinks,
      }
    );

    const points = detail.points.map((point) => projectPointFeature(point));

    return validatePublicResponse(PublicStoryDetailResponseSchema, {
      data: {
        ...summary,
        points,
      },
    });
  }

  async listPlaces(
    slug: string,
    searchParams: URLSearchParams,
    origin: string
  ): Promise<PublicContentJsonResult<PublicPlacesListResponse>> {
    const query = parseCommunityPlacesQuery(searchParams);
    if (!query) {
      return badRequestJson();
    }

    const page = await this.repository.listPlaces(slug, query);
    if (!page) {
      return notFoundJson();
    }

    const data: PublicPlaceDetail[] = page.places.map((place) => {
      const photoIds = page.photosByPlaceId.get(place.id) ?? [];
      const audioFileId = page.placenameAudioByPlaceId.get(place.id) ?? null;
      return {
        ...projectPlaceSummary(place),
        photos: photoIds.map((fileId) =>
          toPublicPlacePhotoRef(
            fileId,
            publicMediaUrl(origin, page.community.slug, fileId),
            page.photoMimeByFileId.get(fileId),
            isBrowserRenderableMime
          )
        ),
        placenameAudio: audioFileId
          ? {
              fileId: audioFileId,
              url: publicMediaUrl(origin, page.community.slug, audioFileId),
            }
          : null,
      };
    });

    return validatePublicResponse(PublicPlacesListResponseSchema, {
      data,
      meta: {
        total: page.total,
        limit: query.limit,
        offset: query.offset,
        hasNextPage: query.offset + data.length < page.total,
      },
    });
  }

  async getPlaceById(
    slug: string,
    rawPlaceId: string,
    origin: string
  ): Promise<PublicContentJsonResult<PublicPlaceDetailResponse>> {
    if (!isDatabaseIdString(rawPlaceId)) {
      return notFoundJson();
    }

    const detail = await this.repository.getPlaceById(slug, Number(rawPlaceId));
    if (!detail) {
      return notFoundJson();
    }

    return validatePublicResponse(PublicPlaceDetailResponseSchema, {
      data: {
        ...projectPlaceSummary(detail.place),
        photos: detail.photos.map((fileId) =>
          toPublicPlacePhotoRef(
            fileId,
            publicMediaUrl(origin, detail.community.slug, fileId),
            detail.photoMimeByFileId.get(fileId),
            isBrowserRenderableMime
          )
        ),
        placenameAudio: detail.placenameAudioFileId
          ? {
              fileId: detail.placenameAudioFileId,
              url: publicMediaUrl(
                origin,
                detail.community.slug,
                detail.placenameAudioFileId
              ),
            }
          : null,
      },
    });
  }

  async listSpeakers(
    slug: string,
    searchParams: URLSearchParams,
    origin: string
  ): Promise<PublicContentJsonResult<PublicSpeakersListResponse>> {
    const pagination = parsePublicPaginationQuery(searchParams);
    if (!pagination) {
      return badRequestJson();
    }

    const page = await this.repository.listSpeakers(slug, pagination);
    if (!page) {
      return notFoundJson();
    }

    const data: PublicSpeakerSummary[] = page.speakers.map((speaker) =>
      projectSpeakerSummary(
        speaker,
        page.community.slug,
        origin,
        page.birthplacesById,
        page.photosBySpeakerId
      )
    );

    return validatePublicResponse(PublicSpeakersListResponseSchema, {
      data,
      meta: {
        total: page.total,
        limit: pagination.limit,
        offset: pagination.offset,
        hasNextPage: pagination.offset + data.length < page.total,
      },
    });
  }

  async getSpeakerById(
    slug: string,
    rawSpeakerId: string,
    origin: string
  ): Promise<PublicContentJsonResult<PublicSpeakerDetailResponse>> {
    if (!isDatabaseIdString(rawSpeakerId)) {
      return notFoundJson();
    }

    const detail = await this.repository.getSpeakerById(
      slug,
      Number(rawSpeakerId)
    );
    if (!detail) {
      return notFoundJson();
    }

    return validatePublicResponse(PublicSpeakerDetailResponseSchema, {
      data: {
        id: detail.speaker.id,
        name: detail.speaker.name,
        birthDate: detail.speaker.birthDate,
        birthplace: detail.birthplace
          ? projectPlaceSummary(detail.birthplace)
          : null,
        affiliation: detail.speaker.affiliation,
        photo: detail.photoFileId
          ? {
              fileId: detail.photoFileId,
              url: publicMediaUrl(
                origin,
                detail.community.slug,
                detail.photoFileId
              ),
            }
          : null,
        createdAt: iso(detail.speaker.createdAt),
        updatedAt: iso(detail.speaker.updatedAt),
      },
    });
  }

  async serveMedia(
    slug: string,
    fileId: string,
    rangeHeader: string | undefined
  ): Promise<Response | null> {
    const file = await this.repository.getAuthorizedPublicMediaFile(
      slug,
      fileId
    );
    if (!file) {
      return null;
    }

    return streamAuthorizedMediaResponse(
      this.storage,
      {
        storageKey: file.storageKey,
        expectedPrefix: `communities/${file.communityId}/`,
        mimeType: file.mimeType,
        byteSize: file.byteSize,
      },
      rangeHeader
    );
  }
}
