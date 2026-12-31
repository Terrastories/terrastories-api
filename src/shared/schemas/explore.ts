/**
 * Zod wire schemas for the transitional Explore read adapter (`/explore/*`,
 * #148 S3; src/services/explore-adapter.service.ts). These are the
 * Rails-shaped envelopes the existing Explore client consumes — deliberately
 * NOT the canonical V2 projections in public-content.ts — so they are
 * documented as-is here rather than forced into the V2 shapes.
 */
import { z } from 'zod';
import { MAX_DATABASE_ID } from '../types/public.js';

const databaseId = z.number().int().positive().max(MAX_DATABASE_ID);

const ExploreBaseMapConfigSchema = z.object({
  mapboxAccessToken: z.string().nullable(),
  mapboxStyle: z.string().nullable(),
  mapboxStyleUrl: z.string().nullable(),
  mapboxStyleAccessToken: z.string().nullable(),
  // Null when 3D was never set, as Rails sends it.
  mapbox3dEnabled: z.boolean().nullable(),
  protomapsApiKey: z.string().nullable(),
  protomapsBasemapStyle: z.string().nullable(),
  pmBasemapStyle: z.string().optional(),
  mapProjection: z.string().nullable(),
  center: z.tuple([z.number().nullable(), z.number().nullable()]),
  zoom: z.number().nullable(),
  pitch: z.number().nullable(),
  bearing: z.number().nullable(),
});

const ExploreDetailMapConfigSchema = ExploreBaseMapConfigSchema.extend({
  centerLat: z.number().nullable(),
  centerLong: z.number().nullable(),
  swBoundaryLat: z.number().nullable(),
  swBoundaryLong: z.number().nullable(),
  neBoundaryLat: z.number().nullable(),
  neBoundaryLong: z.number().nullable(),
  maxBounds: z
    .tuple([
      z.tuple([z.number(), z.number()]),
      z.tuple([z.number(), z.number()]),
    ])
    .nullable(),
});

const ExplorePointFeatureSchema = z.object({
  type: z.literal('Feature'),
  id: databaseId,
  geometry: z.object({
    type: z.literal('Point'),
    coordinates: z.tuple([z.number(), z.number()]),
  }),
  properties: z.object({
    name: z.string(),
    description: z.string().nullable(),
    placenameAudio: z.string().nullable(),
    photo: z.string().nullable(),
    thumbnail: z.string().nullable(),
    region: z.string().nullable(),
    typeOfPlace: z.string().nullable(),
  }),
});

/** GET /explore/communities — `{ data: [...] }` community cards. */
export const ExploreCommunitiesListResponseSchema = z.object({
  data: z.array(
    z.object({
      name: z.string(),
      description: z.string().nullable(),
      slug: z.string().min(1),
      createdAt: z.string().datetime(),
      updatedAt: z.string().datetime(),
      displayImage: z.string().optional(),
      staticMapUrl: z.string().optional(),
      mapConfig: ExploreBaseMapConfigSchema,
    })
  ),
});
export type ExploreCommunitiesListResponse = z.infer<
  typeof ExploreCommunitiesListResponseSchema
>;

/** GET /explore/communities/:slug — community detail with filters/points. */
export const ExploreCommunityDetailResponseSchema = z.object({
  data: z.object({
    name: z.string(),
    slug: z.string().min(1),
    description: z.string().nullable(),
    details: z.object({
      name: z.string(),
      description: z.string().nullable(),
      sponsorLogos: z.array(z.object({ url: z.string(), blobId: z.string() })),
      displayImage: z.string().optional(),
    }),
    storiesCount: z.number().int().min(0),
    points: z.array(ExplorePointFeatureSchema),
    // Mirrors EXPLORE_FILTERABLE_ATTRIBUTES (explore-adapter.service.ts).
    categories: z.array(
      z.enum([
        'places',
        'region',
        'type_of_place',
        'speakers',
        'topic',
        'language',
        'speaker_community',
      ])
    ),
    filters: z.array(
      z.object({
        label: z.string(),
        value: z.union([z.string(), databaseId]),
        category: z.enum([
          'places',
          'region',
          'type_of_place',
          'speakers',
          'topic',
          'language',
          'speaker_community',
        ]),
      })
    ),
    mapConfig: ExploreDetailMapConfigSchema,
  }),
});
export type ExploreCommunityDetailResponse = z.infer<
  typeof ExploreCommunityDetailResponseSchema
>;

/** GET /explore/communities/:slug/stories — paginated Rails stories index. */
export const ExploreStoriesListResponseSchema = z.object({
  data: z.object({
    points: z.array(ExplorePointFeatureSchema),
    stories: z.array(
      z.object({
        id: databaseId,
        title: z.string(),
        topic: z.string().nullable(),
        desc: z.string().nullable(),
        language: z.string(),
        mediaContentTypes: z.array(z.string()),
        mediaPreviewUrl: z.string().nullable(),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
      })
    ),
  }),
  meta: z.object({
    total: z.number().int().min(0),
    hasNextPage: z.boolean(),
    // The applied-filter echo rides alongside the paging fields; the echo
    // keys (`places`, `region`, ...) are all optional number/string arrays.
    nextPageMeta: z.object({
      places: z.array(z.number()).optional(),
      region: z.array(z.string()).optional(),
      language: z.array(z.string()).optional(),
      speakers: z.array(z.number()).optional(),
      topic: z.array(z.string()).optional(),
      type_of_place: z.array(z.string()).optional(),
      speaker_community: z.array(z.string()).optional(),
      sort_by: z.enum(['created_at', 'title', 'updated_at']),
      sort_dir: z.enum(['asc', 'desc']),
      limit: z.number().int(),
      offset: z.number().int().nullable(),
    }),
  }),
});
export type ExploreStoriesListResponse = z.infer<
  typeof ExploreStoriesListResponseSchema
>;

/** GET /explore/communities/:slug/stories/:storyId — Rails story show. */
export const ExploreStoryDetailResponseSchema = z.object({
  data: z.object({
    id: databaseId,
    title: z.string(),
    desc: z.string().nullable(),
    topic: z.string().nullable(),
    language: z.string(),
    media: z.array(
      z.object({
        contentType: z.string(),
        blob: z.string(),
        url: z.string(),
      })
    ),
    interviewer: z.object({ name: z.string() }).optional(),
    interviewLocation: z.object({ name: z.string() }).optional(),
    speakers: z.array(
      z.object({
        id: databaseId,
        name: z.string(),
        speakerCommunity: z.string().nullable(),
        birthdate: z.string().nullable(),
        photoUrl: z.string().optional(),
        birthplace: z.object({ name: z.string() }).optional(),
      })
    ),
    places: z.array(
      z.object({
        id: databaseId,
        name: z.string(),
        description: z.string().nullable(),
        region: z.string().nullable(),
        placenameAudio: z.string().nullable(),
        photoUrl: z.string().nullable(),
        typeOfPlace: z.string().nullable(),
        center: z.object({
          type: z.literal('Feature'),
          id: databaseId,
          geometry: z.object({
            type: z.literal('Point'),
            coordinates: z.tuple([z.number(), z.number()]),
          }),
          properties: z.null(),
        }),
      })
    ),
    points: z.array(ExplorePointFeatureSchema),
  }),
});
export type ExploreStoryDetailResponse = z.infer<
  typeof ExploreStoryDetailResponseSchema
>;

/** GET /explore/communities/:slug/places/:placeId — Rails place show. */
export const ExplorePlaceDetailResponseSchema = z.object({
  data: z.object({
    id: databaseId,
    name: z.string(),
    description: z.string().nullable(),
    region: z.string().nullable(),
    placenameAudio: z.string().nullable(),
    typeOfPlace: z.string().nullable(),
    points: z.array(ExplorePointFeatureSchema),
  }),
});
export type ExplorePlaceDetailResponse = z.infer<
  typeof ExplorePlaceDetailResponseSchema
>;
