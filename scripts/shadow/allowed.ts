/**
 * The one owner of the deliberate V1/V2 differences (#428). The golden test
 * (tests/migration/explore-golden.integration.test.ts) declares its expected
 * differences against ALLOWED; the shadow comparison (compare.ts) applies
 * RULES, each narrowed to routes, field paths, one kind of difference and a
 * check of the two values. No rule may cover a whole route.
 */
import { exploreDescription } from '../../src/shared/utils/explore-description.js';
import {
  knownEntities,
  sanitizeDescriptionForMigration,
} from '../../src/shared/utils/safe-description.js';
import { sortByText } from '../../src/shared/utils/text-sort.js';
import type { Kind, Route } from './compare.js';

/**
 * Differences from the Jbuilder output that the golden contract declares and
 * exercises, with why.
 */
export const ALLOWED = {
  mediaUrl:
    'media is served by the V2 public media route, which re-authorizes each read; no ActiveStorage URLs or derived variants (thumbnail is the photo)',
  fileId: 'ActiveStorage blob ids became V2 File ids',
  decimal:
    'Rails encodes decimal columns as JSON strings; V2 serves JSON numbers',
  birthDate: 'the birth timestamp migrates to a calendar date',
  withheldStyle:
    'mapbox:// styles and tokens V1 served are not served without an exposable pk.* token, nor is the Rails server default style (Map.default_style: a Mapbox, Protomaps or tile server URL) (SPEC 6.6)',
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

/**
 * Differences the documents state that the golden fixtures do not exercise.
 * Each reason names the document section.
 */
export const DOCUMENTED = {
  convertedType:
    'SVG is served as PNG and MPEG video as WebM (docs/RAILS-MIGRATION.md, "Legacy type conversion (SVG, MPEG)")',
  noPreview:
    'video and PDF have no preview (docs/EXPLORE-ADAPTER.md, "Deliberately not served")',
  pointOrder:
    'points come in place id order (docs/EXPLORE-ADAPTER.md, "Stories index": deterministic lowest place ids)',
  unmappedPlace:
    'a place without coordinates has no point; Rails sent one at 0,0 (docs/EXPLORE-ADAPTER.md, "Place show")',
  titleOrder:
    'title sort and filter lists use the application text order (docs/EXPLORE-ADAPTER.md, "Text order")',
  defaultedLanguage:
    'a NULL story language migrates as an empty string (docs/RAILS-MIGRATION.md, "Dispositions")',
  sanitizedHtml:
    'unsafe or unsupported HTML is removed from descriptions (docs/EXPLORE-ADAPTER.md, "Descriptions")',
  emptyDescription:
    'an empty description migrates as null (docs/EXPLORE-ADAPTER.md, "Descriptions")',
  lineEnds:
    'Windows line ends in a description become plain ones (docs/EXPLORE-ADAPTER.md, "Descriptions")',
  speakerOrder:
    "a story's speakers come in speaker id order (docs/SPEC-V2.md 6.3, stable ID-based tie-breaker)",
  tieOrder:
    'date sorts break ties by id (docs/EXPLORE-ADAPTER.md, "Stories index" and "Communities index")',
  joinedTopic:
    'topics that differ only in capitals or outer spaces are one filter in V2 (docs/EXPLORE-ADAPTER.md, "Topic filter")',
  unlistedOption:
    'filter options come from the listed stories only, so an option V1 lists no story for is gone (docs/EXPLORE-ADAPTER.md, "Intentional divergences from Rails")',
} as const;

export type AllowedReason = keyof typeof ALLOWED | keyof typeof DOCUMENTED;

/** Media that V2 serves converted (src/migration/v2/conversion-policy.ts). */
export const CONVERTED: Record<string, string> = {
  'image/svg+xml': 'image/png',
  'video/mpeg': 'video/webm',
};

export interface Context {
  /** The requested community; the list of communities uses each card's. */
  community?: string;
  /** Origin that V2 media URLs must have. */
  v2Origin?: string;
  /**
   * Whether each community (by slug) exposes its Mapbox credentials. An
   * unlisted community is unknown, so a lost pk.* token stays unexplained.
   */
  mapboxExposed?: Record<string, boolean>;
  /** The private V1's Map.default_style, when it is a tile server URL. */
  v1DefaultStyle?: string;
  /**
   * Set to false only when the caller knows no public story links the
   * requested place. Unknown (undefined) never allows a 404.
   */
  placeHasPublicStory?: boolean;
  /**
   * Set to false only when the caller knows V1 holds no coordinates for the
   * requested place. Unknown (undefined) never allows a lost point.
   */
  placeHasCoordinates?: boolean;
  /**
   * Filter options (see optionKey) whose V1 story list the caller requested
   * and found empty. Unknown never allows a missing option.
   */
  emptyOptions?: ReadonlySet<string>;
  /**
   * Set only when the caller asked V1 for all these spellings of one topic,
   * and V2 for one of them.
   */
  topicSpellings?: readonly string[];
  /** The one spelling that V2 was asked for. */
  topicAsked?: string;
}

/**
 * What the owner allowed V2 to join: capitals and outer spaces. The Greek
 * capital sigma has two small forms, so they count as one. V2 also joins the
 * forms in which Unicode can store one letter. The crawl asks V1 for those too,
 * but the rule takes only topics in the usual form (NFC).
 */
const allowedKey = (topic: string) =>
  topic
    // Spaces only: V2 also drops tabs and the like.
    .replace(/^ +| +$/g, '')
    .toLowerCase()
    .replace(/\u03c2/g, '\u03c3');

export const optionKey = (option: { category?: unknown; value?: unknown }) =>
  JSON.stringify([option.category, option.value]);

export interface Rule {
  reason: AllowedReason;
  kind: Kind;
  /** Field paths per route, list positions written as []. */
  paths: Partial<Record<Route, readonly string[]>>;
  when: (v1: unknown, v2: unknown, context: Context, at: At) => boolean;
}

/** Where in the V1 answer the difference is. */
export interface At {
  /** Slug the value belongs to. */
  slug?: string;
  /** The V1 object holding the field. */
  siblings: Record<string, unknown>;
  /** The whole V1 answer. */
  root: unknown;
  /** For rows of a list: whether V2 lost them or added them. */
  direction?: 'missing' | 'extra';
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const V2_MEDIA = new RegExp(`^/v2/public/communities/([^/]+)/media/${UUID}$`);

const pathOf = (value: string) => {
  try {
    return new URL(value).pathname;
  } catch {
    return '';
  }
};

/** The V2 public media URL of this community, on the V2 origin. */
const isV2Media = (value: string, context: Context, slug?: string) => {
  try {
    const url = new URL(value);
    const match = V2_MEDIA.exec(url.pathname);
    return (
      url.origin === context.v2Origin &&
      match !== null &&
      decodeURIComponent(match[1]!) === slug
    );
  } catch {
    return false;
  }
};

const activeStorage = (value: unknown) =>
  typeof value === 'string' &&
  pathOf(value).startsWith('/rails/active_storage/');

const exposure = (context: Context, at: At) =>
  at.slug === undefined ? undefined : context.mapboxExposed?.[at.slug];

/** Trimmed, as V2 does before it serves one. */
const isPublicToken = (value: unknown) =>
  typeof value === 'string' && value.trim().startsWith('pk.');

/** The forms Map.default_style takes (rails/app/services/map.rb). */
const isDefaultStyle = (value: string, context: Context) =>
  value === context.v1DefaultStyle ||
  value === 'mapbox://styles/mapbox/streets-v11' ||
  /^https:\/\/api\.protomaps\.com\/tiles\/v3\.json\?key=[^&]*$/.test(value);

type Item = Record<string, any>;

const same = (a: unknown[], b: unknown[]) => a.every((x, i) => x === b[i]);

/** The documented order of one filter list, category by category. */
const inTextOrder = (v1: Item[], v2: Item[]) => {
  const categories = (list: Item[]) => [
    ...new Set(list.map((o) => o.category)),
  ];
  const theirs = categories(v1);
  const ours = categories(v2);
  // Each category is one block; a mixed list is not the documented order.
  const blocks = v2.filter((o, i) => o.category !== v2[i - 1]?.category);
  return (
    blocks.length === ours.length &&
    same(
      theirs.filter((c) => ours.includes(c)),
      ours.filter((c) => theirs.includes(c))
    ) &&
    ours.every((category) => {
      const group = v2.filter((o) => o.category === category);
      return same(
        group,
        sortByText(
          group,
          (o) => String(o.label),
          (o) => (typeof o.value === 'number' ? o.value : 0)
        )
      );
    })
  );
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

const descriptions = {
  communities: ['data[].description'],
  community: [
    'data.description',
    'data.details.description',
    'data.points[].properties.description',
  ],
  stories: ['data.stories[].desc', 'data.points[].properties.description'],
  story: [
    'data.desc',
    'data.places[].description',
    'data.points[].properties.description',
  ],
  place: ['data.description', 'data.points[].properties.description'],
};

/**
 * HTML element names. "<ana@example.org>" and "<mata>" are not markup. Tables
 * are left out: HTML moves text that stands between their cells.
 */
const ELEMENTS = new Set(
  (
    'a abbr address area article aside audio b base basefont bdi bdo big ' +
    'blockquote body br button canvas center cite code ' +
    'data dd del details dfn div dl dt em embed fieldset figcaption figure ' +
    'font footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html i ' +
    'iframe img input ins kbd label legend li link main map mark math menu ' +
    'meta nav noscript object ol optgroup option p param picture pre q s samp ' +
    'script section select small source span strike strong style sub summary ' +
    'sup svg template textarea time title ' +
    'track tt u ul var video wbr'
  ).split(' ')
);

/**
 * Elements that V2 removes with everything up to their end tag, or whose
 * content HTML reads as text.
 */
const OWN_CONTENT = new Set(
  (
    'applet audio canvas frameset head iframe map math noscript object ' +
    'picture script style svg textarea title video'
  ).split(' ')
);

/**
 * One piece of a text whose meaning in HTML is beyond doubt. HTML knows five
 * space characters; "\s" would also take a non-breaking space.
 */
const PIECE = new RegExp(
  [
    '[^&<]+',
    // "<" and "&" that HTML reads as text.
    '<(?=[\\t\\n\\f\\r \\d=])',
    '&(?![a-z#])',
    '(?<comment><!--(?!-?>)(?:(?!--)[^])*-->)',
    // Whole attributes only: a stray quote hides the end of a tag.
    '<(?<end>/?)(?<tag>[a-z][a-z0-9]*)' +
      '(?:[\\t\\n\\f\\r ]+[a-z][a-z0-9:_-]*(?:[\\t\\n\\f\\r ]*=[\\t\\n\\f\\r ]*(?:"[^"]*"|\'[^\']*\'|[^\\t\\n\\f\\r "\'<>=`]+))?)*' +
      '[\\t\\n\\f\\r ]*/?>',
    '(?<entity>&(?:[a-z][a-z0-9]*|#\\d+|#x[0-9a-f]+);)',
  ].join('|'),
  'iy'
);

/**
 * Whether a text holds markup or an entity, and nothing that HTML may drop or
 * change although it is text, such as "<ana@example.org", "<mata>" or
 * "?a=1&copy=2". It does not guess: every piece of the text must be one of the
 * whole pieces above, with known names, and an element of OWN_CONTENT must be
 * closed and hold only text. Anything else is reported.
 */
const holdsMarkup = (text: string) => {
  const known = knownEntities(text);
  let inside = '';
  let found = false;
  for (let at = 0; at < text.length;) {
    PIECE.lastIndex = at;
    const match = PIECE.exec(text);
    if (!match) return false;
    at = PIECE.lastIndex;
    const { comment, end, tag, entity } = match.groups!;
    // HTML reads tags and comments in "<script>" and others in its own way, so
    // the end that it sees may be another one.
    const name = tag?.toLowerCase();
    if (inside && (comment || (name && !(end && name === inside))))
      return false;
    if (entity && !entity.startsWith('&#') && !known.has(entity)) return false;
    if (name) {
      if (!ELEMENTS.has(name)) return false;
      if (OWN_CONTENT.has(name)) {
        if (end && !inside) return false;
        inside = end ? '' : name;
      }
    }
    found ||= Boolean(comment || tag || entity);
  }
  return found && !inside;
};

/** What V2 sends for a V1 description: cleaned at migration, then Explore's. */
const cleaned = (text: string) => {
  try {
    return exploreDescription(sanitizeDescriptionForMigration(text).html);
  } catch {
    // Too large or too deep: V2 holds no such text.
    return undefined;
  }
};

/** Every option only V1 has is one whose V1 story list is empty. */
const onlyUnlisted = (v1: Item[], v2: Item[], context: Context, at: At) => {
  const theirs = v1.map(optionKey);
  const ours = v2.map(optionKey);
  const kept = new Set(ours);
  const gone = theirs.filter((key) => !kept.has(key));
  return (
    at.direction === 'missing' &&
    kept.size === ours.length &&
    new Set(theirs).size === theirs.length &&
    gone.length > 0 &&
    gone.every((key) => context.emptyOptions?.has(key))
  );
};

const hasKeys = (value: unknown, keys: string) =>
  typeof value === 'object' &&
  value !== null &&
  Object.keys(value).sort().join() === keys;

/** A point as Rails' public_point_feature sends it. */
const isPointFeature = (point: Item | undefined): point is Item =>
  hasKeys(point, 'geometry,id,properties,type') &&
  point!.type === 'Feature' &&
  hasKeys(point!.geometry, 'coordinates,type') &&
  hasKeys(
    point!.properties,
    'description,name,photo,placenameAudio,region,thumbnail,typeOfPlace'
  );

export const RULES: readonly Rule[] = [
  {
    reason: 'defaultedLanguage',
    kind: 'type',
    paths: {
      stories: ['data.stories[].language'],
      story: ['data.language'],
    },
    when: (v1, v2) => v1 === null && v2 === '',
  },
  {
    // V2's own code gives the expected text, so tests/unit/
    // explore-description.test.ts pins what that code does.
    reason: 'sanitizedHtml',
    kind: 'value',
    paths: descriptions,
    when: (v1, v2) =>
      typeof v1 === 'string' &&
      typeof v2 === 'string' &&
      holdsMarkup(v1) &&
      v2 === cleaned(v1),
  },
  {
    // Only CRLF to LF, every other character equal. V2 never sends "\r", so a
    // text with a lone one stays unexplained.
    reason: 'lineEnds',
    kind: 'value',
    paths: descriptions,
    when: (v1, v2) =>
      typeof v1 === 'string' &&
      typeof v2 === 'string' &&
      v1.includes('\r\n') &&
      !v2.includes('\r') &&
      v2 === v1.replace(/\r\n/g, '\n'),
  },
  {
    // Only this way round, and only "": a lost text stays unexplained.
    reason: 'emptyDescription',
    kind: 'type',
    paths: descriptions,
    when: (v1, v2) => v1 === '' && v2 === null,
  },
  {
    reason: 'speakerOrder',
    kind: 'order',
    paths: { story: ['data.speakers[]'] },
    when: (_v1, v2) =>
      (v2 as Item[]).every((s, i, all) => i === 0 || all[i - 1]!.id < s.id),
  },
  {
    reason: 'tieOrder',
    kind: 'order',
    paths: { stories: ['data.stories[]'] },
    when: (v1, v2, _context, at) => {
      const sort = (at.root as Item).meta?.nextPageMeta;
      const key = { created_at: 'createdAt', updated_at: 'updatedAt' }[
        String(sort?.sort_by)
      ];
      if (!key) return false;
      const sign = sort.sort_dir === 'asc' ? 1 : -1;
      // Among the shared rows, a place changes hands only within one V1 time.
      const dated = new Map((v1 as Item[]).map((row) => [row.id, row[key]]));
      const kept = new Set((v2 as Item[]).map((row) => row.id));
      const theirs = (v1 as Item[])
        .filter((row) => kept.has(row.id))
        .map((row) => row[key]);
      const moved = (v2 as Item[])
        .filter((row) => dated.has(row.id))
        .map((row) => dated.get(row.id));
      if (theirs.length !== moved.length || !same(theirs, moved)) return false;
      return (v2 as Item[]).every((row, i, all) => {
        const before = all[i - 1];
        if (!before) return true;
        const time = Date.parse(row[key]) - Date.parse(before[key]);
        return sign * (time || row.id - before.id) > 0;
      });
    },
  },
  {
    // Cards carry no id, so only the times can be checked.
    reason: 'tieOrder',
    kind: 'order',
    paths: { communities: ['data[]'] },
    when: (v1, v2) => {
      const times = (list: unknown) =>
        (list as Item[]).map((card) => Date.parse(card.updatedAt));
      const ours = times(v2);
      const theirs = times(v1);
      return (
        theirs.length === ours.length &&
        same(theirs, ours) &&
        ours.every((time, i) => i === 0 || ours[i - 1]! >= time)
      );
    },
  },
  {
    reason: 'unlistedOption',
    kind: 'length',
    paths: { community: ['data.filters'] },
    when: (v1, v2, context, at) =>
      onlyUnlisted(v1 as Item[], v2 as Item[], context, at),
  },
  {
    reason: 'unlistedOption',
    kind: 'rows',
    paths: { community: ['data.filters[]'] },
    when: (v1, v2, context, at) =>
      onlyUnlisted(v1 as Item[], v2 as Item[], context, at),
  },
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
    when: (v1, v2, context, at) =>
      activeStorage(v1) &&
      typeof v2 === 'string' &&
      isV2Media(v2, context, at.slug),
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
    paths: mapConfig(['mapboxAccessToken', 'mapboxStyleAccessToken']),
    when: (v1, v2, context, at) =>
      typeof v1 === 'string' &&
      v2 === null &&
      (!isPublicToken(v1) || exposure(context, at) === false),
  },
  {
    reason: 'withheldStyle',
    kind: 'type',
    paths: mapConfig(['mapboxStyle']),
    when: (v1, v2, context, at) => {
      if (typeof v1 !== 'string' || v2 !== null) return false;
      if (!v1.startsWith('mapbox://') && !isDefaultStyle(v1, context))
        return false;
      // The style of a community with a public token follows its exposure.
      return (
        !isPublicToken(at.siblings.mapboxAccessToken) ||
        exposure(context, at) === false
      );
    },
  },
  {
    reason: 'withheldStyle',
    kind: 'type',
    paths: mapConfig(['mapboxStyleUrl']),
    when: (v1, v2, context, at) =>
      typeof v1 === 'string' &&
      v2 === null &&
      // V2 sends this field only with a public token and with exposure.
      (exposure(context, at) === false ||
        !isPublicToken(at.siblings.mapboxStyleAccessToken)),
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
    when: (v1, v2) => {
      if (!Array.isArray(v1) || !Array.isArray(v2)) return false;
      // V2 must list each of V1's rows, and no other, exactly once.
      const key = (item: Item) => item?.id ?? JSON.stringify(item);
      const theirs = new Set(v1.map(key));
      const ours = new Set(v2.map(key));
      return (
        // Rows that share an id and differ are not one repeated edge.
        new Set(v1.map((item) => JSON.stringify(item))).size === theirs.size &&
        ours.size === v2.length &&
        ours.size === theirs.size &&
        [...ours].every((k) => theirs.has(k))
      );
    },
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
    // Only the echo of the filter: rows, totals and points must be equal.
    reason: 'joinedTopic',
    kind: 'length',
    paths: { stories: ['meta.nextPageMeta.topic'] },
    when: (v1, v2, context) => {
      const asked = context.topicSpellings ?? [];
      return (
        asked.length > 1 &&
        new Set(asked).size === asked.length &&
        // In another Unicode form, more than case and spaces may differ.
        asked.every((topic) => topic === topic.normalize('NFC')) &&
        new Set(asked.map(allowedKey)).size === 1 &&
        Array.isArray(v1) &&
        Array.isArray(v2) &&
        v1.length === asked.length &&
        same(v1, [...asked]) &&
        asked.includes(context.topicAsked ?? '') &&
        v2.length === 1 &&
        v2[0] === context.topicAsked
      );
    },
  },
  {
    reason: 'convertedType',
    kind: 'value',
    paths: { story: ['data.media[].contentType'] },
    when: (v1, v2) => typeof v1 === 'string' && CONVERTED[v1] === v2,
  },
  {
    reason: 'noPreview',
    kind: 'type',
    paths: { stories: ['data.stories[].mediaPreviewUrl'] },
    when: (v1, v2, _context, at) => {
      const types = at.siblings.mediaContentTypes;
      return (
        activeStorage(v1) &&
        v2 === null &&
        Array.isArray(types) &&
        !types.includes('image') &&
        (types.includes('video') || types.includes('pdf'))
      );
    },
  },
  // Order rules see both whole lists. Lost, extra and changed members are
  // separate differences.
  {
    reason: 'pointOrder',
    kind: 'order',
    paths: { community: ['data.points[]'], stories: ['data.points[]'] },
    when: (_v1, v2) =>
      (v2 as Item[]).every((p, i, all) => i === 0 || all[i - 1]!.id < p.id),
  },
  {
    reason: 'titleOrder',
    kind: 'order',
    paths: { stories: ['data.stories[]'] },
    when: (_v1, v2, _context, at) => {
      const sort = (at.root as Item).meta?.nextPageMeta;
      const list = v2 as Item[];
      return (
        sort?.sort_by === 'title' &&
        same(
          list,
          sortByText(
            list,
            (s) => String(s.title),
            (s) => s.id,
            sort.sort_dir === 'desc' ? 'desc' : 'asc'
          )
        )
      );
    },
  },
  {
    reason: 'titleOrder',
    kind: 'order',
    paths: { community: ['data.filters[]'] },
    when: (v1, v2) => inTextOrder(v1 as Item[], v2 as Item[]),
  },
  {
    // RGeo reads an empty coordinate as 0. With one coordinate Rails sends 0
    // beside the other, which stays unexplained, as does a real place at 0,0.
    reason: 'unmappedPlace',
    kind: 'length',
    paths: { place: ['data.points'] },
    when: (v1, v2, context, at) => {
      if (context.placeHasCoordinates !== false) return false;
      if (!Array.isArray(v1) || !Array.isArray(v2)) return false;
      const point = v1[0] as Item | undefined;
      const coordinates = point?.geometry?.coordinates;
      return (
        v1.length === 1 &&
        v2.length === 0 &&
        isPointFeature(point) &&
        point.id === at.siblings.id &&
        point.geometry.type === 'Point' &&
        Array.isArray(coordinates) &&
        coordinates.length === 2 &&
        coordinates.every((value) => value === 0)
      );
    },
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
