/**
 * Rails-shaped response construction for the transitional Explore read
 * adapter (#198). The Explore client (explore-terrastories) consumes the
 * legacy Rails JSON envelopes (jbuilder views under rails/app/views/api/);
 * this service reproduces those shapes from V2 data and applies the same
 * sovereignty rules as the canonical API (docs/SPEC-V2.md §9):
 *
 * - public projections only — a session cookie never widens access;
 * - restricted rows (`isRestricted`) and unknown privacy levels are never
 *   exposed; withheld ids answer the same 404 as missing ids;
 * - place/speaker visibility per the §6.4a decision table;
 * - provider credentials (`mapboxAccessToken`, `mapbox://` `mapboxStyleUrl`)
 *   are exposed publicly only when `exposeMapboxCredentials = true` on a public
 *   active community in online mode (SPEC §6.6); secret `sk.*` tokens are
 *   never exposed. The protomaps key is an origin-restricted public key and is
 *   exposed with the basemap style (Rails parity, online only).
 *
 * Branding, map and media fields come from the same V2 relations and gates as
 * `/v2/public/*`, and media URLs point at the canonical public media route,
 * which re-authorizes every read (docs/EXPLORE-ADAPTER.md). Unclassified V1
 * media columns are never projected (SPEC Appendix A.8).
 */
import {
  ExploreAdapterRepository,
  type ExplorePlaceRow,
  type ExploreThemeRow,
  type ExploreStoryQuery,
} from '../repositories/explore-adapter.repository.js';
import { PublicCommunitiesRepository } from '../repositories/public-communities.repository.js';
import { PublicContentRepository } from '../repositories/public-content.repository.js';
import { isBrowserRenderableMime } from '../shared/schemas/media-v2.js';
import { exploreDescription } from '../shared/utils/explore-description.js';
import { MAX_DATABASE_ID } from '../shared/types/public.js';
import {
  sanitizeMapboxStyleUrl,
  sanitizePublicMapboxToken,
} from '../shared/utils/map-config.js';
import {
  publicMediaUrl,
  sanitizePublicStyleUrl,
} from './public-communities.service.js';
import { isValidCoordinates } from '../repositories/public-visibility.js';

/** Rails `Community::FILTERABLE_ATTRIBUTES`, served verbatim. */
export const EXPLORE_FILTERABLE_ATTRIBUTES = [
  'places',
  'region',
  'type_of_place',
  'speakers',
  'topic',
  'language',
  'speaker_community',
] as const;

export interface ExploreFilterOption {
  label: string;
  value: string | number;
  category: string;
}

export type ExploreResult =
  | { status: 200; body: unknown }
  | { status: 400; body: { error: string } }
  | { status: 404; body: { error: string; message?: string } };

const notFoundBody = Object.freeze({
  error: 'Not Found',
  message: 'The requested resource could not be found.',
}) as { error: string; message: string };
const communityNotFound = Object.freeze({
  error: 'Community Not Found',
}) as { error: string };

const notFound = (): ExploreResult => ({ status: 404, body: notFoundBody });
const iso = (value: Date) => value.toISOString();

/** Public media URLs of the place photo and place-name audio, when present. */
interface PlaceMedia {
  photoUrl: string | null;
  audioUrl: string | null;
}

/**
 * Rails `Story#media_types`: the MIME top-level type, except `application/*`
 * which reports its subtype. The client uses these as icon names.
 */
function mediaContentTypes(mimeTypes: string[]): string[] {
  return [
    ...new Set(
      mimeTypes.map((mime) => {
        const [registry = '', kind = ''] = mime.split('/');
        return registry === 'application' ? kind : registry;
      })
    ),
  ];
}

/**
 * What Rails fills in for each empty value of a theme: `set_map_defaults`
 * (rails/app/models/concerns/map_configurable.rb), where projection 0 is
 * mercator (theme.rb). Bounds have no default. 3D is false by the column
 * default (db/schema.rb), and null only where a row holds NULL. Only the Explore answers use these.
 */
const RAILS_MAP_DEFAULTS = {
  centerLat: 15,
  centerLong: 0,
  zoom: 2,
  pitch: 0,
  bearing: 0,
  mapProjection: 'mercator',
} as const;

/**
 * MapConfig shared by the community card and detail (Rails jbuilder shape).
 *
 * Publicly exposes Mapbox style + public `pk.*` token only when
 * `exposeMapboxCredentials` is true and offline mode is inactive; otherwise
 * falls back to any credential-free `styleUrl` (or null).
 */
function baseMapConfig(theme: ExploreThemeRow | null, offlineMode = false) {
  const canExposeMapbox =
    !offlineMode && theme?.exposeMapboxCredentials === true;
  const exposedToken = canExposeMapbox
    ? sanitizePublicMapboxToken(theme?.mapboxAccessToken)
    : null;
  const exposedMapboxStyle =
    canExposeMapbox && exposedToken !== null
      ? sanitizeMapboxStyleUrl(theme?.mapboxStyleUrl)
      : null;
  return {
    mapboxAccessToken: exposedMapboxStyle !== null ? exposedToken : null,
    mapboxStyle:
      exposedMapboxStyle ?? sanitizePublicStyleUrl(theme?.styleUrl ?? null),
    // The same pair under the names that V1 added on 2025-11-20. The Explore
    // client reads these first.
    mapboxStyleUrl: exposedMapboxStyle,
    mapboxStyleAccessToken: exposedMapboxStyle !== null ? exposedToken : null,
    mapbox3dEnabled: theme ? theme.mapbox3d : false,
    // Rails parity: origin-restricted public protomaps key + basemap style.
    protomapsApiKey: offlineMode ? null : (theme?.protomapsApiKey ?? null),
    protomapsBasemapStyle: theme?.protomapsBasemapStyle ?? null,
    // The Explore client reads `pmBasemapStyle`. Omitted when unset: an
    // explicit null would override the client's own default.
    ...(theme?.protomapsBasemapStyle
      ? { pmBasemapStyle: theme.protomapsBasemapStyle }
      : {}),
    mapProjection: theme?.mapProjection ?? RAILS_MAP_DEFAULTS.mapProjection,
    center: [
      theme?.centerLong ?? RAILS_MAP_DEFAULTS.centerLong,
      theme?.centerLat ?? RAILS_MAP_DEFAULTS.centerLat,
    ],
    zoom: theme?.zoom ?? RAILS_MAP_DEFAULTS.zoom,
    pitch: theme?.pitch ?? RAILS_MAP_DEFAULTS.pitch,
    bearing: theme?.bearing ?? RAILS_MAP_DEFAULTS.bearing,
  };
}

/** Extended MapConfig fields only the community detail (show) carries. */
function detailMapConfig(theme: ExploreThemeRow | null, offlineMode = false) {
  const sw =
    theme?.swBoundaryLong != null && theme?.swBoundaryLat != null
      ? [theme.swBoundaryLong, theme.swBoundaryLat]
      : null;
  const ne =
    theme?.neBoundaryLong != null && theme?.neBoundaryLat != null
      ? [theme.neBoundaryLong, theme.neBoundaryLat]
      : null;
  return {
    ...baseMapConfig(theme, offlineMode),
    centerLat: theme?.centerLat ?? RAILS_MAP_DEFAULTS.centerLat,
    centerLong: theme?.centerLong ?? RAILS_MAP_DEFAULTS.centerLong,
    swBoundaryLat: theme?.swBoundaryLat ?? null,
    swBoundaryLong: theme?.swBoundaryLong ?? null,
    neBoundaryLat: theme?.neBoundaryLat ?? null,
    neBoundaryLong: theme?.neBoundaryLong ?? null,
    maxBounds: sw && ne ? [sw, ne] : null,
  };
}

/**
 * Rails `Place#public_point_feature`: a GeoJSON feature keyed by place id
 * whose properties carry the Explore popup fields. V2 stores no image
 * variants, so `thumbnail` is the photo itself.
 */
function pointFeature(place: ExplorePlaceRow, media: PlaceMedia) {
  return {
    type: 'Feature',
    id: place.id,
    geometry: {
      type: 'Point',
      coordinates: [place.longitude, place.latitude],
    },
    properties: {
      name: place.name,
      description: exploreDescription(place.description),
      placenameAudio: media.audioUrl,
      photo: media.photoUrl,
      thumbnail: media.photoUrl,
      region: place.region,
      typeOfPlace: place.typeOfPlace,
    },
  };
}

/** Rails story-show `center` feature: geometry + id, no properties. */
function centerFeature(place: {
  id: number;
  latitude: number;
  longitude: number;
}) {
  return {
    type: 'Feature',
    id: place.id,
    geometry: {
      type: 'Point',
      coordinates: [place.longitude, place.latitude],
    },
    properties: null,
  };
}

export interface ParsedStoriesQuery {
  ok: true;
  placeIds?: number[];
  regions?: string[];
  languages?: string[];
  speakerIds?: number[];
  topics?: string[];
  typesOfPlace?: string[];
  speakerCommunities?: string[];
  /** Raw filter echo carried into `meta.nextPageMeta` (Rails `Page#meta`). */
  echo: Record<string, string[] | number[]>;
  sortBy: ExploreStoryQuery['sortBy'];
  sortDir: 'asc' | 'desc';
  limit: number;
  offset: number;
}

/** Upper bound on values per filter category (bounded SQL parameter lists). */
const MAX_FILTER_VALUES = 50;
/**
 * Upper bound on filter values across ALL categories: the story query binds
 * every filter value plus its gate/pagination parameters, and D1 caps a
 * query at ~100 bound parameters, so the combined filter payload stays well
 * under that (docs/EXPLORE-ADAPTER.md).
 */
const MAX_TOTAL_FILTER_VALUES = 60;

/**
 * Parse the recorded Explore client query shape (Rails `story_params`).
 * Invalid values answer 400 — an intentional IMPROVE over Rails, which
 * coerced or crashed. Id filters are bounded to 1..MAX_DATABASE_ID, every
 * filter list to MAX_FILTER_VALUES, and the combined filter payload to
 * MAX_TOTAL_FILTER_VALUES across all categories, so query filters can never
 * produce an `IN (...)` list that pushes a query past D1/SQLite's ~100
 * bound-parameter limit. `places[]`/`places` spellings are both accepted
 * because axios serializes arrays with brackets.
 */
export function parseStoriesQuery(
  params: URLSearchParams
): ParsedStoriesQuery | { ok: false } {
  // null marks invalid input (bad id, or a list over the size cap).
  const stringFilter = (key: string): string[] | null => {
    const raw = [...params.getAll(key), ...params.getAll(`${key}[]`)];
    return raw.length > MAX_FILTER_VALUES ? null : raw;
  };
  const intFilter = (key: string): number[] | null => {
    const raw = stringFilter(key);
    if (raw === null) return null;
    const parsed: number[] = [];
    for (const value of raw) {
      // Same bounds as isDatabaseIdString: an out-of-range id cannot exist
      // on either backend, so it is invalid input, not a filter value.
      if (
        !/^\d+$/.test(value) ||
        Number(value) < 1 ||
        Number(value) > MAX_DATABASE_ID
      )
        return null;
      parsed.push(Number(value));
    }
    return parsed;
  };
  const places = intFilter('places');
  const speakers = intFilter('speakers');
  const regions = stringFilter('region');
  const languages = stringFilter('language');
  const topic = stringFilter('topic');
  const typeOfPlace = stringFilter('type_of_place');
  const speakerCommunity = stringFilter('speaker_community');
  if (
    places === null ||
    speakers === null ||
    regions === null ||
    languages === null ||
    topic === null ||
    typeOfPlace === null ||
    speakerCommunity === null
  )
    return { ok: false as const };
  // Combined cap: every filter value becomes a bound parameter of the same
  // story query, so the total payload must stay inside the D1 envelope
  // regardless of how the categories are combined.
  if (
    places.length +
      regions.length +
      languages.length +
      speakers.length +
      topic.length +
      typeOfPlace.length +
      speakerCommunity.length >
    MAX_TOTAL_FILTER_VALUES
  )
    return { ok: false as const };
  const limitRaw = params.get('limit');
  const offsetRaw = params.get('offset');
  const limit = limitRaw === null ? 10 : Number(limitRaw);
  const offset = offsetRaw === null ? 0 : Number(offsetRaw);
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isInteger(offset) ||
    offset < 0
  )
    return { ok: false as const };
  const sortByRaw = params.get('sort_by');
  const sortDirRaw = params.get('sort_dir');
  const sortBy =
    sortByRaw === null
      ? 'created_at'
      : (sortByRaw as ExploreStoryQuery['sortBy']);
  const sortDir = sortDirRaw === null ? 'desc' : (sortDirRaw as 'asc' | 'desc');
  if (!['created_at', 'title', 'updated_at'].includes(sortBy))
    return { ok: false };
  if (sortDir !== 'asc' && sortDir !== 'desc') return { ok: false };
  const echo: Record<string, string[] | number[]> = {};
  if (places.length) echo.places = places;
  if (regions.length) echo.region = regions;
  if (languages.length) echo.language = languages;
  if (speakers.length) echo.speakers = speakers;
  if (topic.length) echo.topic = topic;
  if (typeOfPlace.length) echo.type_of_place = typeOfPlace;
  if (speakerCommunity.length) echo.speaker_community = speakerCommunity;
  return {
    ok: true,
    placeIds: places.length ? places : undefined,
    regions: regions.length ? regions : undefined,
    languages: languages.length ? languages : undefined,
    speakerIds: speakers.length ? speakers : undefined,
    topics: topic.length ? topic : undefined,
    typesOfPlace: typeOfPlace.length ? typeOfPlace : undefined,
    speakerCommunities: speakerCommunity.length ? speakerCommunity : undefined,
    echo,
    sortBy,
    sortDir,
    limit,
    offset,
  };
}

export class ExploreAdapterService {
  private readonly communities: PublicCommunitiesRepository;
  private readonly content: PublicContentRepository;

  constructor(
    readonly repository: ExploreAdapterRepository,
    private readonly options: { offlineMode?: boolean } = {}
  ) {
    this.communities = new PublicCommunitiesRepository(repository.connection);
    this.content = new PublicContentRepository(
      repository.connection,
      this.communities
    );
  }

  /**
   * Photo and name audio per place id. Callers pass only ids of places that
   * already passed the public place gate; restricted or inactive files are
   * filtered by the shared loader.
   */
  private async placeMedia(
    communityId: number,
    placeIds: number[],
    urlFor: (fileId: string) => string
  ): Promise<(placeId: number) => PlaceMedia> {
    const maps = await this.content.loadPlaceMediaMaps(communityId, placeIds);
    return (placeId) => {
      const photo = maps.photosByPlaceId
        .get(placeId)
        ?.find((fileId) =>
          isBrowserRenderableMime(maps.photoMimeByFileId.get(fileId) ?? '')
        );
      const audio = maps.placenameAudioByPlaceId.get(placeId);
      return {
        photoUrl: photo ? urlFor(photo) : null,
        audioUrl: audio ? urlFor(audio) : null,
      };
    };
  }

  /** GET /explore/communities — Rails api/communities#index envelope. */
  async communitiesIndex(
    search: string | undefined,
    origin: string
  ): Promise<ExploreResult> {
    // A fixed number of queries however many communities there are.
    const [communities, brandings, maps, themes] = await Promise.all([
      this.repository.publicCommunities(search),
      this.communities.publicCommunityBrandings(),
      this.communities.publicCommunityMapConfigs(),
      this.repository.activeThemes(),
    ]);
    const cards = [];
    for (const community of communities) {
      const theme = themes.get(community.id) ?? null;
      const displayImage = brandings.get(community.id)?.displayImageFileId;
      const staticMap = maps.get(community.id)?.staticMapFileId;
      cards.push({
        name: community.name,
        description: exploreDescription(community.description),
        slug: community.slug,
        createdAt: iso(community.createdAt),
        updatedAt: iso(community.updatedAt),
        ...(displayImage
          ? {
              displayImage: publicMediaUrl(
                origin,
                community.slug,
                displayImage
              ),
            }
          : {}),
        ...(staticMap
          ? {
              staticMapUrl: publicMediaUrl(origin, community.slug, staticMap),
            }
          : {}),
        mapConfig: baseMapConfig(theme, this.options.offlineMode === true),
      });
    }
    return { status: 200, body: { data: cards } };
  }

  /** GET /explore/communities/:slug — Rails api/communities#show envelope. */
  async communityShow(slug: string, origin: string): Promise<ExploreResult> {
    const community = await this.repository.publicCommunityBySlug(slug);
    if (!community) return { status: 404, body: communityNotFound };
    const [
      branding,
      theme,
      storiesCount,
      places,
      filterPlaces,
      regions,
      typesOfPlace,
      topics,
      languages,
      speakers,
      speakerCommunities,
    ] = await Promise.all([
      this.communities.communityBranding(community.id),
      this.repository.activeTheme(community.id),
      this.repository.publicStoriesCount(community.id),
      this.repository.publicPlacesOfCommunityStories(community.id),
      this.repository.filterPlaces(community.id),
      this.repository.filterRegions(community.id),
      this.repository.filterTypesOfPlace(community.id),
      this.repository.filterTopics(community.id),
      this.repository.filterLanguages(community.id),
      this.repository.filterSpeakers(community.id),
      this.repository.filterSpeakerCommunities(community.id),
    ]);
    const urlFor = (fileId: string) =>
      publicMediaUrl(origin, community.slug, fileId);
    const mediaOf = await this.placeMedia(
      community.id,
      places.map((place) => place.id),
      urlFor
    );
    const textOptions = (
      values: string[],
      category: string
    ): ExploreFilterOption[] =>
      values.map((value) => ({ label: value, value, category }));
    // Rails `Community#filters` order.
    const filters: ExploreFilterOption[] = [
      ...filterPlaces.map((place) => ({
        label: place.name,
        value: place.id,
        category: 'places',
      })),
      ...textOptions(regions, 'region'),
      ...textOptions(typesOfPlace, 'type_of_place'),
      ...textOptions(topics, 'topic'),
      ...textOptions(languages, 'language'),
      ...speakers.map((speaker) => ({
        value: speaker.id,
        label: speaker.name,
        category: 'speakers',
      })),
      ...textOptions(speakerCommunities, 'speaker_community'),
    ];
    const displayImage = branding.displayImageFileId
      ? urlFor(branding.displayImageFileId)
      : null;
    return {
      status: 200,
      body: {
        data: {
          name: community.name,
          slug: community.slug,
          description: exploreDescription(community.description),
          details: {
            name: community.name,
            description: exploreDescription(community.description),
            sponsorLogos: branding.sponsorLogos.map((logo) => ({
              url: urlFor(logo.fileId),
              blobId: logo.fileId,
            })),
            ...(displayImage ? { displayImage } : {}),
          },
          storiesCount,
          points: places.map((place) => pointFeature(place, mediaOf(place.id))),
          categories: [...EXPLORE_FILTERABLE_ATTRIBUTES],
          filters,
          mapConfig: detailMapConfig(theme, this.options.offlineMode === true),
        },
      },
    };
  }

  /** GET /explore/communities/:slug/stories — Rails api/stories#index. */
  async storiesIndex(
    slug: string,
    query: ParsedStoriesQuery,
    origin: string
  ): Promise<ExploreResult> {
    const community = await this.repository.publicCommunityBySlug(slug);
    if (!community) return notFound();
    const [{ rows, total }, places] = await Promise.all([
      this.repository.publicStoryPage(community.id, query),
      this.repository.publicPlacesOfFilteredStories(community.id, query),
    ]);
    const urlFor = (fileId: string) =>
      publicMediaUrl(origin, community.slug, fileId);
    const [attachments, mediaOf] = await Promise.all([
      this.content.loadStoryAttachmentsMap(
        community.id,
        rows.map((story) => story.id)
      ),
      this.placeMedia(
        community.id,
        places.map((place) => place.id),
        urlFor
      ),
    ]);
    const hasNextPage = query.offset + query.limit < total;
    return {
      status: 200,
      body: {
        data: {
          points: places.map((place) => pointFeature(place, mediaOf(place.id))),
          stories: rows.map((story) => {
            const media = attachments.get(story.id) ?? [];
            // No derived thumbnails in V2: preview the first inline image.
            const preview = media.find(
              (item) =>
                item.mimeType.startsWith('image/') &&
                isBrowserRenderableMime(item.mimeType)
            );
            return {
              id: story.id,
              title: story.title,
              topic: story.topic,
              desc: exploreDescription(story.description),
              language: story.language,
              mediaContentTypes: mediaContentTypes(
                media.map((item) => item.mimeType)
              ),
              mediaPreviewUrl: preview ? urlFor(preview.fileId) : null,
              createdAt: iso(story.createdAt),
              updatedAt: iso(story.updatedAt),
            };
          }),
        },
        meta: {
          total,
          hasNextPage,
          nextPageMeta: {
            ...query.echo,
            sort_by: query.sortBy,
            sort_dir: query.sortDir,
            limit: query.limit,
            offset: hasNextPage ? query.offset + query.limit : null,
          },
        },
      },
    };
  }

  /** GET /explore/communities/:slug/stories/:storyId — api/stories#show. */
  async storyShow(
    slug: string,
    storyId: number,
    origin: string
  ): Promise<ExploreResult> {
    const community = await this.repository.publicCommunityBySlug(slug);
    if (!community) return notFound();
    // A withheld story answers the same 404 as a missing one.
    const story = await this.repository.publicStoryById(community.id, storyId);
    if (!story) return notFound();
    const [places, speakers, attachments] = await Promise.all([
      this.repository.storyPlaces(community.id, story.id),
      this.repository.storySpeakers(community.id, story.id),
      this.content.loadStoryAttachmentsMap(community.id, [story.id]),
    ]);
    const interviewer = story.interviewerId
      ? await this.repository.interviewer(community.id, story.interviewerId)
      : null;
    const interviewLocation = story.interviewLocationId
      ? await this.repository.readablePlace(
          community.id,
          story.interviewLocationId
        )
      : null;
    const urlFor = (fileId: string) =>
      publicMediaUrl(origin, community.slug, fileId);
    const [mediaOf, photos, birthplaces] = await Promise.all([
      this.placeMedia(
        community.id,
        places.map((place) => place.id),
        urlFor
      ),
      this.content.loadSpeakerPhotosMap(
        community.id,
        speakers.map((speaker) => speaker.id)
      ),
      this.content.loadReadableBirthplacesMap(community.id, speakers),
    ]);
    return {
      status: 200,
      body: {
        data: {
          id: story.id,
          title: story.title,
          desc: exploreDescription(story.description),
          topic: story.topic,
          language: story.language,
          media: (attachments.get(story.id) ?? []).map((item) => ({
            contentType: item.mimeType,
            blob: item.fileId,
            url: urlFor(item.fileId),
          })),
          ...(interviewer ? { interviewer: { name: interviewer.name } } : {}),
          ...(interviewLocation
            ? { interviewLocation: { name: interviewLocation.name } }
            : {}),
          speakers: speakers.map((speaker) => {
            const photo = photos.get(speaker.id);
            const birthplace =
              speaker.birthplaceId === null
                ? undefined
                : birthplaces.get(speaker.birthplaceId);
            return {
              id: speaker.id,
              name: speaker.name,
              speakerCommunity: speaker.affiliation,
              birthdate: speaker.birthDate,
              ...(photo ? { photoUrl: urlFor(photo) } : {}),
              ...(birthplace ? { birthplace: { name: birthplace.name } } : {}),
            };
          }),
          places: places.map((place) => ({
            id: place.id,
            name: place.name,
            description: exploreDescription(place.description),
            region: place.region,
            placenameAudio: mediaOf(place.id).audioUrl,
            photoUrl: mediaOf(place.id).photoUrl,
            typeOfPlace: place.typeOfPlace,
            center: centerFeature(place),
          })),
          points: places.map((place) => pointFeature(place, mediaOf(place.id))),
        },
      },
    };
  }

  /** GET /explore/communities/:slug/places/:placeId — api/places#show. */
  async placeShow(
    slug: string,
    placeId: number,
    origin: string
  ): Promise<ExploreResult> {
    const community = await this.repository.publicCommunityBySlug(slug);
    if (!community) return notFound();
    // Hidden per §6.4a (no readable story association) or restricted: the
    // same 404 as a missing place.
    const place = await this.repository.publicPlaceById(community.id, placeId);
    if (!place) return notFound();
    const mediaOf = await this.placeMedia(community.id, [place.id], (fileId) =>
      publicMediaUrl(origin, community.slug, fileId)
    );
    return {
      status: 200,
      body: {
        data: {
          id: place.id,
          name: place.name,
          description: exploreDescription(place.description),
          region: place.region,
          placenameAudio: mediaOf(place.id).audioUrl,
          typeOfPlace: place.typeOfPlace,
          // A place without coordinates is still served, just not mapped.
          points: isValidCoordinates(place.latitude, place.longitude)
            ? [pointFeature(place as ExplorePlaceRow, mediaOf(place.id))]
            : [],
        },
      },
    };
  }
}
