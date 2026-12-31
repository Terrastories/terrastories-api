/**
 * Pure comparison of one V1 (Rails) answer with the matching V2 /explore
 * answer (#428). crawl.ts uses it; a later traffic replay must use the same
 * function.
 *
 *   compareAnswers(route, v1, v2, options) -> Difference[]
 *   checkV2(route, v2, options) -> Difference[], also part of compareAnswers
 *   mediaMapping()(route, pair) -> Difference | undefined, over a whole run
 *
 * Steps run in order: status, content type, structure, values. A different
 * status or content type ends the comparison; structure and values are both
 * reported, so one never hides another. A Difference never holds a value from
 * either answer.
 *
 * "changed" covers only a value that differs inside a row whose updatedAt is
 * after the capture, rows only V1 has whose createdAt is after it, and a story
 * detail V2 answers 404 when V1 says the story was created after it. Never a
 * missing or extra field, a type, a media URL, createdAt or an id.
 */
import { createHash } from 'node:crypto';
import {
  CONVERTED,
  RULES,
  type AllowedReason,
  type At,
  type Context,
} from './allowed.js';

export const ROUTES = {
  communities: '/api/communities',
  community: '/api/communities/:slug',
  stories: '/api/communities/:slug/stories',
  story: '/api/communities/:slug/stories/:id',
  place: '/api/communities/:slug/places/:id',
  media: 'media',
} as const;
export type Route = keyof typeof ROUTES;

export interface Answer {
  status: number;
  contentType: string | null;
  body: string;
}

export type Step = 'status' | 'content-type' | 'structure' | 'value';
export type Kind =
  | 'status'
  | 'content-type'
  | 'unparseable'
  | 'missing' // V1 has the field, V2 does not
  | 'extra' // V2 has a field V1 does not
  | 'type'
  | 'length'
  | 'rows' // same length, different ids or slugs
  | 'order'
  | 'value'
  | 'leak' // V2 serves a credential it must not (SPEC-V2 6.6)
  | 'unmigrated' // V2 serves a V1 media URL or an unconverted type
  | 'mapping' // V1 blobs and V2 files do not pair one to one
  | 'bytes'; // a sampled file differs
export type Verdict = 'allowed' | 'changed' | 'unexplained';

export interface Shape {
  type: string;
  length?: number;
  status?: number;
}

export interface Difference {
  route: Route;
  step: Step;
  kind: Kind;
  path: string;
  v1: Shape;
  v2: Shape;
  verdict: Verdict;
  reason?: AllowedReason;
  /** For list members: lost by V2, or only in V2. */
  direction?: 'missing' | 'extra';
  /** The sort and direction, or filter category, never a filter value. */
  query?: string;
}

export interface CompareOptions extends Context {
  /** When the copy was taken. */
  capturedAt?: Date;
  /** createdAt V1 states, elsewhere, for the story being requested. */
  rowCreatedAt?: string;
  /** Copied to every difference: "sort=title desc", "filter=topic". */
  query?: string;
  /** Receives each allowed media URL pair, for sampling. */
  onMedia?: (media: MediaPair) => void;
}

export interface MediaPair {
  v1: string;
  v2: string;
  path: string;
  /** contentType V1 states beside the URL, when it does. */
  contentType?: string;
  /** Slug of the community that serves the file. */
  community?: string;
}

/** One bug, one id: lengths and request ids are left out. Stable over runs. */
export function fingerprint(d: Difference): string {
  const parts = [d.route, d.step, d.kind, d.path];
  for (const side of [d.v1, d.v2]) parts.push(side.type, String(side.status));
  if (d.direction) parts.push(d.direction);
  if (d.query) parts.push(d.query);
  return createHash('sha256')
    .update(JSON.stringify(parts))
    .digest('hex')
    .slice(0, 12);
}

export const essence = (contentType: string | null) => {
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  if (type === '') return 'none';
  return /^[a-z0-9.+-]{1,40}\/[a-z0-9.+-]{1,60}$/.test(type) ? type : 'other';
};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Row = Date | undefined;

const ABSENT: Shape = { type: 'absent' };

function shapeOf(value: unknown): Shape {
  if (value === undefined) return ABSENT;
  if (value === null) return { type: 'null' };
  if (Array.isArray(value)) return { type: 'array', length: value.length };
  if (typeof value === 'string')
    return { type: 'string', length: value.length };
  return { type: typeof value };
}

const isObject = (value: unknown): value is { [key: string]: Json } =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A field name is safe to print only when it looks like one. */
const field = (key: string) =>
  /^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(key) ? key : '?';

/** The row a value belongs to, as far as updatedAt can tell. */
function rowOf(value: Json, inherited: Row, inList: boolean): Row {
  if (!isObject(value)) return inherited;
  if (typeof value.updatedAt === 'string') {
    const time = new Date(value.updatedAt);
    return Number.isNaN(time.getTime()) ? undefined : time;
  }
  // Another row without its own timestamp must not borrow its parent's.
  return inList || 'id' in value || 'slug' in value ? undefined : inherited;
}

/** Marks the key of the second and later rows that share a key. */
const REPEAT = String.fromCharCode(0);

/**
 * Rows keyed by id or slug, or null when the list is not such a list. A repeat
 * gets its own key, so it shows as a missing or extra row beside the others.
 */
function keyed(list: Json[]): Map<string, Json> | null {
  const rows = new Map<string, Json>();
  const times = new Map<string, number>();
  for (const item of list) {
    if (!isObject(item)) return null;
    // Filter options have neither id nor slug.
    const key =
      item.id ??
      item.slug ??
      (typeof item.category === 'string' && item.value !== undefined
        ? JSON.stringify([item.category, item.value])
        : undefined);
    if (typeof key !== 'number' && typeof key !== 'string') return null;
    const nth = times.get(String(key)) ?? 0;
    times.set(String(key), nth + 1);
    rows.set(nth ? String(key) + REPEAT + nth : String(key), item);
  }
  return rows;
}

const repeats = (list: Json[]) =>
  [...(keyed(list)?.keys() ?? [])].some((key) => key.includes(REPEAT));

const SECRET_TOKEN = /^sk\.|access_token=sk\.|\bsk\.eyJ/;
const PUBLIC_TOKEN = /^pk\.|access_token=pk\.|\bpk\.eyJ/;

const pathname = (url: string) => {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
};

/** The file id of a V2 public media URL. */
const v2File = (url: string) =>
  /^\/v2\/public\/communities\/[^/]+\/media\/([^/]+)$/.exec(pathname(url))?.[1];

/** A blob's signed id, shared by its own URL and its variants' URLs. */
const v1Blob = (url: string) =>
  /\/rails\/active_storage\/(?:blobs|representations)\/(?:(?:redirect|proxy)\/)?([^/]+)\//.exec(
    pathname(url)
  )?.[1] ?? pathname(url);

/**
 * Within one community, one V1 blob is one V2 file (a blob used by several
 * communities becomes a file in each, docs/RAILS-MIGRATION.md). Feed it every
 * pair of a run.
 */
export function mediaMapping() {
  const files = new Map<string, string>();
  const blobs = new Map<string, string>();
  return (route: Route, pair: MediaPair): Difference | undefined => {
    const blob = v1Blob(pair.v1);
    const file = v2File(pair.v2) ?? pathname(pair.v2);
    const fromBlob = JSON.stringify([pair.community, blob]);
    const fromFile = JSON.stringify([pair.community, file]);
    const conflict =
      (files.get(fromBlob) ?? file) !== file ||
      (blobs.get(fromFile) ?? blob) !== blob;
    if (!files.has(fromBlob)) files.set(fromBlob, file);
    if (!blobs.has(fromFile)) blobs.set(fromFile, blob);
    if (!conflict) return undefined;
    return {
      route,
      step: 'value',
      kind: 'mapping',
      path: pair.path,
      v1: { type: 'blob' },
      v2: { type: 'file' },
      verdict: 'unexplained',
    };
  };
}

/**
 * What is wrong in a V2 answer whatever V1 serves: a secret token anywhere,
 * any Mapbox token or mapbox:// style of a community marked as not exposing
 * them, a V1 media URL, an unconverted media type, and a blob id that is not
 * the file in its URL.
 */
export function checkV2(
  route: Route,
  v2: Answer,
  options: CompareOptions = {}
): Difference[] {
  const found: Difference[] = [];
  let body: unknown;
  try {
    body = JSON.parse(v2.body);
  } catch {
    body = v2.body;
  }
  const report = (kind: Kind, path: string, value: unknown) =>
    found.push({
      route,
      step: 'value',
      kind,
      path,
      v1: { type: 'not-compared' },
      v2: shapeOf(value),
      verdict: 'unexplained',
    });
  const visit = (
    value: unknown,
    path: string,
    key: string,
    slug: string | undefined
  ): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, `${path}[]`, key, slug);
    } else if (isObject(value)) {
      // Only the list of communities spans several communities.
      const own =
        route === 'communities' && typeof value.slug === 'string'
          ? value.slug
          : slug;
      const file =
        typeof value.url === 'string' ? v2File(value.url) : undefined;
      for (const [name, item] of Object.entries(value)) {
        const next = path ? `${path}.${field(name)}` : field(name);
        if (file && (name === 'blob' || name === 'blobId') && item !== file)
          report('mapping', next, item);
        visit(item, next, name, own);
      }
    } else if (typeof value === 'string' && value !== '') {
      const hidden =
        slug !== undefined && options.mapboxExposed?.[slug] === false;
      if (
        value.includes('/rails/active_storage/') ||
        (key === 'contentType' && Object.hasOwn(CONVERTED, value))
      )
        report('unmigrated', path, value);
      if (
        SECRET_TOKEN.test(value) ||
        (hidden &&
          (key === 'mapboxAccessToken' ||
            key === 'mapboxStyleAccessToken' ||
            key === 'mapboxStyleUrl' ||
            value.startsWith('mapbox://') ||
            PUBLIC_TOKEN.test(value)))
      )
        report('leak', path, value);
    }
  };
  visit(body, '', '', options.community);
  return found;
}

export function compareAnswers(
  route: Route,
  v1: Answer,
  v2: Answer,
  options: CompareOptions = {}
): Difference[] {
  // Kept apart from the steps: equality or an early stop must not hide one.
  const { query } = options;
  return [
    ...compareSteps(route, v1, v2, options),
    ...checkV2(route, v2, options),
  ].map((d) => (query ? { ...d, query } : d));
}

function compareSteps(
  route: Route,
  v1: Answer,
  v2: Answer,
  options: CompareOptions = {}
): Difference[] {
  const found: Difference[] = [];
  const newer = (row: Row) =>
    row !== undefined &&
    options.capturedAt !== undefined &&
    row > options.capturedAt;

  const answered: { root?: unknown } = {};
  const add = (
    step: Step,
    kind: Kind,
    path: string,
    a: unknown,
    b: unknown,
    extra: {
      changed?: boolean;
      direction?: Difference['direction'];
      shapes?: [Shape, Shape];
      at?: Omit<At, 'root'>;
    } = {}
  ): Difference => {
    const at: At = {
      siblings: {},
      ...extra.at,
      root: answered.root,
      ...(extra.direction ? { direction: extra.direction } : {}),
    };
    const rule = RULES.find(
      (r) =>
        r.kind === kind &&
        r.paths[route]?.includes(path) &&
        r.when(a, b, options, at)
    );
    const shapes = extra.shapes ?? [shapeOf(a), shapeOf(b)];
    const difference: Difference = {
      route,
      step,
      kind,
      path,
      v1: shapes[0],
      v2: shapes[1],
      verdict: rule ? 'allowed' : extra.changed ? 'changed' : 'unexplained',
      ...(rule ? { reason: rule.reason } : {}),
      ...(extra.direction ? { direction: extra.direction } : {}),
    };
    found.push(difference);
    if (rule?.reason === 'mediaUrl') {
      const type = at.siblings.contentType;
      options.onMedia?.({
        v1: a as string,
        v2: b as string,
        path,
        community: at.slug,
        ...(typeof type === 'string' ? { contentType: type } : {}),
      });
    }
    return difference;
  };

  if (v1.status !== v2.status) {
    add('status', 'status', '', v1.status, v2.status, {
      // The copy cannot hold a story written after it was taken.
      changed:
        route === 'story' &&
        v1.status === 200 &&
        v2.status === 404 &&
        newer(new Date(options.rowCreatedAt ?? '')),
      shapes: [
        { type: 'status', status: v1.status },
        { type: 'status', status: v2.status },
      ],
    });
    return found;
  }
  const types = [essence(v1.contentType), essence(v2.contentType)] as const;
  if (types[0] !== types[1]) {
    add('content-type', 'content-type', '', ...types, {
      shapes: [{ type: types[0] }, { type: types[1] }],
    });
    return found;
  }
  if (!types[0].includes('json')) {
    if (v1.body !== v2.body) add('value', 'value', '', v1.body, v2.body);
    return found;
  }
  let a: Json;
  let b: Json;
  try {
    a = JSON.parse(v1.body) as Json;
    b = JSON.parse(v2.body) as Json;
  } catch {
    add('structure', 'unparseable', '', v1.body, v2.body);
    return found;
  }

  answered.root = a;

  /** The row, slug and V1 object that a value sits in. */
  interface Place {
    row: Row;
    slug?: string;
    siblings: Record<string, unknown>;
  }
  const enter = (value: Json, from: Place, inList: boolean): Place => ({
    row: rowOf(value, from.row, inList),
    // Only the list of communities spans several communities.
    slug:
      route !== 'communities'
        ? from.slug
        : isObject(value) && typeof value.slug === 'string'
          ? value.slug
          : from.slug,
    siblings: from.siblings,
  });

  const createdLater = (value: Json) =>
    isObject(value) &&
    typeof value.createdAt === 'string' &&
    newer(new Date(value.createdAt));

  const walk = (a: Json, b: Json, path: string, here: Place): void => {
    // An edit cannot alter these, so it explains no difference in them.
    const fixed =
      /(^|\.)(createdAt|id|slug|blob|blobId)$/.test(path) ||
      RULES.some(
        (r) => r.reason === 'mediaUrl' && r.paths[route]?.includes(path)
      );
    if (shapeOf(a).type !== shapeOf(b).type) {
      add('structure', 'type', path, a, b, { at: here });
    } else if (isObject(a) && isObject(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const next = path ? `${path}.${field(key)}` : field(key);
        const at = { ...here, siblings: a };
        if (!Object.hasOwn(b, key))
          add('structure', 'missing', next, a[key], undefined, { at });
        else if (!Object.hasOwn(a, key))
          add('structure', 'extra', next, undefined, b[key], { at });
        else walk(a[key]!, b[key]!, next, enter(a[key]!, at, false));
      }
    } else if (Array.isArray(a) && Array.isArray(b)) {
      list(a, b, path, here);
    } else if (a !== b) {
      add('value', 'value', path, a, b, {
        at: here,
        changed: !fixed && newer(here.row),
      });
    }
  };

  const list = (a: Json[], b: Json[], path: string, here: Place): void => {
    const item = `${path}[]`;
    const pair = (x: Json, y: Json) => walk(x, y, item, enter(x, here, true));
    let counted = false;
    // Rules see V1's repeats even after they are counted once below.
    const whole = a;
    if (a.length > b.length) {
      const once = [...new Map(a.map((x) => [JSON.stringify(x), x])).values()];
      if (once.length < a.length && once.length === b.length && !repeats(b)) {
        const d = add('structure', 'length', path, a, once, {
          at: here,
          direction: 'missing',
          shapes: [shapeOf(a), shapeOf(b)],
        });
        counted = d.verdict !== 'allowed';
        // Reported or allowed once; the rows themselves are still compared.
        a = once;
      }
    }
    const left = keyed(a);
    const right = keyed(b);
    if (!left || !right) {
      if (a.length === b.length) a.forEach((x, i) => pair(x, b[i]!));
      else if (!counted)
        add('structure', 'length', path, a, b, {
          at: here,
          direction: a.length > b.length ? 'missing' : 'extra',
        });
      return;
    }
    const onlyV1 = [...left.keys()].filter((key) => !right.has(key));
    const onlyV2 = [...right.keys()].filter((key) => !left.has(key));
    // Lost and leaked rows are separate differences, never one.
    const [step, kind, at] =
      a.length !== b.length
        ? (['structure', 'length', path] as const)
        : (['value', 'rows', item] as const);
    if (onlyV1.length > 0)
      add(step, kind, at, whole, b, {
        at: here,
        direction: 'missing',
        // Rows written after the copy was taken are not in it.
        changed: onlyV1.every(
          (key) => !key.includes(REPEAT) && createdLater(left.get(key)!)
        ),
      });
    if (onlyV2.length > 0)
      add(step, kind, at, whole, b, { at: here, direction: 'extra' });
    const shared = [...left.keys()].filter((key) => right.has(key));
    const order = [...right.keys()].filter((key) => left.has(key));
    if (shared.some((key, i) => key !== order[i]))
      add('value', 'order', item, a, b, { at: here });
    for (const key of shared) pair(left.get(key)!, right.get(key)!);
  };

  const top = { row: undefined, slug: options.community, siblings: {} };
  walk(a, b, '', enter(a, top, false));
  return found;
}
