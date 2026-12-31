/**
 * V2 released-contract compatibility check (#148).
 *
 *   npm run openapi:compat -- --baseline <release tag>
 *   npm run openapi:compat -- --latest-release          # what CI runs
 *
 * Compares docs/openapi/v2.json with the document at a git ref, or in a
 * file, and sorts every difference into the breaking and additive lists of
 * docs/CONTRACTS.md ("Versioning and deprecation"). A change on neither list
 * is breaking. The transitional /explore/* adapter is not a released
 * contract (SPEC-V2.md §9) and is not compared.
 *
 * A request schema may only grow and a response schema may only gain
 * fields, or make one required. Widening is recognised for types, enum
 * values, numeric bounds, lengths, patterns and formats, extra properties,
 * array items and anyOf/oneOf/allOf; any other keyword that changes is
 * breaking.
 *
 * What the check cannot judge is breaking, never additive: a reference it
 * does not follow (only `#/components/schemas/*` inside a schema is), a
 * keyword beside such a reference, a request field whose schema became empty
 * (zod writes a date or a custom check that way), a multipart entry for a part that was
 * released without one, and a `oneOf` alternative that may meet another.
 *
 * The document is all this can check: routes, statuses, content types,
 * authentication, caller and JSON schemas. Response ordering, and rules a
 * zod refinement cannot express as JSON Schema, stay with the canonical
 * contract tests.
 *
 * `--latest-release` compares with the highest `v2.<minor>.<patch>` tag, and
 * passes while there is none. It accepts the breaking changes that
 * docs/openapi/approved-breaking-changes.json lists for that tag.
 *
 * Exit status: 0; 1 with a breaking change; 2 when the comparison did not
 * happen.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { OPENAPI_PATH } from './generate.js';

type Json = Record<string, unknown>;
type Verdict = 'breaking' | 'additive';
/** Which way a schema is used: what the server accepts, or what it answers. */
type Side = 'request' | 'response';
type Branching = 'anyOf' | 'oneOf' | 'allOf';
/** The released and the current document, for resolving `$ref`. */
type Documents = [Document, Document];
/** One media type of a request body or a response. */
interface Media {
  schema?: unknown;
  encoding?: Record<string, { contentType?: string }>;
}

export interface Finding {
  kind: Verdict;
  /** Operation, status, media type and schema location of the difference. */
  at: string;
  change: string;
}

/** Where `run` reads the two documents. */
export interface Sources {
  /** The released document at a git ref, or in a file. */
  baseline(ref: string): string;
  current(): string;
  /** Every tag. Throws when the clone may lack some. */
  tags?(): string[];
  /** The text of the list of approved breaking changes. */
  approvals?(): string;
}

const USAGE =
  'usage: npm run openapi:compat -- --baseline REF_OR_FILE | --latest-release';
const APPROVALS_PATH = 'docs/openapi/approved-breaking-changes.json';

/** One breaking change that the owner approved, as the check prints it. */
const approvalsSchema = z.array(
  z.strictObject({
    /** The release it breaks. The entry says nothing about a later one. */
    release: z.string().regex(/^v2\.\d+\.\d+$/),
    at: z.string().min(1),
    change: z.string().min(1),
    /** `contractDigest` of what was approved: a later change needs a new entry. */
    contract: z.string().regex(/^[0-9a-f]{64}$/),
    /** Where the owner approved it. */
    approval: z.url({ protocol: /^https$/ }),
  })
);

/**
 * SHA-256 of the current contract around a finding: its operation with every
 * schema in place, its path, its security scheme, or all outside the paths. One finding
 * can stand for different changes, and this tells them apart.
 */
export function contractDigest(at: string, current: unknown): string {
  const document = documentSchema.parse(current);
  // Unparsed: the schema drops the components that the check does not read.
  const { components } = current as Json;
  const scheme = 'components.securitySchemes.';
  const [method, path] = at.split(' ');
  const operation = path && document.paths[path]?.[method.toLowerCase()];
  let subject: unknown;
  if (operation) {
    try {
      subject = inline(operation, document, new Set());
    } catch {
      subject = [operation, components];
    }
  } else if (path) subject = 'removed';
  else if (document.paths[at]) subject = [document.paths[at], components];
  else if (at.startsWith(scheme))
    subject = document.components?.securitySchemes?.[at.slice(scheme.length)];
  else subject = { ...(current as Json), paths: null };
  return createHash('sha256')
    .update(canonical(subject ?? 'removed'))
    .digest('hex');
}

/** The highest `v2.<minor>.<patch>` tag; other tags are not V2 releases. */
export function latestRelease(tags: string[]): string | undefined {
  const versions = tags.flatMap((tag) => {
    const parts = /^v2\.(\d+)\.(\d+)$/.exec(tag);
    return parts
      ? [{ tag, minor: Number(parts[1]), patch: Number(parts[2]) }]
      : [];
  });
  versions.sort((a, b) => b.minor - a.minor || b.patch - a.patch);
  return versions[0]?.tag;
}

const documentSchema = z.object({
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
  components: z
    .object({
      securitySchemes: z.record(z.string(), z.unknown()).optional(),
      schemas: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
});
type Document = z.infer<typeof documentSchema>;

const METHODS = new Set([
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
]);
const REF_PREFIX = '#/components/schemas/';
/** Text for people: changing it changes no contract. */
const ANNOTATIONS = new Set([
  'summary',
  'description',
  'title',
  'examples',
  'example',
  'tags',
  'deprecated',
  'externalDocs',
  '$comment',
  'readOnly',
  'writeOnly',
]);
/** Keywords that hold plain values, where `$ref` is only a name. */
const LITERALS = new Set(['example', 'examples', 'default', 'enum', 'const']);
/** Keywords that hold schemas by name. */
const NAMED = new Set([
  'properties',
  'patternProperties',
  'dependentSchemas',
  '$defs',
]);
/** Compared as one thing with another keyword, or before the keyword loop. */
const PAIRED = new Set([
  'enum',
  'const',
  'minimum',
  'exclusiveMinimum',
  'maximum',
  'exclusiveMaximum',
  'items',
  'prefixItems',
  'anyOf',
  'oneOf',
  'allOf',
]);
const PARAMETER_FIELDS = new Set([
  'in',
  'name',
  'required',
  'schema',
  'description',
  'deprecated',
]);
/** Request constraints whose removal only widens what a request takes. */
const REMOVABLE = new Set([
  'pattern',
  'format',
  'contentMediaType',
  'multipleOf',
  'uniqueItems',
]);
/** The least and the most a request may have of something. */
const LOWEST = new Set(['minLength', 'minItems', 'minProperties']);
const HIGHEST = new Set(['maxLength', 'maxItems', 'maxProperties']);
const BOUNDS = {
  minimum: ['exclusiveMinimum', 'minimum'],
  maximum: ['exclusiveMaximum', 'maximum'],
} as const;

const isJson = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const show = (value: unknown): string =>
  value === undefined ? 'absent' : JSON.stringify(value);
const compareCodeUnits = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

/** Key order does not matter to a schema, so it does not matter here. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isJson(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  return String(JSON.stringify(value));
}
const equal = (a: unknown, b: unknown): boolean =>
  a === b || canonical(a) === canonical(b);

/** Collects findings; a probe (`collect` off) only counts the breaking ones. */
class Reporter {
  findings: Finding[] = [];
  narrowed = 0;
  constructor(private readonly collect: boolean) {}
  breaking(at: string, change: string): void {
    this.narrowed += 1;
    if (this.collect) this.findings.push({ kind: 'breaking', at, change });
  }
  additive(at: string, change: string): void {
    if (this.collect) this.findings.push({ kind: 'additive', at, change });
  }
}

/**
 * A copy of `node` with every `#/components/schemas/*` reference replaced.
 * Keywords beside a reference also apply, which the check does not do. In a
 * map of `named` schemas the keys are names, not keywords.
 */
function inline(
  node: unknown,
  document: Document,
  seen: Set<string>,
  named = false
): unknown {
  if (Array.isArray(node))
    return node.map((item) => inline(item, document, seen));
  if (!isJson(node)) return node;
  const ref = node.$ref;
  if (!named && typeof ref === 'string') {
    if (!ref.startsWith(REF_PREFIX))
      throw new Error(`unsupported reference ${ref}`);
    const target = document.components?.schemas?.[ref.slice(REF_PREFIX.length)];
    if (target === undefined)
      throw new Error(`reference ${ref} cannot be resolved`);
    // Annotations are not compared, so they may stand beside a reference.
    const beside = Object.keys(node).filter(
      (key) => key !== '$ref' && !ANNOTATIONS.has(key)
    );
    if (beside.length > 0)
      throw new Error(
        `unsupported reference ${ref} with ${beside.join(', ')} beside it`
      );
    if (seen.has(ref)) throw new Error(`circular reference ${ref}`);
    return inline(target, document, new Set(seen).add(ref));
  }
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key,
      !named && LITERALS.has(key)
        ? value
        : inline(value, document, seen, !named && NAMED.has(key)),
    ])
  );
}

/**
 * References outside a schema, where `inline` follows them. What such a
 * reference names is not read, so a change there would go unseen.
 */
function unfollowed(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(unfollowed);
  if (!isJson(node)) return [];
  if (typeof node.$ref === 'string') return [node.$ref];
  return Object.entries(node).flatMap(([key, value]) =>
    key === 'schema' || ANNOTATIONS.has(key) ? [] : unfollowed(value)
  );
}

/**
 * Every difference between the released document and the current one, in
 * path order. Throws when either is not an OpenAPI document.
 */
export function compareOpenApi(baseline: unknown, current: unknown): Finding[] {
  const documents: Documents = [
    documentSchema.parse(baseline),
    documentSchema.parse(current),
  ];
  const [base, cur] = documents;
  const r = new Reporter(true);

  const schemes = (document: Document) => document.components?.securitySchemes;
  for (const name of new Set([
    ...Object.keys(schemes(base) ?? {}),
    ...Object.keys(schemes(cur) ?? {}),
  ])) {
    for (const ref of new Set([
      ...unfollowed(schemes(base)?.[name]),
      ...unfollowed(schemes(cur)?.[name]),
    ]))
      r.breaking(
        `components.securitySchemes.${name}`,
        `unsupported reference ${ref}`
      );
    if (equal(schemes(base)?.[name], schemes(cur)?.[name])) continue;
    r.breaking(
      `components.securitySchemes.${name}`,
      name in (schemes(cur) ?? {})
        ? 'security scheme changed'
        : 'security scheme removed'
    );
  }

  // Fields that no part of this check reads: a change there cannot be judged.
  const unread = (value: unknown, read: (key: string) => boolean): Json =>
    isJson(value)
      ? Object.fromEntries(
          Object.entries(value).filter(
            ([key]) => !read(key) && !ANNOTATIONS.has(key)
          )
        )
      : {};
  const changed = (before: Json, after: Json, at: string): void => {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)]))
      if (!equal(before[key], after[key])) r.breaking(at, `${key} changed`);
  };
  const ROOT = ['openapi', 'info', 'paths', 'components'];
  changed(
    unread(baseline, (key) => ROOT.includes(key)),
    unread(current, (key) => ROOT.includes(key)),
    'document'
  );
  for (const [path, item] of Object.entries(base.paths))
    if (!path.startsWith('/explore/') && Object.hasOwn(cur.paths, path))
      changed(
        unread(item, (key) => METHODS.has(key)),
        unread(cur.paths[path], (key) => METHODS.has(key)),
        path
      );

  // The transitional Explore adapter is removed once the V2 frontend uses
  // the canonical API, so it is not a released contract.
  const operations = (document: Document) => {
    const mounted = new Map<string, Json>();
    for (const [path, item] of Object.entries(document.paths)) {
      if (path.startsWith('/explore/')) continue;
      for (const [method, op] of Object.entries(item))
        if (METHODS.has(method) && isJson(op))
          mounted.set(`${method.toUpperCase()} ${path}`, op);
    }
    return mounted;
  };
  const before = operations(base);
  const after = operations(cur);
  for (const [at, op] of before) {
    const now = after.get(at);
    if (now === undefined) r.breaking(at, 'operation removed');
    else compareOperation(op, now, at, documents, r);
  }
  for (const at of after.keys())
    if (!before.has(at)) r.additive(at, 'operation added');

  return r.findings.sort(
    (a, b) =>
      compareCodeUnits(a.at, b.at) || compareCodeUnits(a.change, b.change)
  );
}

function compareOperation(
  base: Json,
  cur: Json,
  at: string,
  documents: Documents,
  r: Reporter
): void {
  // A reference outside a schema is not followed: what it names can
  // change unseen.
  for (const ref of new Set([...unfollowed(base), ...unfollowed(cur)]))
    r.breaking(at, `unsupported reference ${ref}`);
  for (const key of new Set([...Object.keys(base), ...Object.keys(cur)])) {
    const before = base[key];
    const after = cur[key];
    if (key === 'responses') compareResponses(before, after, at, documents, r);
    else if (key === 'parameters')
      compareParameters(before, after, at, documents, r);
    else if (key === 'requestBody')
      compareRequestBody(before, after, at, documents, r);
    else if (key === 'security') {
      if (!equal(before ?? [], after ?? []))
        r.breaking(at, 'authentication requirement changed');
    } else if (key === 'x-registry-caller') {
      if (String(before ?? '').trim() !== String(after ?? '').trim())
        r.breaking(at, 'caller changed');
    } else if (!ANNOTATIONS.has(key) && !equal(before, after))
      r.breaking(at, `${key} changed`);
  }
}

const listOf = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter(isJson) : [];

function compareParameters(
  before: unknown,
  after: unknown,
  at: string,
  documents: Documents,
  r: Reporter
): void {
  // A client names a parameter by where it sends it.
  const named = (value: unknown) =>
    new Map(listOf(value).map((p) => [`${p.in} ${p.name}`, p] as const));
  const base = named(before);
  const cur = named(after);
  for (const [name, b] of base) {
    const c = cur.get(name);
    const where = `${at} parameter ${name}`;
    if (!c) {
      r.breaking(where, `parameter ${name} removed`);
      continue;
    }
    const now = c.required === true;
    if (now !== (b.required === true))
      r[now ? 'breaking' : 'additive'](
        where,
        now
          ? `parameter ${name} became required`
          : `parameter ${name} no longer required`
      );
    for (const key of new Set([...Object.keys(b), ...Object.keys(c)]))
      if (!PARAMETER_FIELDS.has(key) && !equal(b[key], c[key]))
        r.breaking(where, `parameter ${key} changed`);
    compareSchemas(
      b.schema ?? true,
      c.schema ?? true,
      'request',
      where,
      documents,
      r
    );
  }
  for (const [name, c] of cur) {
    if (base.has(name)) continue;
    const now = c.required === true;
    r[now ? 'breaking' : 'additive'](
      `${at} parameter ${name}`,
      `${now ? 'required' : 'optional'} parameter ${name} added`
    );
  }
}

/** The body of an operation, or undefined when it takes none. */
function bodyOf(
  value: unknown
): { required: boolean; content: Record<string, Media> } | undefined {
  if (!isJson(value) || !isJson(value.content)) return undefined;
  const content = value.content as Record<string, Media>;
  if (Object.keys(content).length === 0) return undefined;
  return { required: value.required === true, content };
}

function compareRequestBody(
  before: unknown,
  after: unknown,
  at: string,
  documents: Documents,
  r: Reporter
): void {
  const base = bodyOf(before);
  const cur = bodyOf(after);
  if (!base || !cur) {
    if (cur)
      r[cur.required ? 'breaking' : 'additive'](
        at,
        cur.required
          ? 'request body added and required'
          : 'optional request body added'
      );
    else if (base) r.breaking(at, 'request body removed');
    return;
  }
  if (base.required !== cur.required)
    r[cur.required ? 'breaking' : 'additive'](
      at,
      cur.required
        ? 'request body became required'
        : 'request body no longer required'
    );
  for (const type of new Set([
    ...Object.keys(base.content),
    ...Object.keys(cur.content),
  ])) {
    const b = base.content[type];
    const c = cur.content[type];
    const where = `${at} requestBody ${type}`;
    if (!c) {
      r.breaking(where, `request content type ${type} removed`);
      continue;
    }
    if (!b) {
      r.additive(where, `request content type ${type} added`);
      continue;
    }
    compareEncoding(b, c, where, documents, r);
    compareSchemas(
      b.schema ?? true,
      c.schema ?? true,
      'request',
      where,
      documents,
      r
    );
  }
}

/**
 * Content types each multipart part may carry (Encoding Object). A part
 * without an entry, or with one that has no `contentType`, is sent as the
 * default content type of its schema, which the document does not name.
 */
const partTypes = (
  encoding: Media['encoding'] = {}
): Map<string, Set<string>> =>
  new Map(
    Object.entries(encoding).flatMap(([part, { contentType }]) =>
      contentType === undefined
        ? []
        : [
            [
              part,
              new Set(
                contentType
                  .split(',')
                  .map((type) => type.trim())
                  .filter(Boolean)
              ),
            ] as const,
          ]
    )
  );

/**
 * The parts a multipart body names in its schema, or undefined when the
 * schema cannot be read.
 */
const partsOf = (media: Media, document: Document): Set<string> | undefined => {
  try {
    const schema: unknown = inline(media.schema ?? true, document, new Set());
    return new Set(Object.keys(isJson(schema) ? propertiesOf(schema) : {}));
  } catch {
    // `compareSchemas` says why.
    return undefined;
  }
};

function compareEncoding(
  before: Media,
  after: Media,
  at: string,
  documents: Documents,
  r: Reporter
): void {
  const accepted = partTypes(before.encoding);
  const declared = partTypes(after.encoding);
  const was = partsOf(before, documents[0]);
  const now = partsOf(after, documents[1]);
  for (const part of new Set([
    ...Object.keys(before.encoding ?? {}),
    ...Object.keys(after.encoding ?? {}),
  ])) {
    const where = `${at} part ${part}`;
    // Only the content type is compared; any other setting cannot be judged.
    const settings = (media: Media): Json => {
      const { contentType: _read, ...rest } = (media.encoding?.[part] ??
        {}) as Json;
      return rest;
    };
    if (!equal(settings(before), settings(after)))
      r.breaking(where, `part ${part} encoding changed`);
    for (const type of accepted.get(part) ?? [])
      if (!declared.get(part)?.has(type))
        r.breaking(where, `part ${part} no longer takes ${type}`);
    // An entry for a released part replaces a default content type the
    // document does not name. Only a new part simply takes what it says.
    const known = accepted.has(part);
    const adds =
      known ||
      (was !== undefined &&
        now !== undefined &&
        now.has(part) &&
        !was.has(part));
    for (const type of declared.get(part) ?? [])
      if (!accepted.get(part)?.has(type))
        r[adds ? 'additive' : 'breaking'](
          where,
          `part ${part} now takes ${type}${adds ? '' : ' instead of its default content type'}`
        );
  }
}

const mediaOf = (response: Json): Record<string, Media> =>
  isJson(response.content) ? (response.content as Record<string, Media>) : {};

function compareResponses(
  before: unknown,
  after: unknown,
  at: string,
  documents: Documents,
  r: Reporter
): void {
  const base = isJson(before) ? before : {};
  const cur = isJson(after) ? after : {};
  for (const code of new Set([...Object.keys(base), ...Object.keys(cur)])) {
    const b = base[code];
    const c = cur[code];
    if (!isJson(c)) {
      r.breaking(at, `status ${code} removed`);
      continue;
    }
    if (!isJson(b)) {
      r.additive(at, `status ${code} added`);
      continue;
    }
    const where = `${at} ${code}`;
    for (const key of new Set([...Object.keys(b), ...Object.keys(c)]))
      if (key !== 'content' && !ANNOTATIONS.has(key) && !equal(b[key], c[key]))
        r.breaking(where, `response ${key} changed`);
    const accepted = mediaOf(b);
    const declared = mediaOf(c);
    for (const type of new Set([
      ...Object.keys(accepted),
      ...Object.keys(declared),
    ])) {
      const media = `${where} ${type}`;
      // A client that sends no Accept can be answered with any of these, so
      // a new one is as breaking as a lost one.
      if (!declared[type]) {
        r.breaking(media, `response content type ${type} removed`);
        continue;
      }
      if (!accepted[type]) {
        r.breaking(media, `response content type ${type} added`);
        continue;
      }
      const old = accepted[type];
      const now = declared[type];
      for (const key of new Set([...Object.keys(old), ...Object.keys(now)]))
        if (
          key !== 'schema' &&
          !ANNOTATIONS.has(key) &&
          !equal((old as Json)[key], (now as Json)[key])
        )
          r.breaking(media, `response ${key} changed`);
      compareSchemas(
        old.schema ?? true,
        now.schema ?? true,
        'response',
        media,
        documents,
        r
      );
    }
  }
}

/** The schema with its references replaced, or undefined after saying why not. */
function resolved(
  schema: unknown,
  document: Document,
  at: string,
  r: Reporter
): unknown {
  try {
    return inline(schema, document, new Set());
  } catch (error) {
    r.breaking(at, (error as Error).message);
    return undefined;
  }
}

function compareSchemas(
  before: unknown,
  after: unknown,
  side: Side,
  at: string,
  documents: Documents,
  r: Reporter
): void {
  const base = resolved(before, documents[0], at, r);
  if (base === undefined) return;
  const cur = resolved(after, documents[1], at, r);
  if (cur === undefined) return;
  diffSchema(base ?? true, cur ?? true, side, at, documents, r);
}

/**
 * A request schema may only grow (every accepted request stays accepted)
 * and a response schema may only gain fields, or make a field required.
 * Anything else is breaking: a change that is not on the additive list of
 * docs/CONTRACTS.md does not clearly belong there.
 */
function diffSchema(
  base: unknown,
  cur: unknown,
  side: Side,
  at: string,
  documents: Documents,
  r: Reporter
): void {
  if (!isJson(base) || !isJson(cur)) {
    // A whole schema, like `additionalProperties` or `items`, accepts
    // everything (`true`), nothing (`false`) or what it says (an object).
    const b = extraOf(base);
    const c = extraOf(cur);
    if (b === c) return;
    const change = `schema changed from ${show(base)} to ${show(cur)}`;
    if (side === 'request' && (c === true ? b !== true : b === false))
      r.additive(at, change);
    else r.breaking(at, change);
    return;
  }
  // zod writes a date, a bigint or a custom check as `{}`, exactly like a
  // field that accepts anything, so the document cannot tell them apart.
  if (side === 'request' && isBare(cur) && !isBare(base)) {
    r.breaking(at, `nothing left of the schema ${show(base)}`);
    return;
  }
  // A request schema that became a union still accepts everything it did
  // when one alternative does; one that stopped being a union still does
  // when the plain schema accepts every alternative. zod writes a nullable
  // constrained string the first way.
  const before = unionOf(base);
  const after = unionOf(cur);
  if (side === 'request' && (before === undefined) !== (after === undefined)) {
    const [key, branches] = (after ?? before) as [Branching, unknown[]];
    const plain = after ? base : cur;
    const covers = (branch: unknown) =>
      compatible(
        after ? plain : branch,
        after ? branch : plain,
        side,
        documents
      );
    const covered = branches.filter(covers);
    const alone = Object.keys(after ? cur : base).every(
      (other) => ANNOTATIONS.has(other) || other === key
    );
    // `oneOf` refuses a value that two alternatives take, so there the
    // plain schema must meet one alternative only.
    const met = branches.filter((branch) => !disjoint(plain, branch));
    if (
      alone &&
      (after
        ? covered.length > 0 &&
          (key !== 'oneOf' || (met.length === 1 && covers(met[0])))
        : covered.length === branches.length)
    ) {
      if (after) {
        for (const branch of covered)
          diffSchema(plain, branch, side, at, documents, r);
        for (const branch of branches)
          if (!covered.includes(branch))
            r.additive(at, `${key} alternative added`);
      } else if (Object.keys(plain).every((other) => ANNOTATIONS.has(other)))
        r.additive(at, `${key} removed`);
      return;
    }
  }
  compareValues(base, cur, at, side, r);
  compareBound(base, cur, 'minimum', at, side, r);
  compareBound(base, cur, 'maximum', at, side, r);
  compareItems(base, cur, at, side, documents, r);
  for (const key of new Set([...Object.keys(base), ...Object.keys(cur)])) {
    if (ANNOTATIONS.has(key) || PAIRED.has(key)) continue;
    if (key === 'type') {
      compareTypes(base.type, cur.type, at, side, r);
    } else if (key === 'required') compareRequired(base, cur, at, side, r);
    else if (key === 'properties')
      compareProperties(base, cur, at, side, documents, r);
    else if (key === 'additionalProperties')
      compareAdditional(base, cur, at, side, documents, r);
    else compareLeaf(key, base[key], cur[key], at, side, r);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const)
    if (key in base || key in cur)
      compareBranches(key, base, cur, at, side, documents, r);
}

/** `enum` values; `const` is one of them. */
const valuesOf = (schema: Json): unknown[] | undefined =>
  'const' in schema
    ? [schema.const]
    : Array.isArray(schema.enum)
      ? schema.enum
      : undefined;

function compareValues(
  base: Json,
  cur: Json,
  at: string,
  side: Side,
  r: Reporter
): void {
  const b = valuesOf(base);
  const c = valuesOf(cur);
  if (b === undefined || c === undefined) {
    if (b === undefined && c === undefined) return;
    if (c !== undefined) r.breaking(at, `enum added: ${show(c)}`);
    else if (side === 'request') r.additive(at, `enum removed: ${show(b)}`);
    else r.breaking(at, `enum removed: ${show(b)}`);
    return;
  }
  // A response may lose no value, because a client feature can depend on
  // it, and gain none: only a new field is additive.
  for (const value of b)
    if (!c.some((other) => equal(value, other)))
      r.breaking(at, `enum value ${show(value)} removed`);
  for (const value of c)
    if (!b.some((other) => equal(value, other)))
      r[side === 'request' ? 'additive' : 'breaking'](
        at,
        `enum value ${show(value)} added`
      );
}

/** The tighter of the inclusive and the exclusive bound: both apply. */
function boundOf(schema: Json, edge: 'minimum' | 'maximum') {
  const [exclusive, inclusive] = BOUNDS[edge];
  const open = schema[exclusive];
  const closed = schema[inclusive];
  if (
    typeof open === 'number' &&
    !(
      typeof closed === 'number' &&
      (edge === 'minimum' ? closed > open : closed < open)
    )
  )
    return { value: open, open: true };
  if (typeof closed === 'number') return { value: closed, open: false };
  return undefined;
}
type Bound = NonNullable<ReturnType<typeof boundOf>>;
const showBound = (bound: Bound): string =>
  `${bound.value}${bound.open ? ' (exclusive)' : ''}`;

/** Above 0 and from 1 are the same for an integer. */
const inclusiveOf = (
  bound: Bound,
  schema: Json,
  edge: 'minimum' | 'maximum'
) =>
  bound.open &&
  Number.isInteger(bound.value) &&
  equal(typesOf(schema.type), ['integer'])
    ? { value: bound.value + (edge === 'minimum' ? 1 : -1), open: false }
    : bound;

function compareBound(
  base: Json,
  cur: Json,
  edge: 'minimum' | 'maximum',
  at: string,
  side: Side,
  r: Reporter
): void {
  const b = boundOf(base, edge);
  const c = boundOf(cur, edge);
  if (b === undefined || c === undefined) {
    if (b !== undefined) {
      if (side === 'request')
        r.additive(at, `${edge} removed: ${showBound(b)}`);
      else r.breaking(at, `${edge} removed: ${showBound(b)}`);
    } else if (c !== undefined)
      r.breaking(at, `${edge} added: ${showBound(c)}`);
    return;
  }
  const from = inclusiveOf(b, base, edge);
  const to = inclusiveOf(c, cur, edge);
  if (equal(from, to)) return;
  // A lower bound loosens downwards and an upper one upwards; at the same
  // value, leaving it out is tighter than including it.
  const looser =
    (edge === 'minimum' ? to.value < from.value : to.value > from.value) ||
    (to.value === from.value && from.open && !to.open);
  const detail = `${showBound(b)} -> ${showBound(c)}`;
  if (side === 'request' && looser)
    r.additive(at, `validation widened: ${edge} ${detail}`);
  else if (side === 'request')
    r.breaking(at, `validation narrowed: ${edge} ${detail}`);
  else r.breaking(at, `${edge} changed: ${detail}`);
}

const typesOf = (value: unknown): string[] | undefined =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.map(String)
      : undefined;

function compareTypes(
  before: unknown,
  after: unknown,
  at: string,
  side: Side,
  r: Reporter
): void {
  const b = typesOf(before);
  const c = typesOf(after);
  if (b === undefined || c === undefined) {
    if (b === undefined && c === undefined) return;
    if (c !== undefined) r.breaking(at, `type added: ${show(c)}`);
    else if (side === 'request') r.additive(at, `type removed: ${show(b)}`);
    else r.breaking(at, `type removed: ${show(b)}`);
    return;
  }
  const kept = b.length === c.length && b.every((type) => c.includes(type));
  // An integer is a number.
  const widened =
    side === 'request' &&
    b.every(
      (type) => c.includes(type) || (type === 'integer' && c.includes('number'))
    );
  if (!kept)
    r[widened ? 'additive' : 'breaking'](
      at,
      `type ${widened ? 'widened' : 'changed'} from ${show(before)} to ${show(after)}`
    );
}

const requiredOf = (schema: Json): string[] =>
  Array.isArray(schema.required) ? schema.required.map(String) : [];
const propertiesOf = (schema: Json): Json =>
  isJson(schema.properties) ? schema.properties : {};

function compareRequired(
  base: Json,
  cur: Json,
  at: string,
  side: Side,
  r: Reporter
): void {
  const b = requiredOf(base);
  const c = requiredOf(cur);
  // A property that was removed, or that only the current document
  // declares, is reported once with that change. Anything else that is
  // required is reported here, declared or not.
  const gone = (field: string) =>
    Object.hasOwn(propertiesOf(base), field) &&
    !Object.hasOwn(propertiesOf(cur), field);
  const fresh = (field: string) =>
    !Object.hasOwn(propertiesOf(base), field) &&
    Object.hasOwn(propertiesOf(cur), field);
  for (const field of b)
    if (!c.includes(field) && !gone(field))
      r[side === 'request' ? 'additive' : 'breaking'](
        at,
        side === 'request'
          ? `field ${show(field)} no longer required`
          : `response field ${show(field)} no longer required`
      );
  for (const field of c)
    if (!b.includes(field) && !gone(field) && !fresh(field))
      r[side === 'request' ? 'breaking' : 'additive'](
        at,
        side === 'request'
          ? `field ${show(field)} now required`
          : `response field ${show(field)} now required`
      );
}

function compareProperties(
  base: Json,
  cur: Json,
  at: string,
  side: Side,
  documents: Documents,
  r: Reporter
): void {
  const b = propertiesOf(base);
  const c = propertiesOf(cur);
  for (const [name, schema] of Object.entries(b)) {
    if (!Object.hasOwn(c, name))
      r.breaking(
        at,
        `${side === 'request' ? 'request' : 'response'} field ${show(name)} removed`
      );
    else diffSchema(schema, c[name], side, `${at}.${name}`, documents, r);
  }
  for (const name of Object.keys(c)) {
    if (Object.hasOwn(b, name)) continue;
    const extra = base.additionalProperties;
    if (side === 'response') {
      r.additive(at, `response field ${show(name)} added`);
      // The release said what an extra property of any name holds.
      if (isJson(extraOf(extra)))
        diffSchema(extra, c[name], side, `${at}.${name}`, documents, r);
    } else {
      const now = requiredOf(cur).includes(name);
      r[now ? 'breaking' : 'additive'](
        at,
        `${now ? 'required' : 'optional'} request field ${show(name)} added`
      );
      // A released client could already send this name as an extra property.
      // Left out, the keyword says that the server ignores such a property.
      if (extra === true || isJson(extra))
        diffSchema(extra, c[name], side, `${at}.${name}`, documents, r);
    }
  }
}

/** `true` (or absent) accepts any extra property, `false` none, an object some. */
const extraOf = (value: unknown): boolean | Json =>
  value === false
    ? false
    : isJson(value) && Object.keys(value).length > 0
      ? value
      : true;

/** Whether a schema says nothing about the value; a default is not a limit. */
const isBare = (schema: unknown): boolean =>
  isJson(schema) &&
  Object.keys(schema).every((key) => key === 'default' || ANNOTATIONS.has(key));

function compareAdditional(
  base: Json,
  cur: Json,
  at: string,
  side: Side,
  documents: Documents,
  r: Reporter
): void {
  const b = extraOf(base.additionalProperties);
  const c = extraOf(cur.additionalProperties);
  if (equal(b, c)) return;
  if (isJson(b) && isJson(c)) {
    diffSchema(b, c, side, `${at}.*`, documents, r);
    return;
  }
  if (side === 'response') {
    r.breaking(
      at,
      `additionalProperties changed from ${show(base.additionalProperties)} to ${show(cur.additionalProperties)}`
    );
    return;
  }
  if (b === false && c !== false)
    r.additive(at, 'additional properties allowed');
  else if (b !== false && c === false)
    r.breaking(at, 'additional properties no longer allowed');
  else
    r[
      c === true && !isBare(cur.additionalProperties) ? 'additive' : 'breaking'
    ](
      at,
      `additionalProperties changed from ${show(base.additionalProperties)} to ${show(cur.additionalProperties)}`
    );
}

/** The fixed positions of a tuple, in either draft's spelling. */
const tupleOf = (schema: Json): unknown[] | undefined =>
  Array.isArray(schema.prefixItems)
    ? schema.prefixItems
    : Array.isArray(schema.items)
      ? schema.items
      : undefined;
/** What an array accepts beyond its fixed positions. */
const restOf = (schema: Json): boolean | Json =>
  Array.isArray(schema.items) ? false : extraOf(schema.items);

function compareItems(
  base: Json,
  cur: Json,
  at: string,
  side: Side,
  documents: Documents,
  r: Reporter
): void {
  const b = tupleOf(base);
  const c = tupleOf(cur);
  if (b !== undefined || c !== undefined) {
    if (b === undefined || c === undefined || b.length !== c.length)
      r.breaking(
        at,
        `tuple changed from ${show(b?.length)} to ${show(c?.length)} items`
      );
    else
      b.forEach((schema, index) =>
        diffSchema(schema, c[index], side, `${at}[${index}]`, documents, r)
      );
  }
  const restB = restOf(base);
  const restC = restOf(cur);
  if (equal(restB, restC)) return;
  if (isJson(restB) && isJson(restC)) {
    diffSchema(restB, restC, side, `${at}[]`, documents, r);
    return;
  }
  const change = `items changed from ${show(base.items)} to ${show(cur.items)}`;
  if (side === 'response') {
    r.breaking(at, change);
    return;
  }
  if (restB === false && restC !== false) r.additive(at, 'items allowed');
  else if (restB === true && restC !== true)
    r.breaking(at, 'item validation added');
  else
    r[restC === true && !isBare(cur.items) ? 'additive' : 'breaking'](
      at,
      restC === true ? 'item validation removed' : 'items no longer allowed'
    );
}

/** Whether `diffSchema(base, cur)` finds nothing breaking. */
function compatible(
  base: unknown,
  cur: unknown,
  side: Side,
  documents: Documents
): boolean {
  const probe = new Reporter(false);
  diffSchema(base, cur, side, '', documents, probe);
  return probe.narrowed === 0;
}

/** The `anyOf` or `oneOf` branches of a schema that has either. */
function unionOf(schema: Json): [Branching, unknown[]] | undefined {
  for (const key of ['anyOf', 'oneOf'] as const)
    if (Array.isArray(schema[key])) return [key, schema[key]];
  return undefined;
}

/**
 * Whether two schemas cannot both accept a value, as far as what they say
 * outright shows: other types, other `enum`/`const` values, or a required
 * property that one of two objects refuses, or that is a different constant
 * in each. Anything else may meet: `required` says nothing about a null.
 */
function disjoint(a: unknown, b: unknown): boolean {
  if (!isJson(a) || !isJson(b)) return false;
  const noneShared = (x: unknown[], y: unknown[]) =>
    x.length > 0 && y.length > 0 && x.every((v) => !y.some((w) => equal(v, w)));
  // An integer is a number.
  const kind = (type: string) => (type === 'integer' ? 'number' : type);
  const kinds = (schema: Json) => (typesOf(schema.type) ?? []).map(kind);
  const constants = (schema: Json, name: string): unknown[] => {
    const property = propertiesOf(schema)[name];
    return requiredOf(schema).includes(name) && isJson(property)
      ? (valuesOf(property) ?? [])
      : [];
  };
  // A closed object has no room for a property that the other one requires.
  const refuses = (closed: Json, other: Json) =>
    closed.additionalProperties === false &&
    closed.patternProperties === undefined &&
    requiredOf(other).some(
      (name) => !Object.hasOwn(propertiesOf(closed), name)
    );
  return (
    noneShared(kinds(a), kinds(b)) ||
    noneShared(valuesOf(a) ?? [], valuesOf(b) ?? []) ||
    ([a, b].every((schema) => equal(typesOf(schema.type), ['object'])) &&
      (requiredOf(a).some((name) =>
        noneShared(constants(a, name), constants(b, name))
      ) ||
        refuses(a, b) ||
        refuses(b, a)))
  );
}

function compareBranches(
  key: Branching,
  base: Json,
  cur: Json,
  at: string,
  side: Side,
  documents: Documents,
  r: Reporter
): void {
  const before = base[key];
  const after = cur[key];
  const junction = key !== 'allOf';
  const part = junction ? 'alternative' : 'constraint';
  if (!Array.isArray(before) || !Array.isArray(after)) {
    if (Array.isArray(before) === Array.isArray(after)) return;
    if (Array.isArray(after)) r.breaking(at, `${key} added`);
    else if (side === 'request') r.additive(at, `${key} removed`);
    else r.breaking(at, `${key} removed`);
    return;
  }
  // Each released request alternative must still be accepted, so every
  // released one needs a current partner. A request `allOf` constraint must
  // not grow and a response alternative must not change, so there every
  // current one needs a released partner.
  const keptAlternatives = side === 'request' && junction;
  // `oneOf` refuses a value that two alternatives take, so an alternative
  // that is new or changed must be apart from every other one.
  const meetsIn = (union: unknown[], index: number) =>
    key === 'oneOf' &&
    union.some(
      (other, candidate) =>
        candidate !== index && !disjoint(union[index], other)
    );
  const meets = (index: number) => meetsIn(after, index);
  const pairs: Array<[number, number]> = [];
  const paired = new Set<number>();
  const taken = new Set<number>();
  const drivers: [unknown[], unknown[]] = keptAlternatives
    ? [before, after]
    : [after, before];
  // An unchanged branch pairs with an unchanged one first, so a union that
  // was only reordered pairs with itself.
  const partners = [
    (schema: unknown, other: unknown) => equal(schema, other),
    (schema: unknown, other: unknown) =>
      compatible(
        keptAlternatives ? schema : other,
        keptAlternatives ? other : schema,
        side,
        documents
      ),
  ];
  for (const partner of partners)
    drivers[0].forEach((schema, index) => {
      if (paired.has(index)) return;
      const match = drivers[1].findIndex(
        (other, candidate) => !taken.has(candidate) && partner(schema, other)
      );
      if (match < 0) return;
      paired.add(index);
      taken.add(match);
      pairs.push(keptAlternatives ? [index, match] : [match, index]);
    });
  // An unpaired branch is reported against the side that has it.
  const keptReleased = new Set(pairs.map(([released]) => released));
  const keptCurrent = new Set(pairs.map(([, current]) => current));
  for (const index of before.keys())
    if (!keptReleased.has(index))
      r[side === 'request' && !junction ? 'additive' : 'breaking'](
        at,
        `${key} ${part} removed`
      );
  for (const index of after.keys())
    if (!keptCurrent.has(index))
      r[
        side === 'request' && junction && !meets(index)
          ? 'additive'
          : 'breaking'
      ](
        at,
        `${key} ${part} ${side === 'response' ? 'added or changed' : meets(index) ? 'added that meets another' : 'added'}`
      );
  // Additive edits inside a kept branch are still worth listing.
  for (const [released, current] of pairs) {
    // Alternatives of a response that could already meet are nothing new.
    if (
      meets(current) &&
      !(side === 'response' && meetsIn(before, released)) &&
      !equal(before[released], after[current])
    )
      r.breaking(at, `${key} alternative now meets another`);
    diffSchema(
      before[released],
      after[current],
      side,
      `${at}.${key}[${released}]`,
      documents,
      r
    );
  }
}

/** Any keyword but the ones compared above. */
function compareLeaf(
  key: string,
  before: unknown,
  after: unknown,
  at: string,
  side: Side,
  r: Reporter
): void {
  if (equal(before, after)) return;
  const removed = `${key} removed: ${show(before)}`;
  const added = `${key} added: ${show(after)}`;
  const changed = `${key} changed: ${show(before)} -> ${show(after)}`;
  if (after === undefined || before === undefined) {
    // A new constraint narrows a request. A dropped one widens it, unless
    // something else depends on it: a `default` is a promise, and any
    // other keyword is not known to be only a constraint.
    const verdict: Verdict =
      after !== undefined
        ? 'breaking'
        : side === 'request' &&
            // `binary` says that the part is a file; it is no limit on a text.
            ((REMOVABLE.has(key) && before !== 'binary') ||
              LOWEST.has(key) ||
              HIGHEST.has(key))
          ? 'additive'
          : 'breaking';
    r[verdict](at, after !== undefined ? added : removed);
    return;
  }
  if (LOWEST.has(key) || HIGHEST.has(key)) {
    const low = Number(before);
    const high = Number(after);
    const looser = LOWEST.has(key) ? high < low : high > low;
    r[side === 'request' && looser ? 'additive' : 'breaking'](
      at,
      side === 'response'
        ? changed
        : `validation ${looser ? 'widened' : 'narrowed'}: ${key} ${show(before)} -> ${show(after)}`
    );
    return;
  }
  if (side === 'request' && key === 'uniqueItems' && before === true)
    r.additive(at, changed);
  else r.breaking(at, changed);
}

/**
 * 0 when nothing is breaking, 1 with a breaking change and 2 when the
 * comparison did not happen. No error text is printed: it can carry an
 * absolute path.
 */
export function run(
  argv: string[],
  sources: Sources,
  print: (line: string) => void = console.log
): number {
  let ref: string | undefined;
  let latest = false;
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        baseline: { type: 'string' },
        'latest-release': { type: 'boolean' },
      },
    });
    ref = values.baseline;
    latest = values['latest-release'] === true;
  } catch {
    // parseArgs errors repeat the input, so only the usage is printed.
  }
  if (latest ? ref !== undefined : !ref) {
    print(USAGE);
    return 2;
  }
  let approved: z.infer<typeof approvalsSchema> = [];
  if (latest) {
    try {
      approved = approvalsSchema.parse(
        JSON.parse(sources.approvals?.() ?? 'null')
      );
    } catch {
      print(`openapi compat: ${APPROVALS_PATH} is missing or not valid`);
      return 2;
    }
    try {
      ref = latestRelease(sources.tags?.() ?? []);
    } catch {
      print('openapi compat: the tags could not be read; fetch all of them');
      return 2;
    }
    if (ref === undefined) {
      print(
        'openapi compat: no v2.<minor>.<patch> tag yet, nothing to compare'
      );
      return 0;
    }
    print(`openapi compat: compared with ${ref}`);
  }
  let findings: Finding[];
  let current: unknown;
  try {
    current = JSON.parse(sources.current());
    findings = compareOpenApi(
      JSON.parse(
        // A file with the name of the tag must not stand in for the release.
        sources.baseline(latest ? `refs/tags/${ref}` : (ref as string))
      ),
      current
    );
  } catch {
    print(
      'openapi compat: the baseline and the current document could not be read as OpenAPI JSON'
    );
    return 2;
  }
  const approval = ({ kind, at, change }: Finding) =>
    kind === 'breaking'
      ? approved.find(
          (entry) =>
            entry.release === ref &&
            entry.at === at &&
            entry.change === change &&
            entry.contract === contractDigest(at, current)
        )?.approval
      : undefined;
  for (const finding of findings) {
    const by = approval(finding);
    print(
      `${by ? 'approved' : finding.kind}  ${finding.at}: ${finding.change}${by ? ` (${by})` : ''}`
    );
  }
  const count = (kind: Verdict) =>
    findings.filter((finding) => finding.kind === kind && !approval(finding))
      .length;
  if (latest && count('breaking') > 0) {
    print(`To approve, add with the owner's link to ${APPROVALS_PATH}:`);
    for (const { kind, at, change } of findings.filter((f) => !approval(f)))
      if (kind === 'breaking')
        print(
          JSON.stringify({
            release: ref,
            at,
            change,
            contract: contractDigest(at, current),
            approval: '',
          })
        );
  }
  const accepted = findings.filter(approval).length;
  print(
    `openapi compat: breaking=${count('breaking')} additive=${count('additive')}${accepted ? ` approved=${accepted}` : ''}`
  );
  return count('breaking') === 0 ? 0 : 1;
}

/** The working tree's document, and the baseline from git or from a file. */
export function gitSources(cwd: string = process.cwd()): Sources {
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  return {
    current: () => readFileSync(path.resolve(cwd, OPENAPI_PATH), 'utf8'),
    approvals: () => readFileSync(path.resolve(cwd, APPROVALS_PATH), 'utf8'),
    tags: () => {
      // A shallow clone, as CI makes by default, has no tags: that must not
      // look like a project without a release.
      if (git('rev-parse', '--is-shallow-repository') !== 'false')
        throw new Error('shallow clone');
      return git('tag', '--list').split('\n');
    },
    baseline: (ref) => {
      const file = path.resolve(cwd, ref);
      return !ref.startsWith('refs/') && existsSync(file)
        ? readFileSync(file, 'utf8')
        : execFileSync('git', ['show', `${ref}:${OPENAPI_PATH}`], {
            cwd,
            encoding: 'utf8',
            // The document is larger than the default 1 MiB.
            maxBuffer: 16 * 1024 * 1024,
            stdio: ['ignore', 'pipe', 'pipe'],
          });
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = run(process.argv.slice(2), gitSources());
