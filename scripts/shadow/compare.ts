/**
 * Pure comparison of one V1 (Rails) answer with the matching V2 /explore
 * answer (#428). The crawl, the traffic replay and the sandbox share it.
 *
 *   compareAnswers(route, v1, v2, options) -> Difference[]
 *
 * Steps run in order: status, content type, structure, values. A step with a
 * difference that is not allowed (or changed since the copy) ends the
 * comparison. A Difference never holds a value from either answer.
 */
import { createHash } from 'node:crypto';
import { RULES, type AllowedReason, type Context } from './allowed.js';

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
  | 'value';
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
}

export interface CompareOptions extends Context {
  /** When the copy was taken; V1 rows updated later are "changed". */
  capturedAt?: Date;
  /** Receives each allowed media URL pair, for sampling. */
  onMedia?: (v1Url: string, v2Url: string) => void;
}

/** One bug, one id: lengths and request ids are left out. Stable over runs. */
export function fingerprint(d: Difference): string {
  const parts = [d.route, d.step, d.kind, d.path];
  for (const side of [d.v1, d.v2]) parts.push(side.type, String(side.status));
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

/** Rows keyed by id or slug, or null when the list is not such a list. */
function keyed(list: Json[]): Map<string, Json> | null {
  const rows = new Map<string, Json>();
  for (const item of list) {
    if (!isObject(item)) return null;
    const key = item.id ?? item.slug;
    if (typeof key !== 'number' && typeof key !== 'string') return null;
    rows.set(String(key), item);
  }
  return rows.size === list.length ? rows : null;
}

export function compareAnswers(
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

  const add = (
    step: Step,
    kind: Kind,
    path: string,
    a: unknown,
    b: unknown,
    changed = false,
    shapes: [Shape, Shape] = [shapeOf(a), shapeOf(b)]
  ): Difference => {
    const rule = RULES.find(
      (r) =>
        r.kind === kind &&
        r.paths[route]?.includes(path) &&
        r.when(a, b, options)
    );
    const difference: Difference = {
      route,
      step,
      kind,
      path,
      v1: shapes[0],
      v2: shapes[1],
      verdict: rule ? 'allowed' : changed ? 'changed' : 'unexplained',
      ...(rule ? { reason: rule.reason } : {}),
    };
    found.push(difference);
    if (rule?.reason === 'mediaUrl')
      options.onMedia?.(a as string, b as string);
    return difference;
  };

  if (v1.status !== v2.status) {
    add('status', 'status', '', v1.status, v2.status, false, [
      { type: 'status', status: v1.status },
      { type: 'status', status: v2.status },
    ]);
    return found;
  }
  const types = [essence(v1.contentType), essence(v2.contentType)] as const;
  if (types[0] !== types[1]) {
    add('content-type', 'content-type', '', ...types, false, [
      { type: types[0] },
      { type: types[1] },
    ]);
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

  const walk = (a: Json, b: Json, path: string, row: Row): void => {
    if (shapeOf(a).type !== shapeOf(b).type) {
      add('structure', 'type', path, a, b, newer(row));
    } else if (isObject(a) && isObject(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        const next = path ? `${path}.${field(key)}` : field(key);
        if (!Object.hasOwn(b, key))
          add('structure', 'missing', next, a[key], undefined, newer(row));
        else if (!Object.hasOwn(a, key))
          add('structure', 'extra', next, undefined, b[key], newer(row));
        else walk(a[key]!, b[key]!, next, rowOf(a[key]!, row, false));
      }
    } else if (Array.isArray(a) && Array.isArray(b)) {
      list(a, b, path, row);
    } else if (a !== b) {
      add('value', 'value', path, a, b, newer(row));
    }
  };

  const list = (a: Json[], b: Json[], path: string, row: Row): void => {
    const item = `${path}[]`;
    const pair = (x: Json, y: Json) => walk(x, y, item, rowOf(x, row, true));
    if (a.length > b.length) {
      const once = [...new Map(a.map((x) => [JSON.stringify(x), x])).values()];
      if (once.length < a.length && once.length === b.length) {
        const d = add('structure', 'length', path, a, once, newer(row), [
          shapeOf(a),
          shapeOf(b),
        ]);
        if (d.verdict === 'allowed') a = once;
      }
    }
    const left = keyed(a);
    const right = keyed(b);
    if (!left || !right) {
      if (a.length === b.length) a.forEach((x, i) => pair(x, b[i]!));
      else if (!found.some((d) => d.path === path && d.kind === 'length'))
        add('structure', 'length', path, a, b, newer(row));
      return;
    }
    const onlyV1 = [...left.keys()].filter((key) => !right.has(key));
    const onlyV2 = [...right.keys()].filter((key) => !left.has(key));
    // Rows only V1 has are explained when all were written after the copy.
    const changed =
      onlyV1.length > 0 &&
      onlyV2.length === 0 &&
      onlyV1.every((key) => newer(rowOf(left.get(key)!, undefined, true)));
    if (a.length !== b.length)
      add('structure', 'length', path, a, b, changed || newer(row));
    else if (onlyV1.length > 0) add('value', 'rows', item, a, b, newer(row));
    const shared = [...left.keys()].filter((key) => right.has(key));
    const order = [...right.keys()].filter((key) => left.has(key));
    if (shared.some((key, i) => key !== order[i]))
      add('value', 'order', item, a, b, newer(row));
    for (const key of shared) pair(left.get(key)!, right.get(key)!);
  };

  walk(a, b, '', rowOf(a, undefined, false));
  const stopped = found.some(
    (d) => d.step === 'structure' && d.verdict === 'unexplained'
  );
  return stopped
    ? found.filter((d) => d.step === 'structure' || d.verdict === 'allowed')
    : found;
}
