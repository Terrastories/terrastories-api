/**
 * The one owner of the deliberate V1/V2 differences (#428). The golden test
 * (tests/migration/explore-golden.integration.test.ts) declares its expected
 * differences against ALLOWED; the shadow comparison (compare.ts) applies
 * RULES, each narrowed to routes, field paths, one kind of difference and a
 * check of the two values. No rule may cover a whole route.
 */
import type { Kind, Route } from './compare.js';

/** Every difference from the Jbuilder output, with why. */
export const ALLOWED = {
  mediaUrl:
    'media is served by the V2 public media route, which re-authorizes each read; no ActiveStorage URLs or derived variants (thumbnail is the photo)',
  fileId: 'ActiveStorage blob ids became V2 File ids',
  decimal:
    'Rails encodes decimal columns as JSON strings; V2 serves JSON numbers',
  birthDate: 'the birth timestamp migrates to a calendar date',
  withheldStyle:
    'mapbox:// styles without an exposable pk.* token, and the Rails server default style, are not served (SPEC 6.6)',
  protomaps:
    'V2 adds the Protomaps key, basemap style and the pmBasemapStyle name the client reads',
  nullProperties:
    'story place center is a feature with properties null (docs/EXPLORE-ADAPTER.md)',
  duplicateEdge:
    'a duplicated places_stories row lists its place once (Rails listed it twice)',
  typedEcho: 'id filters are echoed in nextPageMeta as the parsed integers',
  unreadPlace:
    'a place with no publicly readable story answers 404; Rails served any place of a public community (docs/EXPLORE-ADAPTER.md)',
} as const;

export type AllowedReason = keyof typeof ALLOWED;

export interface Context {
  /**
   * Set to false only when the caller knows no public story links the
   * requested place. Unknown (undefined) never allows a 404.
   */
  placeHasPublicStory?: boolean;
}

export interface Rule {
  reason: AllowedReason;
  kind: Kind;
  /** Field paths per route, list positions written as []. */
  paths: Partial<Record<Route, readonly string[]>>;
  when: (v1: unknown, v2: unknown, context: Context) => boolean;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const V2_MEDIA = new RegExp(`^/v2/public/communities/[^/]+/media/${UUID}$`);

const pathOf = (value: string) => {
  try {
    return new URL(value).pathname;
  } catch {
    return '';
  }
};

const under = (prefix: string, fields: string[]) =>
  fields.map((field) => prefix + field);

const pointMedia = under('data.points[].properties.', [
  'photo',
  'thumbnail',
  'placenameAudio',
]);

const decimals = [
  'center[]',
  'zoom',
  'pitch',
  'bearing',
  'centerLat',
  'centerLong',
  'swBoundaryLat',
  'swBoundaryLong',
  'neBoundaryLat',
  'neBoundaryLong',
  'maxBounds[][]',
];

const mapConfig = (fields: string[]) => ({
  communities: under('data[].mapConfig.', fields),
  community: under('data.mapConfig.', fields),
});

export const RULES: readonly Rule[] = [
  {
    reason: 'mediaUrl',
    kind: 'value',
    paths: {
      communities: ['data[].displayImage', 'data[].staticMapUrl'],
      community: [
        'data.details.displayImage',
        'data.details.sponsorLogos[].url',
        ...pointMedia,
      ],
      stories: ['data.stories[].mediaPreviewUrl', ...pointMedia],
      story: [
        'data.media[].url',
        'data.speakers[].photoUrl',
        'data.places[].photoUrl',
        'data.places[].placenameAudio',
        ...pointMedia,
      ],
      place: ['data.placenameAudio', ...pointMedia],
    },
    when: (v1, v2) =>
      typeof v1 === 'string' &&
      typeof v2 === 'string' &&
      pathOf(v1).startsWith('/rails/active_storage/') &&
      V2_MEDIA.test(pathOf(v2)),
  },
  {
    reason: 'fileId',
    kind: 'type',
    paths: {
      community: ['data.details.sponsorLogos[].blobId'],
      story: ['data.media[].blob'],
    },
    when: (v1, v2) =>
      typeof v1 === 'number' &&
      typeof v2 === 'string' &&
      new RegExp(`^${UUID}$`).test(v2),
  },
  {
    reason: 'decimal',
    kind: 'type',
    paths: mapConfig(decimals),
    when: (v1, v2) =>
      typeof v1 === 'string' &&
      v1.trim() !== '' &&
      typeof v2 === 'number' &&
      Number(v1) === v2,
  },
  {
    reason: 'birthDate',
    kind: 'value',
    paths: { story: ['data.speakers[].birthdate'] },
    when: (v1, v2) =>
      typeof v1 === 'string' &&
      /^\d{4}-\d{2}-\d{2}T/.test(v1) &&
      v2 === v1.slice(0, 10),
  },
  {
    reason: 'withheldStyle',
    kind: 'type',
    paths: mapConfig(['mapboxAccessToken']),
    when: (v1, v2) => typeof v1 === 'string' && v2 === null,
  },
  {
    reason: 'withheldStyle',
    kind: 'type',
    paths: mapConfig(['mapboxStyle']),
    when: (v1, v2) =>
      typeof v1 === 'string' && v1.startsWith('mapbox://') && v2 === null,
  },
  {
    reason: 'protomaps',
    kind: 'extra',
    paths: mapConfig(['protomapsApiKey', 'protomapsBasemapStyle']),
    when: (_v1, v2) => v2 === null || typeof v2 === 'string',
  },
  {
    reason: 'protomaps',
    kind: 'extra',
    paths: mapConfig(['pmBasemapStyle']),
    when: (_v1, v2) => typeof v2 === 'string',
  },
  {
    reason: 'nullProperties',
    kind: 'type',
    paths: { story: ['data.places[].center.properties'] },
    when: (v1, v2) =>
      v2 === null &&
      typeof v1 === 'object' &&
      v1 !== null &&
      !Array.isArray(v1) &&
      Object.keys(v1).length === 0,
  },
  {
    // compare.ts hands over the V1 list without its exact repeats as v2.
    reason: 'duplicateEdge',
    kind: 'length',
    paths: { story: ['data.places', 'data.points'] },
    when: (v1, v2) =>
      Array.isArray(v1) &&
      Array.isArray(v2) &&
      new Set(v1.map((item) => JSON.stringify(item))).size === v2.length,
  },
  {
    reason: 'typedEcho',
    kind: 'type',
    paths: {
      stories: under('meta.nextPageMeta.', ['places[]', 'speakers[]']),
    },
    when: (v1, v2) =>
      typeof v1 === 'string' && /^\d+$/.test(v1) && Number(v1) === v2,
  },
  {
    // The only status rule: it needs the caller's knowledge of the place.
    reason: 'unreadPlace',
    kind: 'status',
    paths: { place: [''] },
    when: (v1, v2, context) =>
      v1 === 200 && v2 === 404 && context.placeHasPublicStory === false,
  },
];
