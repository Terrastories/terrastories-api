/**
 * The read steps of `npm run walkthrough:user`: what a person sees with the
 * role of the account (step 3 of the brief). Each answer is also checked
 * against itself: a sorted list is in that order, every row of a filtered
 * list fits its filter, a search finds the record its word came from, and a
 * media file has the type and the size of its record. Nothing here writes.
 */
import {
  PNG_BYTES,
  rawUpload,
  type CallOptions,
  type Reply,
} from './client.js';
import { knownType, type Noun } from './real-user-report.js';
import {
  STORIES,
  at,
  change,
  dataRows,
  idOf,
  num,
  object,
  pagesOf,
  rows,
  str,
  text,
  type Ctx,
  type Created,
  type Made,
  type Row,
} from './real-user-shared.js';
import { descriptionPlainText } from '../../src/shared/utils/safe-description.js';
import {
  containsNormalizedKey,
  normalizeSearchText,
} from '../../src/shared/utils/search-normalize.js';

export interface Reads {
  /** What the lists held before anything was written. */
  start: { stories: number; places: number; speakers: number };
  /** The map settings as they were, for the admin to save them unchanged. */
  mapConfig: Row | null;
}

/** One media file the role can read, and where its record is. */
interface Media {
  fileId: string;
  mimeType: string | null;
  byteSize?: number;
  noun: Noun;
  id: number;
  role: string;
  /** Its record could not be read: the file is left alone. */
  skip: boolean;
}

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** Whether the text holds the word, by the rule of the search of the API. */
const holds = (haystack: unknown, word: string): boolean =>
  typeof haystack === 'string' &&
  containsNormalizedKey(haystack, normalizeSearchText(word));

/** The words of a rich-text description, for a search. */
function plain(html: unknown): string {
  if (typeof html !== 'string' || html === '') return '';
  try {
    return descriptionPlainText(html) as string;
  } catch {
    return '';
  }
}

/** Code point order, which is the byte order of UTF-8 on every database. */
function compare(left: string, right: string): number {
  const a = [...left];
  const b = [...right];
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const x = a[i]!.codePointAt(0)!;
    const y = b[i]!.codePointAt(0)!;
    if (x !== y) return x < y ? -1 : 1;
  }
  return a.length - b.length;
}

/** Negative when story a comes before story b in a title list. */
function titleOrder(a: Row, b: Row): number {
  // The API folds ASCII only (lower() on SQLite and D1, COLLATE "C" on PostgreSQL).
  const ascii = (value: string) =>
    value.replace(/[A-Z]/g, (c) => c.toLowerCase());
  const left = text(a.title) ?? '';
  const right = text(b.title) ?? '';
  const folded = compare(ascii(left), ascii(right));
  if (folded !== 0) return folded;
  const raw = compare(left, right);
  return raw !== 0 ? raw : (num(a.id) ?? 0) - (num(b.id) ?? 0);
}

/** Newest first, then the highest id first (the tie-break of the API). */
function newestFirst(a: Row, b: Row): boolean {
  const left = Date.parse(text(a.createdAt) ?? '');
  const right = Date.parse(text(b.createdAt) ?? '');
  if (Number.isNaN(left) || Number.isNaN(right)) return false;
  if (left !== right) return right < left;
  return (num(b.id) ?? 0) < (num(a.id) ?? 0);
}

/** Whether a story belongs in the result of a story filter. */
function fitsFilter(story: Row, category: string, value: unknown): boolean {
  // Only a story place selects a story: the place of the interview is a name
  // on the story and does not count (#494).
  const places = rows(story.places);
  const speakers = [...rows(story.speakers), object(story.interviewer)];
  switch (category) {
    case 'place':
      return places.some((place) => place.id === value);
    case 'region':
      return places.some((place) => place.region === value);
    case 'typeOfPlace':
      return places.some((place) => place.typeOfPlace === value);
    case 'speaker':
      return speakers.some((speaker) => speaker.id === value);
    case 'affiliation':
      return speakers.some((speaker) => speaker.affiliation === value);
    case 'topic':
      return (
        typeof story.topic === 'string' &&
        normalizeSearchText(story.topic.trim()) ===
          normalizeSearchText(String(value).trim())
      );
    case 'language':
      return story.language === value;
    default:
      return false;
  }
}

/**
 * A word of a title or a name, as a person picks one to search for. Marks
 * stay with their letter (Guaraní "g̃"): the search does not find a word that
 * is cut before one.
 */
export function searchWord(titles: string[]): string | undefined {
  let best: string | undefined;
  for (const title of titles.slice(0, 25)) {
    for (const word of title.match(
      /[\p{L}\p{N}][\p{L}\p{N}\p{M}]{3,39}(?!\p{M})/gu
    ) ?? []) {
      if (/^\d+$/.test(word)) continue;
      if (!best || word.length > best.length) best = word;
    }
  }
  return best;
}

/** Great-circle distance in kilometres. */
function distanceKm(latA: number, lngA: number, latB: number, lngB: number) {
  const rad = Math.PI / 180;
  const a =
    Math.sin(((latB - latA) * rad) / 2) ** 2 +
    Math.cos(latA * rad) *
      Math.cos(latB * rad) *
      Math.sin(((lngB - lngA) * rad) / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Whether a served content type is the one of the record. */
function typeMatches(header: string | null, record: string | null): boolean {
  const served = (header ?? '').split(';')[0]!.trim().toLowerCase();
  const wanted = (record ?? '').trim().toLowerCase();
  if (served === '') return false;
  if (served === wanted) return true;
  return (
    knownType(served) !== 'other' && knownType(served) === knownType(wanted)
  );
}

/** `rows` without a repeated id. */
const unique = (list: Row[]): number => new Set(list.map((row) => row.id)).size;

export async function readPhase(ctx: Ctx, community: Row): Promise<Reads> {
  const { report, state } = ctx;
  const client = ctx.session;
  const role = state.role ?? 'viewer';
  const writer = role === 'editor' || role === 'admin';
  const communityId = idOf(community.id) ?? 0;
  // ---- the settings and the three lists ----------------------------------
  let mapConfig: Row | null = null;
  await report.step('M02', 'read the map settings', async (s) => {
    const reply = await client().request('GET', '/v2/community/map-config');
    if (!s.expect(reply, 200)) return;
    const data = at(reply.json, 'data');
    if (data === null) mapConfig = null;
    else if (data && typeof data === 'object') mapConfig = object(data);
    else s.mismatch();
  });

  let placeRows: Row[] = [];
  await report.step('B11', 'read every places page', async (s) => {
    const all = await pagesOf(s, client(), '/v2/places');
    if (!all.ok) return s.end.failed();
    placeRows = all.rows;
    s.list('place', all.rows.length, all.pages);
    if (
      (all.total !== undefined && all.total !== all.rows.length) ||
      unique(all.rows) !== all.rows.length
    )
      s.end.failed();
  });

  let speakerRows: Row[] = [];
  await report.step('B13', 'read every speakers page', async (s) => {
    const all = await pagesOf(s, client(), '/v2/speakers');
    if (!all.ok) return s.end.failed();
    speakerRows = all.rows;
    s.list('speaker', all.rows.length, all.pages);
    if (
      (all.total !== undefined && all.total !== all.rows.length) ||
      unique(all.rows) !== all.rows.length
    )
      s.end.failed();
  });

  let storyRows: Row[] = [];
  let storyTotal = 0;
  let pointsOfStories: Reply | undefined;
  await report.step('B09', 'read every story list page', async (s) => {
    const all = await pagesOf(s, client(), '/v2/stories', STORIES);
    if (!all.ok) return s.end.failed();
    storyRows = all.rows;
    storyTotal = all.total ?? all.rows.length;
    pointsOfStories = all.first;
    s.list('story', all.rows.length, all.pages);
    if (
      (all.total !== undefined && all.total !== all.rows.length) ||
      unique(all.rows) !== all.rows.length
    )
      s.end.failed();
  });

  // ---- the map ------------------------------------------------------------
  await report.step('M01', 'load the map points', async (s) => {
    const points = [
      ...rows(at(community, 'points')),
      ...rows(at(pointsOfStories?.json, 'data', 'points')),
    ];
    s.list('point', points.length);
    const known = new Set(placeRows.map((place) => place.id));
    let bad = 0;
    for (const point of points) {
      s.check();
      const xy = at(point, 'geometry', 'coordinates');
      const fits =
        Array.isArray(xy) &&
        xy.length === 2 &&
        finite(xy[0]) &&
        Math.abs(xy[0]) <= 180 &&
        finite(xy[1]) &&
        Math.abs(xy[1]) <= 90;
      if (!fits || !known.has(point.id)) bad += 1;
    }
    if (bad) s.end.failed(bad);
  });

  const sorts: Array<[string, string, (a: Row, b: Row) => boolean]> = [
    ['newest', 'sort by newest', newestFirst],
    // True when a comes before b, as the list has them.
    ['title_asc', 'sort from a to z', (a, b) => titleOrder(a, b) <= 0],
    ['title_desc', 'sort from z to a', (a, b) => titleOrder(a, b) >= 0],
  ];
  for (const [sort, say, ordered] of sorts) {
    await report.step('M06', say, async (s) => {
      const all = await pagesOf(
        s,
        client(),
        `/v2/stories?sort=${sort}`,
        STORIES
      );
      if (!all.ok) return s.end.failed();
      s.list('story', all.rows.length, all.pages);
      s.total(all.rows.length);
      let bad = 0;
      for (let i = 1; i < all.rows.length; i += 1) {
        s.check();
        if (!ordered(all.rows[i - 1]!, all.rows[i]!)) bad += 1;
      }
      if (bad) return s.end.failed(bad);
      if (
        all.rows.length !== storyRows.length ||
        unique(all.rows) !== all.rows.length
      )
        s.end.failed();
    });
  }

  // ---- the filters --------------------------------------------------------
  const filters = rows(at(community, 'filters'));
  const categories: Array<[string, string]> = [
    ['place', 'place'],
    ['region', 'region'],
    ['typeOfPlace', 'type of place'],
    ['speaker', 'speaker'],
    ['topic', 'topic'],
    ['language', 'language'],
    ['affiliation', 'speaker community'],
  ];
  for (const [category, say] of categories) {
    await report.step('M05', `filter stories by ${say}`, async (s) => {
      const value = filters.find(
        (filter) => filter.category === category
      )?.value;
      if (typeof value !== 'string' && typeof value !== 'number')
        return s.end.notPossible('nothing to filter');
      const all = await pagesOf(
        s,
        client(),
        `/v2/stories?${category}=${encodeURIComponent(String(value))}`,
        STORIES
      );
      if (!all.ok) return s.end.failed();
      s.count(all.rows.length, all.total ?? all.rows.length);
      let bad = 0;
      for (const story of all.rows) {
        s.check();
        if (!fitsFilter(story, category, value)) bad += 1;
      }
      if (bad) return s.end.failed(bad);
      // For a viewer and a member every option comes from a readable story,
      // so an option with no story is a wrong answer.
      if (all.rows.length === 0 && !writer) s.end.failed();
    });
  }

  // ---- the search box -----------------------------------------------------
  await report.step('B06', 'search stories', async (s) => {
    const word = searchWord(storyRows.map((story) => text(story.title) ?? ''));
    if (!word) return s.end.notPossible('no stories');
    const source = storyRows.find((story) => holds(story.title, word));
    const all = await pagesOf(
      s,
      client(),
      `/v2/stories?search=${encodeURIComponent(word)}`,
      STORIES
    );
    if (!all.ok) return s.end.failed();
    s.list('result', all.rows.length);
    let bad = 0;
    for (const story of all.rows) {
      s.check();
      if (!(
        holds(story.title, word) ||
        holds(story.topic, word) ||
        holds(plain(story.description), word)
      ))
        bad += 1;
    }
    if (bad) return s.end.failed(bad);
    if (!source || !all.rows.some((story) => story.id === source.id))
      s.end.failed();
  });
  await report.step('B06', 'search places', async (s) => {
    const word = searchWord(placeRows.map((place) => text(place.name) ?? ''));
    if (!word) return s.end.notPossible('no places');
    const source = placeRows.find((place) => holds(place.name, word));
    const all = await pagesOf(
      s,
      client(),
      `/v2/places?search=${encodeURIComponent(word)}`
    );
    if (!all.ok) return s.end.failed();
    s.list('result', all.rows.length);
    let bad = 0;
    for (const place of all.rows) {
      s.check();
      if (!(
        holds(place.name, word) ||
        holds(place.region, word) ||
        holds(place.typeOfPlace, word) ||
        holds(plain(place.description), word)
      ))
        bad += 1;
    }
    if (bad) return s.end.failed(bad);
    if (!source || !all.rows.some((place) => place.id === source.id))
      s.end.failed();
  });
  await report.step('B06', 'search speakers', async (s) => {
    const word = searchWord(speakerRows.map((sp) => text(sp.name) ?? ''));
    if (!word) return s.end.notPossible('no speakers');
    const source = speakerRows.find((sp) => holds(sp.name, word));
    const all = await pagesOf(
      s,
      client(),
      `/v2/speakers?search=${encodeURIComponent(word)}`
    );
    if (!all.ok) return s.end.failed();
    s.list('result', all.rows.length);
    let bad = 0;
    for (const speaker of all.rows) {
      s.check();
      if (!(holds(speaker.name, word) || holds(speaker.affiliation, word)))
        bad += 1;
    }
    if (bad) return s.end.failed(bad);
    if (!source || !all.rows.some((speaker) => speaker.id === source.id))
      s.end.failed();
  });

  // ---- every page ---------------------------------------------------------
  const media = new Map<string, Media>();
  const addMedia = (
    fileId: unknown,
    noun: Noun,
    id: number,
    role: string,
    mimeType: string | null = null,
    byteSize?: number
  ): void => {
    if (typeof fileId !== 'string' || fileId === '' || media.has(fileId))
      return;
    media.set(fileId, {
      fileId,
      mimeType,
      byteSize,
      noun,
      id,
      role,
      skip: false,
    });
  };

  await report.step('B10', 'open every story page', async (s) => {
    s.total(storyRows.length);
    let good = 0;
    let bad = 0;
    for (const story of storyRows) {
      s.check();
      const id = idOf(story.id);
      const reply = id
        ? await client().request('GET', `/v2/stories/${id}`)
        : undefined;
      const detail = object(at(reply?.json, 'data'));
      if (!s.expect(reply, 200) || !s.that(detail.id === id)) {
        bad += 1;
        continue;
      }
      good += 1;
      for (const attached of rows(detail.attachments))
        addMedia(
          attached.fileId,
          'story',
          id!,
          'story_media',
          text(attached.mimeType),
          num(attached.byteSize)
        );
      for (const speaker of [
        ...rows(detail.speakers),
        object(detail.interviewer),
      ])
        addMedia(
          object(speaker.photo).fileId,
          'speaker',
          idOf(speaker.id) ?? 0,
          'speaker_photo'
        );
    }
    if (bad) s.end.failed(bad);
    else s.count(good, storyRows.length);
  });

  await report.step('B12', 'open every place page', async (s) => {
    s.total(placeRows.length);
    let good = 0;
    let bad = 0;
    for (const place of placeRows) {
      s.check();
      const id = idOf(place.id);
      const reply = id
        ? await client().request('GET', `/v2/places/${id}`)
        : undefined;
      const detail = object(at(reply?.json, 'data'));
      if (!s.expect(reply, 200) || !s.that(detail.id === id)) {
        bad += 1;
        continue;
      }
      good += 1;
      for (const photo of rows(detail.photos))
        addMedia(
          photo.fileId,
          'place',
          id!,
          'place_photo',
          text(photo.mimeType)
        );
      addMedia(
        object(detail.placenameAudio).fileId,
        'place',
        id!,
        'place_name_audio'
      );
    }
    if (bad) s.end.failed(bad);
    else s.count(good, placeRows.length);
  });

  await report.step('B12', 'read the stories of every place', async (s) => {
    s.total(placeRows.length);
    let good = 0;
    let bad = 0;
    for (const place of placeRows) {
      s.check();
      const id = idOf(place.id);
      const all = id
        ? await pagesOf(s, client(), `/v2/stories?place=${id}`, STORIES)
        : undefined;
      if (!all?.ok) {
        bad += 1;
        continue;
      }
      const fits = all.rows.every((story) => fitsFilter(story, 'place', id));
      if (fits) good += 1;
      else bad += 1;
    }
    if (bad) s.end.failed(bad);
    else s.count(good, placeRows.length);
  });

  await report.step('B14', 'open every speaker page', async (s) => {
    s.total(speakerRows.length);
    let good = 0;
    let bad = 0;
    for (const speaker of speakerRows) {
      s.check();
      const id = idOf(speaker.id);
      const reply = id
        ? await client().request('GET', `/v2/speakers/${id}`)
        : undefined;
      const detail = object(at(reply?.json, 'data'));
      if (!s.expect(reply, 200) || !s.that(detail.id === id)) {
        bad += 1;
        continue;
      }
      good += 1;
      addMedia(object(detail.photo).fileId, 'speaker', id!, 'speaker_photo');
    }
    if (bad) s.end.failed(bad);
    else s.count(good, speakerRows.length);
  });

  await report.step('B14', 'read the stories of every speaker', async (s) => {
    s.total(speakerRows.length);
    let good = 0;
    let bad = 0;
    for (const speaker of speakerRows) {
      s.check();
      const id = idOf(speaker.id);
      const all = id
        ? await pagesOf(s, client(), `/v2/stories?speaker=${id}`, STORIES)
        : undefined;
      if (!all?.ok) {
        bad += 1;
        continue;
      }
      const fits = all.rows.every((story) => fitsFilter(story, 'speaker', id));
      if (fits) good += 1;
      else bad += 1;
    }
    if (bad) s.end.failed(bad);
    else s.count(good, speakerRows.length);
  });

  // ---- nearby places ------------------------------------------------------
  const located = placeRows.find(
    (place) => finite(place.latitude) && finite(place.longitude)
  );
  await report.step('V19', 'find the places near a place', async (s) => {
    if (!located) return s.end.notPossible('no place with coordinates');
    const lat = located.latitude as number;
    const lng = located.longitude as number;
    const all = await pagesOf(s, client(), `/v2/places?near=${lat},${lng},5`);
    if (!all.ok) return s.end.failed();
    s.list('place', all.rows.length);
    let bad = 0;
    for (const place of all.rows) {
      s.check();
      if (
        !finite(place.latitude) ||
        !finite(place.longitude) ||
        distanceKm(lat, lng, place.latitude, place.longitude) > 5 + 1e-6
      )
        bad += 1;
    }
    if (bad) return s.end.failed(bad);
    if (!all.rows.some((place) => place.id === located.id)) s.end.failed();
  });
  await report.step('V19', 'find the places inside a box', async (s) => {
    if (!located) return s.end.notPossible('no place with coordinates');
    const lat = located.latitude as number;
    const lng = located.longitude as number;
    const south = Math.max(-90, lat - 0.1);
    const north = Math.min(90, lat + 0.1);
    const west = Math.max(-180, lng - 0.1);
    const east = Math.min(180, lng + 0.1);
    const all = await pagesOf(
      s,
      client(),
      `/v2/places?bbox=${west},${south},${east},${north}`
    );
    if (!all.ok) return s.end.failed();
    s.list('place', all.rows.length);
    let bad = 0;
    for (const place of all.rows) {
      s.check();
      if (
        !finite(place.latitude) ||
        !finite(place.longitude) ||
        place.latitude < south - 1e-9 ||
        place.latitude > north + 1e-9 ||
        place.longitude < west - 1e-9 ||
        place.longitude > east + 1e-9
      )
        bad += 1;
    }
    if (bad) return s.end.failed(bad);
    if (!all.rows.some((place) => place.id === located.id)) s.end.failed();
  });

  // ---- every media file ---------------------------------------------------
  const branding = object(at(community, 'branding'));
  addMedia(
    object(branding.displayImage).fileId,
    'community',
    communityId,
    'community_display_image'
  );
  addMedia(
    object(branding.backgroundImage).fileId,
    'community',
    communityId,
    'community_background_image'
  );
  for (const logo of rows(branding.sponsorLogos))
    addMedia(logo.fileId, 'community', communityId, 'sponsor_logo');
  addMedia(
    at(mapConfig, 'staticMapFileId'),
    'community',
    communityId,
    'static_map'
  );
  const files = [...media.values()];

  await report.step('V18', 'read the record of every media file', async (s) => {
    s.list('file', files.length);
    if (files.length === 0) return s.end.notPossible('no media');
    let bad = 0;
    for (const file of files) {
      s.check();
      // A story carries the record of its own media.
      if (file.byteSize !== undefined && file.mimeType) continue;
      const reply = await client().request(
        'GET',
        `/v2/media/${file.fileId}/metadata`
      );
      const mimeType = text(at(reply.json, 'data', 'mimeType'));
      const byteSize = num(at(reply.json, 'data', 'byteSize'));
      if (!s.expect(reply, 200)) {
        bad += 1;
        file.skip = true;
        report.item(file.noun, file.id, file.role);
      } else if (mimeType === null || byteSize === undefined) {
        s.mismatch();
        bad += 1;
        file.skip = true;
      } else {
        file.mimeType = mimeType;
        file.byteSize = byteSize;
      }
    }
    if (bad) s.end.failed(bad);
  });

  await report.step('M09', 'read every media file in full', async (s) => {
    s.list('file', files.length);
    if (files.length === 0) return s.end.notPossible('no media');
    s.total(files.length);
    let bad = 0;
    for (const file of files) {
      s.check();
      if (file.skip || file.byteSize === undefined) {
        bad += 1;
        continue;
      }
      const reply = await client().stream('GET', `/v2/media/${file.fileId}`, {
        atMostBytes: file.byteSize + 1,
      });
      const type = reply.headers.get('content-type');
      if (!s.expect(reply, 200)) {
        bad += 1;
        report.item(file.noun, file.id, file.role);
      } else if (!typeMatches(type, file.mimeType)) {
        s.mismatch();
        bad += 1;
        report.item(
          file.noun,
          file.id,
          file.role,
          'type',
          type ?? '',
          file.mimeType ?? ''
        );
      } else if (reply.bytes !== file.byteSize) {
        s.mismatch();
        bad += 1;
        report.item(
          file.noun,
          file.id,
          file.role,
          'size',
          reply.bytes,
          file.byteSize
        );
      }
    }
    if (bad) s.end.failed(bad);
  });

  await report.step(
    'M09',
    'read the first bytes of every media file',
    async (s) => {
      if (files.length === 0) return s.end.notPossible('no media');
      s.total(files.length);
      let good = 0;
      let bad = 0;
      for (const file of files) {
        s.check();
        if (file.skip || file.byteSize === undefined) {
          bad += 1;
          continue;
        }
        // An empty file has nothing to play: the API answers 416.
        if (file.byteSize === 0) {
          const empty = await client().stream(
            'GET',
            `/v2/media/${file.fileId}`,
            {
              headers: { range: 'bytes=0-7' },
              atMostBytes: 8,
            }
          );
          if (!s.expect(empty, 416)) {
            bad += 1;
            report.item(file.noun, file.id, file.role);
          } else good += 1;
          continue;
        }
        const reply = await client().stream('GET', `/v2/media/${file.fileId}`, {
          headers: { range: 'bytes=0-7' },
          atMostBytes: 9,
        });
        const type = reply.headers.get('content-type');
        const wanted = Math.min(8, file.byteSize);
        if (!s.expect(reply, 206)) {
          bad += 1;
          report.item(file.noun, file.id, file.role);
        } else if (reply.bytes !== wanted) {
          s.mismatch();
          bad += 1;
          report.item(
            file.noun,
            file.id,
            file.role,
            'size',
            reply.bytes,
            wanted
          );
        } else if (!typeMatches(type, file.mimeType)) {
          s.mismatch();
          bad += 1;
          report.item(
            file.noun,
            file.id,
            file.role,
            'type',
            type ?? '',
            file.mimeType ?? ''
          );
        } else good += 1;
      }
      if (bad) s.end.failed(bad);
      else s.count(good, files.length);
    }
  );

  if (writer)
    await report.step('C32', 'open the import page', async (s) => {
      const all = await pagesOf(s, client(), '/v2/imports');
      if (!all.ok) return s.end.failed();
      s.list('import', all.rows.length, all.pages);
    });

  // ---- the own sessions, and the lists only an admin sees -----------------
  await report.step('V11', 'list the own sessions', async (s) => {
    if (role !== 'admin') return s.end.notPossible('only an admin may');
    const reply = await client().request(
      'GET',
      `/v2/users/${state.userId}/sessions`
    );
    if (!s.expect(reply, 200)) return;
    s.list('session', dataRows(reply).length);
  });
  if (role === 'admin') {
    await report.step('D01', 'read every users page', async (s) => {
      const all = await pagesOf(s, client(), '/v2/users');
      if (!all.ok) return s.end.failed();
      s.list('user', all.rows.length, all.pages);
    });
    await report.step('V12', 'read every audit log page', async (s) => {
      const all = await pagesOf(s, client(), '/v2/community/audit-entries');
      if (!all.ok) return s.end.failed();
      s.list('entry', all.rows.length, all.pages);
    });
  }

  return {
    start: {
      stories: storyTotal,
      places: placeRows.length,
      speakers: speakerRows.length,
    },
    mapConfig,
  };
}

/**
 * One try of each kind of thing the role may not do (step 4 of the brief).
 * Each try is a request the API must refuse with the documented status; each
 * would change nothing even where it was not refused (an empty body, a value
 * the API cannot accept, or a record named with the run id that the cleanup
 * removes).
 */
export async function notAllowedPhase(ctx: Ctx): Promise<void> {
  const { report, state } = ctx;
  const role = state.role ?? 'viewer';
  const client = ctx.session;
  const never = (what: string) => `${state.runId} never ${what}`;
  // What a request may make when the API does not refuse it, and whether
  // its answer held the id of that (then it is what the run made, and the
  // cleanup removes it). Without an id, or without an answer, it stays open.
  type MayMake = [made: Made, holds: (reply: Reply) => boolean];
  const taken = (
    kind: keyof Created,
    id: number | string | undefined
  ): boolean => {
    if (id === undefined) return false;
    (state.created[kind] as unknown[]).push(id);
    return true;
  };
  const story = (reply: Reply): boolean =>
    taken('stories', idOf(at(reply.json, 'data', 'id')));
  const place = (reply: Reply): boolean =>
    taken('places', idOf(at(reply.json, 'data', 'id')));
  const speaker = (reply: Reply): boolean =>
    taken('speakers', idOf(at(reply.json, 'data', 'id')));
  const file = (reply: Reply): boolean =>
    taken('files', str(at(reply.json, 'data', 'id')));
  const probe = async (
    id: string,
    say: string,
    method: string,
    path: string,
    options: CallOptions,
    mayMake?: MayMake
  ): Promise<void> => {
    await report.step(id, say, async (s) => {
      const send = (): Promise<Reply> =>
        client().request(method, path, options);
      const reply = mayMake
        ? await change(ctx, mayMake[0], send, mayMake[1])
        : await send();
      if (s.expect(reply, 403)) return s.end.notAllowed();
    });
  };

  if (role === 'viewer' || role === 'member') {
    await probe(
      'C02',
      'try to create a story',
      'POST',
      '/v2/stories',
      { json: { title: never('a story') } },
      ['story', story]
    );
    await probe(
      'C10',
      'try to create a place',
      'POST',
      '/v2/places',
      { json: { name: never('a place') } },
      ['place', place]
    );
    await probe(
      'C20',
      'try to create a speaker',
      'POST',
      '/v2/speakers',
      { json: { name: never('a speaker') } },
      ['speaker', speaker]
    );
    const upload = rawUpload(
      {},
      { name: `${state.runId}-never.png`, type: 'image/png', bytes: PNG_BYTES }
    );
    await probe(
      'C02',
      'try to upload story media',
      'POST',
      upload.path,
      { rawBody: upload.rawBody, headers: upload.headers },
      ['file', file]
    );
    await probe('C30', 'try to open the import page', 'GET', '/v2/imports', {});
  }
  if (role !== 'admin') {
    await probe('D01', 'try to open the users page', 'GET', '/v2/users', {});
    await probe(
      'D08',
      'try to change the community settings',
      'PATCH',
      '/v2/community',
      { json: {} }
    );
    await probe(
      'D06',
      'try to change the map settings',
      'PUT',
      '/v2/community/map-config',
      { json: { zoom: -1 } }
    );
    await probe(
      'V07',
      'try to make recovery codes',
      'POST',
      '/v2/auth/recovery-codes',
      { json: {} }
    );
    await probe(
      'V12',
      'try to read the audit log',
      'GET',
      '/v2/community/audit-entries',
      {}
    );
  } else {
    await probe(
      'V10',
      'try to issue a one-time code for the own account',
      'POST',
      `/v2/users/${state.userId}/login-codes`,
      {}
    );
    await probe(
      'D04',
      'try to reset the own password through the user form',
      'POST',
      `/v2/users/${state.userId}/password-reset`,
      { json: {} }
    );
  }
}
