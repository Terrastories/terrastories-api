/**
 * Read-only crawl of every public Explore route on two servers (#428). Sends
 * GET only, without cookies or credentials, one request at a time per server.
 */
import { createHash } from 'node:crypto';
import { deriveTopicNormalized } from '../../src/shared/utils/derived-columns.js';
import { CONVERTED, type Context, optionKey } from './allowed.js';
import {
  checkV2,
  compareAnswers,
  essence,
  fingerprint,
  mediaMapping,
  type Answer,
  type Difference,
  type MediaPair,
  type Route,
} from './compare.js';

/** The live app. Run against the private V1, never against these. */
const REFUSED_HOSTS = ['our.terrastories.app', 'terrastories.herokuapp.com'];

const MAX_PAGES = 500;

/** A larger JSON answer is a failure; it is not read to its end. */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

/** The type a V1 file name suggests, among those V2 converts. */
const typeByName = (url: string) => {
  const path = url.split('?')[0]!;
  if (/\.svgz?$/i.test(path)) return 'image/svg+xml';
  return /\.(mpe?g|mpe|m2v)$/i.test(path) ? 'video/mpeg' : undefined;
};

/** Always sampled: V1 calls it, or names it like, a type V2 converts. */
const mayBeConverted = ({ v1, contentType = '' }: MediaPair) =>
  Object.hasOwn(CONVERTED, contentType) || typeByName(v1) !== undefined;

/**
 * The type V2 must serve instead of V1's, when the file is SVG or MPEG by
 * V1's payload or its served type. The name counts only when V1 states
 * neither: an opaque download and no contentType.
 */
export const convertedTo = ({ v1, contentType }: MediaPair, served: string) =>
  CONVERTED[contentType ?? ''] ??
  CONVERTED[served] ??
  (!contentType && served === 'application/octet-stream'
    ? CONVERTED[typeByName(v1) ?? '']
    : undefined);

/** Messages are fixed text: they are safe to print. */
export class RefusedError extends Error {}

export function checkUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RefusedError('a base URL is not a valid URL');
  }
  if (!['http:', 'https:'].includes(url.protocol))
    throw new RefusedError('a base URL must use http or https');
  if (url.username || url.password)
    throw new RefusedError('a base URL must not hold credentials');
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (REFUSED_HOSTS.some((h) => host === h || host.endsWith('.' + h)))
    throw new RefusedError('refusing to run against the live V1 app');
  return url;
}

/** A story to open by community slug and id, even when no list returns it. */
export interface StoryRef {
  slug: string;
  id: number;
}

/**
 * Parses repeated "--story SLUG:ID" values. A slug that is not a --community,
 * or an id that is not a positive whole number, is refused; a repeated story
 * is kept once. The message never repeats a value.
 */
export function storyRefs(
  values: string[] = [],
  communities: string[] = []
): StoryRef[] {
  const refs = new Map<string, StoryRef>();
  for (const value of values) {
    const match = /^([^:]+):([0-9]+)$/.exec(value);
    const slug = match?.[1];
    const id = Number(match?.[2]);
    if (
      slug === undefined ||
      !communities.includes(slug) ||
      !Number.isSafeInteger(id) ||
      id < 1
    )
      throw new RefusedError(
        'a --story value must be SLUG:ID of a --community, with a positive whole id'
      );
    refs.set(slug + ':' + id, { slug, id });
  }
  return [...refs.values()];
}

export interface CrawlOptions {
  v1: string;
  v2: string;
  communities: string[];
  capturedAt: Date;
  /** Stories to open by slug and id, even when no list returns them. */
  stories?: StoryRef[];
  /** Other origins media may be read from (the private V1's file store). */
  mediaOrigins?: string[];
  delayMs?: number;
  timeoutMs?: number;
  pageSize?: number;
  filterSamples?: number;
  /** Media URLs checked per community and field path. */
  mediaSamples?: number;
  mapboxExposed?: Context['mapboxExposed'];
  v1DefaultStyle?: string;
}

/** Where a request was made: positions and ids, never slugs or queries. */
export interface Where {
  route: Route;
  /** 1-based position in the community list the caller gave. */
  community?: number;
  id?: number;
}

export type Side = 'v1' | 'v2';
export type Failure = Where & {
  side: Side;
  code:
    | 'network'
    | 'timeout'
    | 'redirect'
    | 'rate-limited'
    | 'server-error'
    | 'bad-json'
    | 'too-large'
    | 'unexpected-status' // a list route did not answer 200
    | 'paging'
    | 'media-origin'
    | 'media-unavailable';
};
export type Record_ = Difference & { fingerprint: string; request: Where };

export interface Report {
  requests: number;
  mediaChecked: number;
  /** Distinct V1/V2 file pairs seen, and how many had their bytes compared. */
  identity: { compared: number; unproven: number };
  /** Communities with no stated Mapbox exposure. */
  unstated: number;
  /** Communities V1 lists that the caller did not pass. */
  notPassed: number;
  /** Distinct media URLs per route and field path, and how many were read. */
  media: Array<{
    route: Route;
    path: string;
    sampled: number;
    total: number;
  }>;
  /** Stories counted by V1 that its list does not serve, per community. */
  unlisted: Array<{ community: number; count: number }>;
  records: Record_[];
  failures: Failure[];
  /** 1-based positions of communities that could not be compared. */
  skipped: number[];
}

/** A failure keeps the status, when there was one. */
type Fetched = { answer: Answer } | { code: Failure['code']; status?: number };
type Body = Record<string, any>;

const errorCode = (error: unknown) =>
  (error as Error).name === 'TimeoutError' ? 'timeout' : 'network';

/** The body as text, or undefined when it is over the limit. */
async function boundedText(response: Response): Promise<string | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    // Leaving the loop cancels the rest of the body.
    if (size > MAX_BODY_BYTES) return undefined;
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Read-only requests to the two servers, for the crawl and the replay: GET
 * only, no credentials, no redirect followed, never to the live V1.
 */
export function client(
  bases: Record<Side, URL>,
  timeoutMs = 15_000,
  onRequest: () => void = () => {}
) {
  const request = async (url: URL, accept: string, timeout = timeoutMs) => {
    checkUrl(url.href);
    onRequest();
    return fetch(url, {
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
      headers: { Accept: accept },
      signal: AbortSignal.timeout(timeout),
    });
  };

  const get = async (side: Side, path: string): Promise<Fetched> => {
    const base = bases[side];
    // Joined as text: resolved against the base, "//api" would name a host.
    const url = new URL(base.origin + base.pathname.replace(/\/+$/, '') + path);
    if (url.origin !== base.origin)
      throw new RefusedError('refusing to send to a server that was not given');
    try {
      const response = await request(url, 'application/json');
      const { status } = response;
      const body = await boundedText(response);
      if (status >= 300 && status < 400) return { code: 'redirect', status };
      if (status === 429) return { code: 'rate-limited', status };
      if (status >= 500) return { code: 'server-error', status };
      if (body === undefined) return { code: 'too-large', status };
      const contentType = response.headers.get('content-type');
      if (status === 200) {
        try {
          JSON.parse(body);
        } catch {
          return { code: 'bad-json', status };
        }
      }
      return { answer: { status, contentType, body } };
    } catch (error) {
      return { code: errorCode(error) };
    }
  };

  return { request, get };
}

export async function crawl(options: CrawlOptions): Promise<Report> {
  const bases = { v1: checkUrl(options.v1), v2: checkUrl(options.v2) };
  const mediaOrigins = (options.mediaOrigins ?? []).map(
    (value) => checkUrl(value).origin
  );
  const {
    delayMs = 250,
    timeoutMs = 15_000,
    pageSize = 50,
    filterSamples = 2,
    mediaSamples = 10,
  } = options;
  const report: Report = {
    requests: 0,
    mediaChecked: 0,
    identity: { compared: 0, unproven: 0 },
    unstated: options.communities.filter(
      (slug) => options.mapboxExposed?.[slug] === undefined
    ).length,
    notPassed: 0,
    media: [],
    unlisted: [],
    records: [],
    failures: [],
    skipped: [],
  };

  const { request, get } = client(bases, timeoutMs, () => report.requests++);
  const pause = () => new Promise((done) => setTimeout(done, delayMs));

  const record = (where: Where, differences: Difference[]) => {
    for (const d of differences)
      report.records.push({
        ...d,
        fingerprint: fingerprint(d),
        request: where,
      });
  };

  const mapping = mediaMapping();
  const conflicts = new Set<string>();
  /** V1 states a file's type beside some of its URLs only. */
  const types = new Map<string, string>();
  const keyOf = (pair: MediaPair) => JSON.stringify([pair.v1, pair.v2]);

  /** Media seen, by field (community, route, path) and then by file pair. */
  const fields = new Map<
    string,
    { where: Where; path: string; urls: Map<string, MediaPair> }
  >();
  const seeMedia = (where: Where, pair: MediaPair) => {
    const key = [where.community, where.route, pair.path].join(' ');
    const seen = fields.get(key) ?? {
      where,
      path: pair.path,
      urls: new Map<string, MediaPair>(),
    };
    const files = keyOf(pair);
    seen.urls.set(files, pair);
    fields.set(key, seen);
    if (pair.contentType) types.set(files, pair.contentType);
    const conflict = mapping(where.route, pair);
    if (conflict && !conflicts.has(files)) {
      conflicts.add(files);
      record(where, [conflict]);
    }
  };

  /** Request both sides and compare; returns the parsed 200 bodies. */
  const pair = async (
    where: Where,
    path: string,
    community?: string,
    query?: string,
    extra: {
      rowCreatedAt?: string;
      placeHasCoordinates?: boolean;
      /** What only further requests can tell about these two bodies. */
      emptyOptions?: (v1: Body, v2: Body) => Promise<Set<string>>;
      /**
       * Set for a page of a list: compare it with its rows only counted, and
       * add the whole answers here for the caller to compare their rows.
       */
      pages?: Array<[Answer, Answer]>;
      /** Spellings of one topic: V1 gets them all, V2 the one in the path. */
      topicSpellings?: string[];
    } = {}
  ): Promise<{ v1?: Body; v2?: Body } | null> => {
    await pause();
    const { topicSpellings } = extra;
    let v1Path = path;
    let topicAsked: string | undefined;
    if (topicSpellings) {
      const [route, query_] = path.split('?');
      const params = new URLSearchParams(query_);
      topicAsked = params.get('topic[]') ?? undefined;
      params.delete('topic[]');
      for (const topic of topicSpellings) params.append('topic[]', topic);
      v1Path = route + '?' + params;
    }
    const [v1, v2] = await Promise.all([
      get('v1', '/api' + v1Path),
      get('v2', '/explore' + path),
    ]);
    if ('code' in v1)
      report.failures.push({ ...where, side: 'v1', code: v1.code });
    if ('code' in v2)
      report.failures.push({ ...where, side: 'v2', code: v2.code });
    const context = contextFor(where, community, query, extra.rowCreatedAt);
    if ('code' in v1 || 'code' in v2) {
      // V2 is still checked for leaks when only V1 failed.
      if ('answer' in v2)
        record(where, checkV2(where.route, v2.answer, context));
      return null;
    }
    const parse = ({ status, body }: Answer) =>
      status === 200 ? (JSON.parse(body) as Body) : undefined;
    const bodies = { v1: parse(v1.answer), v2: parse(v2.answer) };
    const emptyOptions =
      bodies.v1 && bodies.v2
        ? await extra.emptyOptions?.(bodies.v1, bodies.v2)
        : undefined;
    let answers = [v1.answer, v2.answer] as const;
    const rows = [bodies.v1?.data?.stories, bodies.v2?.data?.stories];
    if (
      extra.pages &&
      rows.every(Array.isArray) &&
      answers.every(({ contentType }) => essence(contentType).includes('json'))
    ) {
      extra.pages.push([v1.answer, v2.answer]);
      // The rows are still checked for leaks here, page by page.
      record(
        where,
        checkV2(where.route, asAnswer({ data: { stories: rows[1] } }), context)
      );
      // Nulls keep the page's row count while the rows move between pages.
      const counted = (answer: Answer, body: Body): Answer => ({
        ...answer,
        body: JSON.stringify({
          ...body,
          data: { ...body.data, stories: body.data.stories.map(() => null) },
        }),
      });
      answers = [
        counted(v1.answer, bodies.v1!),
        counted(v2.answer, bodies.v2!),
      ];
    }
    const differences = compareAnswers(where.route, ...answers, {
      ...context,
      emptyOptions,
      placeHasCoordinates: extra.placeHasCoordinates,
      topicSpellings,
      topicAsked,
    });
    // V1 echoes every spelling. The same echo from V2 would be equal and wrong.
    const echo = bodies.v2?.meta?.nextPageMeta?.topic;
    if (topicSpellings && Array.isArray(echo) && echo.length > 1)
      if (!differences.some((d) => d.path === 'meta.nextPageMeta.topic'))
        differences.push({
          route: where.route,
          step: 'value',
          kind: 'value',
          path: 'meta.nextPageMeta.topic',
          v1: { type: 'array', length: 1 },
          v2: { type: 'array', length: echo.length },
          verdict: 'unexplained',
          ...(query ? { query } : {}),
        });
    record(where, differences);
    // A row written after the copy was taken is expected not to be found.
    const notCopied = differences.some(
      (d) => d.kind === 'status' && d.verdict === 'changed'
    );
    // Matching errors would compare nothing and still pass. Every story and
    // place requested was named by a 200 answer. A community that does not
    // answer is reported as skipped.
    if (where.route !== 'community' && !notCopied)
      for (const [side, { status }] of [
        ['v1', v1.answer],
        ['v2', v2.answer],
      ] as const)
        if (status !== 200)
          report.failures.push({ ...where, side, code: 'unexpected-status' });
    return bodies;
  };

  const contextFor = (
    where: Where,
    community?: string,
    query?: string,
    rowCreatedAt?: string
  ) => ({
    capturedAt: options.capturedAt,
    community,
    query,
    rowCreatedAt,
    v2Origin: bases.v2.origin,
    mapboxExposed: options.mapboxExposed,
    v1DefaultStyle: options.v1DefaultStyle,
    onMedia: (media: MediaPair) => seeMedia(where, media),
  });

  const asAnswer = (body: Body): Answer => ({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });

  const ids = (list: unknown, key = 'id'): number[] =>
    Array.isArray(list)
      ? list.map((item) => item?.[key]).filter(Number.isSafeInteger)
      : [];

  /** The sort name or filter category of a list query, never its value. */
  const label = ([first, second]: Array<[string, string]>) => {
    if (!first) return undefined;
    const [name, value] = first;
    const safe = (text: string) => (/^[a-z_]{1,30}$/.test(text) ? text : '?');
    // A sort and its direction are the tool's own words, not data.
    return name === 'sort_by'
      ? 'sort=' + safe(value) + ' ' + safe(second?.[1] ?? '')
      : 'filter=' + safe(name.replace(/\[\]$/, ''));
  };

  // ---- community list and search ------------------------------------------
  const index = await pair({ route: 'communities' }, '/communities');
  report.notPassed = ((index?.v1?.data ?? []) as Body[]).filter(
    (item) => !options.communities.includes(item?.slug)
  ).length;

  for (const [position, slug] of options.communities.entries()) {
    const community = position + 1;
    const root = '/communities/' + encodeURIComponent(slug);
    const card = (index?.v1?.data as Body[] | undefined)?.find(
      (item) => item?.slug === slug
    );
    if (typeof card?.name === 'string')
      await pair(
        { route: 'communities', community },
        '/communities?' + new URLSearchParams({ search: card.name }),
        slug
      );

    /** Asks V1 for the list of each filter option that V2 does not offer. */
    const emptyOptions = async (v1: Body, v2: Body) => {
      const offered = (body: Body) =>
        (Array.isArray(body.data?.filters) ? body.data.filters : []) as Body[];
      const kept = new Set(offered(v2).map(optionKey));
      const empty = new Set<string>();
      for (const option of offered(v1)) {
        const key = optionKey(option);
        if (kept.has(key)) continue;
        await pause();
        const params = new URLSearchParams({
          [String(option?.category) + '[]']: String(option?.value),
          limit: String(pageSize),
        });
        const list = await get('v1', '/api' + root + '/stories?' + params);
        if ('code' in list) {
          report.failures.push({
            route: 'stories',
            community,
            side: 'v1',
            code: list.code,
          });
          continue;
        }
        if (list.answer.status !== 200) continue;
        const body = JSON.parse(list.answer.body) as Body;
        if (body.meta?.total === 0 && body.data?.stories?.length === 0)
          empty.add(key);
      }
      return empty;
    };

    const show = await pair(
      { route: 'community', community },
      root,
      slug,
      undefined,
      { emptyOptions }
    );
    if (!show?.v1 || !show.v2) {
      report.skipped.push(community);
      continue;
    }

    const stories = new Set<number>();
    // Asked for with --story: opened whether a list returns them or not.
    const requested = new Set(
      (options.stories ?? [])
        .filter((ref) => ref.slug === slug)
        .map((ref) => ref.id)
    );
    const listedByV2 = new Set<number>();
    // Public stories that V1 counts and does not list, and what it does list.
    let gap = 0;
    const listedByV1 = new Set<number>();
    // What V1's story lists say about when each story was created.
    const createdAt = new Map<number, string>();
    const places = new Set<number>();
    for (const body of [show.v1, show.v2]) {
      for (const id of ids(body.data?.points)) places.add(id);
      const filters = (body.data?.filters ?? []) as Body[];
      for (const id of ids(
        filters.filter((o) => o?.category === 'places'),
        'value'
      ))
        places.add(id);
    }
    // V1 offers every place of a public story as a filter option, and maps all
    // of them but those without any coordinate (Place.with_valid_coordinates).
    const mapped = show.v1.data?.points;
    const unmapped = new Set(
      Array.isArray(mapped)
        ? ids(
            ((show.v1.data?.filters ?? []) as Body[]).filter(
              (o) => o?.category === 'places'
            ),
            'value'
          )
        : []
    );
    for (const id of ids(mapped)) unmapped.delete(id);

    // ---- story list: every sort, a few values of every filter -------------
    const queries: Array<Array<[string, string]>> = [[]];
    for (const [by, dir] of [
      ['title', 'asc'],
      ['title', 'desc'],
      ['updated_at', 'desc'],
      ['created_at', 'asc'],
    ] as const)
      queries.push([
        ['sort_by', by],
        ['sort_dir', dir],
      ]);
    const used = new Map<string, number>();
    for (const option of (show.v1.data?.filters ?? []) as Body[]) {
      const category = String(option?.category);
      const count = used.get(category) ?? 0;
      if (count >= filterSamples) continue;
      used.set(category, count + 1);
      queries.push([[category + '[]', String(option.value)]]);
    }

    // V2 joins the spellings of a topic (capitals, outer spaces), and V1 does
    // not. So V2's list of one spelling must equal V1's list of them all. V2's
    // own code says which topics it joins; the rule allows fewer.
    const topics = ((show.v1.data?.filters ?? []) as Body[])
      .filter((o) => o?.category === 'topic' && typeof o.value === 'string')
      .map((o) => o.value as string);
    const spellings = ([first]: Array<[string, string]>) => {
      if (first?.[0] !== 'topic[]') return undefined;
      const key = deriveTopicNormalized(first[1]);
      const all = topics.filter((t) => deriveTopicNormalized(t) === key);
      return all.length > 1 ? all : undefined;
    };

    for (const query of queries) {
      const where: Where = { route: 'stories', community };
      const walked = {
        v1: { seen: new Set<number>(), total: undefined as unknown },
        v2: { seen: new Set<number>(), total: undefined as unknown },
      };
      // Ties and title order move rows between pages, so whole lists compare.
      const joined = { v1: [] as unknown[], v2: [] as unknown[] };
      let meta: unknown;
      let listed = true;
      const pages: Array<[Answer, Answer]> = [];
      let more = true;
      let complete = true;
      for (let page = 0; more; page++) {
        if (page === MAX_PAGES) {
          complete = false;
          report.failures.push({ ...where, side: 'v1', code: 'paging' });
          break;
        }
        const params = new URLSearchParams(query);
        params.set('limit', String(pageSize));
        params.set('offset', String(page * pageSize));
        const bodies = await pair(
          where,
          root + '/stories?' + params,
          slug,
          label(query),
          { pages, topicSpellings: spellings(query) }
        );
        if (!bodies?.v1 || !bodies.v2) {
          complete = false;
          break;
        }
        more = false;
        meta ??= bodies.v1.meta;
        for (const side of ['v1', 'v2'] as const) {
          const body = bodies[side]!;
          if (Array.isArray(body.data?.stories))
            joined[side].push(...body.data.stories);
          else listed = false;
          for (const id of ids(body.data?.stories)) {
            walked[side].seen.add(id);
            stories.add(id);
            if (side === 'v2') listedByV2.add(id);
          }
          if (side === 'v1')
            for (const row of (body.data?.stories ?? []) as Body[])
              if (typeof row?.createdAt === 'string')
                createdAt.set(row.id, row.createdAt);
          for (const id of ids(body.data?.points)) places.add(id);
          walked[side].total = body.meta?.total;
          more ||= body.meta?.hasNextPage === true;
        }
      }
      if (complete && listed) {
        const whole = (rows: unknown[]) =>
          asAnswer({ data: { stories: rows }, meta } as Body);
        record(
          where,
          compareAnswers(
            'stories',
            whole(joined.v1),
            whole(joined.v2),
            contextFor(where, slug, label(query))
          ).filter((d) => d.v1.type !== 'not-compared') // checked per page
        );
      } else {
        // The lists cannot be joined, so each page's rows are compared.
        for (const [v1, v2] of pages)
          record(
            where,
            compareAnswers(
              'stories',
              v1,
              v2,
              contextFor(where, slug, label(query))
            ).filter(
              (d) =>
                d.path.startsWith('data.stories[') &&
                d.v1.type !== 'not-compared'
            )
          );
      }
      if (!complete) continue;
      // Rails counts every public story but lists only those with a place.
      const counted = show.v1.data?.storiesCount;
      const total = walked.v1.total;
      if (
        query.length === 0 &&
        typeof counted === 'number' &&
        typeof total === 'number' &&
        counted > total
      ) {
        gap = counted - total;
        for (const id of walked.v1.seen) listedByV1.add(id);
      }
      // Following the pages must reach every row the total announces.
      for (const side of ['v1', 'v2'] as const)
        if (walked[side].seen.size !== walked[side].total)
          report.failures.push({ ...where, side, code: 'paging' });
    }

    // ---- details ----------------------------------------------------------
    // Each story once, whether a list returned it or --story asked for it.
    for (const id of [...new Set([...stories, ...requested])].sort(
      (a, b) => a - b
    )) {
      const bodies = await pair(
        { route: 'story', community, id },
        `${root}/stories/${id}`,
        slug,
        undefined,
        // A story a V2 list returned was copied, however new V1 says it is.
        {
          rowCreatedAt: listedByV2.has(id) ? undefined : createdAt.get(id),
        }
      );
      for (const body of [bodies?.v1, bodies?.v2])
        for (const place of ids(body?.data?.places)) places.add(place);
      // A --story that no list returned is compared now: one story less in the
      // gap. One that did not open leaves the gap as it was.
      if (requested.has(id) && !listedByV1.has(id) && bodies?.v1?.data) gap--;
    }
    if (gap > 0) report.unlisted.push({ community, count: gap });
    for (const id of [...places].sort((a, b) => a - b))
      await pair(
        { route: 'place', community, id },
        `${root}/places/${id}`,
        slug,
        undefined,
        { placeHasCoordinates: unmapped.has(id) ? false : undefined }
      );
  }

  // ---- media sample ---------------------------------------------------------
  type Read = { status: number; type: string; digest?: string };
  /** Size and hash of the body, streamed; neither is written or printed. */
  const digestOf = async (response: Response) => {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      hash.update(chunk);
    }
    return size + ':' + hash.digest('hex');
  };
  const read = async (
    side: Side,
    value: string,
    bytes: boolean
  ): Promise<Read | { code: Failure['code'] }> => {
    try {
      let url = new URL(value, bases[side]);
      for (let hop = 0; hop < 4; hop++) {
        if (
          url.origin !== bases[side].origin &&
          !mediaOrigins.includes(url.origin)
        )
          return { code: 'media-origin' };
        // Whole files may be large, so media gets a longer time limit.
        const response = await request(url, '*/*', timeoutMs * 20);
        const location = response.headers.get('location');
        const { status } = response;
        if (status < 300 || status >= 400 || !location) {
          const type = essence(response.headers.get('content-type'));
          if (bytes && status === 200)
            return { status, type, digest: await digestOf(response) };
          await response.body?.cancel();
          return { status, type };
        }
        await response.body?.cancel();
        url = new URL(location, url);
      }
      return { code: 'redirect' };
    } catch (error) {
      if (error instanceof RefusedError) return { code: 'media-origin' };
      return { code: errorCode(error) };
    }
  };

  // A quota per field, so that one page cannot use up the sample.
  const sample = new Map<string, { files: MediaPair; where: Where }>();
  for (const { where, urls } of fields.values()) {
    let taken = 0;
    for (const [key, pair] of urls) {
      const files = { ...pair, contentType: types.get(key) };
      if (!mayBeConverted(files) && taken++ >= mediaSamples) continue;
      if (!sample.has(key)) sample.set(key, { files, where });
    }
  }
  const coverage = new Map<string, Report['media'][number]>();
  for (const { where, path, urls } of fields.values()) {
    const key = where.route + ' ' + path;
    const row = coverage.get(key) ?? {
      route: where.route,
      path,
      sampled: 0,
      total: 0,
    };
    row.total += urls.size;
    row.sampled += [...urls.keys()].filter((key) => sample.has(key)).length;
    coverage.set(key, row);
  }
  report.media = [...coverage.values()];

  for (const { files, where } of sample.values()) {
    await pause();
    report.mediaChecked++;
    // A variant differs in bytes by design. So does a converted file, which
    // only the served types can tell: its hashes are taken and not compared.
    const bytes =
      !Object.hasOwn(CONVERTED, files.contentType ?? '') &&
      files.v1.includes('/rails/active_storage/blobs/');
    const [a, b] = await Promise.all([
      read('v1', files.v1, bytes),
      read('v2', files.v2, bytes),
    ]);
    const request_: Where = { ...where, route: 'media' };
    if ('code' in a)
      report.failures.push({ ...request_, side: 'v1', code: a.code });
    if ('code' in b)
      report.failures.push({ ...request_, side: 'v2', code: b.code });
    // V2 must not serve these types, whatever V1 does.
    const unmigrated = 'type' in b && Object.hasOwn(CONVERTED, b.type);
    if (unmigrated)
      record(request_, [
        {
          route: 'media',
          step: 'content-type',
          kind: 'unmigrated',
          path: files.path,
          v1: { type: 'not-compared' },
          v2: { type: b.type },
          verdict: 'unexplained',
        },
      ]);
    if ('code' in a || 'code' in b) continue;
    const converted = convertedTo(files, a.type);
    let difference: Difference | undefined;
    const base = { route: 'media', path: '', verdict: 'unexplained' } as const;
    if (a.status !== b.status)
      difference = {
        ...base,
        step: 'status',
        kind: 'status',
        v1: { type: 'status', status: a.status },
        v2: { type: 'status', status: b.status },
      };
    else if (a.status !== 200 && a.status !== 206)
      for (const side of ['v1', 'v2'] as const)
        report.failures.push({
          ...request_,
          side,
          code: 'media-unavailable',
        });
    else if (!unmigrated && b.type !== (converted ?? a.type))
      difference = {
        ...base,
        step: 'content-type',
        kind: 'content-type',
        v1: { type: a.type },
        v2: { type: b.type },
      };
    else if (!unmigrated && !converted && a.digest && b.digest) {
      report.identity.compared++;
      if (a.digest !== b.digest)
        difference = {
          ...base,
          step: 'value',
          kind: 'bytes',
          v1: { type: 'bytes' },
          v2: { type: 'bytes' },
        };
    }
    if (difference) record(request_, [difference]);
  }
  const seen = new Set([...fields.values()].flatMap((f) => [...f.urls.keys()]));
  report.identity.unproven = seen.size - report.identity.compared;
  return report;
}
