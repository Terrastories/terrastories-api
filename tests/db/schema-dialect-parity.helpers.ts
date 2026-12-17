/**
 * Shared helpers for the schema dialect parity gate (#192 slice 1).
 *
 * Split out of `schema-dialect-parity.test.ts` (#365 S29, pure move): the
 * comparator, the pinned inventories and the synthetic-table builders used
 * by BOTH the core gate test and the negative-controls test live here. The
 * file-wide `beforeEach` that empties `renderFailures` before every control
 * is registered here too, so it applies in each test file that imports this
 * module. See the header of `schema-dialect-parity.test.ts` for the gate's
 * contract.
 */
import { beforeEach } from 'vitest';
import {
  getTableConfig as pgTableConfig,
  PgPolicy,
  PgView,
  PgMaterializedView,
  PgSequence,
  PgSchema,
  PgRole,
  PgTable,
  isPgEnum,
} from 'drizzle-orm/pg-core';
import {
  getTableConfig as sqliteTableConfig,
  SQLiteView,
  SQLiteTable,
} from 'drizzle-orm/sqlite-core';
import {
  getTableName,
  getTableUniqueName,
  is,
  Table,
  Column,
  getTableColumns,
  Param,
  Name,
  StringChunk,
  Placeholder,
  SQL,
  View,
  Subquery,
} from 'drizzle-orm';
import { CasingCache } from 'drizzle-orm/casing';
import ts from 'typescript';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as schema from '../../src/db/schema/index.js';
import * as attachmentsModule from '../../src/db/schema/attachments.js';
import * as auditEntriesModule from '../../src/db/schema/audit_entries.js';
import * as communitiesModule from '../../src/db/schema/communities.js';
import * as communityExportsModule from '../../src/db/schema/community_exports.js';
import * as communityMapConfigsModule from '../../src/db/schema/community_map_configs.js';
import * as communitySovereigntyModule from '../../src/db/schema/community_sovereignty.js';
import * as externalMediaLinksModule from '../../src/db/schema/external_media_links.js';
import * as filesModule from '../../src/db/schema/files.js';
import * as importManifestsModule from '../../src/db/schema/import_manifests.js';
import * as loginCodesModule from '../../src/db/schema/login_codes.js';
import * as placesModule from '../../src/db/schema/places.js';
import * as sessionsModule from '../../src/db/schema/sessions.js';
import * as speakersModule from '../../src/db/schema/speakers.js';
import * as storiesModule from '../../src/db/schema/stories.js';
import * as storyPlacesModule from '../../src/db/schema/story_places.js';
import * as storySpeakersModule from '../../src/db/schema/story_speakers.js';
import * as themesModule from '../../src/db/schema/themes.js';
import * as usersModule from '../../src/db/schema/users.js';
import { tablesFor } from '../../src/db/dialect.js';
import {
  communitiesPg,
  communitiesSqlite,
} from '../../src/db/schema/communities.js';

// ---------------------------------------------------------------------------
// Every schema module (drizzle-kit loads the whole directory glob, not just
// index.ts) — see the "no orphan / no missing table" check below.
// ---------------------------------------------------------------------------

const SCHEMA_MODULES: Record<string, Record<string, unknown>> = {
  'attachments.ts': attachmentsModule,
  'audit_entries.ts': auditEntriesModule,
  'communities.ts': communitiesModule,
  'community_exports.ts': communityExportsModule,
  'community_map_configs.ts': communityMapConfigsModule,
  'community_sovereignty.ts': communitySovereigntyModule,
  'external_media_links.ts': externalMediaLinksModule,
  'files.ts': filesModule,
  'import_manifests.ts': importManifestsModule,
  'index.ts': schema,
  'login_codes.ts': loginCodesModule,
  'places.ts': placesModule,
  'sessions.ts': sessionsModule,
  'speakers.ts': speakersModule,
  'stories.ts': storiesModule,
  'story_places.ts': storyPlacesModule,
  'story_speakers.ts': storySpeakersModule,
  'themes.ts': themesModule,
  'users.ts': usersModule,
};

// ---------------------------------------------------------------------------
// Drift model
// ---------------------------------------------------------------------------

interface Drift {
  /** Stable identity, e.g. `files.metadata.dataType` or `themes.index.<name>|<cols>`. */
  key: string;
  /** Fully formatted, deterministic output line. */
  line: string;
}

function makeDrift(
  table: string,
  surface: string,
  detail: string,
  pg: string,
  sqlite: string
): Drift {
  const key = detail ? `${table}.${surface}.${detail}` : `${table}.${surface}`;
  return { key, line: `[SCHEMA DRIFT] ${key}: pg=${pg} sqlite=${sqlite}` };
}

// ---------------------------------------------------------------------------
// Column default SHAPE classification + canonical literal serialization
// ---------------------------------------------------------------------------
//
// `column.default` is not the only automatic-value mechanism, and it has more
// than one shape. We classify the DEFAULT SURFACE into exactly one of four
// shapes so that a constant default on one side and a timestamp default on the
// other can never both bucket to the same coarse kind:
//   - `app`     when the column carries a JS `$defaultFn` (Drizzle `defaultFn`).
//   - `none`    when `column.default` is `undefined` (no default declared).
//   - `sqlExpr` when `column.default` is a SQL expression — a value Drizzle
//               BRANDS `SQL` (`is(value, SQL)`; `.defaultNow()` /
//               `.defaultRandom()` / `.default(sql\`...\`)`). NEVER "an object
//               with a `queryChunks` array": that duck typing made a literal
//               that carries the property compare as SQL (Round 26, §1 / R26.1;
//               see "A DEFAULT IS SQL ONLY WHEN DRIZZLE BRANDS IT SQL" in the
//               file header).
//   - `literal` otherwise: a raw boolean / number / string / array / plain
//               object (`.default(true)` / `.default(0)` / `.default('active')`
//               / `.default([])`), AND an EXPLICIT `null` (`.default(null)`).
//
// AN EXPLICIT `null` IS A LITERAL DEFAULT, NOT AN ABSENCE (Round 22, §1): Drizzle
// stores `.default(null)` as `null` with `hasDefault === true` (it is NOT
// `undefined`), and Drizzle Kit tests for `undefined` when it decides whether to
// emit a default, so `null` is serialised as a REAL default (`'null'::jsonb` on
// PostgreSQL). An omitted value can then store JSON null on PostgreSQL and SQL
// NULL on SQLite, with different `IS NULL` results — so `null` MUST classify as
// `literal` (identity `literal:null`), DISTINCT from absence (`none`) and from a
// string default `'null'` (`literal:string:null`). No live column has
// `default === null`, so this moves no live pin.
//
// Beware: on SQLite, `integer('x').primaryKey()` ALWAYS reports
// `hasDefault === true` (it is a rowid alias) — `drizzle-orm/sqlite-core/
// columns/integer.js` sets `hasDefault = true` inside `primaryKey()`. That is a
// Drizzle representation artifact, NOT a logical default, so it classifies as
// `none`. Never use `hasDefault` here: the rowid artifact has `default ===
// undefined`, so classifying on `column.default` alone keeps it at `none`.
// That is the ABSENT-default artifact ONLY. A REAL default on such a column
// is a different thing and has its own guard: on a rowid alias SQLite ignores
// the DEFAULT clause when the column is omitted (Round 26, part 2 / R26.2,
// `sqliteIsRowidAlias`).
type DefaultShape = 'none' | 'literal' | 'sqlExpr' | 'app';

function defaultShape(column: any): DefaultShape {
  if (typeof column.defaultFn === 'function') return 'app';
  const def = column.default;
  // `undefined` = no default declared; an EXPLICIT `null` is a LITERAL default
  // (Round 22, §1), never an absence.
  if (def === undefined) return 'none';
  if (def === null) return 'literal';
  // Round 26, §1 / R26.1: SQL ONLY by Drizzle's BRAND — the tool's own test
  // (`is(column.default, SQL)`, `drizzle-kit/bin.cjs:17022`, `:18612`). The
  // duck-typed `Array.isArray(def.queryChunks)` that stood here made a literal
  // that carries the property a `sqlExpr`, so the literal mirrors never ran.
  if (safeIs(def, SQL)) return 'sqlExpr';
  return 'literal';
}

// A canonical, TOTAL (never throws) and type-distinct serialization of a
// LITERAL default value. Requirements:
//   - `true` and `1` must NOT compare equal  -> `boolean:true` vs `number:1`.
//   - a bigint must be representable without throwing -> `bigint:10`
//     (`JSON.stringify(10n)` throws; we stringify bigints explicitly).
//   - an array / plain-object literal must be representable -> `json:[]`.
// The explicit type tag keeps the drift line self-describing.
function canonicalLiteral(def: any): string {
  if (def === null) return 'null';
  switch (typeof def) {
    case 'boolean':
      return `boolean:${def}`;
    case 'number':
      return `number:${def}`;
    case 'string':
      return `string:${def}`;
    case 'bigint':
      return `bigint:${def.toString()}`;
    case 'object': {
      // Arrays and plain objects. A bigint nested inside is rendered as a
      // tagged string so stringify never throws.
      const json = JSON.stringify(def, (_k, v) =>
        typeof v === 'bigint' ? `bigint:${v.toString()}` : v
      );
      return `json:${json}`;
    }
    default:
      return `${typeof def}:${String(def)}`;
  }
}

// (The `literalDefault(column)` helper that used to live here — an UNPROTECTED
// second `canonicalLiteral()` pass — is REMOVED in Round 25, §1 / R25.6: the
// comparator's literal branch now derives both values from the already-protected
// db facets (`dbLiteralValue`), so the bypass cannot be reintroduced by reuse.)

// ---------------------------------------------------------------------------
// DEFAULT GENERATOR IDENTITY (mechanism AND content, not just shape)
// ---------------------------------------------------------------------------
//
// `defaultShape()` buckets a default into `none | literal | sqlExpr | app`, and
// `comparePair()` compares SHAPES. That is enough where both dialects use the
// SAME mechanism (a `literal <=> literal` pair is compared by value through
// `.defaultValue`). It is NOT enough where the two dialects use DIFFERENT
// mechanisms, because there the allowlist exception SUBSTITUTES for a direct
// comparison: the 24 columns whose pg/sqlite default SHAPES differ (21
// timestamp `sqlExpr<=>app`, `files.id` `sqlExpr<=>app`, and `files.created_at`
// / `files.updated_at` `none<=>app`). For those the allowlist's justification
// ("both produce now") is only true if the actual generator is pinned — so this
// identity pins the generator, per side, per column.
//
// `DefaultGenerator` is a TOTAL (never throws), type-distinct identity:
//   - `none`                 -> 'none'
//   - `literal`              -> `literal:<canonicalLiteral>` (reuses the
//                               type-distinct, bigint-safe serializer above; an
//                               EXPLICIT `null` default is `literal:null`)
//   - `sqlExpr`              -> `sqlExpr:<renderSql>` (the STRUCTURAL renderer)
//   - `app`                  -> `app:<name>` from the named-generator map. An
//                               UNMAPPED generator FAILS CLOSED (Round 22, §2):
//                               `generatorName` raises `SqlIdentityError`
//                               ('unmappable') rather than inventing an
//                               `app:unmapped:<source>` identity.
type DefaultGenerator =
  'none' | `literal:${string}` | `sqlExpr:${string}` | `app:${string}`;

// The `$defaultFn` generators in the live schema, keyed by the generator's
// NORMALISED runtime source (`generatorSource`: the TypeScript-printer
// canonical re-print of the parsed source — see `normalizeGeneratorSource`
// below; string/template/regex literal contents are preserved verbatim) and
// mapped to a stable, human-meaningful name. The name is what the pin
// records; the normalised source is what the map is keyed by. This map is a
// REVIEWED CONTRACT: a generator whose normalised source is NOT in this map
// FAILS CLOSED (`generatorName` raises `SqlIdentityError`), so an
// unregistered generator can never silently inherit an accepted exception.
// Keys are the printer-canonical re-print of the TRANSFORMER output observed
// under vitest, and each key is a fixed point (a valid function source whose
// own re-print is itself), so a `Function`-built generator round-trips
// byte-identically. A transformer/printer change that alters TOKENS (not
// merely comments or formatting) makes the generator UNMAPPED and the
// 24-entry pin FAILS LOUDLY, so a human re-maps and re-pins (fail loud, not
// fail silent). The S23 review-thread fix changed the key FORM (printer
// canonical text, spaces included) but not the approved generators.
//   - `now`          : `() => new Date()` (the 23 timestamp app defaults).
//   - `uuid-v4-weak` : the Math.random()-based UUID v4 generator on `files.id`
//     (weakness: Math.random(), NOT a CSPRNG — a known, separately tracked
//     issue; the name records it honestly).
const APP_DEFAULT_GENERATOR_NAMES: Record<string, string> = {
  '() => new Date()': 'now',
  '() => { return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) { const r = Math.random() * 16 | 0; const v = c === "x" ? r : r & 3 | 8; return v.toString(16); }); }':
    'uuid-v4-weak',
};

/**
 * The registered SOURCE for an approved generator NAME, taken from
 * `APP_DEFAULT_GENERATOR_NAMES` (R25.14). Test factories that need an approved
 * source build it from here — never from a hard-coded rendering — so a
 * transformer re-map moves every consumer with the map (the way R23.4/R23.5
 * already took the uuid source from the map). Throws if the name has no key.
 */
function approvedGeneratorSource(name: string): string {
  const source = Object.keys(APP_DEFAULT_GENERATOR_NAMES).find(
    (k) => APP_DEFAULT_GENERATOR_NAMES[k] === name
  );
  if (source === undefined)
    throw new Error(
      `no approved generator source registered for name: ${name}`
    );
  return source;
}

// ---------------------------------------------------------------------------
// APPROVED-GENERATOR BEHAVIOUR CONTRACT (Round 23, §1 / R23.1).
// ---------------------------------------------------------------------------
//
// The SOURCE fingerprint (`APP_DEFAULT_GENERATOR_NAMES`) proves only that a
// generator's printed body matches an approved entry; it says NOTHING about the
// generator's LEXICAL ENVIRONMENT. A factory that closes over a different
// binding (e.g. a `Date` subclass returning epoch zero) prints the SAME source
// as the approved `now` generator while BEHAVING differently. This map is the
// second, independent gate: keyed by the SAME approved names, each contract
// EXECUTES the generator and checks the accepted clock / UUID contract. It is a
// SEPARATE gate — the `app:now` / `app:uuid-v4-weak` identity text is UNCHANGED
// and no behaviour token is added to the identity. Only the two APPROVED,
// reviewed generators are ever executed (an UNMAPPED generator is skipped by the
// live census, never run), so this stays safe.
type BehaviourResult = { ok: boolean; reason: string };
type BehaviourContract = (fn: () => unknown) => BehaviourResult;

const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const APP_GENERATOR_BEHAVIOUR: Record<string, BehaviourContract> = {
  // The accepted clock: a `Date` within 60 s of now (the tolerance absorbs CI
  // clock jitter; epoch zero is ~56 years away and fails by a wide margin).
  now: (fn) => {
    const value = fn();
    if (!(value instanceof Date)) return { ok: false, reason: 'not-a-date' };
    // Round 24, §1 / R24.1: an INVALID `Date` (`new Date(NaN)`) IS an
    // `instanceof Date`, but its `getTime()` is `NaN` and `NaN > 60_000` is
    // FALSE — so the freshness check alone would accept it. Require a FINITE
    // timestamp BEFORE the freshness check. The reason is the DISTINCT
    // `not-finite` (the value IS a Date, it is just an invalid one — a
    // different defect from `not-a-date`).
    const t = value.getTime();
    if (!Number.isFinite(t)) return { ok: false, reason: 'not-finite' };
    if (Math.abs(Date.now() - t) > 60_000)
      return { ok: false, reason: 'not-current' };
    return { ok: true, reason: '' };
  },
  // The accepted UUID v4: two DIFFERENT, well-formed v4 strings.
  'uuid-v4-weak': (fn) => {
    const a = fn();
    const b = fn();
    if (typeof a !== 'string' || typeof b !== 'string')
      return { ok: false, reason: 'not-a-string' };
    if (!UUID_V4_RE.test(a) || !UUID_V4_RE.test(b))
      return { ok: false, reason: 'not-a-uuid' };
    if (a === b) return { ok: false, reason: 'constant' };
    return { ok: true, reason: '' };
  },
};

// ---------------------------------------------------------------------------
// GENERATOR-SOURCE NORMALISATION (S23, #365): canonicalise a generator by
// a REAL parse + re-print with the TypeScript compiler (already a
// devDependency), never a hand-written scanner. The parser resolves ASI
// (a line break after `return` is a `return;` statement in the AST, so it
// can never fingerprint as the approved generator), reads regex literals
// as tokens in every grammatical position (after `if (x)`, `/[]/`, …),
// and the printer (comments removed) emits one canonical text, so
// reformatting a `$defaultFn` body (indentation, line breaks, comment
// text — e.g. in `src/db/schema/files.ts`) does not break the gate.
// Literal CONTENTS are data the printer preserves verbatim: whitespace
// inside a string, a template literal's text, or a regex literal still
// changes the fingerprint, as does any changed token. A plain
// `printFile` of the parsed file still preserves the SOURCE layout of
// blocks/collections (the parser's `multiLine` flags and node ranges),
// so a single-line body and its multi-line reformat would print
// differently. Clearing every node's range (`pos`/`end` = -1, i.e.
// synthesized) and `multiLine` flag before printing makes the printer
// emit its one synthesized layout for every node, so layout — single-
// vs multi-line blocks included — truly vanishes. The trailing `;`+LF
// `printFile` adds to terminate its synthetic program is not part of a
// function's source and is stripped, keeping each fingerprint a valid
// function source (a fixed point for `Function`-built generators).
// ---------------------------------------------------------------------------

/**
 * The NORMALISED source of a generator function: the TypeScript-printer
 * canonical re-print of the parsed source (see the section header). Two
 * generators that differ only in comments/formatting share a fingerprint;
 * two that differ in any token (including whitespace INSIDE a string,
 * template text or regex literal, or an ASI line break the parser turns
 * into a different AST) do not. The input is the TRANSFORMER's re-print
 * of the function, not the file's original text.
 */
function normalizeGeneratorSource(src: string): string {
  const sourceFile = ts.createSourceFile(
    'generator.js',
    src,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS
  );
  // Make every node synthesized so the printer emits its canonical
  // layout instead of preserving this source's block/collection layout.
  function canonicaliseLayout(node: ts.Node): void {
    const mutable = node as { pos: number; end: number; multiLine?: boolean };
    mutable.pos = -1;
    mutable.end = -1;
    if ('multiLine' in node) mutable.multiLine = false;
    node.forEachChild(canonicaliseLayout);
  }
  canonicaliseLayout(sourceFile);
  const printed = ts
    .createPrinter({
      removeComments: true,
      newLine: ts.NewLineKind.LineFeed,
    })
    .printFile(sourceFile);
  const canonical = printed.trimEnd();
  return canonical.endsWith(';') ? canonical.slice(0, -1) : canonical;
}

/**
 * The normalised runtime source of a generator function (`$defaultFn` or
 * `$onUpdateFn`) — `normalizeGeneratorSource` over
 * `Function.prototype.toString.call(fn)`, so an OWN `toString` property on
 * the function object cannot forge the fingerprint: it is always the REAL
 * source. Reformatting/commenting the body in the schema file does not
 * change the fingerprint; changing a token does (an unmapped result then
 * fails LOUD, `unmappable`).
 *
 * FAILS CLOSED (`SqlIdentityError('unmappable')`) when:
 *   - `fn` is not a function;
 *   - `toString` THROWS;
 *   - the source contains `[native code]` (a bound / native function). Every
 *     bound function prints the SAME text, so two DIFFERENT bound generators
 *     would otherwise compare EQUAL and their behaviour would be invisible.
 */
function generatorSource(fn: (...args: any[]) => any): string {
  if (typeof fn !== 'function') throw new SqlIdentityError('unmappable');
  let src: string;
  try {
    src = Function.prototype.toString.call(fn);
  } catch {
    throw new SqlIdentityError('unmappable');
  }
  if (src.includes('[native code]')) throw new SqlIdentityError('unmappable');
  return normalizeGeneratorSource(src);
}

/**
 * The stable NAME for a generator. An app generator is only comparable if its
 * NORMALISED source is EXPLICITLY registered in `APP_DEFAULT_GENERATOR_NAMES`
 * (a REVIEWED CONTRACT). An UNREGISTERED generator FAILS
 * CLOSED: this raises `SqlIdentityError('unmappable')` instead of inventing an
 * `app:unmapped:<source>` identity (which two different unknown generators
 * could share, and which a factory closing over different captured values would
 * silently equate). The review is the control.
 */
function generatorName(fn: (...args: any[]) => any): string {
  const src = generatorSource(fn);
  const name = APP_DEFAULT_GENERATOR_NAMES[src];
  if (name === undefined) throw new SqlIdentityError('unmappable');
  return name;
}

/** The NORMALISED runtime source of a column's `$defaultFn` generator. */
function appGeneratorSource(column: any): string {
  return generatorSource(column.defaultFn);
}

/** The stable NAME for an `app` generator; an unmapped generator FAILS CLOSED. */
function appGeneratorName(column: any): string {
  return generatorName(column.defaultFn);
}

/** The TOTAL, type-distinct generator identity for a column's default. */
function defaultGenerator(column: any): DefaultGenerator {
  const shape = defaultShape(column);
  if (shape === 'none') return 'none';
  if (shape === 'literal') return `literal:${canonicalLiteral(column.default)}`;
  if (shape === 'sqlExpr') return `sqlExpr:${safeRender(column.default)}`;
  return `app:${appGeneratorName(column)}`;
}

// ---------------------------------------------------------------------------
// DEFAULT FACETS — the DATABASE default and the APPLICATION generator are TWO
// INDEPENDENT facts (Round 13).
// ---------------------------------------------------------------------------
//
// Drizzle stores the two default mechanisms INDEPENDENTLY on a column:
//   - `column.default`    is the DATABASE default (`.default(…)` / `.defaultNow()`
//                          / `.defaultRandom()`), emitted as DDL.
//   - `column.defaultFn`  is the APPLICATION generator (`.$defaultFn(…)`),
//                          evaluated in JS at insert time.
// A column may declare BOTH. The two dialects then resolve it DIFFERENTLY
// (verified against the dialect sources, Round 23, §7 / R23.7):
//   - PostgreSQL (`node_modules/drizzle-orm/pg-core/dialect.js:377-388`) tests
//     `col.defaultFn` FIRST: the APP GENERATOR WINS; a database default is used
//     only when there is NO app generator (then the literal `default` keyword is
//     emitted).
//   - SQLite (`node_modules/drizzle-orm/sqlite-core/dialect.js:364-376`) tests
//     `col.default` first: a NON-NULL database default is sent as an EXPLICIT
//     bound parameter (the database default is NOT used at runtime); a NULL
//     database default is SKIPPED and the app generator is used instead.
// So a dual default DIVERGES whenever the database default is NON-NULL (pg writes
// the app value, sqlite writes the default value) and COINCIDES when it is NULL
// (both write the app value). Either way the DDL surface differs on both sides,
// so a dual default (both facets set) is a HARD drift (`.dualDefault`) with NO
// allowlist entry — the conservative rejection is unchanged. `defaultShape()`
// (the mutually-exclusive primary shape that drives the `.default` drift key and
// the allowlist) returns `app` as soon as `defaultFn` is a function and never
// looks at `column.default`, so it is BLIND to a hidden database default. The
// gate therefore compares the two mechanisms INDEPENDENTLY, as a structured
// pair `{ db, app }`.
interface DefaultFacets {
  /** The DATABASE default: `none` | `literal:<canonical>` | `sqlExpr:<rendered>`. */
  db: string;
  /** The APPLICATION generator: `none` | `app:<named generator>`. */
  app: string;
}

/**
 * The DATABASE-default facet (`column.default`), TOTAL and type-distinct:
 *   - `none`                     when `column.default` is `undefined` (no default
 *                                declared).
 *   - `literal:null`             for an EXPLICIT `null` (`.default(null)`) — a
 *                                LITERAL default, NOT an absence (Round 22, §1).
 *   - `literal:<canonicalLiteral>` for a plain value (reuses the type-distinct,
 *     bigint-safe serializer above).
 *   - `sqlExpr:<renderSql>`      for a SQL expression (a value Drizzle BRANDS
 *     `SQL`; never "an object with `queryChunks`" — Round 26, §1 / R26.1).
 */
function dbDefaultIdentity(column: any): string {
  const def = column.default;
  if (def === undefined) return 'none';
  // An EXPLICIT `null` is a LITERAL default (`literal:null`), DISTINCT from
  // absence (`none`) and from a string default `'null'` (`literal:string:null`).
  if (def === null) return `literal:${canonicalLiteral(def)}`;
  // Round 26, §1 / R26.1: the SECOND default-classification site — SQL ONLY by
  // Drizzle's BRAND, exactly as `defaultShape` decides (drizzle-kit's own test,
  // `is(column.default, SQL)`, `bin.cjs:17022` / `:18612`). A literal carrying
  // a `queryChunks` array used to be rendered as a SQL identity here.
  if (safeIs(def, SQL)) return `sqlExpr:${safeRender(def)}`;
  return `literal:${canonicalLiteral(def)}`;
}

// ---------------------------------------------------------------------------
// DRIZZLE-KIT DDL DEFAULT TEXT — MIRROR OF THE TWO SNAPSHOT SERIALIZERS
// (Round 25, §1 / R25.1; deferral D28).
// ---------------------------------------------------------------------------
//
// Two EQUAL JS literal defaults can produce DIFFERENT database defaults,
// because drizzle-kit 0.31.11 serialises each dialect with its own rules.
// The canonical JS value (`canonicalLiteral`) is therefore NOT sufficient:
// the comparator additionally compares the TEXT each dialect's serializer
// writes after `DEFAULT`. These two pure functions mirror the installed
// source branch for branch (a raw pass-through is `${value}` — template
// interpolation — because that is what the DDL emitters print). They only
// ever run on NON-SQL literal defaults (shape `literal`); a SQL-expression
// default never reaches them. They may THROW on a pathological value (an
// Invalid Date's `toISOString()`, `JSON.stringify` of a bigint on a json
// column) — the comparator routes them through `safeIdentity`, so a throw
// becomes a NAMED failure, never a crash.

/** `escapeSingleQuotes` (`node_modules/drizzle-kit/bin.cjs:8078`). */
function kitEscapeSingleQuotes(s: string): string {
  return s.replace(/'/g, "''");
}

/** `isPgArrayType` (`bin.cjs:8068`). */
function kitIsPgArrayType(sqlType: string): boolean {
  return sqlType.match(/.*\[\d*\].*|.*\[\].*/g) !== null;
}

/** `buildArrayString` (`bin.cjs:16849-16872`), verbatim. */
function kitBuildArrayString(array: any[], sqlType: string): string {
  sqlType = sqlType.split('[')[0];
  const values = array
    .map((value: any) => {
      if (typeof value === 'number' || typeof value === 'bigint') {
        return value.toString();
      } else if (typeof value === 'boolean') {
        return value ? 'true' : 'false';
      } else if (Array.isArray(value)) {
        return kitBuildArrayString(value, sqlType);
      } else if (value instanceof Date) {
        if (sqlType === 'date') {
          return `"${value.toISOString().split('T')[0]}"`;
        } else if (sqlType === 'timestamp') {
          return `"${value.toISOString().replace('T', ' ').slice(0, 23)}"`;
        } else {
          return `"${value.toISOString()}"`;
        }
      } else if (typeof value === 'object') {
        return `"${JSON.stringify(value).replaceAll('"', '\\"')}"`;
      }
      return `"${value}"`;
    })
    .join(',');
  return `{${values}}`;
}

/**
 * The text drizzle-kit 0.31.11 writes after `DEFAULT` for a column's NON-SQL
 * literal default on PostgreSQL: a line-for-line mirror of
 * `generatePgSnapshot` (`node_modules/drizzle-kit/bin.cjs:17021-17045`) plus
 * the emitters' ` DEFAULT ${column.default}`. May THROW on a pathological
 * value.
 */
function pgKitDefaultDdl(column: any): string {
  const value = column.default;
  const sqlTypeLowered = column.getSQLType().toLowerCase();
  if (typeof value === 'string') {
    return `'${kitEscapeSingleQuotes(value)}'`;
  }
  if (sqlTypeLowered === 'jsonb' || sqlTypeLowered === 'json') {
    return `'${JSON.stringify(value)}'::${sqlTypeLowered}`;
  }
  if (value instanceof Date) {
    if (sqlTypeLowered === 'date') {
      return `'${value.toISOString().split('T')[0]}'`;
    } else if (sqlTypeLowered === 'timestamp') {
      return `'${value.toISOString().replace('T', ' ').slice(0, 23)}'`;
    } else {
      return `'${value.toISOString()}'`;
    }
  }
  if (kitIsPgArrayType(sqlTypeLowered) && Array.isArray(value)) {
    return `'${kitBuildArrayString(value, sqlTypeLowered)}'`;
  }
  return `${value}`;
}

/**
 * True when `pgKitDefaultDdl` takes its JSON branch (`bin.cjs:17028-17029`): a
 * NON-STRING value on a `json`/`jsonb` column — the ONLY branch that appends a
 * `::<type>` cast. The branch, not the text, decides: a STRING default on a
 * jsonb column takes the string branch (`bin.cjs:17025-17026`) and carries no
 * cast even when the string itself ends in `::jsonb`.
 */
function pgKitDefaultTakesJsonBranch(column: any): boolean {
  const sqlTypeLowered = column.getSQLType().toLowerCase();
  return (
    typeof column.default !== 'string' &&
    (sqlTypeLowered === 'jsonb' || sqlTypeLowered === 'json')
  );
}

/**
 * The pg DDL default with the trailing `::<type>` cast of the JSON branch
 * DROPPED: that cast is a no-op (it casts to the column's own type), so two
 * texts that differ only by it are the same stored default. Only the JSON
 * branch is cast-stripped; every other branch is compared verbatim.
 */
function pgKitDefaultDdlComparable(column: any): string {
  const text = pgKitDefaultDdl(column);
  if (!pgKitDefaultTakesJsonBranch(column)) return text;
  const suffix = `::${column.getSQLType().toLowerCase()}`;
  return text.endsWith(suffix) ? text.slice(0, -suffix.length) : text;
}

/**
 * The canonical literal VALUE behind a DATABASE-default facet: `literal:<v>` ->
 * `<v>` (Round 25, §1 / R25.6). A facet that is not a literal identity (`none`,
 * `sqlExpr:…`, or a `<render-failed:…>` marker) is returned UNCHANGED, so a
 * failed facet is never mistaken for a value.
 */
function dbLiteralValue(dbFacet: string): string {
  return dbFacet.startsWith('literal:')
    ? dbFacet.slice('literal:'.length)
    : dbFacet;
}

/**
 * The JS spellings (`NaN`, `Infinity`, `-Infinity`) of the NON-FINITE number
 * literals among `values` — sorted, distinct (Round 25, §11 / R25.11).
 *
 * A NON-FINITE number is the literal whose EQUAL DDL text cannot be vouched
 * for: both mirrors write it RAW (`DEFAULT NaN`) and it is type-legal on
 * every number column. SQLite 3.54.1 (run through better-sqlite3 13.2.0)
 * accepts `DEFAULT NaN` / `DEFAULT Infinity` on a REAL, INTEGER, NUMERIC or
 * TEXT column and stores the TEXT `'NaN'` / `'Infinity'`; `DEFAULT -Infinity`
 * fails at DDL time with `near "Infinity": syntax error`. PostgreSQL was not
 * run: its documentation (`datatype-numeric.html`, §8.1.2-8.1.3) says the
 * special values are written QUOTED, so the unquoted text is not a documented
 * PostgreSQL constant. The TEXT is well-formed on both sides, so the text
 * comparison cannot see it — the comparator fails CLOSED on the VALUE
 * (`non-finite-default:<spellings>`). See D30.
 */
function nonFiniteDefaultSpellings(values: readonly unknown[]): string[] {
  return [
    ...new Set(
      values
        .filter((v) => typeof v === 'number' && !Number.isFinite(v))
        .map((v) => String(v))
    ),
  ].sort();
}

// ---------------------------------------------------------------------------
// A NUMBER LITERAL DEFAULT vs THE PG COLUMN's DECLARED SCALE (Round 25, part
// 6 / R25.12; deferral D30).
// ---------------------------------------------------------------------------
//
// Part 1 compares the DDL TEXT of two equal literal defaults and Part 5 rejects
// the non-finite numbers by name; both still take two EQUAL texts to mean the
// same stored value. They do not when the pg column DECLARES A SCALE. The text
// `DEFAULT 1.23456789` is one `numeric` constant for PostgreSQL
// (`sql-syntax-lexical.html` §4.1.2.6: "Constants that contain decimal points
// and/or exponents are always initially presumed to be type `numeric`") that
// is then coerced to the column's type, and "If the scale of a value to be
// stored is greater than the declared scale of the column, the system will
// round the value to the specified number of fractional digits"
// (`datatype-numeric.html` §8.1.2, PostgreSQL 19.0 documentation) — `1.234568`
// for `numeric(9, 6)`. SQLite keeps the number as written (3.54.1, run through
// better-sqlite3 13.2.0: `1.23456789`, `1e-7` and `1.5e-7` on a REAL column are
// stored as REAL). So the comparator fails CLOSED on the POSTGRESQL side — the
// side that rounds — whenever the default's DDL TEXT is a number literal with a
// digit below the declared scale, whatever wrote that text (a JS number, a
// bigint or a SQL template). PostgreSQL was not run.
//
// The digits are counted on the TEXT, never on a reformatted number: drizzle-kit
// writes the JS value raw (`${value}`, `bin.cjs:17041`) and PostgreSQL reads
// those characters, so `0.30000000000000004` has 17 fractional digits and is
// reported.

/**
 * A bare decimal number literal as PostgreSQL's lexer reads it (the four forms
 * of `sql-syntax-lexical.html` §4.1.2.6; a leading sign is kept — PostgreSQL
 * applies it as a unary operator), split into its DIGITS and the position of
 * the decimal point among them. `undefined` for any text that is not one
 * number literal (a quoted string, `NaN`, `(1.5)`, `1.5::numeric`, …).
 */
interface DecimalLiteral {
  /** Every digit of the literal, integer part then fraction, without the point. */
  digits: string;
  /** How many of `digits` lie LEFT of the decimal point (negative below 1). */
  point: number;
}

function decimalLiteral(text: string): DecimalLiteral | undefined {
  const m = /^([+-]?)([0-9]*)(?:[.]([0-9]*))?(?:[eE]([+-]?[0-9]+))?$/.exec(
    text
  );
  if (!m) return undefined;
  const whole = m[2];
  const fraction = m[3] ?? '';
  // "At least one digit must be before or after the decimal point" (same section).
  if (whole === '' && fraction === '') return undefined;
  const exponent = m[4] === undefined ? 0 : Number(m[4]);
  return { digits: whole + fraction, point: whole.length + exponent };
}

/**
 * The number of FRACTIONAL DIGITS of a number literal's TEXT — the scale of the
 * value PostgreSQL parses: `1.23456789` -> 8, `1e-7` -> 7, `1.5e-7` -> 8,
 * `5` -> 0, `1e+21` -> 0 (a positive exponent leaves no fractional digit),
 * `0.30000000000000004` -> 17. `undefined` when the text is not one number
 * literal.
 */
function fractionalDigits(text: string): number | undefined {
  const literal = decimalLiteral(text);
  return literal === undefined
    ? undefined
    : Math.max(0, literal.digits.length - literal.point);
}

/**
 * `default-exceeds-scale:<text>` when PostgreSQL would ROUND the number
 * literal `text` to `scale` fractional digits — when a NON-ZERO digit lies
 * below the declared scale — else `undefined` (Round 25, part 6 / R25.12).
 *
 * The `i`-th digit has the place `10^(point - 1 - i)`, so the digits from index
 * `point + scale` on are the ones the scale drops. For a NON-NEGATIVE scale
 * that is exactly "more fractional digits than the scale": a JS number never
 * prints a trailing fractional zero, so a digit below the scale is non-zero
 * precisely when `fractionalDigits(text) > scale`. A NEGATIVE scale
 * (PostgreSQL 15+) rounds LEFT of the decimal point — "a column declared as
 * NUMERIC(2, -3) will round values to the nearest thousand" (same page) — so
 * `1500` is reported and `2000`, which it rounds to itself, is not. Neither is
 * `1.5000000` on scale 6 (it rounds to the same value).
 */
function defaultExceedsScaleReason(
  text: string,
  scale: number
): string | undefined {
  const literal = decimalLiteral(text);
  if (literal === undefined) return undefined;
  const below = literal.digits.slice(Math.max(0, literal.point + scale));
  return /[1-9]/.test(below) ? `default-exceeds-scale:${text}` : undefined;
}

/**
 * The scale a pg column's SQL type DECLARES — read from the DDL
 * (`column.getSQLType()`), which is what PostgreSQL parses. The installed
 * drizzle-orm 0.45.4 exposes precision and scale as public FIELDS of its three
 * numeric columns and prints them in `getSQLType()`
 * (`node_modules/drizzle-orm/pg-core/columns/numeric.js`):
 *   - `PgNumericNumber`: `precision;` / `scale;` (56-57), set from the config
 *     in the constructor (60-61) — the same in `PgNumeric` (18-23) and
 *     `PgNumericBigInt` (94-100);
 *   - `getSQLType()` (68-76): `numeric(${this.precision}, ${this.scale})` when
 *     BOTH are given, plain `numeric` when the PRECISION is not (71-72), else
 *     `numeric(${this.precision})` — likewise at 29-37 and 104-112;
 *     `decimal` is `numeric` (`numeric.js:119`).
 * So:
 *   - `numeric(p, s)` / `decimal(p, s)` -> `s`;
 *   - `numeric(p)` -> 0: "NUMERIC(precision) selects a scale of 0." (same page);
 *   - a bare `numeric` -> `undefined`: an UNCONSTRAINED numeric "will not
 *     coerce input values to any particular scale" (same page). drizzle prints
 *     it when only a scale is configured (`numeric.js:71-72`), so the `.scale`
 *     FIELD must not be read — the DDL carries no scale;
 *   - any other SQL type -> `undefined`.
 * May THROW on a column without `getSQLType()`; the comparator routes it
 * through `safeIdentity`.
 */
function pgDeclaredNumericScale(column: any): number | undefined {
  const m = /^(?:numeric|decimal)\(\s*[0-9]+\s*(?:,\s*(-?[0-9]+)\s*)?\)$/.exec(
    String(column.getSQLType()).toLowerCase()
  );
  if (!m) return undefined;
  return m[1] === undefined ? 0 : Number(m[1]);
}

/**
 * The text drizzle-kit 0.31.11 writes for a column's SQL-TEMPLATE default on
 * PostgreSQL: `sqlToStr(column.default, casing)` (`bin.cjs:17022-17023`), i.e.
 * `sql.toQuery({ escapeName, escapeParam, escapeString, casing }).sql`
 * (`bin.cjs:15930-15943`). The three escape callbacks are drizzle-kit's own
 * REFUSALS — "we don't support params for `sql` default values" — so a default
 * that carries a name, a bound parameter or a string has NO text the tool can
 * write; they are raised here as `SqlIdentityError('unsupported')` so the
 * comparator NAMES the refusal. `casing` is the `undefined` drizzle-kit passes
 * for this repository (`drizzle.config.ts` declares none). May THROW.
 */
function pgKitSqlDefaultDdl(column: any): string {
  const refuse = (): string => {
    throw new SqlIdentityError('unsupported');
  };
  return column.default.toQuery({
    escapeName: refuse,
    escapeParam: refuse,
    escapeString: refuse,
    casing: new CasingCache(undefined),
  }).sql;
}

/**
 * The NAMED reason (`default-exceeds-scale:<text>`) for a POSTGRESQL column
 * whose default's DDL TEXT is a number literal its declared scale would round,
 * else `undefined`. Only the TEXT is read: any other literal is untouched
 * because its text is not a number literal (a string is written quoted), and a
 * non-finite number keeps its own R25.11 reason. May THROW (`getSQLType()`).
 */
function pgDefaultExceedsScaleReason(
  column: any,
  text: string
): string | undefined {
  const scale = pgDeclaredNumericScale(column);
  return scale === undefined
    ? undefined
    : defaultExceedsScaleReason(text, scale);
}

// ---------------------------------------------------------------------------
// A NON-INTEGER NUMBER LITERAL DEFAULT ON A POSTGRESQL INTEGER COLUMN
// (Round 25, part 7 / R25.13; deferral D30 (c)).
// ---------------------------------------------------------------------------
//
// A finite number that is not an integer (`.default(1.5)` on `pgInteger` —
// type-legal, since the builder's data type is `number`) has EQUAL DDL text
// on both dialects (`DEFAULT 1.5`) and is stored as written on SQLite
// (SQLite 3.54.1, run through better-sqlite3 13.2.0: `1.5` and `2.5` on an
// INTEGER column are stored as REAL `1.5` / `2.5`; `2.0` and `2e3` are
// stored as INTEGER `2` / `2000`). PostgreSQL was not run. The documentation
// read (PostgreSQL 19.0) does not state the coerced result for this case
// directly; it says the integer types "store whole numbers, that is, numbers
// without fractional components" (`datatype-numeric.html` §8.1.1), that
// "Integers can be considered to have a scale of zero" (§8.1.2), that a
// value whose scale exceeds the column's declared scale "will round the
// value to the specified number of fractional digits" (same section), and
// that a constant containing a decimal point is "always initially presumed
// to be type `numeric`" and then "automatically coerced to the most
// appropriate type depending on context" (`sql-syntax-lexical.html`
// §4.1.2.6). Read together they imply rounding at scale zero, but no stored
// value was seen, so the gate fails CLOSED on the value either way: it
// cannot vouch for the PostgreSQL side.
//
// The integer SQL types are read from the DDL (`column.getSQLType()`,
// lower-cased), exactly as R25.12 reads the scale. In the installed
// drizzle-orm 0.45.4 (`node_modules/drizzle-orm/pg-core/columns/`):
//   - `PgSmallInt.getSQLType()` returns `"smallint"` (`smallint.js:16-18`);
//   - `PgInteger.getSQLType()` returns `"integer"` (`integer.js:16-18`);
//   - `PgBigInt53.getSQLType()` (`bigint.js:17-19`) and
//     `PgBigInt64.getSQLType()` (`bigint.js:42-44`) return `"bigint"`;
//   - `PgSerial.getSQLType()` returns `"serial"` (`serial.js:17-19`),
//     `PgSmallSerial.getSQLType()` returns `"smallserial"`
//     (`smallserial.js:20-22`) and `PgBigSerial53` / `PgBigSerial64`
//     return `"bigserial"` (`bigserial.js:21-23`, `:47-49`).
// The serial spellings are included because a serial column IS an integer
// column with a sequence default (`datatype-numeric.html` §8.1.4: `SERIAL`
// is "equivalent to specifying" an `integer` column `NOT NULL DEFAULT
// nextval(...)`, and likewise smallserial/bigserial for smallint/bigint),
// and `.default(1.5)` compiles on `pgSerial` (its data type is `number`).

/** The pg SQL types that store whole numbers (see the block above). */
const PG_INTEGER_SQL_TYPES = new Set([
  'smallint',
  'integer',
  'bigint',
  'smallserial',
  'serial',
  'bigserial',
]);

/**
 * True when a pg column's SQL type is an integer type. May THROW on a
 * column without `getSQLType()`; the comparator routes it through
 * `safeIdentity`.
 */
function pgIsIntegerColumn(column: any): boolean {
  return PG_INTEGER_SQL_TYPES.has(String(column.getSQLType()).toLowerCase());
}

/**
 * `non-integer-default:<value>` when a pg integer column's JS literal
 * default is a FINITE number that is not an integer, else `undefined`
 * (Round 25, part 7 / R25.13). An integer-valued number (`5`, `2.0`, `2e3`),
 * a non-finite number (R25.11 names it first) and every non-number literal
 * are untouched. May THROW (`getSQLType()`).
 */
function pgNonIntegerDefaultReason(
  column: any,
  value: unknown
): string | undefined {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    Number.isInteger(value)
  ) {
    return undefined;
  }
  return pgIsIntegerColumn(column) ? `non-integer-default:${value}` : undefined;
}

/**
 * The same guard for a bare number literal in DDL TEXT (a SQL-template
 * default, read the way R25.12 reads it): the named reason carries the TEXT
 * as written (`non-integer-default:+1.5`). A text that is not one bare
 * finite number literal (`(1.5)`, `1.5::integer`) gives `undefined` here. The
 * comparator strips the REDUNDANT OUTER parentheses before this runs (Round
 * 26, part 3 / R26.3: `(1.5)` and `((1.5))` reach this function as `1.5`) and
 * names a text that is still not bare — D30 (u).
 */
function pgNonIntegerTextReason(column: any, text: string): string | undefined {
  if (decimalLiteral(text) === undefined) return undefined;
  const value = Number(text);
  if (!Number.isFinite(value) || Number.isInteger(value)) return undefined;
  return pgIsIntegerColumn(column) ? `non-integer-default:${text}` : undefined;
}

// ---------------------------------------------------------------------------
// A DEFAULT ON AN SQLITE ROWID ALIAS (Round 26, part 2 / R26.2).
// ---------------------------------------------------------------------------
//
// THE CONDITIONS — read in the SQLite documentation (`lang_createtable.html`,
// §5 "ROWIDS and the INTEGER PRIMARY KEY"; §3.5 for the third):
//   - "if a rowid table has a primary key that consists of a single column and
//     the declared type of that column is "INTEGER" in any mixture of upper and
//     lower case, then the column becomes an alias for the rowid";
//   - "A PRIMARY KEY column only becomes an integer primary key if the declared
//     type name is exactly "INTEGER". Other integer type names like "INT" or
//     "BIGINT" or "SHORT INTEGER" or "UNSIGNED INTEGER" causes the primary key
//     column to behave as an ordinary table column with integer affinity and a
//     unique index, not as an alias for the rowid.";
//   - "A table that lacks the WITHOUT ROWID clause is called a "rowid
//     table".", and "Except for WITHOUT ROWID tables, all rows within SQLite
//     tables have a 64-bit signed integer key that uniquely identifies the row
//     within its table.";
//   - "The exception mentioned above is that if the declaration of a column
//     with declared type "INTEGER" includes an "PRIMARY KEY DESC" clause, it
//     does not become an alias for the rowid and is not classified as an
//     integer primary key."
//
// AS DRIZZLE WRITES THEM (drizzle-kit 0.31.11):
//   - the declared type is `column.getSQLType()` verbatim
//     (`SQLiteCreateTableConvertor`, `bin.cjs:23269`);
//   - a column-level `.primaryKey()` is ` PRIMARY KEY` (`bin.cjs:23263`); a
//     table-level primary key of ONE column is written onto that column as
//     `primaryKey = true` (`generateSqliteSnapshot`, `bin.cjs:18749-18765`) and
//     prints the same way; two or more columns stay a composite key;
//   - `INTEGER PRIMARY KEY DESC` cannot be declared: `primaryKey()` takes no
//     order (`column-builder.js:92-96`, `sqlite-core/primary-keys.js:3-8`);
//   - `WITHOUT ROWID` cannot be declared either: the clause is in NO `.js` /
//     `.cjs` / `.mjs` file of the installed drizzle-orm 0.45.4 or drizzle-kit
//     0.31.11 (grep: 0 files), so every Drizzle SQLite table is a rowid table.
//     Nothing is left to read at runtime for either exception.
//
// WHAT WAS RUN (SQLite 3.54.1 through better-sqlite3 13.2.0; a temporary
// probe, removed before this commit). The two DDL texts are what the installed
// tool returns for the declaration `integer('community_id').primaryKey()
// .default(7)` beside a text column — `pushSQLiteSchema(...).statementsToExecute`
// for SQLite and `pushSchema(...).statementsToExecute` against an empty
// introspection for PostgreSQL — each with its exact whitespace:
//
//   CREATE TABLE `community_map_configs` (
//   →`community_id` integer PRIMARY KEY DEFAULT 7 NOT NULL,
//   →`style_url` text
//   );
//
//   CREATE TABLE "community_map_configs" (
//   →"community_id" integer PRIMARY KEY DEFAULT 7 NOT NULL,
//   →"style_url" text
//   );
//
// (`→` is the tool's one TAB of indentation.) On the SQLite table, created
// with that statement verbatim:
//   - hand-written `insert into community_map_configs (style_url) values
//     ('hand')` -> `community_id` = 1, `typeof` INTEGER: the DEFAULT clause is
//     IGNORED;
//   - the statement Drizzle's own insert builder sends for an omitted column
//     — `insert into "community_map_configs" ("community_id", "style_url")
//     values (?, ?)` with `[7, 'drizzle']` — -> `community_id` = 7. It never
//     omits the column: `buildInsertQuery` (`sqlite-core/dialect.js:362-377`)
//     names every insertable column and sends `col.default` explicitly, a `SQL`
//     default inline and anything else as `sql.param(col.default, col)`
//     (`:366-367`).
// Through its builder SQLite writes the declared value (run); the pg builder
// sends the `default` keyword for an omitted column
// (`pg-core/dialect.js:386-387`, read), which is that same value by the
// documentation below. An insert that really omits the column on SQLite does
// not. Observed the same way (omitted -> a fresh rowid) for every literal
// kind tried — `1.5`, `'7'`, `false` on a boolean-mode key, a `Date` — and
// for SQL defaults: `.default(sql\`7\`)` (`DEFAULT 7`), `.default(sql\`(7\`)`,
// `.defaultNow()`, and a key declared `AUTOINCREMENT`. NOT an alias, so the
// default is honoured (omitted -> 7): a `text` primary key, a custom column
// whose declared type is `int`, and a non-primary `integer` column.
// PostgreSQL was not run; its documentation (`ddl-default.html`): "When a new
// row is created and no values are specified for some of the columns, those
// columns will be filled with their respective default values."

/**
 * True when an SQLITE column is a ROWID ALIAS by the DDL drizzle-kit writes
 * for it (the three conditions are in the block comment above). May THROW on a
 * column without `getSQLType()`; the comparator routes its callers through
 * `safeIdentity`.
 */
function sqliteIsRowidAlias(column: any, sqliteConfig: any): boolean {
  // (1) the declared type is EXACTLY `INTEGER`, any case — not `int`, not
  //     `bigint`, not a `text` or `real` key.
  if (String(column.getSQLType()).toLowerCase() !== 'integer') return false;
  const keys: any[] = sqliteConfig?.primaryKeys ?? [];
  // (2) NOT a composite key: a primary key of two or more columns is never one
  //     column's alias, whatever this column's own flag says.
  if (keys.some((pk) => (pk?.columns ?? []).length > 1)) return false;
  // (3) a single-column PRIMARY KEY: the column's own flag (`.primaryKey()`),
  //     or the one table-level key that names it alone — drizzle-kit prints
  //     both as a column-level `PRIMARY KEY`.
  return (
    column.primary === true ||
    keys.some(
      (pk) => (pk?.columns ?? []).length === 1 && pk.columns[0] === column
    )
  );
}

/**
 * `rowid-alias-default:<canonicalLiteral>` when a LITERAL default sits on an
 * SQLite ROWID ALIAS, else `undefined` (Round 26, part 2 / R26.2). SQLite
 * ignores that DEFAULT clause whenever the column is omitted, so an INSERT
 * that omits the column never stores the declared value; PostgreSQL fills the
 * column with it. A NON-FINITE number is left alone: R25.11 names it, and
 * names it FIRST — it is also a default on this column. May THROW.
 */
function sqliteRowidAliasLiteralReason(
  column: any,
  sqliteConfig: any,
  value: unknown
): string | undefined {
  if (typeof value === 'number' && !Number.isFinite(value)) return undefined;
  return sqliteIsRowidAlias(column, sqliteConfig)
    ? `rowid-alias-default:${canonicalLiteral(value)}`
    : undefined;
}

/**
 * The same reason for a SQL-TEMPLATE default on a rowid alias
 * (`rowid-alias-default:<the bare text>`): the clause is ignored just the same
 * (run: `.default(sql\`7\`)`, `.default(sql\`(7\`)`, `.defaultNow()` — see the
 * block comment above). It is named AFTER the pg guards of the `defaultExpr`
 * surface: a text they name is not named again. May THROW.
 */
function sqliteRowidAliasSqlReason(
  column: any,
  sqliteConfig: any,
  bareText: string
): string | undefined {
  return sqliteIsRowidAlias(column, sqliteConfig)
    ? `rowid-alias-default:${bareText}`
    : undefined;
}

/**
 * `sqlToStr` for an SQLITE column's SQL-template default: drizzle-kit calls the
 * identical function for both dialects (`bin.cjs:17023` and `:18613`), so this
 * IS `pgKitSqlDefaultDdl` — under the dialect's own name, for the rowid-alias
 * guard. May THROW (`SqlIdentityError('unsupported')` on a parameter, a name
 * or a string).
 */
function sqliteKitSqlDefaultDdl(column: any): string {
  return pgKitSqlDefaultDdl(column);
}

// ---------------------------------------------------------------------------
// A SQL DEFAULT THAT IS NOT A BARE NUMBER LITERAL (Round 26, part 3 / R26.3).
// ---------------------------------------------------------------------------
//
// R25.12 and R25.13 read a number literal behind `.default(sql\`1.23456789\`)`
// through a matcher for a BARE literal, and `.default(sql\`(1.5)\`)` skipped
// it: equal structural identities on both sides and no named failure. SQLite
// 3.54.1 (run) stores `DEFAULT (1.5)` and `DEFAULT ((1.5))` on an INTEGER
// column as REAL `1.5`, exactly like the bare spelling.
//
// WHAT WAS RUN for the rest of the class (SQLite 3.54.1 through
// better-sqlite3 13.2.0; the DDL is the tool's own text
// (`pushSQLiteSchema`), applied verbatim; the row is
// `insert into t (b) values ('x')`; a temporary probe, removed):
//   - `(CAST(1.5 AS integer))` on INTEGER -> INTEGER `1`: SQLite TRUNCATES in
//     a CAST;
//   - `(1 + 0.5)` -> REAL `1.5` on INTEGER and on REAL, `(round(1.5))` ->
//     INTEGER `2` on INTEGER and REAL `2.0` on REAL, `'1.5'` -> REAL `1.5`,
//     `null` -> NULL, `( 1.5 )` -> REAL `1.5`, `(2.0)` -> INTEGER `2`;
//   - `Infinity` with NO parentheses -> TEXT `'Infinity'` (INTEGER and REAL);
//     `(Infinity)` and `(NaN)` -> REJECTED at DDL time: `default value of
//     column [a] is not constant` (INTEGER and REAL); `-Infinity`,
//     `CAST(1.5 AS integer)`, `round(1.5)`, `1 + 0.5` (no parentheses) ->
//     REJECTED at DDL time (`near "Infinity": syntax error`,
//     `near "(": syntax error`, `near "+": syntax error`);
//     `1.5::integer` -> `unrecognized token: ":"`.
// The tool writes the same text for PostgreSQL — `DEFAULT (CAST(1.5 AS
// integer))`, `DEFAULT (Infinity)`, `DEFAULT (1 + 0.5)`, … (`pushSchema`,
// read, not run). PostgreSQL was not run, and no sentence was read about the
// cast; for the special values `datatype-numeric.html` §8.1.2 says "When
// writing these values as constants in an SQL command, you must put quotes
// around them". The gate does not evaluate SQL: on a pg column whose guards
// protect a NUMBER LITERAL it names every SQL default that is not one.

/**
 * `non-finite-default:<text>` when the text of a SQL-template default is one
 * of the three spellings `String(value)` gives a non-finite number — the text
 * twin of R25.11. Read AFTER the outer parentheses are stripped, so
 * `.default(sql\`(Infinity)\`)` is named like `.default(sql\`Infinity\`)`:
 * unquoted, the spelling is not a documented PostgreSQL constant, and SQLite
 * stores it as TEXT when it accepts the DDL at all (see the block comment).
 */
function nonFiniteDefaultTextReason(text: string): string | undefined {
  return text === 'NaN' || text === 'Infinity' || text === '-Infinity'
    ? `non-finite-default:${text}`
    : undefined;
}

/**
 * The text with its REDUNDANT OUTER parentheses removed — repeatedly, while
 * the text starts with `(` and ends with the `)` that MATCHES it
 * (`(1.5)` -> `1.5`, `((1.5))` -> `1.5`, `( 1.5 )` -> `1.5`). The whitespace
 * the lexer ignores is trimmed. A text whose first `(` closes before the end
 * (`(1.5) + (2.5)`) is returned as trimmed and nothing is stripped.
 *
 * A plain depth count is enough, and can never invent a literal: the result is
 * only ever compared against a bare decimal literal or the three non-finite
 * spellings, and a text that contains a quote or a parenthesis inside is
 * neither. So a wrong strip can only leave a text that is then named
 * `non-bare-sql-default` — the loud direction.
 */
function stripOuterParens(text: string): string {
  let inner = text.trim();
  while (inner.startsWith('(') && inner.endsWith(')')) {
    let depth = 0;
    let wraps = false;
    for (let i = 0; i < inner.length; i += 1) {
      if (inner[i] === '(') depth += 1;
      if (inner[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          // The matching `)` of the first `(`: redundant only at the very end.
          wraps = i === inner.length - 1;
          break;
        }
      }
    }
    if (!wraps) break;
    inner = inner.slice(1, -1).trim();
  }
  return inner;
}

/**
 * `non-bare-sql-default:<the rendered text>` when `bareText` — the rendered
 * text with its redundant outer parentheses stripped — is NOT one bare decimal
 * number literal, else `undefined` (Round 26, part 3 / R26.3). `decimalLiteral`
 * is the one matcher, so what it accepts as bare is exactly what R25.12 and
 * R25.13 read: a cast (`CAST(1.5 AS integer)`, `1.5::integer`), a function
 * call, arithmetic, a quoted string, `null`, a digit-group underscore and a
 * parenthesized expression that is not one literal are all named. The reason
 * carries the text AS RENDERED, so two spellings stay two names.
 */
function nonBareSqlDefaultReason(
  bareText: string,
  text: string
): string | undefined {
  return decimalLiteral(bareText) === undefined
    ? `non-bare-sql-default:${text}`
    : undefined;
}

/**
 * The text drizzle-kit 0.31.11 writes after `DEFAULT` for a column's NON-SQL
 * literal default on SQLite: a line-for-line mirror of
 * `generateSqliteSnapshot` (`node_modules/drizzle-kit/bin.cjs:18611-18617`).
 * Note the generic object branch: ANY `object` — including a `Date`, an array,
 * and `null` (`typeof null === 'object'`) — becomes the JSON string WITH its
 * quotes. May THROW on a pathological value.
 */
function sqliteKitDefaultDdl(column: any): string {
  const value = column.default;
  if (typeof value === 'string') {
    return `'${kitEscapeSingleQuotes(value)}'`;
  }
  if (typeof value === 'object' || Array.isArray(value)) {
    return `'${JSON.stringify(value)}'`;
  }
  return `${value}`;
}

/**
 * The APPLICATION-generator facet (`column.defaultFn`), TOTAL:
 *   - `none`        when `column.defaultFn` is not a function.
 *   - `app:<name>`  from the EXISTING named-generator map.
 *
 * Routed through `safeIdentity` (Round 22, §2 / R22.10): an UNMAPPED generator
 * raises `SqlIdentityError('unmappable')`, which becomes a NAMED failure
 * `{ table, surface, reason: 'unmappable' }` and a non-comparable
 * `<render-failed:unmappable>` marker — never a crash and never a comparable
 * `app:unmapped:…` value. The live fail-closed control (R19.7) treats any such
 * live failure as FATAL.
 */
function appDefaultIdentity(column: any): string {
  if (typeof column.defaultFn !== 'function') return 'none';
  return safeIdentity(() => `app:${appGeneratorName(column)}`);
}

/** The structured default identity: both facets, computed independently. */
function defaultFacets(column: any): DefaultFacets {
  return {
    // Round 24, §3 / R24.6: the db facet is routed through `safeIdentity` exactly
    // as the app facet is, so a NATIVE exception in `canonicalLiteral()` on a
    // database default becomes a NAMED `{ table, surface, reason }` failure
    // (fatal through R19.7) instead of escaping the comparator. `dbDefaultIdentity`
    // stays the RAW computation so its direct controls keep their throwing
    // behaviour; the happy-path identity text is UNCHANGED.
    db: safeIdentity(() => dbDefaultIdentity(column)),
    app: appDefaultIdentity(column),
  };
}

/**
 * True when a column declares BOTH a database default AND an app generator.
 *
 * A column with BOTH `default: null` AND a `$defaultFn` has `db = 'literal:null'`
 * (≠ `none`) → it is FLAGGED as a dual default (Round 22, §1; the rejection is
 * UNCHANGED in Round 23, §7). The DDL surface differs on both sides regardless
 * of which runtime path wins, so the conservative rejection stands. (For a NULL
 * database default the two engines actually COINCIDE at runtime — both use the
 * app generator — but the DDL still differs, so it is still rejected.) No live
 * column is affected (0 live dual defaults today).
 */
function isDualDefault(facets: DefaultFacets): boolean {
  return facets.db !== 'none' && facets.app !== 'none';
}

// ---------------------------------------------------------------------------
// AUTOMATIC-VALUE / VALUE-CONSTRAINT MECHANISMS — compared by CONTENT, not by
// presence (Round 14).
// ---------------------------------------------------------------------------
//
// Three further mechanisms produce or constrain a column's value, and each is a
// VALUE-PRODUCING fact that SPEC-V2 §8 requires to match across dialects:
//   - `generated`          decides what the DATABASE computes for the column.
//   - `generatedIdentity`  decides whether the DATABASE assigns the value (and
//                          how: `always` vs `byDefault`, plus the sequence).
//   - `$onUpdateFn`        decides what is written when an UPDATE omits the
//                          column (Drizzle's `buildUpdateSet` calls it on BOTH
//                          dialects — `pg-core/dialect.js`,
//                          `sqlite-core/dialect.js`).
// Two dialects that declare the SAME mechanism with DIFFERENT content produce
// DIFFERENT rows for the same application action — a §8 violation. A
// presence-only check cannot see that, so all three are compared by a TOTAL
// (never-throws) content identity.
//
// `generated` config = `{ as, type, mode }` and the MODE is semantic:
// PostgreSQL's `generatedAlwaysAs` is ALWAYS `stored`
// (`node_modules/drizzle-orm/pg-core/columns/common.js`) while SQLite's DEFAULTS
// to `virtual` (`node_modules/drizzle-orm/sqlite-core/columns/common.js`), so a
// column that STORES its value on one side and COMPUTES it on the other is a
// real difference and `mode` belongs in the identity. `as` may be a SQL
// expression, a plain literal, or a function returning SQL.
//
// `generatedIdentity` is PostgreSQL-only
// (`node_modules/drizzle-orm/pg-core/columns/int.common.js`); its config carries
// a `type` (`always` | `byDefault`) and, optionally, a `sequenceName` /
// `sequenceOptions` — all semantic.
//
// `$onUpdateFn` is compared by the generator's NAMED identity (the SAME
// `APP_DEFAULT_GENERATOR_NAMES` map the `$defaultFn` pin uses). An app generator
// is only comparable if its EXACT source is EXPLICITLY registered; an
// unregistered generator FAILS CLOSED (`generatorName` raises
// `SqlIdentityError('unmappable')`, Round 22 §2 / D22) — it can never silently
// inherit an accepted exception, and the comparator records a NAMED failure.
//
// LIVE SCHEMA: a runtime probe over all 65 tables (both dialects) finds 0
// columns with `generated`, 0 with `onUpdateFn`, 0 with `generatedIdentity` —
// this is a blind-spot fix, not a live bug, so it adds 0 live drift lines.

/** The identity of a GENERATED (computed/stored) column's configuration. */
function generatedIdentity(column: any): string {
  const g = column.generated;
  if (g === undefined || g === null) return 'none';
  // g = { as, type, mode }
  let asId: string;
  const as = g.as;
  if (typeof as === 'function') {
    // Round 20, §6 / D13: Drizzle Kit CALLS the function and serialises the
    // RESULT into the DDL (`drizzle-kit/bin.cjs`), so the printed source is NOT
    // what lands in the schema — two callbacks with the same source but
    // different returned SQL would compare EQUAL and the returned SQL never
    // reaches `safeRender`. REJECT the callback form (a validation failure), do
    // NOT execute it. The live schema has 0 generated columns.
    throw new SqlIdentityError('unsupported');
  } else if (safeIs(as, SQL)) {
    // Round 26, §1 / R26.1 (sweep): `as` is SQL by Drizzle's BRAND only —
    // drizzle-kit's own test (`is(generated.as, SQL)`, `bin.cjs:16981` for pg,
    // `:18607` for sqlite). The duck-typed `Array.isArray(as.queryChunks)` that
    // stood here reported a FALSE DRIFT: a literal carrying the property beside
    // the same literal without it was `sqlExpr` on one side and `literal` on
    // the other, though the tool writes the same text for both.
    asId = `sqlExpr:${safeRender(as)}`;
  } else {
    asId = `literal:${canonicalLiteral(as)}`;
  }
  return `expr:${asId};type:${g.type};mode:${g.mode ?? '<none>'}`;
}

/** The identity of a PostgreSQL IDENTITY column's configuration. */
function generatedIdentityConfig(column: any): string {
  const gi = column.generatedIdentity;
  if (gi === undefined || gi === null) return 'none';
  return `identity:${canonicalLiteral(gi)}`;
}

/** The identity of the UPDATE generator. */
function onUpdateIdentity(column: any): string {
  const f = column.onUpdateFn;
  if (typeof f !== 'function') return 'none';
  return `app:${generatorName(f)}`;
}

// `autoIncrement` is an automatic-value mechanism too. pg expresses it as
// `serial(...)` (columnType `PgSerial`, `autoIncrement` left undefined) while
// SQLite expresses it as `integer(...).primaryKey({ autoIncrement: true })`.
// Both mean "auto-generate the integer key on insert", so we compare the
// NORMALIZED semantic — a naive presence check would report 15 false drifts.
function isAutoIncrement(column: any): boolean {
  if (column.autoIncrement === true) return true;
  return String(column.columnType ?? '').includes('Serial');
}

// ---------------------------------------------------------------------------
// SQL-expression renderers (Rounds 15 and 16): a FRAMED identity renderer
// (`renderSql`) and a readable FORMATTING path (`formatSql`), over the same
// chunk walker.
// ---------------------------------------------------------------------------
//
// A SQL expression is an object graph of `queryChunks`. The pg and sqlite
// dialects build DIFFERENT column chunk classes (`ExtraConfigColumn` vs
// `SQLiteText`/`SQLiteInteger`) for the same concept, so a chunk is recognised
// as a COLUMN by Drizzle's BRAND (`is(v, Column)`, Round 20, §3) — never by
// class name or duck-typing — and rendered by its owning table's SQL NAME +
// the column name.
//
// WHY FRAMED (Round 15, Blocker A): the previous structural renderer emitted a
// column as `«kind»` and passed `StringChunk` SQL text verbatim, concatenating
// chunks without a boundary. Two DIFFERENT chunk structures could therefore
// render to the SAME identity string:
//   - pg   sql`'${col}' = '«kind»'`  (a quoted column compared to a string)
//   - lite sql`'«kind»' = '«kind»'`  (a string compared to a string)
// both rendered `'«kind»' = '«kind»'`, though the two predicates mean different
// things; adjacent bound values had the same defect (`${'a'}${'b'}` vs
// `${'astr:b'}`). The framed grammar below makes the identity UNAMBIGUOUS.
//
// THE FRAMED GRAMMAR (`renderSql` — the IDENTITY renderer; FAIL CLOSED, raises
// `SqlIdentityError` on an unrenderable chunk — Round 19, §3):
// every node is `<kind>:<utf8ByteLength>:<payload>` and a whole SQL expression
// is `q:` followed by its node encodings joined with `,`:
//   kind  meaning                payload
//   t     SQL template text      ONLY a `StringChunk` (`chunk.value.join('')`)
//   i     IDENTIFIER             a `Name` chunk (`sql.identifier(…)`): `chunk.value`
//   a     ALIASED expression     a `SQL.Aliased`: `<framed inner SQL>::<fieldAlias>`
//   u     SUBQUERY               a `Subquery` (brand `Subquery`): the framed inner
//                                SQL, the alias and the isWith flag as SEPARATE
//                                length-prefixed components; `isWith` is the
//                                TRUTHINESS of `chunk._.isWith` (`with`/`notWith`)
//   g     PG ENUM                a pg enum (`isPgEnum`): the schema and the name as
//                                SEPARATE length-prefixed components; Drizzle tests
//                                `schema` for TRUTHINESS (`sql.js:171`)
//   T     TABLE                  a `Table` (`is(chunk, Table)`): schema + name +
//                                IsAlias as SEPARATE framed components (`sql.js:110`)
//   V     VIEW                   a `View` (`is(chunk, View)`): schema + name +
//                                isAlias as SEPARATE framed components (`sql.js:129`)
//   w     SQL WRAPPER            any object with a `getSQL` FUNCTION (Drizzle's own
//                                `isSQLWrapper` rule): `<framed getSQL()>|paren` or
//                                `<framed getSQL()>|noparen` (the parens flag is the
//                                TRUTHINESS of `shouldOmitSQLParens?.()`, `sql.js:178`)
//   c     column reference       a `Column` (brand `is(v, Column)`): the owning
//                                table's SQL NAME and the column name as SEPARATE
//                                framed components (`<fr(table)><fr(name)>`,
//                                `sql.js:118-127`); the SCHEMA is NOT included (D17)
//   s     bound string           String(value)
//   n     bound number           String(value)
//   b     bound boolean          String(value)
//   B     bound bigint           the digits (inlining a bigint THROWS, `sql.js:193`)
//   d     bound Date             the timestamp (`getTime()`)
//   p     explicit Drizzle Param mirrors `sql.js:137-153`: original-value
//                                `Placeholder` -> `orig:<name>`; `null` NOT encoded;
//                                a mapped `SQL` -> the framed SQL; an encoder-produced
//                                `Placeholder` -> `enc:<name>`; else
//                                `<kind>:<fr(content)>` — a faithful mirror of
//                                `mapInlineParam` (kind kept + content FRAMED, §1)
//   l     bound list / array     the child node encodings joined with `,`
//   N     null                   empty (the literal `null`; DISTINCT from `z`)
//   z     undefined              empty (OMITTED from the SQL; DISTINCT from `N`)
//   x     a `Placeholder`        `<constructorName>:<name>` (the ONLY `x` case)
// A TOP-LEVEL SQL expression is the `q:` node sequence itself. Nested SQL is
// FLATTENED before framing (§3.5): ONLY a BRANDED `SQL`'s chunks are inlined
// into the parent and adjacent text chunks are merged, so there is no nested
// `q:` node any more (a non-branded object with `queryChunks` is NOT flattened
// — Round 19, §1). EVERY empty text chunk is dropped (§3.1), so
// `sql.fromList([col])`, `sql.join([col])` and ``sql`${col}` `` all render the
// same identity.
// `utf8ByteLength` = Buffer.byteLength(payload, 'utf8') over the WHOLE payload.
// A Param's mapped value is `encoder.mapToDriverValue(value)` (or the raw
// value); `null` is NOT encoded; a THROWING encoder, or an unmappable mapped
// kind (bigint / symbol / function / a throwing `toString`/`JSON.stringify`),
// raises `SqlIdentityError` (Round 19, §6 / Round 20, §1). A `getSQL()` that
// THROWS raises `SqlIdentityError('threw')`, and so does a
// `shouldOmitSQLParens()` that THROWS (Round 20, §2 — Drizzle propagates it).
// CYCLE + DEPTH GUARD (Round 19, §3): the renderer threads a `depth` AND a
// `seen` set (the chunks on the CURRENT render path) through
// `renderSql` → `canonicalChunks` → `encodeNode` → `renderSql`. Exceeding
// `MAX_RENDER_DEPTH` (32) at ANY recursive entry raises
// `SqlIdentityError('depth-exceeded')`; a chunk already on the current path
// raises `SqlIdentityError('cycle')`. So a self-referential wrapper produces a
// clean typed failure (never a RangeError / 32 KB depth-only identity —
// R18.5 / R18.7 / R18.8 / R19.4 / R19.5), while a LEGITIMATE nested wrapper
// chain still renders normally (R18.9 / R19.6).
// Because every node declares its kind AND its payload length, and nodes are
// joined with `,`, two different chunk structures can never collide.
//
// WHY EVERY CHUNK KIND HAS ITS OWN NODE (Rounds 16–20): the Round-15 renderer
// classified ANY object with a `.value` as template text (`t`) and ANY other
// object as a BARE constructor name. Both were lossy:
//   - a `Name` is an IDENTIFIER — Drizzle emits it quoted (`escapeName`) —
//     while a `StringChunk` is raw SQL text; both rendered `q:t:4:kind`;
//   - a `SQL.Aliased` keeps its inner query in `.sql` and its alias in
//     `.fieldAlias` (it has NO `queryChunks`); both were lost (`q:x:7:Aliased`);
//   - a `Placeholder` keeps its text in `.name`; it was lost;
//   - every table rendered `q:x:7:PgTable`. `table.name` is NOT a table's SQL
//     name: Drizzle assigns the columns onto the table object, so on a table
//     with a column called `name` it is that COLUMN OBJECT (circular). A `Table`
//     / `View` now has its OWN node carrying schema + name + alias (§7).
//
// DETECTION ORDER (`encodeNode`; the order is part of the grammar):
//    1. null -> N ;  undefined -> z            (DISTINCT, §2)
//    2. bigint -> B ;  Date -> d               (type-tagged, §2)
//    3. string / number / boolean -> s / n / b
//    4. an Array (each child framed) -> l
//    5. a COLUMN chunk (brand `is(v, Column)`) -> c   (§3)
//    6. an explicit `Param` -> p                (mirrors `sql.js:137`, §6/§1)
//    7. a BRANDED `SQL` -> `renderSql(v)`       (defensive; normally flattened)
//    8. a `Name` -> i ;  a `StringChunk` -> t
//    9. a `SQL.Aliased` -> a
//   10. a `Subquery` (brand `Subquery`) -> u
//   11. a pg enum (`isPgEnum`) -> g
//   12. a `Table` -> T ;  a `View` -> V
//   13. a `Placeholder` -> x                   (the ONLY `x` case)
//   14. a `SQLWrapper` (object with `getSQL` fn) -> w
//   15. anything else -> RAISE `SqlIdentityError('unsupported')` (§8)
// `Name`, `StringChunk`, `SQL.Aliased`, `Subquery`, `Table`, `View` are public
// Drizzle classes, matched by `instanceof` / brand — never by `constructor.name`,
// which a minifier can change. There is deliberately NO generic "has a `.value`
// -> template text" rule any more: that rule WAS the collision.
//
// WHY THE `w` EXCLUSION LIST IS DERIVED FROM DRIZZLE'S DISPATCH ORDER (Rounds
// 18–19): the builder (`buildQueryFromSourceParams`, `drizzle-orm/sql/sql.js`)
// handles every chunk kind BEFORE it reaches the `isSQLWrapper` branch. The gate
// matches each of those kinds with its OWN rule, so a genuinely-unknown wrapper
// is the ONLY thing that reaches `w`:
//   #  chunk          the gate's rule
//   1  StringChunk    t   (rule 8)
//   2  Name           i   (rule 8)
//   3  undefined      z   (rule 1)
//   4  Array          l   (rule 4)
//   5  SQL            flattened by `canonicalChunks`; nested → rule 7
//   6  Table          T   (rule 12) — EXCLUDED from `w`
//   7  Column         c   (rule 5)
//   8  View           V   (rule 12) — EXCLUDED from `w`
//   9  Param          p   (rule 6)
//   10 Placeholder    x   (rule 13) — EXCLUDED from `w`
//   11 SQL.Aliased    a   (rule 9)
//   12 Subquery       u   (rule 10) — EXCLUDED from `w`
//   13 PgEnum         g   (rule 11) — EXCLUDED from `w` (no `getSQL`)
//   14 isSQLWrapper   w   (rule 14) — ONLY genuinely-unknown wrappers
//
// THE `x` RULE (Round 19, §8): the ONLY chunk that reaches `x` is a
// `Placeholder`, rendered `<constructorName>:<name>` (so `x:13:Placeholder:?`
// differs from `x:14:Placeholder:$1`). The fallback does NOT invent an identity
// from a `name` / `value` / `queryChunks`: any other unsupported chunk RAISES
// `SqlIdentityError('unsupported')` (fail closed). A `Table` / `View` has its
// own node (§7) and never reaches `x`.
// FAIL CLOSED (Round 19, §3): an unsupported chunk, a cycle, depth exhaustion, a
// throwing `getSQL()`, an unmappable `Param`, or a `symbol`/`function` chunk
// raises `SqlIdentityError`; the comparator records a NAMED failure
// `{ table, surface, reason }` via `safeRender`. R19.7 fails if any live
// expression on ANY surface renders a failure (today 0).
//
// `formatSql` is the human-readable FORMATTING path: a verbatim copy of the
// pre-Round-15 structural renderer (`str:` / `num:` / `bool:` tags, `«name»`
// for columns, text verbatim), with ONE fix — a `StringChunk` renders as
// `chunk.value.join('')` (not `String(v.value)`, which comma-joins). It is used
// for the readable pins (EXPECTED_PARTIAL_PREDICATES) and reporting only, NEVER
// for identity.
//
// `renderSqlOld` (near the Round-12 controls) is the deliberately lossy
// historical baseline kept only for the old-vs-new control.

/**
 * True for a Drizzle COLUMN chunk, detected by Drizzle's BRAND (`is(v, Column)`)
 * — never by duck-typing (Round 20, §3). `is()` uses `instanceof` first
 * (`drizzle-orm/entity.js`), so BOTH the pg (`PgColumn`) and the SQLite
 * (`SQLiteColumn`) classes match the base `Column`.
 */
function isColumnChunk(v: any): boolean {
  return safeIs(v, Column);
}

/**
 * The human-READABLE formatting path (reporting / readable pins only). A
 * verbatim copy of the pre-Round-15 structural renderer, with ONE fix: a
 * `StringChunk` renders as `chunk.value.join('')` (NOT `String(v.value)`, which
 * comma-joins a multi-element chunk). Never used for identity.
 */
function formatSql(v: any): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return `str:${v}`;
  if (typeof v === 'number') return `num:${v}`;
  if (typeof v === 'boolean') return `bool:${v}`;
  if (Array.isArray(v))
    return `[${v
      .map((e) => {
        const enc = formatSql(e);
        return `${Buffer.byteLength(enc, 'utf8')}:${enc}`;
      })
      .join('|')}]`;
  if (isColumnChunk(v)) return `«${v.name}»`;
  if (is(v, Param)) {
    let mapped: unknown;
    try {
      mapped = v.encoder?.mapToDriverValue
        ? v.encoder.mapToDriverValue(v.value)
        : v.value;
    } catch {
      mapped = '<unmappable>';
    }
    return `param:${mapped === null ? 'null' : typeof mapped}:${String(mapped)}`;
  }
  if (Array.isArray(v.queryChunks))
    return v.queryChunks.map(formatSql).join('');
  if (v.value !== undefined)
    return Array.isArray(v.value) ? v.value.join('') : String(v.value);
  return `<${v?.constructor?.name ?? 'unknown'}>`;
}

/** Drizzle's `is()` throws on a prototype-less object (`Object.create(null)`). */
function safeIs(value: unknown, type: unknown): boolean {
  try {
    if (value === null || typeof value !== 'object') return false;
    if (Object.getPrototypeOf(value) === null) return false;
    return is(value as never, type as never);
  } catch {
    return false;
  }
}

/** True for a `StringChunk` (SQL template text). */
function isTextChunk(c: any): boolean {
  return c instanceof StringChunk;
}

/** The text a `StringChunk` carries (`value.join('')`, or `String(value)`). */
function textOf(c: any): string {
  return Array.isArray(c.value) ? c.value.join('') : String(c.value);
}

/**
 * The chunk list Drizzle actually EMITS (§3.5): nested SQL inlined, adjacent
 * text merged. Drizzle's own builder (`buildQueryFromSourceParams`) splices a
 * nested `SQL`'s `queryChunks` into the parent and emits a `StringChunk` as
 * `value.join('')`, so the identity follows the EMITTED SQL, not the typed
 * syntax. A `SQL.Aliased` is NOT nested SQL (it has `.sql`, not `.queryChunks`)
 * and keeps its own `a` node.
 */
function canonicalChunks(
  chunks: unknown[],
  depth: number = 0,
  seen: Set<unknown> = new Set()
): unknown[] {
  if (depth > MAX_RENDER_DEPTH) throw new SqlIdentityError('depth-exceeded');
  const flat: unknown[] = [];
  // 1. FLATTEN: ONLY a BRANDED `SQL` contributes its chunks to the parent
  //    (Drizzle's own `is(chunk, SQL)` brand check, `sql.js:104`). A plain
  //    object that merely HAS a `queryChunks` array is NOT `SQL` — Drizzle does
  //    NOT flatten it (it falls through to the wrapper / bound-value branch), so
  //    neither do we: it is left for `encodeNode`, which renders it by its own
  //    rule (a `getSQL` wrapper -> `w`) or fails closed (Round 19, §1).
  for (const chunk of chunks) {
    if (safeIs(chunk, SQL)) {
      // CYCLE: a SQL already on the current render path (never merely bounded).
      if (seen.has(chunk)) throw new SqlIdentityError('cycle');
      const next = new Set(seen);
      next.add(chunk);
      flat.push(
        ...canonicalChunks((chunk as any).queryChunks, depth + 1, next)
      );
    } else {
      flat.push(chunk);
    }
  }
  // 2. MERGE: adjacent TEXT chunks concatenate into one text chunk.
  const merged: unknown[] = [];
  for (const chunk of flat) {
    const prev = merged[merged.length - 1];
    if (isTextChunk(prev) && isTextChunk(chunk)) {
      merged[merged.length - 1] = new StringChunk(textOf(prev) + textOf(chunk));
    } else {
      merged.push(chunk);
    }
  }
  // 3. DROP EVERY EMPTY text chunk (§3.1): `sql.fromList([col])` / `sql.join([col])`
  //    produce ONE chunk (the column) while ``sql`${col}` `` produces THREE
  //    (`text('')`, column, `text('')`); all three emit the SAME SQL, so they
  //    must get the SAME identity. An empty text node contributes nothing to the
  //    emitted SQL (`value.join('')`).
  return merged.filter(
    (chunk) => !(isTextChunk(chunk) && textOf(chunk) === '')
  );
}

/**
 * The maximum recursion depth the renderer allows before it fails closed (Round
 * 18; raised to 32 in Round 22, §4). Drizzle's `and()`/`or()` add about two
 * levels of SQL nesting each (the outer SQL plus the `sql.join` SQL), so a
 * legitimate predicate with four alternating boolean levels could exceed the old
 * budget of 8 and fail as a FALSE POSITIVE. 32 keeps a hard bound (it still
 * stops an unbounded recursion) while leaving ample headroom; the `seen` set
 * already catches CYCLES, so the budget only guards genuine depth.
 */
const MAX_RENDER_DEPTH = 32;

/**
 * The typed FAIL-CLOSED error the identity renderer raises (Round 19, §3). The
 * renderer is NO LONGER "TOTAL (never throws)": a chunk it cannot render to a
 * faithful identity — an unsupported kind, a cycle, depth exhaustion, a throwing
 * `getSQL()`, an unmappable `Param`, a `symbol`/`function` chunk — raises this
 * instead of returning a COMPARABLE marker string. A shared marker was a shared
 * identity (two different broken expressions compared EQUAL), so a failure must
 * be a distinct, non-comparable event that the comparator records with its
 * table + surface context.
 */
class SqlIdentityError extends Error {
  constructor(readonly reason: string) {
    super(`SQL identity failure: ${reason}`);
    this.name = 'SqlIdentityError';
  }
}

/** Length-prefix a string component so `::`/`.`/`,` inside it cannot collide. */
function fr(s: string): string {
  return `${Buffer.byteLength(s, 'utf8')}:${s}`;
}

/**
 * Frame a sequence of components into ONE self-delimiting identity string
 * (Round 21, §2). Each component is `fr()`-framed (UTF-8 byte length + payload)
 * and the frames are joined with `|`. Because every component carries its own
 * byte length, the join is UNAMBIGUOUS even when a component itself contains
 * `|` or `,` — a composite identity is INJECTIVE (two different component
 * lists can never share a framed string).
 */
function frameParts(...parts: string[]): string {
  return parts.map((p) => fr(p)).join('|');
}

/**
 * Decode a `frameParts` string back into its components (Round 21, §2). Each
 * component is `<byteLength>:<payload>`; the length is read by BYTE
 * (`Buffer.byteLength`) so a multi-byte payload is sliced correctly. Throws a
 * plain `Error` on a MALFORMED string (a missing `:`, a non-numeric length, a
 * truncated payload, a missing `|` separator, or a DANGLING trailing `|` with no
 * frame after it — Round 22, §R22.8) — a positional parse of an identity is a
 * bug, so a decode failure must be loud.
 */
function unframeParts(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    const colon = s.indexOf(':', i);
    if (colon === -1) throw new Error('unframeParts: missing ":"');
    const lenStr = s.slice(i, colon);
    if (!/^\d+$/.test(lenStr)) {
      throw new Error('unframeParts: non-numeric length');
    }
    const len = Number(lenStr);
    // Slice by BYTE length: walk the payload by UTF-8 byte count.
    let byteEnd = colon + 1;
    let bytes = 0;
    while (bytes < len && byteEnd < s.length) {
      const code = s.codePointAt(byteEnd)!;
      const chLen = code > 0xffff ? 2 : 1;
      bytes += Buffer.byteLength(String.fromCodePoint(code), 'utf8');
      byteEnd += chLen;
    }
    if (bytes !== len) throw new Error('unframeParts: truncated payload');
    out.push(s.slice(colon + 1, byteEnd));
    i = byteEnd;
    if (i < s.length) {
      if (s[i] !== '|') throw new Error('unframeParts: missing "|" separator');
      i++;
      // A trailing separator with NO frame after it is malformed (Round 22,
      // §R22.8): `1:a|` must throw, not silently decode to ['a'].
      if (i === s.length) {
        throw new Error('unframeParts: dangling "|" separator');
      }
    }
  }
  return out;
}

/** Drizzle's View base-config symbol (`drizzle-orm/sql/sql.js`, `ViewBaseConfig`). */
const VIEW_BASE_CONFIG = Symbol.for('drizzle:ViewBaseConfig');

/** Drizzle's Table symbols (`Table.Symbol.*`), untyped on the `Table` value. */
const TABLE_SCHEMA = (Table as any).Symbol.Schema as symbol;
const TABLE_NAME = (Table as any).Symbol.Name as symbol;
const TABLE_IS_ALIAS = (Table as any).Symbol.IsAlias as symbol;

/**
 * True for a `Subquery` chunk, by Drizzle's BRAND (`is(v, Subquery)` — Drizzle's
 * own test, `drizzle-orm/sql/sql.js:160`; the class is branded
 * `static [entityKind] = "Subquery"`, `drizzle-orm/subquery.js:3`). Round 26,
 * §1 / R26.1 (sweep): the `v._.brand === 'Subquery'` PROPERTY test that stood
 * here accepted a plain object that merely carries `_.brand` and rendered it as
 * a real subquery, while Drizzle binds such an object as a parameter (it is
 * neither a `Subquery` nor a wrapper, `sql.js:187-190`). `safeIs` is total: it
 * never touches `._` (a selection Proxy throws on that access) and never lets
 * the prototype walk throw.
 */
function isSubqueryChunk(v: any): boolean {
  return safeIs(v, Subquery);
}

/**
 * The FRAMED, unambiguous IDENTITY renderer (grammar in the header comment).
 * Every node is `<kind>:<utf8ByteLength>:<payload>`; a whole expression is
 * `q:` + its node encodings joined with `,`.
 *
 * FAIL CLOSED (Round 19, §3): the renderer is NO LONGER TOTAL. A chunk it
 * cannot render faithfully raises `SqlIdentityError` (reason: `unsupported`,
 * `cycle`, `depth-exceeded`, `threw`, `unmappable`) instead of returning a
 * comparable marker. A `depth` is threaded through the whole recursion
 * (renderSql → canonicalChunks → encodeNode → renderSql) and checked at every
 * recursive entry; a `seen` set carries the chunks on the CURRENT render path so
 * a cycle is detected (not merely bounded) and reported as `cycle`.
 */
function renderSql(
  v: any,
  depth: number = 0,
  seen: Set<unknown> = new Set()
): string {
  if (depth > MAX_RENDER_DEPTH) throw new SqlIdentityError('depth-exceeded');
  // ONLY a BRANDED `SQL` is flattened (Drizzle's `is(chunk, SQL)`); a plain
  // object with a `queryChunks` array is NOT SQL and must not be flattened.
  if (safeIs(v, SQL)) {
    if (seen.has(v)) throw new SqlIdentityError('cycle');
    const next = new Set(seen);
    next.add(v);
    return `q:${canonicalChunks(v.queryChunks, depth, next)
      .map((c) => encodeNode(c, depth, next))
      .join(',')}`;
  }
  return `q:${encodeNode(v, depth, seen)}`;
}

/**
 * The STRING Drizzle's `mapInlineParam` would inline for a mapped `Param` value
 * (`drizzle-orm/sql/sql.js:193-211`), or a FAIL-CLOSED `SqlIdentityError` for a
 * kind Drizzle throws on (Round 20, §1). The KIND is kept separately by
 * `inlineParamKind`, so a number `1` and the string `'1'` stay different.
 *   - `null`                       -> `null`
 *   - number / boolean             -> `String(value)`
 *   - string                       -> the string itself
 *   - object whose `toString()` is `[object Object]` -> `JSON.stringify(value)`
 *   - any other object             -> `String(value.toString())` (a `Date` ->
 *                                     its `toString()`, SECOND precision — that
 *                                     is exactly what Drizzle emits)
 *   - bigint / symbol / function / undefined -> THROW (Drizzle throws too)
 * `JSON.stringify` / `toString()` may THROW (a circular structure, a
 * null-prototype object) -> caught and re-raised as `SqlIdentityError`; a raw
 * exception never escapes and never becomes a comparable marker.
 *
 * ROUND 22, §R22.7 — `toString()` MUST RETURN A STRING. A custom `toString()`
 * that returns a NON-STRING (e.g. `123`) is a FAIL-CLOSED `SqlIdentityError`
 * ('unmappable'), NOT a value that reaches `Buffer.byteLength` as an
 * unclassified `TypeError`. An object with a `toJSON` and NO callable
 * `toString` also fails closed (Drizzle throws on that input too). This mirrors
 * the Round-21 validation of the `JSON.stringify` branch (a non-string result
 * fails closed).
 */
function inlineParamContent(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'number' || t === 'boolean') return String(value);
  if (t === 'string') return value as string;
  if (t === 'object') {
    let asString: unknown;
    try {
      asString = (value as { toString(): unknown }).toString();
    } catch {
      // A missing / non-callable `toString` (e.g. an object with only `toJSON`)
      // throws here — Drizzle throws on that input too, so fail closed.
      throw new SqlIdentityError('unmappable');
    }
    // Round 22, §R22.7: `toString()` must yield a STRING. A non-string result
    // would otherwise flow into `fr()` / `Buffer.byteLength` as a raw TypeError,
    // bypassing the gate's named-failure path.
    if (typeof asString !== 'string') {
      throw new SqlIdentityError('unmappable');
    }
    if (asString === '[object Object]') {
      try {
        const json = JSON.stringify(value);
        // Round 21, §4: `JSON.stringify` can return `undefined` (e.g. an object
        // whose `toJSON()` yields `undefined`). That would flow into `fr()` and
        // surface as a raw `TypeError`, BYPASSING the gate's named-failure path.
        // Validate it as a STRING and fail closed with a NAMED error instead.
        if (typeof json !== 'string') {
          throw new SqlIdentityError('unmappable');
        }
        return json;
      } catch (e) {
        if (e instanceof SqlIdentityError) throw e;
        throw new SqlIdentityError('unmappable');
      }
    }
    return asString;
  }
  // bigint, symbol, function, undefined -> Drizzle throws "Unexpected param
  // value" (mapInlineParam falls through every branch).
  throw new SqlIdentityError('unmappable');
}

/**
 * The KIND tag for a mapped `Param` value, kept in the identity so a number `1`
 * and the string `'1'` differ (Round 20, §1). Mirrors the branches of
 * `inlineParamContent`; an unmappable kind throws `SqlIdentityError`.
 */
function inlineParamKind(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'object') return 'object';
  if (t === 'number' || t === 'boolean' || t === 'string') return t;
  throw new SqlIdentityError('unmappable');
}

function encodeNode(
  v: any,
  depth: number = 0,
  seen: Set<unknown> = new Set()
): string {
  if (depth > MAX_RENDER_DEPTH) throw new SqlIdentityError('depth-exceeded');
  // 1. null and undefined are DISTINCT. Drizzle OMITS `undefined` (-> "") but
  //    INLINES `null` (-> the literal `null`; `sql.js:90-92`, `:193-211`), so
  //    they must never share an identity (Round 19, §2). `z` = undefined, `N` = null.
  if (v === null) return node('N', '');
  if (v === undefined) return node('z', '');
  // 2. A raw `bigint` is a BOUND VALUE (Drizzle's final fallback; inlining it
  //    THROWS, `sql.js:193-211`). The digits are the identity, type-tagged so
  //    `${1n}` and `${2n}` can never collide (`B`).
  if (typeof v === 'bigint') return node('B', v.toString());
  // 3. A `Date` is an object -> `toString()` inline / the object bound. The
  //    timestamp is the identity, type-tagged (`d`) so two dates never collide.
  if (v instanceof Date) return node('d', String(v.getTime()));
  // 4. A raw string / number / boolean chunk is a BOUND VALUE, tagged by type.
  if (typeof v === 'string') return node('s', String(v));
  if (typeof v === 'number') return node('n', String(v));
  if (typeof v === 'boolean') return node('b', String(v));
  // 5. An array chunk is a BOUND LIST: each child is a self-delimiting node.
  if (Array.isArray(v))
    return node('l', v.map((e) => encodeNode(e, depth + 1, seen)).join(','));
  // 5. A column reference: Drizzle's BRAND (`is(v, Column)`). The identity
  //    carries the owning table's SQL NAME and the column name as SEPARATE
  //    FRAMED components (Round 20, §3), so the same column name on two tables
  //    differs and a cross-table reference is distinguishable from a local one
  //    (Drizzle emits the qualified name, `sql.js:118-127`). The table name
  //    comes from the PUBLIC `getTableName(v.table)` — NEVER `v.table.name`
  //    (that is a COLUMN object for a table with a `name` column). The SCHEMA is
  //    deliberately NOT in the identity (D17). A `getTableName` throw FAILS
  //    CLOSED. This is STRICTER than Drizzle in an index context (D15).
  if (isColumnChunk(v)) {
    let tableName: unknown;
    try {
      tableName = getTableName(v.table);
    } catch {
      throw new SqlIdentityError('threw');
    }
    // Round 22, §R22.11: `getTableName` must yield a STRING. If it returns
    // `undefined` (e.g. a column from a view / aliased selection) `fr(undefined)`
    // would throw a raw `TypeError`, bypassing the named-failure path — fail
    // closed with the named error instead.
    if (typeof tableName !== 'string') {
      throw new SqlIdentityError('unmappable');
    }
    return node('c', `${fr(tableName)}${fr(String(v.name))}`);
  }
  // 8. An explicit Drizzle `Param`, mirroring `sql.js:137-153` EXACTLY:
  //    (a) the ORIGINAL value is a Placeholder -> its text (Drizzle checks the
  //        ORIGINAL value first, before any encoding) — a DIFFERENT node payload
  //        (`orig:`) from an ENCODER-PRODUCED Placeholder (`enc:`), because
  //        Drizzle handles the original BEFORE encoding, so the two are
  //        different things and must not share a token (Round 20, §1);
  //    (b) `null` is NOT encoded (Drizzle: `value === null ? null : encode`);
  //    (c) a mapped SQL -> the framed SQL (Drizzle re-emits it);
  //    (d) a mapped Placeholder -> its text (`enc:`);
  //    (e) otherwise a BOUND value -> `<kind>:<framed content>`, a faithful
  //        mirror of `mapInlineParam` (kind kept + content FRAMED), so
  //        `sql.param({a:1})` and `sql.param({b:2})` differ and a number `1`
  //        differs from the string `'1'` (Round 20, §1).
  //    A THROWING encoder, or an unmappable mapped kind (bigint / symbol /
  //    function / a throwing `toString`/`JSON.stringify`), is a validation
  //    FAILURE, not the old comparable `unmappable:unmappable` marker
  //    (Round 19, §6 / Round 20, §1).
  if (safeIs(v, Param)) {
    if (safeIs(v.value, Placeholder))
      return node('p', `orig:${String(v.value.name ?? '')}`);
    let mapped: unknown;
    if (v.value === null) {
      mapped = null;
    } else {
      try {
        mapped = v.encoder?.mapToDriverValue
          ? v.encoder.mapToDriverValue(v.value)
          : v.value;
      } catch {
        throw new SqlIdentityError('unmappable');
      }
    }
    if (safeIs(mapped, SQL))
      return node('p', renderSql(mapped, depth + 1, seen));
    if (safeIs(mapped, Placeholder))
      return node('p', `enc:${String((mapped as any).name ?? '')}`);
    return node(
      'p',
      `${inlineParamKind(mapped)}:${fr(inlineParamContent(mapped))}`
    );
  }
  // 9. A BRANDED `SQL` reaching here (defensive; normally flattened by
  //    renderSql / canonicalChunks before framing).
  if (safeIs(v, SQL)) return renderSql(v, depth + 1, seen);
  // 10. An IDENTIFIER (`sql.identifier(…)`). Drizzle emits it QUOTED.
  if (v instanceof Name) return node('i', String(v.value));
  // 11. SQL TEMPLATE TEXT — ONLY a `StringChunk` (emitted raw).
  if (v instanceof StringChunk)
    return node(
      't',
      Array.isArray(v.value) ? v.value.join('') : String(v.value)
    );
  // 12. An ALIASED expression: the inner SQL (`.sql`) AND the alias.
  if (v instanceof SQL.Aliased)
    return node(
      'a',
      `${renderSql(v.sql, depth + 1, seen)}::${String(v.fieldAlias ?? '')}`
    );
  // 13. A SUBQUERY (brand `Subquery`). Drizzle tests `isWith` for TRUTHINESS
  //     (`sql.js:160`) and emits only the quoted alias when truthy; the alias,
  //     the isWith flag and the inner SQL are SEPARATE framed components so a
  //     `::` inside any of them cannot collide (Round 19, §4).
  if (isSubqueryChunk(v)) {
    const inner = renderSql(v._.sql, depth + 1, seen);
    const alias = String(v._.alias ?? '');
    const isWith = v._.isWith ? 'with' : 'notWith';
    return node('u', `${fr(inner)}${fr(alias)}${fr(isWith)}`);
  }
  // 14. A pg ENUM (`isPgEnum`). Drizzle tests `schema` for TRUTHINESS
  //     (`sql.js:171`) and emits `schema.name` or `name`; the schema and the
  //     name are SEPARATE framed components so a dot inside a name cannot
  //     collide with a schema-qualified name (Round 19, §5).
  if (isPgEnum(v))
    return node(
      'g',
      `${fr(v.schema ? String(v.schema) : '')}${fr(String(v.enumName ?? ''))}`
    );
  // 15. A TABLE -> schema + name + IsAlias, mirroring `sql.js:110-117`. Its
  //     own node kind (not the old `x` + bare-name) so two same-named tables in
  //     different schemas, or an aliased table, differ (Round 19, §7).
  if (safeIs(v, Table)) {
    let schema: unknown;
    let name: unknown;
    let isAlias: unknown;
    try {
      schema = v[TABLE_SCHEMA];
      name = v[TABLE_NAME];
      isAlias = v[TABLE_IS_ALIAS];
    } catch {
      throw new SqlIdentityError('threw');
    }
    return node(
      'T',
      `${fr(String(schema ?? ''))}${fr(String(name ?? ''))}${fr(String(!!isAlias))}`
    );
  }
  // 16. A VIEW -> schema + name + isAlias, mirroring `sql.js:129-136`. Its own
  //     node kind (the old `x` fallback gave a view NO identity) (Round 19, §7).
  if (safeIs(v, View)) {
    let cfg: any;
    try {
      cfg = v[VIEW_BASE_CONFIG];
    } catch {
      throw new SqlIdentityError('threw');
    }
    return node(
      'V',
      `${fr(String(cfg?.schema ?? ''))}${fr(String(cfg?.name ?? ''))}${fr(String(!!cfg?.isAlias))}`
    );
  }
  // 17. A PLACEHOLDER -> its text (the ONLY documented `x` case, Round 19, §8).
  if (safeIs(v, Placeholder))
    return node(
      'x',
      `${v?.constructor?.name ?? 'unknown'}:${String(v.name ?? '')}`
    );
  // 18. A `SQLWrapper`: ANY object with a `getSQL` FUNCTION (Drizzle's own
  //     `isSQLWrapper` rule). The parens flag is the TRUTHINESS of
  //     `shouldOmitSQLParens?.()` (`sql.js:178`). A cycle (the wrapper is already
  //     on the render path) or a throwing `getSQL()` FAILS CLOSED (Round 19, §3).
  //     A `Table` / `View` / `Placeholder` also has `getSQL`, but Drizzle emits
  //     those by their OWN rule first, so exclude them here.
  if (
    typeof v?.getSQL === 'function' &&
    !safeIs(v, Table) &&
    !safeIs(v, View) &&
    !safeIs(v, Placeholder)
  ) {
    if (seen.has(v)) throw new SqlIdentityError('cycle');
    // Round 21, §5: Drizzle calls `shouldOmitSQLParens()` FIRST
    // (`drizzle-orm/sql/sql.js:177`), then `getSQL()`. A wrapper whose hook
    // depends on state changed by `getSQL()` therefore renders differently if we
    // call `getSQL()` first, so evaluate the parens hook BEFORE `getSQL()`.
    let paren = 'paren';
    try {
      if (v.shouldOmitSQLParens?.()) paren = 'noparen';
    } catch {
      // Round 20, §2: Drizzle PROPAGATES the exception (`sql.js:177-183`), so a
      // wrapper whose `shouldOmitSQLParens()` throws is a validation FAILURE —
      // never the comparable `paren` marker (which made a throwing wrapper and
      // one returning false compare EQUAL).
      throw new SqlIdentityError('threw');
    }
    let innerSql: unknown;
    try {
      innerSql = v.getSQL();
    } catch {
      throw new SqlIdentityError('threw');
    }
    const next = new Set(seen);
    next.add(v);
    let inner: string;
    try {
      inner = renderSql(innerSql, depth + 1, next);
    } catch (e) {
      if (e instanceof SqlIdentityError) throw e;
      throw new SqlIdentityError('threw');
    }
    return node('w', `${fr(inner)}|${paren}`);
  }
  // 19. Any other chunk kind is UNSUPPORTED -> FAIL CLOSED. The renderer never
  //     invents an identity from a `name` / `value` / `queryChunks` (Round 19, §8).
  throw new SqlIdentityError('unsupported');
}

/**
 * Frame one identity node: `<kind>:<utf8ByteLength>:<payload>` (Round 20, §7).
 * The kind and the payload's byte length make the node self-delimiting, so two
 * different chunk structures can never share an identity. This is a pure string
 * formatter — it does not throw; the FAIL-CLOSED behaviour lives in `encodeNode`
 * / `renderSql`, which raise `SqlIdentityError` on an unrenderable chunk.
 */
function node(kind: string, payload: string): string {
  return `${kind}:${Buffer.byteLength(payload, 'utf8')}:${payload}`;
}

// ---------------------------------------------------------------------------
// FAIL-CLOSED render context (Round 19, §3): the comparator renders SQL on many
// surfaces. A render that raises `SqlIdentityError` must become a NAMED failure
// (`{ table, surface, reason }`), never a crash and never a comparable marker.
// `safeRender` is the wrapper every comparator surface uses; `renderCtx` names
// the table + surface currently being rendered; `renderFailures` accumulates the
// named failures for the live fail-closed control (R19.7) and the synthetic
// surface controls (R19.4 / R19.8).
// ---------------------------------------------------------------------------
interface SqlFailure {
  table: string;
  surface: string;
  reason: string;
}
const renderFailures: SqlFailure[] = [];
// EVERY CONTROL STARTS FROM AN EMPTY ARRAY (Round 26, part 2 / R26.7). The
// array is shared by the whole file, and a control that records failures on
// purpose — a negative control, the R24 update-hook census — could leave them
// in it: the NEXT control then inherited them, and a control that reads the
// array to assert that the LIVE schema is clean failed on an unchanged schema.
// Such a control passed only while it happened to run after one that cleared
// up. ONE mechanism for the whole file: the array is emptied before EVERY
// control, so none can see a failure it did not record itself. A control that
// seeds the array ON PURPOSE does so inside its own body — after this hook —
// and is not affected (R26.7 lists them).
beforeEach(() => {
  renderFailures.length = 0;
});
let renderCtx: { table: string; surface: string } = { table: '', surface: '' };
// Negative controls in the sibling test file attribute render failures to a
// table/surface by REPLACING this context. An imported `let` binding is
// read-only across modules, so the split exposes this setter instead of the
// assignment the controls used when everything lived in one file.
function setRenderCtx(ctx: { table: string; surface: string }): void {
  renderCtx = ctx;
}

function safeRender(v: any): string {
  try {
    return renderSql(v);
  } catch (e) {
    // Round 23, §8 / R23.8: catch EVERY error, not only `SqlIdentityError`. A
    // native exception from literal serialization (a throwing `toString`, a
    // `Buffer.byteLength` TypeError, …) becomes a NAMED failure with reason
    // `'error'` instead of an opaque stack trace. The recorded failure is fatal
    // through the live fail-closed control (R19.7), so a native exception still
    // fails the suite — but with a named `{ table, surface, reason }`.
    const reason = e instanceof SqlIdentityError ? e.reason : 'error';
    renderFailures.push({
      table: renderCtx.table,
      surface: renderCtx.surface,
      reason,
    });
    // A non-comparable placeholder: it can never equal a real render, so a
    // broken expression can never silently compare EQUAL to a good one.
    return `<render-failed:${reason}>`;
  }
}

/**
 * The content-identity analogue of `safeRender` (Round 20, §6): a content
 * identity (`generated`, `onUpdateFn`, `generatedIdentity`) that raises
 * `SqlIdentityError` — e.g. a `generated.as` CALLBACK, which is REJECTED, not
 * executed — becomes a NAMED failure `{ table, surface, reason }` and a
 * non-comparable `<render-failed:…>` marker, never a crash and never a shared
 * identity. `renderCtx` names the table + surface currently being compared.
 */
function safeIdentity(fn: () => string): string {
  try {
    return fn();
  } catch (e) {
    // Round 23, §8 / R23.8: catch EVERY error (a `SqlIdentityError` keeps its
    // reason; any other error is the NAMED reason `'error'`), never rethrow.
    const reason = e instanceof SqlIdentityError ? e.reason : 'error';
    renderFailures.push({
      table: renderCtx.table,
      surface: renderCtx.surface,
      reason,
    });
    return `<render-failed:${reason}>`;
  }
}

// ---------------------------------------------------------------------------
// Table config -> comparable surfaces
// ---------------------------------------------------------------------------

function columnNames(config: any): string[] {
  return config.columns.map((c: any) => c.name).sort();
}

/**
 * The SQL column names occurring MORE THAN ONCE in a raw `config.columns`
 * array (sorted, distinct) — Round 25, §4 / R25.4. A duplicate physical
 * name is silently collapsed by every last-write-wins map keyed by SQL name
 * (the comparator's `pgCols`/`sqliteCols`/`jsKeyByName` and the two
 * membership pins), so it must be rejected BEFORE any such map is built.
 * One raw-array check covers the JS-property duplicate too (verified against
 * the installed drizzle-orm 0.45.4, Round 25 part 2): `getTableConfig` returns
 * `Object.values(table[Table.Symbol.Columns])` on both dialects
 * (`pg-core/utils.js:16`, `sqlite-core/utils.js:13`) — the SAME object
 * `getTableColumns` returns (`drizzle-orm/utils.js:108-110`), so the raw array
 * has exactly one entry per JS property. `Symbol.Columns` is `Object.fromEntries`
 * over the declared JS properties, keyed by that property
 * (`pg-core/table.js:25-33`, assigned at `:43`; `sqlite-core/table.js:21-29`,
 * assigned at `:31`), and the extra-config builder only appends
 * indexes/checks/FKs/policies over those same columns — never a column.
 */
function duplicateColumnNames(
  columns: any[] | undefined,
  dialect: 'pg' | 'sqlite'
): string[] {
  return repeatedNames(
    (columns ?? [])
      .filter((c) => typeof c?.name === 'string')
      .map((c: any) => ({ written: c.name, folds: true })),
    dialect
  );
}

// ---------------------------------------------------------------------------
// CASE-VARIANT DUPLICATE NAMES ON SQLITE (Round 25, §10 / R25.10).
// ---------------------------------------------------------------------------
// PostgreSQL compares quoted identifiers EXACTLY (Lexical Structure,
// Identifiers — read for this block; the engine is not runnable here, so no
// PostgreSQL error text is claimed). SQLite folds ASCII LETTER CASE for the
// names IT uses, and ONLY there. Run for real through better-sqlite3 on SQLite
// 3.54.1 (Round 25 part 4) — every pair below was created twice in one
// in-memory database:
//   - column   `Foo` / `foo`        -> `duplicate column name: foo`
//                                 (quoted `"Foo"` / `"foo"`: the same error)
//   - table    `Files` / `files`    -> `table files already exists`
//   - index    `Foo` / `foo`        -> `index foo already exists`
//     (plain + plain, unique + unique, plain + unique, and on two tables)
//   - NON-ASCII: `"É"` / `"é"` is TWO names of each kind (accepted). All 26
//     ASCII letter pairs are rejected; all 30 Latin-1 letter pairs (`À`/`à` …
//     `Þ`/`þ`), `K` (U+212A) / `k`, `ſ` (U+017F) / `s`, `İ` (U+0130) / `i` and
//     `А` / `а` (Cyrillic) are accepted as two names.
// So the fold is ASCII letters ONLY. A JS `toLowerCase()` folds the non-ASCII
// pairs too and would report names SQLite keeps apart.
//
// WHERE THE FOLD GOES: only into the SQLITE half of a duplicate check, and
// only for a name SQLite itself uses as an INDEX name. The PostgreSQL half
// keeps the exact comparison. WHICH declared names those are is read, per
// dialect, from the statement drizzle-kit 0.31.11 writes for them (Round 26,
// part 2 / R26.5; the table with every file:line is at D29 (g)):
//   - on SQLite a plain index, a unique index, a table-level `unique(...)` and
//     a column-level `.unique()` are ALL written `CREATE [UNIQUE] INDEX
//     `<name>`, so all four names are folded;
//   - a composite primary key is written inline, WITHOUT its name, and is in
//     no namespace on SQLite at all;
//   - a CHECK is written `CONSTRAINT "<name>" CHECK(...)` and a FOREIGN KEY
//     without its name. Neither is an index name, so neither is folded —
//     SQLite never requires a constraint name to be unique.
//
// WHAT IS TRUE OF RAW SQLITE DDL, AND WHY IT DOES NOT DECIDE THE MEMBERSHIP:
// the engine also accepts a hand-written `CONSTRAINT Foo UNIQUE (a)` inside a
// CREATE TABLE, and builds `sqlite_autoindex_<table>_<n>` for it whatever its
// name — `CONSTRAINT Foo UNIQUE (a)` + `CREATE INDEX foo`, and even `+ CREATE
// INDEX Foo`, are both accepted (run in Round 25 part 4). drizzle-kit NEVER
// writes that statement for SQLite: its snapshot files a unique constraint and
// a column `.unique()` under `indexes` (`bin.cjs:18638-18642`, `:18743-18747`)
// and leaves the snapshot's `uniqueConstraints` list empty (`:18583`,
// `:18798`), so the migration this repo ships carries them as
// `CREATE UNIQUE INDEX`
// (`src/db/migrations/0000_glamorous_guardsmen.sql:25,126,139,174`). R25.10
// took the raw-statement result for the membership and so missed the class
// `.unique('Foo')` / `unique('Foo').on(...)` beside `index('foo')`. Run
// through the installed tool (Round 26 part 2, better-sqlite3 13.2.0 / SQLite
// 3.54.1): the generated SQLite DDL is `CREATE UNIQUE INDEX `Foo`` then
// `CREATE INDEX `foo``, and the second fails with `index foo already exists`.

/**
 * What PostgreSQL STORES for a name: the first 63 UTF-8 BYTES, never splitting
 * a multi-byte character (Round 26, part 3 / R26.8). PostgreSQL documentation,
 * §4.1.1 "Identifiers and Key Words" (read for this block): "The system uses
 * no more than `NAMEDATALEN`-1 bytes of an identifier; longer names can be
 * written in commands, but they will be truncated. By default, `NAMEDATALEN`
 * is 64 so the maximum identifier length is 63 bytes." The fetched page says
 * nothing about a cut inside a multi-byte character; this function cuts
 * BEFORE that character, so the stored name stays valid UTF-8.
 */
function pgIdentifier(name: string): string {
  let bytes = 0;
  let end = 0;
  for (const ch of name) {
    const cp = ch.codePointAt(0)!;
    const len = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0xffff ? 3 : 4;
    if (bytes + len > 63) break;
    bytes += len;
    end += ch.length;
  }
  return name.slice(0, end);
}

/**
 * SQLite's identifier fold: `A`-`Z` -> `a`-`z`, every other character as
 * written (see the block comment above).
 */
function sqliteFold(name: string): string {
  return name.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/**
 * The key a name is filed under in the duplicate check of ONE dialect. On
 * PostgreSQL it is `pgIdentifier(written)` — what the engine stores, at most
 * 63 bytes (R26.8) — for EVERY kind of compared name. On SQLite, for a name
 * the engine folds, it is the folded name; otherwise the name itself.
 */
function duplicateKey(
  written: string,
  folds: boolean,
  dialect: 'pg' | 'sqlite'
): string {
  if (dialect === 'pg') return pgIdentifier(written);
  return folds ? sqliteFold(written) : written;
}

/**
 * The names occurring MORE THAN ONCE — sorted, distinct, AS WRITTEN, so a
 * reader sees the variant (`Foo,foo`). A group is every entry filed under one
 * `duplicateKey`; on `pg` that is `pgIdentifier(name)`, so two spellings that
 * agree in their first 63 bytes are one stored name (R26.8). `folds` says
 * whether SQLite folds THIS name: a column name, a table name, or a name the
 * dialect writes as an INDEX name — yes; a CHECK or FOREIGN KEY name — no
 * (Round 26, part 2 / R26.5).
 */
function repeatedNames(
  entries: ReadonlyArray<{ written: string; folds: boolean }>,
  dialect: 'pg' | 'sqlite'
): string[] {
  const counts = new Map<string, number>();
  const spellings = new Map<string, Set<string>>();
  for (const e of entries) {
    const key = duplicateKey(e.written, e.folds, dialect);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (!spellings.has(key)) spellings.set(key, new Set());
    spellings.get(key)!.add(e.written);
  }
  const out = new Set<string>();
  for (const [key, count] of counts) {
    if (count > 1) for (const written of spellings.get(key)!) out.add(written);
  }
  return [...out].sort();
}

/**
 * The PIN-SIDE counterpart of the comparator's NAMED failure (Round 25, §4 /
 * R25.4 step 4). The membership pins build their OWN last-write-wins
 * `<sql name> -> column` map over the pg raw array and enumerate the sqlite
 * array, so a duplicate there would silently keep ONE of the two columns and
 * the pin could change without a word. THROW an `Error` naming the dialect,
 * the table and the duplicated columns — never build a collapsed map. A clean
 * array is a no-op, so every live result is unchanged.
 */
function assertUniqueColumnNames(
  dialect: 'pg' | 'sqlite',
  table: string,
  columns: any[] | undefined
): void {
  const dups = duplicateColumnNames(columns, dialect);
  if (dups.length > 0) {
    throw new Error(
      `duplicate-column-name:${dups.join(',')} (${dialect} table ${table}): a name-keyed column map must never be built from a collapsed array`
    );
  }
}

/**
 * A `Map` that REFUSES a repeated key (Round 25, §4 / R25.5 sweep). `new
 * Map(entries)` and a `set()` loop are LAST-WRITE-WINS, so a pin-diff map would
 * silently keep only the LAST entry for a repeated `<table>.<column>` key — an
 * earlier DIFFERING entry would vanish and the diff would report nothing.
 * THROW instead, naming the list and the key. Every live list already has
 * unique keys (the observed lists come from the guarded membership functions),
 * so no live result changes.
 */
function uniqueKeyMap<V>(
  what: string,
  entries: Iterable<[string, V]>
): Map<string, V> {
  const out = new Map<string, V>();
  for (const [key, value] of entries) {
    if (out.has(key)) {
      throw new Error(`duplicate ${what} key: ${key}`);
    }
    out.set(key, value);
  }
  return out;
}

// ---------------------------------------------------------------------------
// DUPLICATE CONSTRAINT / INDEX NAMES (Round 25, §9 / R25.9) — the rest of the
// duplicate-name class `duplicateColumnNames` guards, in the five identity Sets.
// ---------------------------------------------------------------------------
//
// TWO NAMESPACES (PostgreSQL documentation, CREATE TABLE, "Compatibility —
// Constraint Naming"; read for Round 25 — the engine is not runnable here, so
// no PostgreSQL error text is claimed anywhere in this block):
//
//   "PostgreSQL is laxer: it only requires constraint names to be unique
//    across the constraints attached to a particular table or domain."
//   "However, this extra freedom does not exist for index-based constraints
//    (UNIQUE, PRIMARY KEY, and EXCLUDE constraints), because the associated
//    index is named the same as the constraint, and index names must be unique
//    across all relations within the same schema."
//
//   C — the CONSTRAINT names of ONE table: unique constraints, the primary
//       key, foreign keys and CHECKs.
//   I — the INDEX names of ONE SCHEMA: plain indexes, unique indexes, and the
//       index a unique constraint or a primary key creates under its own name.
//
// An index and a CHECK or FOREIGN KEY constraint may share a name — neither
// namespace then holds it twice. SQLite 3.54.1 (run for real through
// better-sqlite3 in Round 25 part 3) SILENTLY ACCEPTS a constraint name used
// twice and REJECTS a repeated index name (`index i already exists`). The
// names each dialect WRITES as constraint names are therefore enforced on
// BOTH dialects, whatever SQLite accepts: the gate compares ONE logical
// schema, and its PostgreSQL half cannot be created with a duplicate. (A
// composite primary key's name is written nowhere on SQLite and is exempt
// there — see THE MEMBERSHIP IS PER DIALECT.)
//
// THE MEMBERSHIP IS PER DIALECT (Round 26, part 2 / R26.5). WHICH names are in
// namespace I is read from the DDL drizzle-kit 0.31.11 writes for each
// dialect, not from what the engine would also accept:
//   - PostgreSQL — a unique constraint, a composite primary key and a
//     column-level `.unique()` are `CONSTRAINT "<name>" …` AND create an index
//     of the same name (`C+I`), exactly as above;
//   - SQLite — a unique constraint and a column-level `.unique()` are written
//     `CREATE UNIQUE INDEX `<name>``: an INDEX name there (`I` only), which
//     the engine compares ignoring ASCII case. A composite primary key is
//     written `PRIMARY KEY(…)` without its name and is in NO namespace.
//   - A CHECK (`C`) and a FOREIGN KEY (`C`) are unchanged on both dialects.
//     The SQLite FOREIGN KEY name reaches no statement, but drizzle-kit keys
//     the snapshot's foreign keys BY NAME (`foreignKeysObject[it.name]`,
//     `bin.cjs:18675-18677`), so a repeated name silently keeps ONE foreign
//     key: run through the installed tool, a table declaring four (two names
//     twice) is migrated with two. That is why it stays a member on SQLite.
// The full table, one row per (kind, dialect) with its file:line, is at
// D29 (g).
//
// WHY THE RAW LISTS: the five identity Sets are last-write-wins structures too.
// Two IDENTICAL entries collapse into ONE `Set` member before anything is
// compared, and two same-named entries of different kinds live in DIFFERENT
// Sets (a unique constraint and a plain index named alike are never compared
// against each other at all). So a duplicate is looked for in the raw
// `getTableConfig` lists, BEFORE any Set is built.
//
// EVERY source the five Sets fold in (installed drizzle-orm 0.45.4;
// `getTableConfig` is `pg-core/utils.js:15-58` and `sqlite-core/utils.js:12-47`).
// The SAME kinds exist on BOTH dialects — the column-level `references()` too:
//
//   `uniqueKeys`       unique constraint    `config.uniqueConstraints` — the
//                                            extra-config `UniqueConstraintBuilder`s
//                                            (pg utils.js:35-36, sqlite :29-30)
//                      unique index         `config.indexes[*]` with
//                                            `config.unique === true` (pg :31-32,
//                                            sqlite :25-26)
//                      column `.unique()`   `config.columns[*]` with `isUnique`
//                                            (pg columns/common.js:18-23, sqlite
//                                            :13-17)
//   `nonUniqueIndexes` plain index          `config.indexes[*]` with
//                                            `config.unique !== true`
//   `foreignKeys`      foreign key          `config.foreignKeys` — the
//                                            column-level `references()` FKs
//                                            (`InlineForeignKeys`, pg table.js:30 /
//                                            sqlite table.js:26, built at pg
//                                            columns/common.js:33-53 / sqlite
//                                            :27-43) PLUS the extra-config
//                                            `ForeignKeyBuilder`s (pg :39-40,
//                                            sqlite :33-34)
//   `checkKeys`        CHECK                `config.checks` (pg :33-34, sqlite
//                                            :27-28)
//   `primaryKeyKeys`   composite PK         `config.primaryKeys` (pg :37-38,
//                                            sqlite :31-32); that Set compares
//                                            the COLUMNS only — the name is not
//                                            part of its identity
//
// WHO IS NAMED. drizzle-orm itself names a unique constraint, a primary key, a
// foreign key and a column-level `.unique()` at build time (`name ??
// uniqueKeyName(...)`, `getName()`), so those are never unnamed. An index name
// is optional on PostgreSQL (`index(name?: string)`, `pg-core/indexes.d.ts:77`)
// and drizzle-kit then derives `<table>_<columns joined by _>_index`
// (drizzle-kit 0.31.11 `bin.cjs:16918-16920`, used at `:17160`): an absent
// index name is therefore "no name" here, exactly as `indexName()` reads it.
// The EMPTY index name is read per dialect, as the tool reads it (Round 26,
// part 2 / R26.6): on PostgreSQL `:17160` tests the name for TRUTH
// (`value.config.name ? value.config.name : indexName(...)`), so `''` is "no
// name" there too; on SQLite the loader files each index under its DECLARED
// name (`indexesObject[name]`, `bin.cjs:18713`) and writes it
// (`CREATE INDEX `<name>``, `:25086`), so `''` IS a name there. A CHECK
// requires its name by type (`check(name: string, …)`).
//
// NOT a member: the column-level `.primaryKey()` flag (`column.primary`,
// column-builder.js:92-96). It is compared per column (`<name>.primary`) and
// carries no name in Drizzle — the engine assigns one.

type MemberKind =
  | 'uniqueConstraint'
  | 'primaryKey'
  | 'foreignKey'
  | 'check'
  | 'columnUnique'
  | 'index'
  | 'uniqueIndex';

/** The engine namespaces a declared name can land in, for ONE dialect. */
type MemberNamespace = 'C' | 'I' | 'C+I' | 'none';

/**
 * WHICH namespace(s) a declared name lands in, PER DIALECT — read from the
 * statement drizzle-kit 0.31.11 writes for it (Round 26, part 2 / R26.5; the
 * table with every file:line, and what each namespace is on each engine, is
 * at D29 (g)):
 *   C     the constraint names of ONE table;
 *   I     the index names — of ONE SCHEMA on PostgreSQL, of the WHOLE DATABASE
 *         on SQLite, where an index name is global and ASCII case-folded;
 *   none  the name reaches the generated DDL nowhere.
 * Three kinds sit in a DIFFERENT namespace on SQLite than on PostgreSQL: a
 * unique constraint and a column-level `.unique()` are an INDEX name there
 * (`I` — `CREATE UNIQUE INDEX`), not a constraint name, and a composite
 * primary key's name is written nowhere (`none`). Before Round 26 part 2 the
 * table was the PostgreSQL one for both dialects.
 */
const MEMBER_NAMESPACE: Record<
  MemberKind,
  Record<'pg' | 'sqlite', MemberNamespace>
> = {
  uniqueConstraint: { pg: 'C+I', sqlite: 'I' },
  primaryKey: { pg: 'C+I', sqlite: 'none' },
  foreignKey: { pg: 'C', sqlite: 'C' },
  check: { pg: 'C', sqlite: 'C' },
  columnUnique: { pg: 'C+I', sqlite: 'I' },
  index: { pg: 'I', sqlite: 'I' },
  uniqueIndex: { pg: 'I', sqlite: 'I' },
};

/** One named thing a table declares, with the namespace(s) its name lives in. */
interface TableMember {
  kind: MemberKind;
  /**
   * `C` = the constraint names of the table, `I` = the index names of the
   * schema, `none` = no engine namespace on this dialect — per
   * `MEMBER_NAMESPACE`.
   */
  namespace: MemberNamespace;
  /** `undefined` when the entry has NO name. */
  name: string | undefined;
  /**
   * True when SQLite uses the name as an INDEX name, which it compares
   * ignoring ASCII case (R25.10; see `sqliteFold`): on SQLite a plain index,
   * a unique index, a table-level `unique(...)` and a column-level
   * `.unique()` — never a CHECK or FOREIGN KEY name, and never a composite
   * primary key's (it is in no namespace there). False for EVERY pg member:
   * the flag is read on the SQLite half only (Round 26, part 2 / R26.5).
   */
  foldsInSqlite: boolean;
  /** The raw entry, for the identity of an unnamed one. */
  entry: any;
}

/** Whether a member's name lives in `namespace` (`C+I` in both, `none` in neither). */
function inNamespace(
  m: Pick<TableMember, 'namespace'>,
  namespace: 'C' | 'I'
): boolean {
  return m.namespace === namespace || m.namespace === 'C+I';
}

/** `fn()`, or `undefined` when it throws — a name that cannot be read is no name. */
function withoutThrowing(fn: () => string | undefined): string | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/**
 * The name of a member, or `undefined` when it has none (see WHO IS NAMED).
 * `indexKind` is the two index kinds. The EMPTY string is read the way the
 * tool reads it on that dialect (Round 26, part 2 / R26.6):
 *   - a constraint kind — a NAME, as declared;
 *   - an index on SQLite — a NAME: the loader files it under the declared
 *     name (`indexesObject[name]`, `bin.cjs:18713`) and writes
 *     `CREATE INDEX `<name>`` (`:25086`), so `''` is one index name;
 *   - an index on PostgreSQL — NO name: `:17160` tests the name for truth and
 *     derives `<table>_<cols>_index`.
 */
function memberName(
  indexKind: boolean,
  name: unknown,
  dialect: 'pg' | 'sqlite'
): string | undefined {
  if (typeof name !== 'string') return undefined;
  if (name.length > 0) return name;
  return indexKind && dialect === 'pg' ? undefined : name;
}

/**
 * How a member name is PRINTED — in a duplicate reason and in a census label:
 * as written, except that the EMPTY name shows as `<empty>` (Round 26, part 2
 * / R26.6). A reason reading `duplicate-index-name:` and then nothing would
 * name no name.
 */
function printedName(name: string): string {
  return name === '' ? '<empty>' : name;
}

/**
 * EVERY named thing one table config declares, straight from the raw
 * `getTableConfig` lists the five identity Sets fold in (listed in the block
 * comment above). Constraints come first, then the indexes. The namespace of
 * each kind is the one `MEMBER_NAMESPACE` gives it ON THIS DIALECT — the
 * caller names it (Round 26, part 2 / R26.5).
 */
function tableMembers(config: any, dialect: 'pg' | 'sqlite'): TableMember[] {
  const out: TableMember[] = [];
  const member = (
    kind: MemberKind,
    name: string | undefined,
    entry: any
  ): TableMember => {
    const namespace = MEMBER_NAMESPACE[kind][dialect];
    return {
      kind,
      namespace,
      name,
      // Folded on SQLite only, and only where the dialect writes the name as
      // an index name.
      foldsInSqlite:
        dialect === 'sqlite' && (namespace === 'I' || namespace === 'C+I'),
      entry,
    };
  };
  for (const u of config.uniqueConstraints ?? []) {
    out.push(
      member('uniqueConstraint', memberName(false, u?.name, dialect), u)
    );
  }
  for (const pk of config.primaryKeys ?? []) {
    out.push(
      member(
        'primaryKey',
        memberName(
          false,
          withoutThrowing(() => pk?.getName()),
          dialect
        ),
        pk
      )
    );
  }
  for (const fk of config.foreignKeys ?? []) {
    // The SAME name the FK identity reads (`foreignKeyName`). Its guarded
    // `<unnamed-fk>` placeholder means "unresolvable", which is not a name.
    const resolved = withoutThrowing(() => {
      const name = foreignKeyName(fk, fk.reference());
      return name === '<unnamed-fk>' ? undefined : name;
    });
    out.push(member('foreignKey', memberName(false, resolved, dialect), fk));
  }
  for (const c of config.checks ?? []) {
    out.push(member('check', memberName(false, c?.name, dialect), c));
  }
  for (const c of config.columns ?? []) {
    if (c?.isUnique === true) {
      out.push(
        member('columnUnique', memberName(false, c.uniqueName, dialect), c)
      );
    }
  }
  for (const i of config.indexes ?? []) {
    out.push(
      member(
        i?.config?.unique === true ? 'uniqueIndex' : 'index',
        memberName(true, i?.config?.name, dialect),
        i
      )
    );
  }
  return out;
}

/**
 * A renderer for the pre-check. It records NOTHING — `safeRender` would push a
 * NAMED failure into `renderFailures`, a second time for a failure the Set
 * comparison records itself a moment later — and a chunk it cannot render
 * yields a token that is UNIQUE PER ENTRY, so two different broken expressions
 * can never look like one duplicate.
 */
function unrecordedRenderer(): (v: any) => string {
  let broken = 0;
  return (v: any) => {
    try {
      return renderSql(v);
    } catch {
      broken += 1;
      return `<unchecked-render:${broken}>`;
    }
  };
}

/**
 * The identity ONE unnamed entry contributes to its Set — "the string the Set
 * computes". The Set function itself is fed the single entry, so the string is
 * by construction the one the comparison would use. `null` when there is none:
 * drizzle-orm names every other kind, and an identity that cannot be computed
 * (an unnamed CHECK: `frameParts` on `undefined`) is never EQUAL to another.
 */
function unnamedMemberIdentity(
  member: TableMember,
  r: (v: any) => string
): string | null {
  const one = (set: Set<string>): string | null =>
    set.size === 1 ? [...set][0] : null;
  try {
    switch (member.kind) {
      case 'index':
        return one(nonUniqueIndexes({ indexes: [member.entry] }, r));
      case 'uniqueIndex':
        return one(uniqueKeys({ indexes: [member.entry] }, r));
      case 'check':
        return one(checkKeys({ checks: [member.entry] }, r));
      default:
        return null;
    }
  } catch {
    return null;
  }
}

interface DuplicateMemberNames {
  /** Namespace C: every name used more than once among the table's constraints, sorted, distinct. */
  constraints: string[];
  /** Namespace I: every name used more than once among the table's index names, sorted, distinct. */
  indexes: string[];
  /** The KINDS with two unnamed entries of one identity, sorted. */
  unnamed: MemberKind[];
}

/**
 * The duplicate constraint / index names of ONE table config — Round 25, §9 /
 * R25.9. Three cases, all read from the RAW lists:
 *   - a name used more than once in namespace C;
 *   - a name used more than once in namespace I;
 *   - two unnamed entries of one kind with the SAME identity, which their Set
 *     would collapse into one member.
 * Nothing is recorded here: the comparator names the failures, and a clean
 * table returns three empty lists without touching `renderFailures`.
 */
function duplicateMemberNames(
  config: any,
  dialect: 'pg' | 'sqlite'
): DuplicateMemberNames {
  const members = tableMembers(config, dialect);
  // Compared EXACTLY on both dialects, and on SQLite ALSO case-insensitively
  // for a name the DIALECT writes as an INDEX name (`TableMember.
  // foldsInSqlite`; R25.10, membership per dialect since Round 26 part 2 /
  // R26.5): on SQLite a plain index, a unique index, a table-level
  // `unique(...)` and a column-level `.unique()`. Never a CHECK or FOREIGN
  // KEY name, never a composite primary key's (it is in no namespace there),
  // and never any name on PostgreSQL.
  const repeatedIn = (namespace: 'C' | 'I'): string[] =>
    repeatedNames(
      members
        .filter((m) => m.name !== undefined && inNamespace(m, namespace))
        .map((m) => ({
          written: m.name!,
          folds: namespace === 'I' && m.foldsInSqlite,
        })),
      dialect
    );
  // An unnamed entry joins neither namespace: its name is derived by
  // drizzle-kit later, from the table.
  const render = unrecordedRenderer();
  const perIdentity = new Map<MemberKind, Map<string, number>>();
  for (const m of members) {
    if (m.name !== undefined) continue;
    const identity = unnamedMemberIdentity(m, render);
    if (identity === null) continue;
    const counts = perIdentity.get(m.kind) ?? new Map<string, number>();
    counts.set(identity, (counts.get(identity) ?? 0) + 1);
    perIdentity.set(m.kind, counts);
  }
  const unnamed = [...perIdentity]
    .filter(([, counts]) => [...counts.values()].some((n) => n > 1))
    .map(([kind]) => kind)
    .sort();
  return {
    constraints: repeatedIn('C'),
    indexes: repeatedIn('I'),
    unnamed,
  };
}

// `asc` / `nulls` live in the index column's `indexConfig` (pg:
// `{ order: 'asc', nulls: 'last' }`); sqlite's plain column has no such config.
// pg defaults to `order: 'asc', nulls: 'last'`; an absent config normalizes to
// the SAME tokens as pg's default — never to a dialect-specific spelling.
//
// CONCEALS AN ENGINE-LEVEL DIFFERENCE (Round 19, §11 / D8): PostgreSQL's
// default for ASC is NULLS LAST, while SQLite sorts NULLS FIRST for ASC. The
// normalization below maps BOTH pg's materialized `(asc, last)` and sqlite's
// absent config to the same `nulls=default` token, so the gate does NOT report
// this engine-level difference (the same way the `uuid` deferral does). The
// confirmed live instances are `login_codes.login_codes_community_idx` and
// `claim_tokens.claim_tokens_community_idx` (both a nullable `community_id`,
// ascending). A query that needs a portable order must specify NULLS FIRST/LAST
// explicitly.
function sortToken(value: any): string {
  if (value === undefined || value === null) return 'default';
  return String(value);
}

function indexAscTok(col: any): string {
  // pg ALWAYS materializes `indexConfig` (default `{ order: 'asc', nulls:
  // 'last' }`); sqlite's plain column has none. Both normalize to `default` —
  // which CONCEALS the NULLS LAST (pg) vs NULLS FIRST (sqlite) engine
  // difference for an ASC index on a nullable column (see D8 above).
  const cfg = col?.indexConfig;
  const order =
    cfg && typeof cfg === 'object' && cfg.order !== undefined
      ? cfg.order
      : undefined;
  return order === 'asc' ? 'default' : sortToken(order);
}

function indexNullsTok(col: any): string {
  const cfg = col?.indexConfig;
  const nulls =
    cfg && typeof cfg === 'object' && cfg.nulls !== undefined
      ? cfg.nulls
      : undefined;
  return nulls === 'last' ? 'default' : sortToken(nulls);
}

// The ACCESS METHOD (pg `IndexBuilder.config.method`, default `'btree'`). pg's
// default B-tree IS sqlite's only index kind (sqlite has no access-method
// concept), so an absent / `'btree'` method normalizes to `default` on both
// dialects; any other method (`hash`, `gist`, …) renders its name.
function usingTok(cfg: any): string {
  const method = cfg?.method;
  return method === undefined || method === null || method === 'btree'
    ? 'default'
    : String(method);
}

// `ON ONLY` (pg `IndexBuilder.config.only`). `.using(method, …)` sets
// `only = true` upstream (an `only` quirk), so an access-method change ALWAYS
// moves this slot too. sqlite has no `ON ONLY` concept -> `default`.
function onlyTok(cfg: any): string {
  return cfg?.only === true ? 'only' : 'default';
}

// The OPERATOR CLASS (pg `ExtraConfigColumn.indexConfig.opClass`). Read from
// the SAME `indexConfig` object as `indexOrderToken`. Absent / null -> the
// default operator class; otherwise the op-class name. sqlite columns carry no
// `indexConfig`, so they always normalize to `default`.
function opclassTok(col: any): string {
  const opClass = col?.indexConfig?.opClass;
  return opClass === undefined || opClass === null
    ? 'default'
    : String(opClass);
}

/** One NON-UNIQUE index column, comparable across dialects (Round 21, §2). */
function indexColumnToken(
  col: any,
  r: (v: any) => string = safeRender
): string {
  // Round 26, §1 / R26.1 (sweep): an index member is an EXPRESSION when it is
  // a BRANDED `SQL`, whatever else it carries — drizzle-kit's own rule
  // (`is(it, SQL)`, `bin.cjs:17164` for pg, `:18683` for sqlite); every other
  // member is a column, read by NAME. The bare `typeof col.name === 'string'`
  // test that stood here read a `SQL` carrying a `name` property as a COLUMN
  // of that name, so an expression index on one side compared EQUAL to a
  // column index on the other. The name test stays for what is NOT a column
  // either: it keeps rendering it (which fails closed), as before.
  if (!safeIs(col, SQL) && typeof col?.name === 'string') {
    return frameParts(
      col.name,
      `asc=${indexAscTok(col)}`,
      `nulls=${indexNullsTok(col)}`,
      `opclass=${opclassTok(col)}`
    );
  }
  // An expression column (`sql\`lower(x)\``) has no `name`: render the chunk.
  return frameParts('expr', r(col));
}

function indexColumnsToken(
  columns: any[],
  r: (v: any) => string = safeRender
): string {
  return (columns ?? []).map((c) => indexColumnToken(c, r)).join(',');
}

/**
 * The column list of a UNIQUE rule (constraint or column-level `.unique()`).
 * A unique rule has NO ordering, so the index sort tokens (`asc=…|nulls=…`) are
 * meaningless here and must NOT be appended: doing so made a column-level
 * `.unique()` and an equivalent table-level unique constraint/index over the
 * same column(s) compare unequal on a `asc=default|nulls=default` suffix that
 * neither rule actually has. The `opclass` slot IS kept (an operator class is
 * semantic for a unique rule too). Each column token is FRAMED (Round 21, §2):
 * `frameParts(colName, 'opclass=<tok>')`, so a column name containing `|`/`,`
 * can never collide with the op-class slot or the next column.
 */
function uniqueColumnsToken(
  columns: any[],
  r: (v: any) => string = safeRender
): string {
  return (columns ?? [])
    .map((c: any) =>
      // Round 26, §1 / R26.1 (sweep): a BRANDED `SQL` is an expression even
      // when it carries a `name` — the same rule as `indexColumnToken`.
      !safeIs(c, SQL) && typeof c?.name === 'string'
        ? frameParts(c.name, `opclass=${opclassTok(c)}`)
        : frameParts('expr', r(c))
    )
    .join(',');
}

function whereToken(where: any, r: (v: any) => string = safeRender): string {
  // A unique CONSTRAINT cannot be partial, so an absent predicate is ''.
  return where === undefined || where === null ? '' : r(where);
}

// The index NAME as a SQL identifier string, or a deterministic placeholder.
// `pgIndex()` / `pgUniqueIndex()` allow omitting the name
// (drizzle-orm/pg-core/indexes.d.ts), leaving `i.config.name === undefined` at
// runtime (drizzle-kit derives a name later). Writing the literal `undefined`
// into an identity would be a non-SQL value in an identity slot — the same
// hygiene class as the FK-name fallback. A non-string / empty name renders as
// `<unnamed-index>`; two DIFFERENT unnamed indexes over DIFFERENT columns still
// differ because the column component is part of the identity.
function indexName(name: any): string {
  return typeof name === 'string' && name.length > 0 ? name : '<unnamed-index>';
}

function uniqueKeys(
  config: any,
  r: (v: any) => string = safeRender
): Set<string> {
  // Identity (unique INDEX), FRAMED (Round 21, §2):
  //   `frameParts(name, colsToken, 'where=<rendered>', 'using=<tok>',
  //               'only=<tok>', 'nnd=<bool>')`.
  // Identity (unique CONSTRAINT and column-level `.unique()`):
  //   `frameParts(name, colsToken, 'where=', 'using=default', 'only=default',
  //               'nnd=<bool>')`.
  // The predicate, `nullsNotDistinct`, the ACCESS METHOD and `ON ONLY` are all
  // app-visible (a partial / hash / ON-ONLY unique index on one side vs a full
  // default unique constraint on the other accepts different inserts or loses
  // ordering), so they are part of the identity, not decoration. A constraint
  // and a column-level `.unique()` can never be partial / hash / ON-ONLY, so
  // their `using`/`only` slots are the fixed `default` and `where=` is empty.
  // `colsToken` (the column tokens joined with `,`) is framed as ONE component,
  // so the outer `|` join is unambiguous even when a column name holds `|`/`,`.
  const set = new Set<string>();
  for (const u of config.uniqueConstraints ?? []) {
    set.add(
      frameParts(
        u.name,
        uniqueColumnsToken(u.columns, r),
        'where=',
        'using=default',
        'only=default',
        `nnd=${u.nullsNotDistinct === true}`
      )
    );
  }
  for (const i of config.indexes ?? []) {
    if (i.config.unique === true) {
      set.add(
        frameParts(
          indexName(i.config.name),
          uniqueColumnsToken(i.config.columns, r),
          `where=${whereToken(i.config.where, r)}`,
          `using=${usingTok(i.config)}`,
          `only=${onlyTok(i.config)}`,
          `nnd=${i.config.nullsNotDistinct === true}`
        )
      );
    }
  }
  // Drizzle's COLUMN-level `.unique()` produces NEITHER a unique constraint nor
  // a unique index: it sets `isUnique` on the column. Folding it in closes the
  // blind spot where removing `.unique()` from one side left the gate green. It
  // uses the SAME identity shape as the constraint and index branches
  // (`name|cols|where=|using=default|only=default|nnd=<bool>`) so that a
  // column-level `.unique()` on one side and a semantically equivalent
  // table-level unique constraint / unique index over the same column(s) on the
  // other side compare EQUAL — the gate compares the RULE, not the FORM. The
  // column list goes through `uniqueColumnsToken([c])` (yielding
  // `<colName>|opclass=default`) so it matches the constraint/index column form.
  //   - the leading name is `column.uniqueName`, NOT the column name. Drizzle
  //     derives `<table>_<column>_unique` for a column-level `.unique()` on BOTH
  //     dialects and the repo names the SAME rule identically on both sides
  //     (verified at runtime: `communities.slug` -> `communities_slug_unique`
  //     and `sessions.token_hash` -> `sessions_token_hash_unique`, identical on
  //     pg and sqlite). The column name is NOT the constraint name: a pg
  //     column-level `.unique('communities_slug_unique')` on `slug` versus a
  //     sqlite table-level `sqliteUnique('communities_slug_unique').on(t.slug)`
  //     would otherwise produce a FALSE POSITIVE on the exact form-difference
  //     this branch exists to absorb.
  //   - `where=` is empty and `using`/`only` are the fixed `default` because a
  //     column-level `.unique()` can never be partial, hash, or ON-ONLY.
  //   - the `nnd` slot is read from `column.uniqueType`, which Drizzle copies
  //     from the column builder's `config.uniqueType`
  //     (`drizzle-orm/pg-core/columns/common.js` sets
  //     `this.config.uniqueType = config?.nulls`, and `drizzle-orm/column.js`
  //     copies it onto the column object). PostgreSQL's column-level
  //     `.unique(name?, { nulls?: 'distinct' | 'not distinct' })` therefore
  //     carries the NULL rule here: `'not distinct'` -> `nnd=true`, anything
  //     else (`undefined` / `'distinct'`) -> `nnd=false`. SQLite CANNOT express
  //     the option at all (`drizzle-orm/sqlite-core/columns/common.d.ts`
  //     declares `unique(name?: string): this` with no config parameter), so
  //     `uniqueType` is always `undefined` on the sqlite side — a one-sided
  //     `nnd=true` is exactly the product-semantics asymmetry SPEC-V2 §8
  //     forbids (pg `NULLS NOT DISTINCT` rejects a repeated NULL, sqlite's
  //     plain `UNIQUE` accepts it), so it MUST surface as a `unique` drift.
  for (const c of config.columns ?? []) {
    if (c.isUnique === true) {
      const nnd = c.uniqueType === 'not distinct';
      set.add(
        frameParts(
          c.uniqueName,
          uniqueColumnsToken([c], r),
          'where=',
          'using=default',
          'only=default',
          `nnd=${nnd}`
        )
      );
    }
  }
  return set;
}

function nonUniqueIndexes(
  config: any,
  r: (v: any) => string = safeRender
): Set<string> {
  // Identity, FRAMED (Round 21, §2):
  //   `frameParts(name, colsToken, 'where=<rendered>', 'using=<tok>',
  //               'only=<tok>')` — a differing predicate, ACCESS METHOD or
  // `ON ONLY` on a plain index is just as invisible without it (a hash index
  // loses B-tree ordering/range capability). `colsToken` is framed as ONE
  // component so a column name holding `|`/`,` can never collide.
  const set = new Set<string>();
  for (const i of config.indexes ?? []) {
    if (i.config.unique !== true) {
      set.add(
        frameParts(
          indexName(i.config.name),
          indexColumnsToken(i.config.columns, r),
          `where=${whereToken(i.config.where, r)}`,
          `using=${usingTok(i.config)}`,
          `only=${onlyTok(i.config)}`
        )
      );
    }
  }
  return set;
}

/** `no action` (pg) and `null`/`undefined` (sqlite) are the same default action. */
function normalizeAction(value: any): string {
  return value === null || value === undefined || value === 'no action'
    ? 'no action'
    : value;
}

/**
 * The FK CONSTRAINT NAME, as a SQL identifier string (FIX 6).
 *
 * `fk.getName()` is the public API and is total for a well-formed FK: it returns
 * the explicit name, or derives `<table>_<fromCols>_<targetTable>_<toCols>_fk`.
 * Verified at runtime on all 49 real pg FKs and all 49 sqlite FKs: it never
 * throws and always returns a string.
 *
 * The fallback on a throw used to be `ref.name`, which is NOT the constraint
 * name in general: `reference()` returns the FK config's `name` slot verbatim,
 * so it is a string ONLY for the 12 explicitly-named real FKs and `undefined`
 * for the other 37 (Drizzle derives those names inside `getName()`). Writing it
 * into the identity unguarded would inject the literal `undefined` into the
 * token — a non-SQL value in an identity slot, the same defect class as FIX 1
 * (where `foreignTable.name` turned out to be the target table's `name` COLUMN
 * object). The fallback is therefore guarded: only a string is accepted, and an
 * unresolvable FK renders a deterministic placeholder instead.
 */
function foreignKeyName(fk: any, ref: any): string {
  try {
    const name = fk.getName();
    if (typeof name === 'string') return name;
  } catch {
    // Fall through to the guarded fallback below.
  }
  return typeof ref?.name === 'string' ? ref.name : '<unnamed-fk>';
}

function foreignKeys(config: any): Set<string> {
  const set = new Set<string>();
  for (const fk of config.foreignKeys ?? []) {
    const ref = fk.reference();
    // `reference()` returns { name, columns (from), foreignTable, foreignColumns (to) }.
    // Older Drizzle versions expose `columnsFrom` instead of `columns`; handle both.
    const fromCols = (fk.columns ?? fk.columnsFrom ?? ref.columns ?? []).map(
      (c: any) => (typeof c === 'string' ? c : c?.name)
    );
    const toCols = (ref.foreignColumns ?? []).map((c: any) =>
      typeof c === 'string' ? c : c?.name
    );
    // The TARGET TABLE must be the schema-qualified SQL name. `ref.foreignTable.name`
    // is NOT it: Drizzle assigns the columns onto the table object, so for a
    // table that HAS a column called `name` (communities, places, speakers,
    // themes) `foreignTable.name` is that COLUMN OBJECT (rendering as the
    // literal `[object Object]`), and for every other table it is `undefined`.
    // Round 23, §11 / R23.11: the target component carries the SCHEMA and the
    // TABLE NAME as SEPARATE framed parts (`frameParts(schema, tableName)`), so
    // no `(schema, table)` pair can collide with another — the old
    // `getTableUniqueName` flattened `(schema, table)` with a dot, so
    // `("a.b", "c")` and `("a", "b.c")` produced the same `a.b.c` string. The
    // schema is `target[Table.Symbol.Schema]` (a STRING — the schema name — or
    // `undefined` for the default schema); when absent it normalises to
    // `public` on BOTH dialects (SQLite has no schema concept, so its implicit
    // namespace is the same logical token as PostgreSQL's `public`). The target
    // stays at framed component index [2]; the controls decode it with
    // `unframeParts(...)[2]` and then `unframeParts` again for the pair.
    let toTable = '';
    if (ref.foreignTable) {
      const rawSchema = (ref.foreignTable as any)[(Table as any).Symbol.Schema];
      const schema =
        typeof rawSchema === 'string' && rawSchema.length > 0
          ? rawSchema
          : 'public';
      toTable = frameParts(schema, getTableName(ref.foreignTable));
    }
    const onDelete = normalizeAction(fk.onDelete ?? ref.onDelete);
    const onUpdate = normalizeAction(fk.onUpdate ?? ref.onUpdate);
    const name = foreignKeyName(fk, ref);
    // Round 21, §2 / Round 21b: FRAME the WHOLE identity with `frameParts(...)`,
    // so every component (constraint name, from-list, target table, to-list,
    // actions) is length-prefixed and the token is INJECTIVE. `fromList`/`toList`
    // are themselves `frameParts(...)` of the column names (each `fr()`-framed and
    // joined with `|`), so ONE decoder (`unframeParts`) reads every level of the
    // identity — a composite list round-trips and a column name containing `|`/`,`
    // cannot collide (R21.14). A positional parse must use `unframeParts` (the
    // FIX 1 / R20.8 controls do), never `split('|')`.
    const fromList = frameParts(...fromCols);
    const toList = frameParts(...toCols);
    set.add(frameParts(name, fromList, toTable, toList, onDelete, onUpdate));
  }
  return set;
}

function checkKeys(
  config: any,
  r: (v: any) => string = safeRender
): Set<string> {
  // Identity, FRAMED (Round 21, §2): `frameParts(name, rendered)`. Comparing the
  // NAME alone would let two different expressions sharing a name pass. The
  // expression is rendered through the dialect-agnostic chunk renderer (column
  // chunks render by SQL NAME), so the same logical predicate compares equal
  // across dialects.
  const set = new Set<string>();
  for (const c of config.checks ?? []) {
    set.add(frameParts(c.name, r(c.value)));
  }
  return set;
}

// ---------------------------------------------------------------------------
// Normalized TYPE SIGNATURE (replaces the coarse `dataType` comparison)
// ---------------------------------------------------------------------------
//
// `dataType` collapses pg `integer` and sqlite `real` to `number`, and pg
// `uuid` and sqlite `text` to `string`; declared precision is invisible. A
// signature keeps the dialect's declared type AND its precision, so the pair —
// not the coarse kind — is what gets compared.

function pgTypeSignature(column: any): string {
  const columnType = String(column.columnType ?? '');
  if (columnType.startsWith('PgNumeric')) {
    return `${columnType}:numeric(${column.precision},${column.scale})`;
  }
  if (columnType === 'PgTimestamp') {
    const base =
      column.precision === 3 ? 'ts(ms)' : `ts(p=${column.precision})`;
    return column.withTimezone === true ? `${base}+tz` : base;
  }
  if (columnType === 'PgVarchar' || columnType === 'PgChar') {
    return `${columnType}:varchar(${column.length})`;
  }
  return columnType;
}

function sqliteTypeSignature(column: any): string {
  const columnType = String(column.columnType ?? '');
  if (columnType === 'SQLiteTimestamp') {
    if (column.mode === 'timestamp_ms') return 'ts(ms)';
    if (column.mode === 'timestamp') return 'ts(s)';
    return `ts(${column.mode})`;
  }
  // Fold a declared text length in ONLY when it is defined, so today's
  // signatures (no real column sets `length`) do not change. A pg varchar/char
  // already encodes its length via `pgTypeSignature` (`PgVarchar:varchar(N)`),
  // so the two become comparable when both sides declare one.
  if (columnType === 'SQLiteText' && column.length !== undefined) {
    return `${columnType}:length(${column.length})`;
  }
  return columnType;
}

// A composite primary key is an ORDERED sequence of column names, FRAMED
// (Round 21, §2): `frameParts(...columnNames)`, so a single column named `a,b`
// differs from two columns `a`,`b`.
function primaryKeyKeys(config: any): Set<string> {
  const set = new Set<string>();
  for (const pk of config.primaryKeys ?? []) {
    set.add(frameParts(...(pk.columns ?? []).map((c: any) => c.name)));
  }
  return set;
}

// ---------------------------------------------------------------------------
// PostgreSQL ROW-LEVEL SECURITY (FIX 5)
// ---------------------------------------------------------------------------
//
// RLS is a pg-only feature and SQLite/D1 has NO equivalent. An earlier revision
// treated that asymmetry as a reason NOT to compare ("nothing to compare it
// AGAINST"); it is the exact opposite. With RLS enabled on pg, Postgres filters
// every row through the table's policies, while SQLite/D1 returns every row
// unfiltered. That is different product semantics, which SPEC-V2 §8 forbids, and
// it can only ever be enabled on ONE side — so a one-sided flag is precisely the
// drift this gate exists to catch.
//
// NORMALIZATION: the pg table config always carries an `enableRLS` own key
// (boolean, `false` by default — verified on all 25 real pg tables), while the
// sqlite config has NO `enableRLS` property AT ALL (`'enableRLS' in config` is
// `false` for all 25 sqlite tables). `undefined` therefore normalizes to
// `false`, i.e. "RLS not enabled", NOT to a drift.
//
// A policy array is NOT inert. The installed drizzle-kit emits
// `ENABLE ROW LEVEL SECURITY` whenever a table has ANY policy, even when
// `enableRLS === false`:
//   - CREATE TABLE (bin.cjs): `...policies && policies.length > 0 ||
//     isRLSEnabled ? [enableRls] : []`
//   - ALTER TABLE (bin.cjs): a table that gains its first policy while
//     `!isRLSEnabled` gets an `enable_rls` statement.
// So `rlsEnabled` treats a table as RLS-enabled when `enableRLS === true` OR it
// carries at least one policy.
//
// There is a second path a policy can enable RLS without touching the table's
// own config: Drizzle's standalone `pgPolicy('p', …).link(table)` sets
// `policy._linkedTable = table` WITHOUT mutating the table, so the linked table
// still reports `enableRLS === false` AND `policies.length === 0`. The
// comparator therefore also receives the set of linked tables (collected from
// the schema modules' exported policies) and treats any linked table as
// RLS-enabled.
function rlsEnabled(
  config: any,
  tableObject?: unknown,
  linkedPolicies?: Set<unknown>
): boolean {
  if (config?.enableRLS === true) return true;
  if (Array.isArray(config?.policies) && config.policies.length > 0)
    return true;
  // A standalone `pgPolicy(...).link(table)` enables RLS on its linked table
  // without mutating the table's own config. The comparator passes the table
  // OBJECT so the linked-policy set can be consulted per table.
  if (tableObject !== undefined && linkedPolicies?.has(tableObject))
    return true;
  return false;
}

// ---------------------------------------------------------------------------
// Surfaces this gate DELIBERATELY does NOT compare
// ---------------------------------------------------------------------------
//
// This gate is trusted to catch "the two dialects drifted apart". An omission
// must therefore never be mistaken for an oversight, so the out-of-scope
// surfaces are stated here WITH the reason and the verified current state.
// These are documentation only: NO comparison is implemented for any of them.
//
// 1. Index `concurrently` (creation timing) and `with` (storage parameters).
//    These are pg-ONLY index attributes with no SQLite/D1 equivalent. They are
//    NOT in the index identity (the identity carries name, columns, predicate,
//    access method, `ON ONLY` and operator class — the app-visible rule). This
//    limitation is currently VACUOUS: R15.5 asserts the live schema has ZERO
//    non-default `concurrently` / `with` values, so no real index depends on it.
//    (The access METHOD and operator class — previously listed here as out of
//    scope — ARE now compared: see `usingTok` / `opclassTok` and R15.3 / R15.4.)
//
// 2. COLUMN-LEVEL `check()` constraints (Drizzle's per-column check, as
//    opposed to a table-level `check()`).
//    Drizzle has no per-column check builder: a check is declared in the
//    table's extra-config array and lands in `getTableConfig(...).checks`
//    exactly like a table-level check. It is therefore ALREADY compared by
//    `checkKeys()` (name AND rendered expression) — there is no separate
//    column-level surface to omit. Verified today: 0 column-level checks exist
//    (no column object carries any `check`-like own key); all 30 real checks
//    are table-level and already compared.
//
// 3. The FK CONSTRAINT NAME itself.
//    The name is part of the FK identity ONLY to disambiguate several FKs over
//    the same column set; it is not a semantic surface (a rename is not
//    app-visible). After FIX 1 the name must NOT be relied on to carry the
//    target table: 12 of the 49 FKs have an EXPLICIT name that encodes no
//    target, which is exactly why the target table is now read from
//    `getTableName(ref.foreignTable)`.
//
// NOTE: PostgreSQL ROW-LEVEL SECURITY was listed here in an earlier revision as
// "a pg-only security feature with no D1/SQLite equivalent, so there is nothing
// to compare it AGAINST". That reasoning was BACKWARDS. Having no SQLite
// equivalent is precisely why it must be compared: with RLS enabled on pg,
// Postgres filters rows through its policies while SQLite/D1 returns every row
// — different product semantics, which SPEC-V2 §8 forbids. It IS compared now
// by `rlsEnabled()` under the `<table>.rls` drift key.
//
// 4. Defaults with the SAME SHAPE are compared by CONTENT for the two
//    non-literal mechanisms.
//    Two different SQL-expression defaults (`.defaultNow()` vs `.default(sql`…`)`)
//    both classify `sqlExpr` and ARE now compared by their STRUCTURED identity
//    (both facets) under the `.defaultExpr` drift key; two different `$defaultFn`
//    bodies both classify `app` and ARE compared by their STRUCTURED identity
//    under `.defaultFn`. The two facets are the DATABASE default
//    (`column.default`) and the APPLICATION generator (`column.defaultFn`), which
//    Drizzle stores INDEPENDENTLY and the two dialects resolve with OPPOSITE
//    precedence (SQLite: `col.default` first; PostgreSQL: `col.defaultFn` first).
//    `$onUpdateFn`, `generated` and `generatedIdentity` are compared by CONTENT
//    (their TOTAL content identities — see the automatic-value note above), not
//    by presence: a mechanism present on one side only is a drift (`none` on the
//    other), and a mechanism present on both is a drift when the configurations
//    differ (including `generated`'s `mode`, pg `stored` vs sqlite `virtual`).
//    The 24 columns whose pg/sqlite
//    default SHAPES differ are pinned by STRUCTURED identity in
//    EXPECTED_DEFAULT_GENERATORS (the allowlist exception substitutes for a direct
//    comparison there, so both facets are pinned). A column declaring BOTH
//    mechanisms is a HARD `.dualDefault` drift (no allowlist entry).
//
// 5. `renderSql` is STRUCTURAL, not textual (see the renderer contract above).
//    SQL template text is rendered verbatim; every chunk kind has its OWN framed
//    node (`<kind>:<byteLength>:<payload>`): a bound string / number / boolean /
//    bigint / Date / null / undefined is `s` / `n` / `b` / `B` / `d` / `N` /
//    `z`; an array LENGTH-PREFIXES every element (`l:<bytes>:<child>,…`), so a
//    value containing the separator cannot collide with two elements; a column
//    carries its owning table's SQL name + the column name as SEPARATE framed
//    components (`c`); an explicit `Param` renders `<kind>:<framed content>`,
//    mirroring Drizzle's `mapInlineParam` (kind kept + content framed). So
//    `eq(col, 1)` and `eq(col, '1')` render DIFFERENTLY (`n` vs `s`),
//    `sql.param({a:1})` and `sql.param({b:2})` differ, and
//    `inArray(col, ['a, b'])` and `inArray(col, ['a','b'])` render differently.
//    The live schema carries no bound parameters in any CHECK or partial-index
//    predicate (0 `Param` chunks), so this is behaviour-preserving on real data
//    (0 identity / verdict changes).
//
// 6. PostgreSQL `uuid` also LOWERCASES its input.
//    Beyond rejecting a non-UUID string with 22P02, PostgreSQL normalizes a
//    UUID to lowercase; SQLite `text` preserves the exact string. This is part
//    of why the `PgUUID <=> SQLiteText` pair is column-conditional.
//
// 7. The SQLite rowid-alias deferral has a sharper consequence.
//    `.primaryKey()` wraps `HasDefault<…>`
//    (drizzle-orm/sqlite-core/columns/integer.d.ts), which makes `communityId`
//    OPTIONAL in `typeof communityStewardsSqlite.$inferInsert`. Omitting it on
//    insert would fail `NOT NULL` on PostgreSQL but auto-assign rowid `1` on
//    SQLite — attaching the row to community `1`.
//
// ---------------------------------------------------------------------------
// Named DEFERRALS / RISKS frozen (not removed) by this gate
// ---------------------------------------------------------------------------
//
// These are recorded here so an omission is never mistaken for an oversight.
// Each is a real engine difference that the gate FREEZES per column rather than
// removes; the membership pin (EXPECTED_TYPE_PAIR_MEMBERSHIP) is the instrument.
//
// D1. INTEGER WIDTH (pg int32 vs sqlite int64).
//     PostgreSQL `integer` is INT32 (max 2,147,483,647); PostgreSQL `bigint` is
//     INT64; SQLite `integer` is INT64 (SQLite has no narrower integer type).
//     The pair `PgInteger <=> SQLiteInteger` is therefore WIDTH-MISMATCHED but
//     value-compatible: safe only for columns whose values fit in int32 (IDs,
//     counters, small ordinals), NOT for a millisecond timestamp or a byte
//     count. `PgBigInt53 <=> SQLiteInteger` is the WIDTH-EXACT (int64 <-> int64)
//     pairing used by every ms-timestamp and byte-size column. The underlying
//     engine difference is NOT removed — it is frozen per column by the pin.
//
// D2. INT32 RANGE LIMIT on `PgInteger <=> SQLiteInteger` columns.
//     Every such column (e.g. `sessions.revoked_by`) has a pg int32 range limit
//     that SQLite does not enforce. The pin freezes the CURRENT assignment of
//     each column to a width; it does NOT make the two ranges equal. A value
//     above 2,147,483,647 would be accepted by SQLite and rejected by PostgreSQL.
//
// D3. ROWID-ALIAS cases are INTENTIONAL EXCLUSIONS (not merely deferred):
//     `communityArchiveCustody`, `communityMapConfigs`, `communityStewards`,
//     `installationBootstrap`. Their SQLite `integer(...).primaryKey()` reports
//     `hasDefault === true` (a Drizzle representation artifact) while `default`
//     is `undefined`; under the `primaryKey() -> none` rule they classify as
//     `none` and produce NO drift. This is deliberate, not an oversight.
//     It covers the ABSENT-default artifact ONLY (`default === undefined`).
//     An EXPLICIT default on a rowid alias is a different thing and is not
//     repeated here — cross-reference: D30 (t), Round 26 part 2 / R26.2
//     (`rowid-alias-default`).
//
// D5. SEQUENCE-ALLOCATION difference (pg `serial` vs the SQLite
//     `INTEGER PRIMARY KEY AUTOINCREMENT`). The live pg schema has 21 export
//     entries whose SQL type is `serial` (all of them primary keys), but only 15
//     DISTINCT tables — six of those 21 export entries are DUPLICATE ALIASES of
//     the same table (the modules export each table under two names):
//     `communities`/`communitiesPg`, `places`/`placesPg`, `speakers`/`speakersPg`,
//     `stories`/`storiesPg`, `storyPlaces`/`storyPlacesPg`,
//     `storySpeakers`/`storySpeakersPg`. The gate's 15-pair membership pin counts
//     the 25 COMPARED table pairs (one entry per table); D5's earlier "21" counted
//     raw export entries. Both numbers are right: 21 export entries, 15 distinct
//     tables. Those columns declare the same type on both sides, so the gate sees
//     NO drift — but the id is
//     ALLOCATED differently by the two engines. PostgreSQL's `serial` is a
//     NON-TRANSACTIONAL SEQUENCE: a rolled-back or failed insert still consumes
//     a value, so ids are never reused and the sequence has permanent gaps.
//     SQLite's counterpart is declared
//     `integer('id').primaryKey({ autoIncrement: true })`, which drizzle-kit
//     emits as `INTEGER PRIMARY KEY AUTOINCREMENT` — a COMMITTED HIGH-WATER MARK
//     in `sqlite_sequence`, NOT `max(rowid)+1`. Measured on a real SQLite:
//       - after a ROLLBACK both variants RE-ALLOCATE the rolled-back id (2);
//       - after a DELETE of the highest row, the plain rowid alias RE-USES the
//         id (2) while AUTOINCREMENT does NOT (3).
//     So on a rolled-back insert PostgreSQL CONSUMES the id and SQLite
//     RE-ALLOCATES it — the same numeric id can denote DIFFERENT rows on the two
//     backends. After a DELETE neither re-uses the id (pg's sequence never
//     re-uses; sqlite's AUTOINCREMENT high-water mark does not either), so the
//     engines AGREE there. The PLAIN rowid alias (`max(rowid)+1`) is a DIFFERENT
//     thing: it is the 4 tables already listed in D3, whose sqlite PK is
//     `integer(...).primaryKey()` with NO `autoIncrement`. D3's list is correct
//     and unchanged; do not confuse D3's 4 tables with D5's 21 serial export
//     entries (15 distinct tables). This is an
//     engine-level difference the gate cannot see — it compares definitions, not
//     allocation behaviour — and it is recorded here so an omission is never
//     mistaken for an oversight.
//
// D6. COLUMN CHUNK IDENTITY (SUPERSEDED by Round 20, §3 — see D15 / D17).
//     Historically a column chunk was identified by its SQL NAME only. Round 20
//     §3 fixed that: the identity now carries the owning table's SQL NAME + the
//     column name as SEPARATE framed components, so the same column name on two
//     tables differs and a cross-table reference is distinguishable from a local
//     one. The residual, deliberately-deferred hazards are D15 (the gate is
//     STRICTER than Drizzle in an index context) and D17 (the SCHEMA is not in
//     the identity).
//
// D7. FK TARGETS OMIT THE SCHEMA QUALIFICATION (RESOLVED Round 22, §3 — see D24).
//     Historically the FK target identity used the table's SQL NAME without its
//     schema. Round 22 (§3 / D24) fixed that: the FK identity now uses
//     `getTableUniqueName` (`schema.name`, defaulting to `public`), so an EXPLICIT
//     schema (`other.files`) is DETECTED (R22.5) and the referenced OBJECT is
//     checked against the exported set (R22.6). All live tables are in the default
//     schema (`public`), so the live tokens stay equal (`public.<name>` on both
//     sides). R17.11 still asserts 0 live tables declare a non-default schema.
//
// D4. DEFAULT-SHAPE exceptions — the exact breakdown of the 24 columns whose pg
//     and sqlite default SHAPES differ (all justified by exact-key
//     KNOWN_DIFFERENCES entries):
//       - 21 `defaultNow`/app timestamp pairs (pg `sqlExpr` vs sqlite `app`),
//         listed in TIMESTAMP_DEFAULT_KEYS;
//       -  2 `files` timestamp none/app pairs (`files.created_at`,
//         `files.updated_at`: pg `none` vs sqlite `app`);
//       -  1 UUID SQL/app pair (`files.id`: pg `sqlExpr` defaultRandom() vs
//         sqlite `app` $defaultFn UUID).
//     21 + 2 + 1 = 24. Verified at runtime (defaultShape over all 302 columns:
//     22 `sqlExpr>app` + 2 `none>app`).
//
// D8. NULL-ORDERING on an ASC index over a NULLABLE column (engine-level).
//     The two engines default NULL placement differently:
//       - PostgreSQL: ASC -> NULLS LAST,  DESC -> NULLS FIRST
//       - SQLite:     ASC -> NULLS FIRST, DESC -> NULLS LAST
//     The gate's sort-order normalization maps both pg's materialised
//     `(asc, last)` and sqlite's absent config to `nulls=default`, so the gate
//     compares DEFINITIONS and reports NO drift. The difference is OBSERVABLE
//     only over a NULLABLE indexed column (a NOT NULL column can never be NULL).
//     This deferral is now EXECUTABLE: `liveNullsOrderingOffenders()` computes
//     the exact observable set and R23.13 pins it to 34 instances across 27
//     indexes (a NEW nullable-column index trips the gate loudly). The earlier
//     prose named `claim_tokens.claim_tokens_community_idx` as a second
//     instance — that is WRONG: `claim_tokens.community_id` is NOT NULL, so the
//     ordering difference is NOT observable there. A query that needs a
//     portable order must specify `nulls first/last` explicitly.
//
// D9. INLINED vs BOUND parameter are NOT distinguished in the identity.
//     Drizzle carries `shouldInlineParams` through the recursion
//     (`sql.js:104-108`: a nested SQL is flattened with
//     `inlineParams: inlineParams || chunk.shouldInlineParams`), so a nested
//     fragment CAN change an actual DDL emission from an inline literal (`'a'`)
//     to a bound placeholder (`$1`). The gate's flatten-and-merge pre-pass
//     (`canonicalChunks`) splices a nested SQL's chunks into the parent and
//     DISCARDS `shouldInlineParams`, so the identity compares the STRUCTURE of a
//     SQL expression, NOT the emitted SQL, and does NOT distinguish an inlined
//     literal from a bound placeholder. Both seniors called this NON-BLOCKING: a
//     NON-inlined parameter breaks a migration LOUDLY (it cannot be inlined into
//     a migration file), never silently. This is a reason to NARROW the claim
//     about SQL equivalence (structure, not emission); migration gates remain
//     necessary. Recorded as a known limitation.
//
// D10. `PgInteger <=> SQLiteInteger` is CONDITIONAL on the value fitting int32.
//     `sessions.revoked_by` admits different engine ranges (a 64-bit value fits
//     in SQLite but not in a pg `integer`). The width contract is frozen per
//     column by EXPECTED_TYPE_PAIR_MEMBERSHIP (see D1 / D2).
//
// D11. The default-generator identity is a SOURCE-LEVEL fingerprint, but this
//     gate now ALSO enforces a BEHAVIOURAL contract per approved generator
//     (Round 23, §1–§2 / R23.1–R23.2): `APP_GENERATOR_BEHAVIOUR` executes each
//     approved generator (`now`, `uuid-v4-weak`) and the live census
//     (R23.2) fails if any live generator violates its contract, so an approved
//     SOURCE that captures a different binding (e.g. an epoch-zero `Date`) is
//     caught. Round 24 (§2 / R24.3–R24.4) applies the contract to BOTH the
//     insert hook (`$defaultFn`) and the update hook (`$onUpdateFn`), reports
//     the failing hook BY NAME, and FAILS when an approved name has NO contract
//     (`no-contract`). Round 24 (§1 / R24.1) also requires the clock contract to
//     produce a FINITE timestamp: an Invalid Date (`new Date(NaN)`) is rejected
//     with the distinct reason `not-finite`. The REMAINING limit is the
//     *captured-value* limitation for generators that are NOT approved: an
//     unregistered generator FAILS CLOSED (D22), so it can never silently inherit
//     an accepted exception. The contract is also a BOUNDED CHECK (Round 25,
//     §8): The behaviour contract runs each generator once (twice for the
//     UUID). The approved source fixes the function body, so only the captured
//     bindings (`Date`, `Math`) can vary. A captured `Date` that misbehaves
//     only after its first call, or is offset by less than 60 s, would still
//     pass.
//
// D12. The identity serializer's `sequenceName` / `sequenceOptions` fixture does
//     NOT establish the real PostgreSQL builder shape (the fixture is a patched
//     SQLite one). The `generatedIdentity` sequence content is compared, but the
//     fixture is not a pg-builder proof.
//
// D13. A `generated.as` CALLBACK is REJECTED (a validation failure), not
//     executed (Round 20, §6). Drizzle Kit CALLS the function and serialises the
//     RESULT into the DDL, so the printed source is not what lands in the schema;
//     comparing sources would let two callbacks with the same source but
//     different returned SQL compare EQUAL, and the returned SQL never reaches
//     `safeRender`. The callback form now raises `SqlIdentityError('unsupported')`
//     and the live fail-closed control (R19.7) fails loudly if one ever appears.
//     The live schema has 0 columns with `generated`, so this changes no live
//     identity. Revisit when a supported `generated.as` contract exists.
//
// D14. An app generator is compared by its EXACT SOURCE (Round 21, §1). Two
//     generators with the SAME source but different captured values are
//     indistinguishable (the captured-value limitation is unchanged). The live
//     schema's two mapped generators — `new Date()` and the Math.random UUID —
//     are pure. Since Round 22 (§2 / D22) an UNREGISTERED generator FAILS
//     CLOSED (`generatorName` raises `SqlIdentityError('unmappable')`) instead
//     of yielding an `app:unmapped:<source>` identity, so it can never silently
//     hide a change today. A behavioural proof is a product-level concern
//     (see D11), and D11's contract is a BOUNDED CHECK (Round 25, §8): The
//     behaviour contract runs each generator once (twice for the UUID). The
//     approved source fixes the function body, so only the captured bindings
//     (`Date`, `Math`) can vary. A captured `Date` that misbehaves only after
//     its first call, or is offset by less than 60 s, would still pass.
//
// D15. The column identity ALWAYS carries the owning table's SQL name, which is
//     STRICTER than Drizzle in an INDEX context: Drizzle emits an UNQUALIFIED
//     column name there (`sql.js:120-122`, `invokeSource === 'indexes'`). The
//     gate can therefore only ADD drift in that context, never hide it — the
//     safe direction.
//
// D16. A string `Param` and an object whose `toString()` is the same string emit
//     the SAME SQL in Drizzle (both `escapeString(...)` of that string) but get
//     DIFFERENT identities here, because the KIND is part of the identity (Round
//     20, §1). This is a false POSITIVE — the loud direction. The kind is kept as
//     a CONSERVATIVE STRUCTURAL CHECK (a number `1` vs the string `'1'` differ,
//     even though Drizzle emits different SQL for them anyway); dropping it would
//     NOT re-open the `{a:1}`/`{b:2}` hole — the framed JSON CONTENTS already
//     differ — but keeping it is the safe, loud direction, so it stays.
//
// D17. The column identity carries the table's SQL NAME but not its SCHEMA: a
//     PostgreSQL table with an explicit schema would qualify the column
//     differently from SQLite. The live tables carry no schema (R17.11 asserts 0
//     live tables declare a non-default schema), so the omission is currently
//     harmless and self-policing.
//
// D18. RESOLVED (Round 21, §2; encoding unified Round 21b). The FK token is FRAMED
//     with `frameParts(...)`: every component (constraint name, from-list, target
//     table, to-list, actions) is length-prefixed, so the token is INJECTIVE and a
//     name containing `|`/`,` can never collide. The from-/to column LISTS are
//     themselves `frameParts(...)` (`|`-joined `fr()` frames), so ONE decoder
//     (`unframeParts`) reads every level of the identity — a composite list
//     round-trips and a column named `a,b` cannot collide with `a`,`b` (R21.14).
//     A positional parse goes through `unframeParts` (the FIX 1 / R20.8 controls
//     do), never `split('|')`.
//
// D19. THE FINGERPRINT IS TRANSFORMER-DEPENDENT (Round 21, §1; re-mapped
//     R25.14). `fn.toString()` returns the TRANSFORMER's re-print of the
//     function, NOT the file's original text. Observed under vite 8 (oxc) with
//     vitest 4.1.12 (2026-12-13): the live `now` generator prints
//     `() => new Date()` (no annotation is added), and the UUID generator's
//     re-print KEEPS its `// Generate UUID for SQLite` comment line and is
//     printed with tab indentation that FOLLOWS THE SOURCE TEXT — so under
//     this transformer the uuid fingerprint also follows that comment and
//     that indentation, and either difference fails LOUD (`unmappable`). The
//     gate's stable runtime is the one CI uses (vitest). The map keys are
//     pinned to that rendering, and a transformer change makes the generator
//     UNMAPPED → the 24-entry pin FAILS LOUDLY → a human re-maps and re-pins
//     (fail loud, not fail silent). Last done 2026-12-13: `main` moved from
//     vite 6 to vite 8.4.2.
//
// D20. A NATIVE / BOUND GENERATOR FAILS CLOSED (Round 21, §1). Every bound
//     function prints the SAME `[native code]` text, so two DIFFERENT bound
//     generators would otherwise compare EQUAL and their behaviour would be
//     invisible. `generatorSource` raises `SqlIdentityError('unmappable')` on a
//     `[native code]` source (and on a non-function / a throwing `toString()`).
//
// D21. THE COMPOSITE IDENTITIES ARE FRAMED, SO THEY ARE INJECTIVE (Round 21, §2).
//     Primary keys, unique/index column lists, unique/index rules, foreign keys
//     and CHECKs are all built with `frameParts(...)`, so a component containing
//     `|` or `,` can never collide with a neighbour. A POSITIONAL parse of an
//     identity is a BUG: use `unframeParts` (which decodes by BYTE length and
//     throws on a malformed string).
//
// D22. AN APP GENERATOR MUST BE EXPLICITLY REGISTERED (Round 22, §2). An
//     unregistered generator now FAILS CLOSED (`generatorName` raises
//     `SqlIdentityError('unmappable')`; the comparator records a NAMED failure),
//     the loud direction. A REGISTERED generator is a human-reviewed contract:
//     if someone registers a FACTORY (`() => value`), two instances with
//     different captured values still compare equal, and the gate cannot prove
//     behavioural equivalence. The review is the control.
//
// D23. THE GENERATOR FINGERPRINT IS TRANSFORMER-DEPENDENT — CROSS-REFERENCE D19
//     (do not duplicate). `Function.prototype.toString.call(fn)` returns the
//     TRANSFORMER's re-print of the function, not the file's original text; the
//     map keys are pinned to the vitest rendering and a transformer change makes
//     the generator UNMAPPED -> the 24-entry pin FAILS LOUDLY (D19). Under the
//     current vite 8 (oxc) rendering, `now` prints `() => new Date()` and the
//     uuid generator's re-print keeps its comment line with source-following
//     tab indentation (D19, re-mapped 2026-12-13 when `main` moved from
//     vite 6 to vite 8.4.2); either difference fails LOUD (`unmappable`).
//
// D24. THE FK TARGET SCHEMA IS COMPARED, BUT THE TARGET'S SCHEMA-QUALIFIED NAME
//     IS NORMALISED (Round 22, §3). The FK identity uses `getTableUniqueName`
//     (`schema.name`, defaulting the schema to `public`), so a table with no
//     explicit schema is `public.<name>` on BOTH dialects (Drizzle's own default
//     — a SQLite table has no schema) and the two sides stay equal; an EXPLICIT
//     schema (`other.files`) differs on one side and is DETECTED (R22.5). The
//     live target-OBJECT check (R22.6) additionally proves the referenced object
//     is the exported table, not an unexported same-named one.
//
// D25. THE COLUMN's OWNING SCHEMA IS STILL NOT IN THE COLUMN IDENTITY —
//     CROSS-REFERENCE D15 / D17. The FK target's schema IS now compared (D24),
//     but a column whose OWNER table lives in another schema is still invisible
//     to the column identity (D17). The live census's object-identity checks
//     (R22.6) are what catch that today; the omission is self-policing (R17.11
//     asserts 0 live tables declare a non-default schema).
//
// D26. SQLITE IS NON-STRICT, SO TYPED COLUMNS ACCEPT OTHER STORAGE CLASSES
//     (Round 22, §R22.13; engine-level). A SQLite `INTEGER`/`TEXT`/… column is
//     not STRICT, so it accepts other storage classes (e.g. `SQLiteBoolean`
//     accepts `2`, `integer` accepts text); PostgreSQL rejects both. This is the
//     same kind of engine-level difference as the UUID deferral (D8/D17): the
//     gate compares DEFINITIONS, not value acceptance, so it is recorded here
//     rather than fixed in this slice.
//
// D27. POSTGRESQL `jsonb` REORDERS AND DEDUPLICATES OBJECT KEYS; SQLITE
//     `text({ mode: 'json' })` KEEPS THEM AS WRITTEN (Round 22, §R22.13;
//     engine-level). This affects the 11 JSON columns paired with pg
//     `jsonb` — the 9 `PgJsonb <=> SQLiteTextJson` columns plus the two
//     `files` columns, which #192 slice 2 first made that pair and the
//     Greptile P1 review fix then moved to the tolerant
//     `PgJsonb <=> SQLiteCustomColumn` pair (same `text` DDL, same
//     written-order preservation) — whenever an object is read back and
//     re-serialised (e.g. in exports or hashes): PostgreSQL may emit keys
//     in a different order (and drop duplicates) while SQLite preserves
//     the written order. Recorded as a deferral, not fixed in this slice;
//     do not change any matcher or pin.
//
// D28. THE DDL-DEFAULT COMPARISON IS A MIRROR, NOT THE TOOL (Round 25, §1 /
//     R25.1–R25.3). `pgKitDefaultDdl` / `sqliteKitDefaultDdl` re-implement
//     drizzle-kit 0.31.11's `generatePgSnapshot`
//     (`node_modules/drizzle-kit/bin.cjs:17021-17045`) and
//     `generateSqliteSnapshot` (`bin.cjs:18611-18617`) line for line. A
//     drizzle-kit change (an upgrade, a changed branch) is NOT detected
//     automatically: until the mirror is re-read, the gate keeps comparing the
//     OLD texts. The mirror is deliberately NOT smarter than the tool: an
//     equivalent-but-differently-spelled default (a pg array literal `{1,2}`
//     vs a JSON array `[1,2]`) is REPORTED under `.defaultDdl`, never hidden —
//     only pg's no-op `::<type>` cast of the JSON branch is dropped
//     (`pgKitDefaultDdlComparable`).
//     RECORDED IN ROUND 26, NOT FIXED (the mirror's text logic was out of that
//     round's scope): for a NON-FINITE number the mirror and the tool
//     DISAGREE. Run through the installed tool — `pushSchema`,
//     `pushSQLiteSchema` and `generateMigration` — `.default(Infinity)` and
//     `.default(NaN)` are written `DEFAULT null` on BOTH dialects, where the
//     mirrors say `Infinity` / `NaN`. The step inside the tool that turns the
//     number into `null` was not traced. A bigint JS default is not written at
//     all: the tool throws `Do not know how to serialize a BigInt` on both
//     dialects (`pushSchema`, `pushSQLiteSchema`), where the mirrors write
//     `2`. The verdict is the same in both cases — R25.11 names the
//     non-finite VALUE before any text is compared, and a bigint on a rowid
//     alias is named by R26.2 — but the texts in the `.defaultDdl` drift line
//     and in the R25.11 / R25.12 controls are the mirror's, not the tool's.
//     Every OTHER text Round 26 relies on was checked against the tool and is
//     equal to the mirror's: a `Date` on `users.last_login_at` (both
//     dialects), the integer key default `7` (both), the SQL-template texts,
//     a string wrapper, a boolean-mode key, `null`, an array and an object
//     on an integer key.
//
// D29. DUPLICATE NAMES — WHAT IS GUARDED AND WHAT IS NOT (Round 25, §4 / §9 /
//     §10; Round 26, part 2 / R26.5–R26.6). WHICH names sit in which
//     namespace is decided PER DIALECT, by the statement drizzle-kit 0.31.11
//     writes for them — the table is at (g). GUARDED, per table and per
//     dialect: a duplicate CONSTRAINT name (namespace C), a duplicate INDEX
//     name (namespace I), two identical unnamed entries of one kind, and a
//     duplicate SQL column name — on SQLite compared by the full name (with
//     the ASCII fold below where it applies). ON SQLITE ONLY, also the ASCII
//     case variant of a column name, of a table name and of every name the
//     dialect writes as an INDEX name (R25.10 for the plain / unique index;
//     R26.5 adds the unique constraint and the column-level `.unique()`).
//     GUARDED across tables, per dialect and schema: the same index name on
//     two tables and the same table name twice. GUARDED (Round 26, part 3 /
//     R26.8): on the POSTGRESQL side EVERY compared name above — namespaces
//     C and I, the index-name census, the SQL column names, the table-name
//     census — is filed under `pgIdentifier`, the first 63 UTF-8 bytes never
//     splitting a multi-byte character. PostgreSQL §4.1.1: "The system uses
//     no more than `NAMEDATALEN`-1 bytes of an identifier; longer names can
//     be written in commands, but they will be truncated. By default,
//     `NAMEDATALEN` is 64 so the maximum identifier length is 63 bytes."
//     GUARDED (Round 26, part 3 / R26.9): an index name equal to a TABLE
//     name, in the index-name census — exact after `pgIdentifier` on
//     PostgreSQL, the ASCII fold on SQLite.
//     NOT GUARDED:
//       (a) a name equal to what drizzle-kit DERIVES for an unnamed index
//           (`<table>_<cols>_index`): an unnamed index beside an explicit one
//           of that name, an unnamed plain + an unnamed unique index over the
//           same columns, or two unnamed same-kind indexes with different
//           `where` — the unnamed rule needs the same kind AND identity. On
//           pg drizzle-kit 0.31.11 exits 1 on any repeated index name, derived
//           or explicit (`bin.cjs:17183-17194`, re-read in Round 25 part 4),
//           but never against a unique-constraint, PK or column-`.unique()`
//           name; SQLite generate was not run.
//       (b) CLOSED by R25.10 (the letter-case variants of an index name on
//           SQLite); Round 26 part 2 closes the rest of that class — the
//           same case variant of a unique-constraint and of a column-level
//           `.unique()` name, which R25.10 had filed as constraint names.
//       (c) two primary keys with different names (`primaryKeyKeys` compares
//           columns only). SQLite run: `table "t" has more than one primary
//           key` (`CONSTRAINT Foo PRIMARY KEY (a), CONSTRAINT foo PRIMARY KEY
//           (b)`, Round 25 part 4); PostgreSQL not verified.
//       (d) a single unnamed CHECK (not type-legal) makes `checkKeys` throw a
//           TypeError out of `comparePair`, so two unnamed CHECKs are never
//           reported.
//       (e) an index name equal to a NON-INDEX relation OTHER than a table —
//           a view, a matview, a sequence, an enum type — and view / enum /
//           sequence / schema / role names generally: the census walks
//           `Table` objects, so TABLE names joined the index namespace in
//           Round 26, part 3 / R26.9 (GUARDED above), while views,
//           materialized views, sequences, enum types, schemas and roles are
//           NOT guarded and are outside this slice. SQLite run: `CREATE
//           TABLE files (a text); CREATE INDEX files ON files(a)` -> `there is
//           already a table named files`, the same for a table `Files` beside
//           an index `files` (Round 25 part 4). drizzle-kit's loader exits 1 on
//           a duplicated view name (pg `bin.cjs:17407`, sqlite `:18810`) and
//           policy name (pg `:17233`, `:17324`) (read in Round 25 part 3);
//           nothing was read on enums, sequences, schemas or roles.
//       (f) the EMPTY name (corrected in Round 26, part 2 / R26.6; until then
//           "a name for constraints and no name for indexes", which was the
//           PostgreSQL half only). For a CONSTRAINT kind it counts as a name,
//           as declared. For an INDEX it is read as the tool reads it on that
//           dialect: a NAME on SQLite — drizzle-kit files the index under the
//           declared name (`indexesObject[name]`, `bin.cjs:18713`) and writes
//           `CREATE INDEX `` (`:25086`) — so two are a duplicate in one table
//           and an offender across two; NO name on PostgreSQL — `:17160`
//           tests the name for truth and derives `<table>_<cols>_index` — so
//           an `index('')` is an unnamed index there, under the unnamed rule.
//           A column-level `.unique('')` is never empty: drizzle-orm names it
//           at build time by a truth test (`pg-core/columns/common.js:61-63`,
//           `sqlite-core/columns/common.js:47-49`). Engine runs: `CONSTRAINT
//           ""` twice is accepted and `CREATE INDEX ""` twice fails (Round 25
//           part 3); the tool's own text, `CREATE INDEX `` a second time — in
//           the same table or in another one — fails with `index  already
//           exists` (Round 26 part 2, better-sqlite3 13.2.0 / SQLite 3.54.1).
//           PostgreSQL was not run.
//       (g) THE MEMBERSHIP TABLE (Round 26, part 2 / R26.5) — one row per
//           (kind, dialect): the statement drizzle-kit 0.31.11 writes
//           (`node_modules/drizzle-kit/bin.cjs`), whether the declared NAME
//           reaches it, and the ENGINE namespace the name lands in. Every row
//           was confirmed on the installed tool: one table carrying all seven
//           kinds was pushed through `pushSQLiteSchema` / `pushSchema`, and
//           the SQLite text was executed (better-sqlite3 13.2.0, SQLite
//           3.54.1) — all six statements were accepted.
//
//         PostgreSQL — C: the constraint names of the table; I: the index
//         names of the schema:
//           kind               statement drizzle-kit writes       name?  ns
//           uniqueConstraint   CONSTRAINT "n" UNIQUE("a","b")     :23113  yes  C+I
//           primaryKey         CONSTRAINT "n" PRIMARY KEY("a","b"):23107  yes  C+I
//           foreignKey         ALTER TABLE "t" ADD CONSTRAINT "n" :24922  yes  C
//                              FOREIGN KEY ("c") REFERENCES "t2"("id") …
//           check              CONSTRAINT "n" CHECK (…)           :23120  yes  C
//           columnUnique       CONSTRAINT "n" UNIQUE("a")         :23113  yes  C+I
//           index              CREATE INDEX "n" ON "t" USING …    :25037  yes  I
//           uniqueIndex        CREATE UNIQUE INDEX "n" ON "t" …  :25037  yes  I
//
//         SQLite — I: an index name, compared ignoring ASCII case; C: a
//         table constraint name, which SQLite never requires to be unique;
//         none: nothing — the name reaches no statement:
//           kind               statement drizzle-kit writes       name?  ns
//           uniqueConstraint   CREATE UNIQUE INDEX `n` ON `t` (…)  :25086  yes  I
//           primaryKey         PRIMARY KEY(`a`, `b`), inline       :23274  NO   none
//           foreignKey         FOREIGN KEY (`c`) REFERENCES `t2` … :23292  NO   none
//           check              CONSTRAINT "n" CHECK(…)             :23305  yes  C
//           columnUnique       CREATE UNIQUE INDEX `n` ON `t` (…)  :25086  yes  I
//           index              CREATE INDEX `n` ON `t` (…)         :25086  yes  I
//           uniqueIndex        CREATE UNIQUE INDEX `n` ON `t` (…)  :25086  yes  I
//
//           WHERE THE LOADER FILES EACH NAME (the map key decides what a
//           repeated name does). pg — a column `.unique()` and a unique
//           constraint in `uniqueConstraintObject` (`:17015-17019`,
//           `:17079-17083`), a composite PK in `primaryKeysObject`
//           (`:17057-17060`), an FK in `foreignKeysObject` (`:17116-17118`),
//           an index in `indexesObject` under its declared OR derived name
//           (`:17160`, `:17199-17207`). sqlite — a column `.unique()`, an
//           index / unique index and a unique constraint ALL in
//           `indexesObject` (`:18638-18642`, `:18713-18718`, `:18743-18747`),
//           a composite PK in `primaryKeysObject` (`:18759-18762`), an FK in
//           `foreignKeysObject` (`:18675-18677`), a CHECK in
//           `checkConstraintObject` (`:18787-18790`). The sqlite snapshot's
//           `uniqueConstraints` list is never filled (`:18583`, `:18798`), so
//           the `CONSTRAINT … UNIQUE(…)` its convertor CAN write (`:23298`)
//           is never written for a Drizzle schema.
//
//           THE GATE FOLLOWS THE TABLE, with one deliberate difference: the
//           sqlite FOREIGN KEY stays in namespace C although its name reaches
//           no statement, because drizzle-kit keys the snapshot's foreign keys
//           BY NAME (`:18675-18677`) and a repeated name silently keeps ONE
//           foreign key — pushed through the installed tool, a table that
//           declares four (two names twice) is migrated with two, and SQLite
//           accepts that. `MEMBER_NAMESPACE` is this paragraph in code.
//
//           WHAT R25.10 GOT WRONG, AND WHAT IS STILL TRUE OF RAW SQLITE: the
//           engine accepts a hand-written `CONSTRAINT Foo UNIQUE (a)` inside a
//           CREATE TABLE and builds `sqlite_autoindex_<table>_<n>` for it
//           whatever its name — beside `CREATE INDEX foo`, even beside
//           `CREATE INDEX Foo`, it is accepted (Round 25 part 4). drizzle-kit
//           never writes that statement for SQLite. In the DDL this repo
//           ships (`src/db/migrations/0000_glamorous_guardsmen.sql:25,126,139,
//           174`) a unique constraint's and a column `.unique()`'s name IS an
//           index name, so `.unique('Foo')` or `unique('Foo').on(…)` beside
//           `index('foo')` is REPORTED on the sqlite side and not on
//           PostgreSQL (two exact names there). A composite primary key's
//           name is NOT an index name on SQLite: PK `same` beside
//           `index('same')` is legal there and not reported; on PostgreSQL
//           the same pair is an exact duplicate and is reported.
//     Nor does the gate match names ACROSS a pair case-insensitively: a pg
//     column `Foo` beside a sqlite column `foo` is two `presence` drifts.
//
// D30. THE DDL-DEFAULT COMPARISON IS TEXTUAL — WHAT IT REJECTS BY NAME AND WHAT
//     IT LEAVES (Round 25, §11 / R25.11; Round 25 part 6 / R25.12; Round 25
//     part 7 / R25.13; Round 26 part 2 / R26.2; Round 26 part 3 / R26.3).
//     `pgKitDefaultDdlComparable` and `sqliteKitDefaultDdl` compare the TEXT
//     after `DEFAULT`; two EQUAL texts are assumed to mean the same in both
//     dialects. REJECTED BY NAME — a NAMED failure plus the `.defaultDdl`
//     drift, on any column type:
//       - `non-finite-default:<value>[,<value>…]` (R25.11): a NUMBER literal
//         that is not finite. Both mirrors write it RAW (`DEFAULT NaN`) and it
//         is type-legal on every number column. (The TOOL does not write that
//         text: see the Round 26 note at D28. The value is named here before
//         any text is compared, so the verdict does not depend on it.) SQLite
//         3.54.1 (run, better-sqlite3 13.2.0): `NaN` and `Infinity` are
//         accepted on a REAL, INTEGER, NUMERIC or TEXT column and stored as the
//         TEXT `'NaN'` / `'Infinity'` — SILENT; `DEFAULT -Infinity` fails at
//         DDL time (`near "Infinity": syntax error`). PostgreSQL was not run.
//         `datatype-numeric.html` §8.1.2-8.1.3 says the special values are
//         written QUOTED (`UPDATE table SET x = '-Infinity'`), so the unquoted
//         text is not a documented PostgreSQL constant; whether PostgreSQL
//         rejects the DDL or reads a NaN was not verified — the gate fails
//         closed on either.
//       - `default-exceeds-scale:<text>` (R25.12): a NUMBER LITERAL DEFAULT
//         the pg column's DECLARED SCALE would round — (h) below.
//       - `non-integer-default:<value>` (R25.13): a FINITE NUMBER LITERAL
//         that is not an integer on a pg INTEGER column — (c) below.
//       - `rowid-alias-default:<canonicalLiteral>` (Round 26, part 2 / R26.2):
//         a REAL default on an SQLite ROWID ALIAS — (t) below.
//       THE ORDER THAT IS CLAIMED (corrected in Round 26, part 4 / R26.4):
//         NON-FINITE IS NAMED FIRST — a non-finite number is also "not an
//         integer", so each later guard refuses a non-finite value itself —
//         and A VALUE IS NEVER NAMED TWICE (the chain throws one reason).
//         Between SCALE and NON-INTEGER no order is claimed: the two column
//         sets are disjoint as `getSQLType()` spells them (asserted). The
//         rowid-alias reason comes after non-integer: a finite non-integer
//         literal on a rowid alias keeps `non-integer-default`.
//       - THE SAME FOUR, FOR A SQL-TEMPLATE DEFAULT (the `.defaultExpr`
//         surface), on a pg column that declares a scale or is an integer
//         type — plus `non-bare-sql-default:<the rendered text>` (Round 26,
//         part 3 / R26.3): (u) below. The text is read with its redundant
//         outer parentheses stripped.
//     THE OTHER LITERAL KINDS (every SQLite statement below was RUN; for
//     PostgreSQL only the documentation read is cited) — (a) is GUARDED since
//     Round 25 part 6 and (c) since Round 25 part 7; (b) and (d)-(g) keep
//     the buckets Round 25 part 5 recorded:
//       (a) GUARDED since Round 25 part 6 / R25.12 (`default-exceeds-scale:
//           <text>`, (h) below); until then SILENT on both — a finite number
//           with more fractional digits than the pg column's declared scale:
//           the same page says a `numeric(p,s)` column "will round the value
//           to the specified number of fractional digits", and SQLite keeps it
//           (`1.5` and `1e-7` on a REAL column are stored as REAL). Type-legal
//           on the six `numeric(10,6)` <=> `real` pairs.
//       (b) LOUD on PostgreSQL by documentation, SILENT on SQLite — a finite
//           integer out of the pg column's range. The same page: `integer` is
//           -2147483648 to +2147483647 and `bigint` is -9223372036854775808
//           to +9223372036854775807, and "Attempts to store values outside of
//           the allowed range will result in an error" (when it is raised was
//           not verified; the text was not seen). SQLite: `2147483648` on
//           INTEGER -> INTEGER `2147483648`; `9223372036854775808` on INTEGER
//           or NUMERIC -> REAL `9.2233720368547758e+18`.
//       (c) GUARDED since Round 25 part 7 / R25.13
//           (`non-integer-default:<value>` plus the `.defaultDdl` drift; the
//           `.defaultExpr` drift for a bare SQL template); until then SILENT
//           on SQLite, NOT VERIFIED on PostgreSQL — a FINITE non-integer on
//           an integer column: `1.5` and `2.5` on INTEGER are stored as REAL
//           `1.5` / `2.5` (SQLite run), and `2.0` / `2e3` are stored as
//           INTEGER `2` / `2000`, so integer-VALUED numbers are untouched.
//           Type-legal (`.default(1.5)` on `pgInteger`). PostgreSQL was not
//           run: the guard rests on the documentation chain at the helper
//           block (§8.1.1 whole numbers, §8.1.2 scale-of-zero integers and
//           its rounding sentence, §4.1.2.6 decimal constants presumed
//           `numeric` then coerced) — read, not run, and no stored value is
//           claimed. The SQL types guarded are `smallint`, `integer`,
//           `bigint` and the serial spellings `smallserial`, `serial`,
//           `bigserial` (integer columns by §8.1.4), read from
//           `getSQLType()`.
//       (d) NOT TYPE-LEGAL — a boolean on a non-boolean column: `.default()`
//           takes the column's own data type, and a boolean is legal only on
//           `pgBoolean` / `integer({ mode: 'boolean' })`. SQLite run, for the
//           record: `true` is INTEGER `1`, TEXT `'1'` or REAL `1.0`.
//       (e) LOUD on PostgreSQL by documentation — a string that is NOT a
//           number on a numeric column: `sql-syntax-lexical.html` §4.1.2.7, a
//           string assigned to a column "is automatically coerced" through the
//           type's input routine. Type-legal on `pgNumeric` and `sqliteNumeric`
//           (both are string columns by default), but NO numeric pair is in
//           `ALLOWED_TYPE_SIGNATURE_PAIRS` (`PgNumericNumber:numeric(10,6) <=>
//           SQLiteReal` lives as the exact-key `themes.coordinates.typeSig`
//           entry; corrected in Round 25 part 6), so the gate already reports
//           an unmatched `.typeSig` drift. A string that IS a number is (k)
//           below. SQLite run: `'5'` -> INTEGER `5`, `'abc'` -> TEXT `'abc'`,
//           `'NaN'` -> TEXT `'NaN'`.
//       (f) LOUD on both — a string containing the character with code zero:
//           "The character with the code zero cannot be in a string constant"
//           (`sql-syntax-lexical.html` §4.1.2.2), and SQLite fails at DDL
//           time too (`unrecognized token: "'a"`). A string with a backslash
//           is literal on both while `standard_conforming_strings` is `on`
//           (its default, same page; SQLite run).
//       (g) LOUD on SQLite — a JSON literal containing a single quote: no
//           mirror escapes it, so the text `DEFAULT '["it's"]'` is not SQL
//           (SQLite run: `near "s": syntax error`; PostgreSQL not verified).
//     THE R25.12 SWEEP (Round 25 part 6) — every number-literal neighbour of
//     (a), ONE bucket each. PostgreSQL was not run: the rounding and the error
//     are the documentation's sentences (`datatype-numeric.html` §8.1.2,
//     PostgreSQL 19.0 documentation); every SQLite statement named was RUN.
//       GUARDED — `default-exceeds-scale:<text>` plus the `.defaultDdl` drift
//       (the `.defaultExpr` drift for a SQL template), on the PostgreSQL side
//       only, the side that rounds:
//         (h) a NUMBER LITERAL whose DDL TEXT has a NON-ZERO digit below the
//             pg column's DECLARED scale. The scale is read from the SQL TYPE
//             (`pgDeclaredNumericScale`): `numeric(p, s)` / `decimal(p, s)`;
//             `numeric(p)` — "NUMERIC(precision) selects a scale of 0."; a
//             NEGATIVE scale (PostgreSQL 15+) — "will be rounded to the left
//             of the decimal point" (`1500` and the bigint `2n` are reported
//             on `numeric(5, -3)`; `2000`, which rounds to itself, is not).
//             The digits are those of the TEXT: `1.23456789` 8, `1e-7` 7,
//             `1.5e-7` 8, `5` 0, `0.30000000000000004` 17 — reported, not
//             cleaned up. The SAME
//             literal written as a SQL template (`.default(sql`1.23456789`)`;
//             the text is drizzle-kit's `sqlToStr`, `bin.cjs:15930-15943`) is
//             guarded the same way. Type-legal on the six `themes` coordinate
//             pairs, the only numeric pairs the gate accepts.
//       LOUD — elsewhere, so R25.12 does not repeat it:
//         (i) a SQL default with a bound parameter (`.default(sql`${1.5}`)`):
//             drizzle-kit itself refuses to serialise it for BOTH dialects
//             (`bin.cjs:15930-15943`: a parameter reaches `escapeParam`,
//             which `sqlToStr` replaces by a throw — the call was run). On a
//             scaled pg column the gate names the refusal `unsupported`.
//         (j) a value whose integer part overflows the precision: "Then, if
//             the number of digits to the left of the decimal point exceeds
//             the declared precision minus the declared scale, an error is
//             raised." (same page; read; when it is raised was not verified).
//             SQLite: `1000` on NUMERIC -> INTEGER `1000`.
//       ALREADY DRIFTED — the gate fails on another key, so R25.12 does not
//       name it:
//         (k) a numeric STRING default on a numeric column — type-legal on
//             `pgNumeric` / `sqliteNumeric`; both mirrors write `'1.23456789'`
//             (their string branch). PostgreSQL rounds it like (h) (read: a
//             string assigned to a column "is automatically coerced",
//             `sql-syntax-lexical.html` §4.1.2.7), SQLite keeps it (`NUMERIC
//             DEFAULT '1.23456789'` -> REAL `1.23456789`). No `PgNumeric` pair
//             is in `ALLOWED_TYPE_SIGNATURE_PAIRS` or matched by a
//             `KNOWN_DIFFERENCES` value: an UNMATCHED `.typeSig` drift. If
//             that pair is ever allowed, this member becomes SILENT.
//         (l) a literal HIDDEN under an app generator: `.dualDefault` (Part
//             1, R25.3).
//         (m) pg `real` <=> sqlite `real`: `PgReal <=> SQLiteReal` is not an
//             allowed pair (`.typeSig`, run). Whether the two columns store
//             the same value was not verified.
//         (r) a number inside a pg ARRAY default (`numeric(10,6)[]`): the two
//             texts differ (`'{1.23456789}'` vs `'[1.23456789]'`), so Part 1
//             already reports the `.defaultDdl` drift (run).
//       OUT OF THIS CLASS — no scale to exceed:
//         (n) a bare `numeric`: "A column of this kind will not coerce input
//             values to any particular scale" (same page). drizzle prints it
//             when only a scale is configured (`numeric.js:71-72`).
//         (o) `double precision`, `integer`, `bigint`: no declared scale, so
//             the SCALE guard reads nothing — but since Round 25 part 7 a
//             finite non-integer JS number on `integer` / `bigint` (and the
//             serial spellings) is named by (c), not by this guard. SQLite:
//             `0.30000000000000004` on REAL is stored as that number.
//         (p) a bigint literal (`2n`): no fractional digit, so it never
//             exceeds a NON-NEGATIVE scale.
//       NOT TYPE-LEGAL — `.default()` takes the column's data type:
//         (s) a string, a boolean or a Date on a NUMBER-mode numeric column,
//             and a number on the string-mode `pgNumeric`: the row does not
//             compile. No sqlite column takes a bigint default either.
//       CLOSED since Round 26, part 3 / R26.3 — see (u):
//         (q) a SQL default that is NOT a bare number literal on a scaled
//             OR INTEGER column (`(1.23456789)`, `1.23456789::numeric`,
//             `0.1 + 0.2`, a digit-group underscore). Until then the gate
//             compared it by its STRUCTURAL identity alone and could not
//             evaluate it, while PostgreSQL rounds whatever it stores. CLOSED
//             for a pg column that declares a scale or is an integer type; on
//             every OTHER column type it stays OPEN (see (u)).
//       GUARDED since Round 26, part 2 / R26.2 — `rowid-alias-default:
//       <canonicalLiteral>` (a SQL template: `<bare text>`) plus the
//       `.defaultDdl` drift (`.defaultExpr` for a SQL template), on the
//       SQLITE side of the pair:
//         (t) a REAL default — literal or SQL — on a column that is an SQLite
//             ROWID ALIAS: declared exactly `INTEGER`, a single-column PRIMARY
//             KEY, a rowid table. The DDL is accepted, but an INSERT that
//             omits the column gets a fresh rowid — the DEFAULT clause is
//             ignored. Run: `` `community_id` integer PRIMARY KEY DEFAULT 7
//             NOT NULL ``, then `insert into community_map_configs
//             (style_url) values ('hand')` -> `1`; the same for `1.5`, `'7'`,
//             `false`, a `Date`, `.default(sql\`7\`)`, `.default(sql\`(7\`)`,
//             `.defaultNow()` and an `AUTOINCREMENT` key. Through Drizzle's
//             insert builder the value is sent explicitly, so the builder
//             never shows it. PostgreSQL fills the column (`ddl-default.html`,
//             read; not run). NOT this: the ABSENT default of D3
//             (`default === undefined`) — an omitted insert gets a fresh
//             rowid there too, which is what a key is for. NOT an alias, so
//             untouched (each run or read: omitted -> the default): a key
//             declared `int` or `text`, a non-primary column, a column of a
//             composite key. `WITHOUT ROWID` and `INTEGER PRIMARY KEY DESC`
//             cannot be declared by Drizzle (no API, and the clause is in no
//             installed file).
//       GUARDED since Round 26, part 3 / R26.3 — `non-bare-sql-default:<the
//       rendered text>` plus the `.defaultExpr` drift, on the pg side, for a
//       SQL-TEMPLATE default on a column that declares a scale or is an
//       integer type:
//         (u) a text that is NOT one bare number literal once its REDUNDANT
//             OUTER parentheses are stripped: a cast (`CAST(1.5 AS integer)`,
//             `1.5::integer`), a function call, arithmetic (`1 + 0.5`), a
//             quoted string, `null`, a digit-group underscore, a parenthesized
//             expression that is not one literal (`(1.5) + (2.5)`). The
//             stripped text is read by the three guards, so `(1.5)`, `((1.5))`
//             and `( 1.5 )` are named `non-integer-default:1.5` on an integer
//             column, `(1.23456789)` is `default-exceeds-scale:1.23456789` on
//             `numeric(10, 6)`, and a non-finite spelling — bare or
//             parenthesized — is `non-finite-default:<text>`, first. This
//             closes (q) for the two column families; on every OTHER column
//             type (text, `double precision`, an unscaled `numeric`) a SQL
//             default is still compared by the structural renderer only, and
//             (q) stays OPEN there. SQLite, run: `(CAST(1.5 AS integer))` on
//             INTEGER -> `1` (truncated); bare `Infinity` -> TEXT
//             `'Infinity'`; `(Infinity)` and `(NaN)` -> the DDL is REJECTED
//             (`default value of column [a] is not constant`);
//             `CAST(1.5 AS integer)`, `round(1.5)`, `1 + 0.5` without
//             parentheses -> REJECTED (`near "(": syntax error`, `near "+":
//             syntax error`); `1.5::integer` -> `unrecognized token: ":"`.
//             drizzle-kit writes the same text for PostgreSQL (read);
//             PostgreSQL was not run and no sentence was read about the cast.
//           In the same family, by the buckets above: a bound parameter is
//           drizzle-kit's own refusal, `unsupported` ((i); on an integer
//           column too — the gate never reads a text); a bare literal beyond
//           the column's range is (b) / (j), LOUD on PostgreSQL by
//           documentation (SQLite, run: `1e999` -> a REAL, whose JSON spelling
//           is `null`; `9223372036854775808` -> REAL `9223372036854776000`).
//     A `Date`, an explicit `null` and a pg array never give equal texts off
//     a jsonb / json pair (Part 1, R25.3); on that pair a `Date` is a JSON
//     string on both.
//
//     THE R25.13 CLOSURE MATRIX (Round 25 part 7) — every literal kind the
//     builders accept, for every type-signature pair the gate allows: the
//     eight entries of `ALLOWED_TYPE_SIGNATURE_PAIRS` plus the exact-key
//     `themes.coordinates.typeSig` entry. Columns: pair | pg SQL type |
//     sqlite SQL type | literal kind | DDL texts equal? | same stored
//     value? | bucket. Kinds: NUM-I finite integer-valued number, NUM-F
//     finite non-integer number, NUM-INF non-finite number, BIGINT, STR,
//     BOOL, DATE, NULL, ARR/OBJ (array / plain object). "Type-legal" means
//     `.default(v)` compiles on BOTH columns without a cast (checked with
//     `tsc` in a temporary probe, removed); kinds grouped in one row share
//     the NOT TYPE-LEGAL bucket. Every SQLite statement was RUN
//     (better-sqlite3 13.2.0, SQLite 3.54.1, temporary probe removed);
//     PostgreSQL was not run — its cells are the documentation read at the
//     (c) helper block, or "not verified". Gate cells were RUN through the
//     comparator (Parts 1, 5, 6 and the R25.13 describe).
//
//     PgBigInt53 <=> SQLiteInteger | bigint | integer
//       NUM-I in range        | yes | yes | SAME
//       NUM-I out of range    | yes | no  | LOUD pg (range error, §8.1.1 read; timing not verified; sqlite REAL run) — (b)
//       NUM-F                 | yes | no  | GUARDED non-integer-default:<v> (sqlite REAL run; pg rounding not verified)
//       NUM-INF               | yes | no  | GUARDED non-finite-default:<v> (sqlite TEXT run; pg not verified)
//       BIGINT STR BOOL DATE ARR/OBJ NULL | n/a | n/a | NOT TYPE-LEGAL (number data both sides)
//     PgBoolean <=> SQLiteBoolean | boolean | integer (boolean mode)
//       BOOL                  | yes | yes (app value; sqlite INTEGER 1 run) | SAME
//       NUM-I NUM-F NUM-INF BIGINT STR DATE ARR/OBJ NULL | n/a | n/a | NOT TYPE-LEGAL (boolean data both sides)
//     PgDoublePrecision <=> SQLiteReal | double precision | real
//       NUM-I                 | yes | yes | SAME
//       NUM-F                 | yes | yes | SAME
//       NUM-INF               | yes | no  | GUARDED non-finite-default:<v>
//       BIGINT STR BOOL DATE ARR/OBJ NULL | n/a | n/a | NOT TYPE-LEGAL (number data both sides)
//     PgInteger <=> SQLiteInteger | integer | integer
//       NUM-I in range        | yes | yes | SAME
//       NUM-I out of range    | yes | no  | LOUD pg (range error, §8.1.1 read; sqlite INTEGER run) — (b)
//       NUM-F                 | yes | no  | GUARDED non-integer-default:<v> (sqlite REAL run; pg rounding not verified) — (c)
//       NUM-INF               | yes | no  | GUARDED non-finite-default:<v> (sqlite TEXT run; pg not verified)
//       BIGINT STR BOOL DATE ARR/OBJ NULL | n/a | n/a | NOT TYPE-LEGAL (number data both sides)
//     The SAME pair with both columns PRIMARY KEY — the sqlite column is an
//     SQLite ROWID ALIAS (Round 26, part 2 / R26.2; D30 (t))
//       | integer | integer
//       an EXPLICIT default of ANY literal kind
//                             | as above | no — an INSERT that OMITS the column gets a fresh rowid: the DEFAULT clause is IGNORED (sqlite run; pg fills the column, read; through Drizzle's insert builder both write the declared value) | GUARDED rowid-alias-default:<canonicalLiteral>, except a value named first — NUM-F non-integer-default:<v>, NUM-INF non-finite-default:<v>
//       a SQL default         | as written | no (ignored the same way; run) | GUARDED rowid-alias-default:<bare text> under `defaultExpr`, after the pg guards of D30 (u)
//       NO real default       | n/a | n/a | SAME — the `hasDefault === true` artifact of D3, untouched
//     PgJsonb <=> SQLiteTextJson | jsonb | text (json mode)
//       NUM-I, NUM-F          | no (`'5'` vs `5`) | yes (same JSON number) | ALREADY DRIFTED .defaultDdl (gate run)
//       NUM-INF               | no (`'null'` vs raw) | no | GUARDED non-finite-default:<v> (gate run, R25.11)
//       STR                   | yes | yes | SAME
//       STR with a NUL        | yes (both broken) | n/a | LOUD both at DDL (pg §4.1.2.2 read; sqlite run) — (f)
//       BOOL                  | no (`'true'` vs `true`) | yes | ALREADY DRIFTED .defaultDdl (gate run)
//       NULL                  | yes | yes | SAME
//       ARR/OBJ               | yes | yes | SAME; an OBJ containing `'` is LOUD sqlite at DDL (run; pg not verified) — (g)
//       DATE (valid)          | yes (JSON string both) | yes | SAME
//       BIGINT                | no (pg mirror throws) | n/a | GUARDED error (R25.1 mirror throw; gate run)
//     PgSerial <=> SQLiteInteger | serial | integer
//       NUM-I in range        | yes | yes | SAME (serial is an integer column, §8.1.4 read)
//       NUM-I out of range    | yes | no  | LOUD pg (§8.1.4 + §8.1.1 read; not run)
//       NUM-F                 | yes | no  | GUARDED non-integer-default:<v> (sqlite REAL run; pg not verified)
//       NUM-INF               | yes | no  | GUARDED non-finite-default:<v>
//       BIGINT STR BOOL DATE ARR/OBJ NULL | n/a | n/a | NOT TYPE-LEGAL (number data both sides)
//     PgText <=> SQLiteText | text | text
//       STR                   | yes | yes | SAME
//       STR with a NUL        | yes (both broken) | n/a | LOUD both at DDL (pg read; sqlite run) — (f)
//       NUM-I NUM-F NUM-INF BIGINT BOOL DATE ARR/OBJ NULL | n/a | n/a | NOT TYPE-LEGAL (string data both sides)
//     ts(ms) <=> ts(ms) | timestamp(3) | integer (timestamp_ms mode)
//       DATE (valid)          | no (ISO literal vs JSON string) | n/a | ALREADY DRIFTED .defaultDdl (Part 1, gate run)
//       NUM-I NUM-F NUM-INF BIGINT STR BOOL ARR/OBJ NULL | n/a | n/a | NOT TYPE-LEGAL (Date data both sides)
//     PgNumericNumber:numeric(10,6) <=> SQLiteReal (themes.coordinates.*)
//       | numeric(10, 6) | real
//       NUM-I within precision | yes | yes (app number) | SAME
//       NUM-I overflowing precision | yes | no | LOUD pg (precision error, §8.1.2 read; not run) — (j)
//       NUM-F within scale     | yes | yes | SAME
//       NUM-F beyond scale     | yes | no  | GUARDED default-exceeds-scale:<text> — (h)
//       NUM-INF                | yes | no  | GUARDED non-finite-default:<v>
//       BIGINT STR BOOL DATE ARR/OBJ NULL | n/a | n/a | NOT TYPE-LEGAL (number data both sides)
//
//     Outside the literal kinds: a BARE number literal written as a SQL
//     template is guarded the same way — scale on a scaled column (h),
//     non-integer on an integer-family column (c), both under
//     `defaultExpr` (gate run). A bound-parameter SQL default is LOUD in
//     drizzle-kit on both dialects (i). A NON-bare SQL default is NAMED since
//     Round 26, part 3 / R26.3 on a scaled or an integer pg column ((u); it
//     closes (q) there) and stays OPEN on every other column type. A REAL
//     default on an SQLite rowid alias — literal or SQL — is NAMED since
//     Round 26, part 2 / R26.2 ((t)). An explicit `null` cast onto a pair
//     where NULL is not
//     type-legal gives unequal texts (`null` vs `'null'`) off the jsonb
//     pair: ALREADY DRIFTED `.defaultDdl` (Part 1). The guard reads the pg
//     SQL type, so `smallint` / `smallserial` / `bigserial` / bigint-mode
//     columns are guarded too, though their pairs are already drifted
//     `.typeSig`. Every GUARDED row above has a regression in Parts 5, 6, 7
//     or the Round 26 controls; every row silent in both dialects,
//     type-legal and not already drifted is GUARDED. PostgreSQL was not run.

// ---------------------------------------------------------------------------
// The comparator
// ---------------------------------------------------------------------------

function comparePair(
  table: string,
  pgConfig: any,
  sqliteConfig: any,
  linkedPolicies?: Set<unknown>,
  pgTableObject?: unknown,
  sqliteTableObject?: unknown
): Drift[] {
  const drifts: Drift[] = [];

  if (pgConfig.name !== sqliteConfig.name) {
    drifts.push(makeDrift(table, 'name', '', pgConfig.name, sqliteConfig.name));
  }

  // The PostgreSQL schema (F3). `pgConfig.schema` is `undefined` for `public`
  // and a string for a table in a named schema (`pgSchema('x').table(…)`).
  // Normalize an absent value to `public`; today both sides are `public`, so no
  // drift. Distinct `<table>.schema` key so it can never collide with a column
  // or other whole-table surface.
  const pgSchemaName = pgConfig.schema ?? 'public';
  const liteSchemaName = sqliteConfig.schema ?? 'public';
  if (pgSchemaName !== liteSchemaName) {
    drifts.push(makeDrift(table, 'schema', '', pgSchemaName, liteSchemaName));
  }

  // Row-level security (FIX 5). The key is the NAMESPACED `<table>.rls` — a
  // bare `<table>` key would collide with any other whole-table surface, and
  // `rls` as the surface name cannot collide with a column surface because
  // column drifts are keyed `<table>.<column>.<surface>` (so a column literally
  // named `rls` produces `files.rls.notNull`, never `files.rls`).
  // A table is RLS-enabled when `enableRLS === true`, OR it carries a policy,
  // OR a standalone `pgPolicy(...).link(table)` targets it (FIX 5 / D).
  const pgRls = rlsEnabled(pgConfig, pgTableObject, linkedPolicies);
  const liteRls = rlsEnabled(sqliteConfig, undefined, linkedPolicies);
  if (pgRls !== liteRls) {
    drifts.push(makeDrift(table, 'rls', '', String(pgRls), String(liteRls)));
  }

  // DUPLICATE CONSTRAINT / INDEX NAMES (Round 25, §9 / R25.9) — the same class
  // as the column guard below, in the five identity Sets. See the block comment
  // at `duplicateMemberNames` for the two namespaces. Each dialect is checked on
  // its OWN raw lists, against the namespaces ITS DDL gives each name (Round
  // 26, part 2 / R26.5: `MEMBER_NAMESPACE`), and BOTH dialects and all THREE
  // cases (namespace C, namespace I, an unnamed pair) are recorded before
  // anything is returned, so a both-sided duplicate is reported once per
  // dialect. The failures are NAMED — R19.7 prints them as
  // `<table>.constraints:duplicate-constraint-name:<name>[,<name>…]`,
  // `<table>.indexes:duplicate-index-name:<name>[,…]` and
  // `<table>.<constraints|indexes>:duplicate-unnamed-constraint:<kind>`; the
  // EMPTY name prints `<empty>` (`printedName`, R26.6).
  // RECORDED here, before the column guard, so a pair that guard rejects below
  // still reports a duplicate constraint / index name with it. The pair itself
  // is REJECTED after the column surfaces — see the end of the column loop.
  const nameDups = [
    duplicateMemberNames(pgConfig, 'pg'),
    duplicateMemberNames(sqliteConfig, 'sqlite'),
  ];
  const namesDuplicated = nameDups.some(
    (d) =>
      d.constraints.length > 0 || d.indexes.length > 0 || d.unnamed.length > 0
  );
  if (namesDuplicated) {
    const outerCtx = renderCtx;
    const namedFailure = (surface: string, reason: string): void => {
      renderCtx = { table, surface };
      safeIdentity(() => {
        throw new SqlIdentityError(reason);
      });
    };
    for (const dups of nameDups) {
      if (dups.constraints.length > 0) {
        namedFailure(
          'constraints',
          `duplicate-constraint-name:${dups.constraints.map(printedName).join(',')}`
        );
      }
      if (dups.indexes.length > 0) {
        namedFailure(
          'indexes',
          `duplicate-index-name:${dups.indexes.map(printedName).join(',')}`
        );
      }
      for (const kind of dups.unnamed) {
        // The surface is the namespace the entry would have joined.
        namedFailure(
          kind === 'check' ? 'constraints' : 'indexes',
          `duplicate-unnamed-constraint:${kind}`
        );
      }
    }
    renderCtx = outerCtx;
  }

  // DUPLICATE PHYSICAL COLUMN NAMES (Round 25, §4 / R25.4 — sol's blocker 2).
  // Every map below is keyed by SQL name and is LAST-WRITE-WINS, so two JS
  // properties declaring the same SQL name (`lastLoginAtShadow:
  // pgText('last_login_at')` right before `lastLoginAt`) collapse into ONE
  // entry BEFORE anything is compared, while Drizzle's insert builder still
  // emits one identifier per insertable JS property
  // (`pg-core/dialect.js:359-362`) — every insert on that table then names the
  // column twice. Each dialect is checked on its OWN raw array, and BOTH are
  // checked before anything is returned, so a both-sided duplicate is reported
  // once per dialect. ONE raw-array check also covers the JS-property map
  // below: the raw array IS `Object.values(getTableColumns(table))` (see
  // `duplicateColumnNames`). The failure is NAMED — R19.7 prints it as
  // `<table>.columns:duplicate-column-name:<name>[,<name>…]` — and the pair is
  // REJECTED: no map is ever built from a rejected array. On SQLite the same
  // check also rejects the ASCII CASE VARIANT of a column name (`Foo` beside
  // `foo`: the engine's `duplicate column name: foo`), naming both spellings
  // (Round 25, §10 / R25.10); PostgreSQL compares names exactly.
  const pgDups = duplicateColumnNames(pgConfig.columns, 'pg');
  const liteDups = duplicateColumnNames(sqliteConfig.columns, 'sqlite');
  if (pgDups.length > 0 || liteDups.length > 0) {
    renderCtx = { table, surface: 'columns' };
    for (const dups of [pgDups, liteDups]) {
      if (dups.length === 0) continue;
      const reason = `duplicate-column-name:${dups.join(',')}`;
      safeIdentity(() => {
        throw new SqlIdentityError(reason);
      });
    }
    return drifts;
  }

  const pgCols = new Map<string, any>(
    pgConfig.columns.map((c: any) => [c.name, c])
  );
  const sqliteCols = new Map<string, any>(
    sqliteConfig.columns.map((c: any) => [c.name, c])
  );

  // JS property name per SQL column name, or an empty map when the table
  // object was not supplied (synthetic controls that only pass configs). Built
  // from `getTableColumns()`, which is keyed by the JS property name; we invert
  // it to SQL-name -> JS-property so it aligns with the column loop below.
  const jsKeyByName = (tableObject: unknown): Map<string, string> => {
    const out = new Map<string, string>();
    if (tableObject === undefined || tableObject === null) return out;
    for (const [jsKey, column] of Object.entries(
      getTableColumns(tableObject as any)
    )) {
      const sqlName = (column as any)?.name;
      if (typeof sqlName === 'string') out.set(sqlName, jsKey);
    }
    return out;
  };
  const pgJsKeyByName = jsKeyByName(pgTableObject);
  const liteJsKeyByName = jsKeyByName(sqliteTableObject);

  for (const name of [
    ...new Set([...pgCols.keys(), ...sqliteCols.keys()]),
  ].sort()) {
    const pg = pgCols.get(name);
    const lite = sqliteCols.get(name);
    if (!pg) {
      drifts.push(
        makeDrift(table, `column.${name}`, 'presence', '<missing>', 'present')
      );
      continue;
    }
    if (!lite) {
      drifts.push(
        makeDrift(table, `column.${name}`, 'presence', 'present', '<missing>')
      );
      continue;
    }
    // JS PROPERTY NAME (B). The application reads rows by the JS property name
    // (`row.communityId`), and `DialectTables = typeof sqliteTables` means the
    // app's TYPE comes from the SQLite table — so a pg column that declares a
    // DIFFERENT JS property for the same SQL column is invisible to `tsc` yet
    // yields `undefined` at runtime on PostgreSQL. `getTableColumns()` is
    // Drizzle's public API and returns a map KEYED BY THE JS PROPERTY NAME
    // (value = the column, whose `.name` is the SQL name); it is the same API
    // Drizzle's own type inference uses. We compare, for every SQL column
    // present on BOTH sides, the two JS property names. A one-sided column is
    // already reported by the `presence` drift above and is NOT re-reported
    // here. The `.jsKey` suffix cannot collide with any other column surface.
    if (pgJsKeyByName.has(name) && liteJsKeyByName.has(name)) {
      const pgJs = pgJsKeyByName.get(name)!;
      const liteJs = liteJsKeyByName.get(name)!;
      if (pgJs !== liteJs) {
        drifts.push(makeDrift(table, `${name}.jsKey`, '', pgJs, liteJs));
      }
    }
    if (pg.notNull !== lite.notNull) {
      drifts.push(
        makeDrift(
          table,
          `${name}.notNull`,
          '',
          String(pg.notNull),
          String(lite.notNull)
        )
      );
    }
    if (pg.primary !== lite.primary) {
      drifts.push(
        makeDrift(
          table,
          `${name}.primary`,
          '',
          String(pg.primary),
          String(lite.primary)
        )
      );
    }
    // TYPE SIGNATURE replaces the coarse `dataType` comparison: each signature
    // maps to exactly one dataType, so keeping both surfaces would report the
    // same drift twice.
    const pgSig = pgTypeSignature(pg);
    const liteSig = sqliteTypeSignature(lite);
    if (pgSig !== liteSig) {
      // Only a pair that is NOT in the bidirectional allowed list is drift: an
      // allowed pair is an expected, justified difference (it would otherwise
      // emit 300+ lines and drown the real drift).
      if (!ALLOWED_TYPE_SIGNATURE_PAIRS.has(`${pgSig} <=> ${liteSig}`)) {
        drifts.push(makeDrift(table, `${name}.typeSig`, '', pgSig, liteSig));
      }
    }
    const pgEnum = JSON.stringify(pg.enumValues ?? null);
    const liteEnum = JSON.stringify(lite.enumValues ?? null);
    if (pgEnum !== liteEnum) {
      drifts.push(makeDrift(table, `${name}.enumValues`, '', pgEnum, liteEnum));
    }
    const pgShape = defaultShape(pg);
    const liteShape = defaultShape(lite);
    // A2 — DUAL DEFAULT is a cross-dialect divergence BY ITSELF: a column that
    // declares BOTH a database default AND an app generator resolves differently
    // on the two dialects (SQLite uses the database default, PostgreSQL uses the
    // app generator). Emit a visible `.dualDefault` drift whenever EITHER side
    // has both facets set. There is NO allowlist entry for this key: any
    // occurrence is an unmatched drift and fails the gate (0 live today).
    renderCtx = { table, surface: `default:${name}` };
    const pgFacets = defaultFacets(pg);
    const liteFacets = defaultFacets(lite);
    if (isDualDefault(pgFacets) || isDualDefault(liteFacets)) {
      drifts.push(
        makeDrift(
          table,
          `${name}.dualDefault`,
          '',
          isDualDefault(pgFacets) ? 'present' : '<missing>',
          isDualDefault(liteFacets) ? 'present' : '<missing>'
        )
      );
    }
    if (pgShape !== liteShape) {
      // A `literal` vs `sqlExpr` (or any other shape) difference is real
      // app-visible semantic drift (SPEC-V2 §8): a constant default on one
      // side and a timestamp default on the other must be reported.
      drifts.push(makeDrift(table, `${name}.default`, '', pgShape, liteShape));
    } else if (pgShape === 'literal') {
      // Both sides carry a LITERAL default. Their canonical values must match
      // too — a shape-only comparison would miss e.g. pg `.default(true)` vs
      // sqlite `.default(false)` (both `literal`).
      // Round 25, §1 / R25.6: both values are DERIVED from the db facets
      // computed above (already inside `safeIdentity`) — never recomputed
      // through a second, unprotected `canonicalLiteral()` pass.
      const pgLit = dbLiteralValue(pgFacets.db);
      const liteLit = dbLiteralValue(liteFacets.db);
      if (pgLit !== liteLit) {
        // Distinct key from the SHAPE drift above (`.default`): a literal-VALUE
        // drift must live under `.defaultValue` so a key-only allowlist entry
        // scoped to `.default` (which justifies a shape drift) can never mask a
        // future value drift on the same column. See finding 1.
        drifts.push(
          makeDrift(table, `${name}.defaultValue`, '', pgLit, liteLit)
        );
      } else {
        // Round 25, §1 / R25.1: EQUAL JS values can still produce DIFFERENT
        // database defaults, because drizzle-kit 0.31.11 serialises each
        // dialect with its own rules (`pgKitDefaultDdl` / `sqliteKitDefaultDdl`
        // mirror them). A `new Date(0)` default is an ISO timestamp literal on
        // PostgreSQL but the JSON string `'"1970-01-01T00:00:00.000Z"'` (WITH
        // the embedded double quotes) on SQLite; an explicit `null` is `null`
        // vs the four-character string `'null'`. So two EQUAL canonical values
        // additionally require EQUAL DDL texts (pg's no-op `::<type>` cast
        // dropped). Keyed `.defaultDdl`, distinct from `.default` (shape) and
        // `.defaultValue` (JS value). There is deliberately NO allowlist entry
        // for this key: the drift can never be masked.
        const failuresBefore = renderFailures.length;
        renderCtx = { table, surface: `defaultDdl:${name}` };
        const pgDdl = safeIdentity(() => pgKitDefaultDdlComparable(pg));
        const liteDdl = safeIdentity(() => sqliteKitDefaultDdl(lite));
        // Round 25, §11 / R25.11: the comparison above is TEXTUAL, and a
        // NON-FINITE number is the literal whose EQUAL text it cannot vouch
        // for: both mirrors write `DEFAULT NaN` raw, SQLite stores the TEXT
        // 'NaN', and PostgreSQL was not run (D30). When EITHER side's literal
        // is such a number, record a NAMED failure under the SAME surface as a
        // throwing computation — `non-finite-default:<value>[,<value>…]`, the
        // JS spellings of both sides, sorted and distinct — so the existing
        // `ddlFailed` rule below pushes the `.defaultDdl` drift even when the
        // two texts are EQUAL. The key has no allowlist entry, so it can never
        // be masked. Every other literal is untouched: the guard reads only
        // `column.default`.
        const nonFinite = nonFiniteDefaultSpellings([pg.default, lite.default]);
        if (nonFinite.length > 0) {
          safeIdentity(() => {
            throw new SqlIdentityError(
              `non-finite-default:${nonFinite.join(',')}`
            );
          });
        }
        // Round 25, part 6 / R25.12: EQUAL texts still mean two stored values
        // when the pg column DECLARES A SCALE — PostgreSQL rounds `1.23456789`
        // to `1.234568` for `numeric(9, 6)`, SQLite keeps it — so the pg text
        // just computed is read as PostgreSQL reads it, and a number literal
        // with a digit below the declared scale is a NAMED failure
        // `default-exceeds-scale:<text>` under the SAME surface; the
        // `ddlFailed` rule below then pushes the `.defaultDdl` drift. The text
        // read IS the mirror's raw `${value}` spelling: only the JSON branch
        // ever has a cast stripped, and a `json` / `jsonb` column declares no
        // scale. Only a NUMBER text is ever a number literal (a string is
        // written quoted) and a non-finite number was named above, so no value
        // is reported twice; a failed mirror text (`<render-failed:…>`) is not
        // a number literal either. See D30.
        //
        // Round 25, part 7 / R25.13: the SAME shield, for a pg INTEGER
        // column — a finite non-integer number (`DEFAULT 1.5`) is stored as
        // written on SQLite and, on the documentation read, rounded at
        // scale zero on PostgreSQL (PostgreSQL was not run; see the helper
        // block). It is named `non-integer-default:<value>` here.
        //
        // Round 26, part 2 / R26.2: then the SQLITE side — a literal default on
        // a ROWID ALIAS is named `rowid-alias-default:<canonicalLiteral>`
        // (the helper block), whatever the pg column's type.
        //
        // THE ORDER THAT IS CLAIMED (Round 26, part 4 / R26.4 — no more):
        //   - NON-FINITE IS NAMED FIRST (R25.11, above): a non-finite number
        //     is also "not an integer", and each guard below refuses a
        //     non-finite value itself;
        //   - A VALUE IS NEVER NAMED TWICE: the `??` chain throws at most one
        //     reason;
        //   - non-integer BEFORE rowid-alias: a finite non-integer literal on
        //     a rowid alias keeps `non-integer-default` — it sits on a pg
        //     integer column, whose rounding the gate documented first;
        //   - between SCALE and NON-INTEGER the order is IMMATERIAL and is not
        //     claimed: no column is both a declared-scale `numeric` and an
        //     integer SQL type. The two column sets are disjoint as
        //     `getSQLType()` spells them (asserted in the R26.4 control).
        safeIdentity(() => {
          const reason =
            pgDefaultExceedsScaleReason(pg, pgDdl) ??
            pgNonIntegerDefaultReason(pg, pg.default) ??
            sqliteRowidAliasLiteralReason(lite, sqliteConfig, lite.default);
          if (reason !== undefined) throw new SqlIdentityError(reason);
          return pgDdl;
        });
        renderCtx = { table, surface: `default:${name}` };
        // A computation that THREW (an Invalid Date's `toISOString()`) — or one
        // of the R25.11 / R25.12 / R25.13 / R26.2 guards above — is a NAMED
        // `{ table, surface: 'defaultDdl:<column>', reason }` failure, never a
        // crash — and its placeholder must not compare EQUAL to another
        // placeholder: a failed computation on EITHER side is a drift too.
        const ddlFailed = renderFailures.length !== failuresBefore;
        if (ddlFailed || pgDdl !== liteDdl) {
          drifts.push(
            makeDrift(table, `${name}.defaultDdl`, '', pgDdl, liteDdl)
          );
        }
      }
    } else if (pgShape === 'sqlExpr') {
      // Both sides use a SQL-expression default. The SHAPE matches, but the
      // STRUCTURED identity (both facets) must match too — a shape-only
      // comparison would accept pg `now()` vs sqlite `TIMESTAMP '…'`. Keyed
      // `.defaultExpr`, distinct from `.default` (shape) and `.defaultValue`
      // (literal). Today NO column has `sqlExpr` on both sides, so this emits
      // 0 live drift lines.
      //
      // Round 25, part 6 / R25.12: the number literal of the `literal` branch
      // can also be written as a SQL TEMPLATE — `.default(sql`1.23456789`)` —
      // and then no mirror runs: the two STRUCTURED identities are equal and
      // the DDL says `DEFAULT 1.23456789` on both sides. So the text
      // drizzle-kit writes for the pg default (`pgKitSqlDefaultDdl`) is read
      // the same way, under the `defaultExpr:<column>` surface, and — like a
      // failed computation in the `literal` branch — a recorded failure pushes
      // the `.defaultExpr` drift even when the two identities are EQUAL. Only a
      // pg column that DECLARES A SCALE is examined: every other SQL default is
      // compared exactly as before. See D30.
      //
      // Round 25, part 7 / R25.13: the same bare number literal on a pg
      // INTEGER column (`.default(sql`1.5`)` on `pgInteger`) is read the
      // same way and named `non-integer-default:<text>` under this surface —
      // in the order the literal branch claims, no more.
      //
      // Round 26, part 3 / R26.3 — THE SAME TEXT, PARENTHESIZED, AND EVERY
      // NON-BARE ONE. The guards read the text with its REDUNDANT OUTER
      // parentheses stripped (`stripOuterParens`): `.default(sql`(1.5)`)` is
      // named exactly like `.default(sql`1.5`)`. A non-finite spelling is
      // named first (`non-finite-default:<text>`, the text twin of R25.11);
      // the scale and the non-integer guard then read the stripped text in
      // either order (their column sets are disjoint, as in the literal
      // branch); a text that is STILL not one bare number literal is named
      // `non-bare-sql-default:<the rendered text>` — the gate cannot vouch
      // for a cast, a function call, arithmetic or a quoted string. ONLY the
      // text of a pg column that declares a scale or is an integer type is
      // read; on every other column type a SQL default stays compared by the
      // structural renderer alone.
      //
      // Round 26, part 2 / R26.2: then the SQLITE side, read on its own
      // whatever the pg column's type — a SQL default on a ROWID ALIAS is
      // named `rowid-alias-default:<bare text>`, and only when no pg guard
      // named the text (never twice).
      const failuresBefore = renderFailures.length;
      renderCtx = { table, surface: `defaultExpr:${name}` };
      safeIdentity(() => {
        const scale = pgDeclaredNumericScale(pg);
        const integerColumn = pgIsIntegerColumn(pg);
        const alias = sqliteIsRowidAlias(lite, sqliteConfig);
        // Neither a guarded pg column nor a rowid alias: not examined.
        if (scale === undefined && !integerColumn && !alias) return '';
        let reason: string | undefined;
        if (scale !== undefined || integerColumn) {
          // drizzle-kit's own branch (`bin.cjs:17022-17023`): a BRANDED `SQL`.
          if (!safeIs(pg.default, SQL)) return '';
          // The lexer ignores the whitespace around a token.
          const text = pgKitSqlDefaultDdl(pg).trim();
          const bare = stripOuterParens(text);
          reason =
            nonFiniteDefaultTextReason(bare) ??
            (scale === undefined
              ? undefined
              : defaultExceedsScaleReason(bare, scale)) ??
            pgNonIntegerTextReason(pg, bare) ??
            nonBareSqlDefaultReason(bare, text);
        }
        if (reason === undefined && alias) {
          reason = sqliteRowidAliasSqlReason(
            lite,
            sqliteConfig,
            stripOuterParens(sqliteKitSqlDefaultDdl(lite).trim())
          );
        }
        if (reason !== undefined) throw new SqlIdentityError(reason);
        return '';
      });
      renderCtx = { table, surface: `default:${name}` };
      const exprFailed = renderFailures.length !== failuresBefore;
      if (
        exprFailed ||
        pgFacets.db !== liteFacets.db ||
        pgFacets.app !== liteFacets.app
      ) {
        drifts.push(
          makeDrift(
            table,
            `${name}.defaultExpr`,
            '',
            `db=${pgFacets.db};app=${pgFacets.app}`,
            `db=${liteFacets.db};app=${liteFacets.app}`
          )
        );
      }
    } else if (pgShape === 'app') {
      // Both sides use a `$defaultFn`. The STRUCTURED identity (both facets)
      // must match too — a shape-only comparison would accept `() => new Date()`
      // vs `() => new Date(0)`, and a generator-only comparison would MISS a
      // hidden database default behind the app generator. Keyed `.defaultFn`,
      // distinct from `.default` and `.defaultValue`. Today NO column has `app`
      // on both sides, so this emits 0 live drift lines.
      if (pgFacets.db !== liteFacets.db || pgFacets.app !== liteFacets.app) {
        drifts.push(
          makeDrift(
            table,
            `${name}.defaultFn`,
            '',
            `db=${pgFacets.db};app=${pgFacets.app}`,
            `db=${liteFacets.db};app=${liteFacets.app}`
          )
        );
      }
    }
    if (isAutoIncrement(pg) !== isAutoIncrement(lite)) {
      drifts.push(
        makeDrift(
          table,
          `${name}.autoIncrement`,
          '',
          String(isAutoIncrement(pg)),
          String(isAutoIncrement(lite))
        )
      );
    }
    // The CONTENT of the remaining automatic-value / value-constraint mechanisms.
    // A mechanism present on one side only is still a drift (identity `none` on
    // the other side); a mechanism present on BOTH sides is a drift when the two
    // configurations differ. This REPLACES the old presence-only check (one
    // drift surface per fact — see the `typeSig`/`dataType` note above).
    for (const [surface, identity] of [
      ['onUpdateFn', onUpdateIdentity],
      ['generated', generatedIdentity],
      ['generatedIdentity', generatedIdentityConfig],
    ] as const) {
      renderCtx = { table, surface: `${name}.${surface}` };
      const pgId = safeIdentity(() => identity(pg));
      const liteId = safeIdentity(() => identity(lite));
      if (pgId !== liteId) {
        drifts.push(makeDrift(table, `${name}.${surface}`, '', pgId, liteId));
      }
    }
  }

  // Round 25, §9 / R25.9: a pair with a duplicate constraint / index name is
  // REJECTED — no identity Set is ever built from a duplicated list. The column
  // surfaces above are still compared: a duplicate among constraints says
  // nothing about the columns.
  if (namesDuplicated) return drifts;

  renderCtx = { table, surface: 'unique' };
  compareSet(
    table,
    'unique',
    uniqueKeys(pgConfig),
    uniqueKeys(sqliteConfig),
    drifts
  );
  renderCtx = { table, surface: 'index' };
  compareSet(
    table,
    'index',
    nonUniqueIndexes(pgConfig),
    nonUniqueIndexes(sqliteConfig),
    drifts
  );
  renderCtx = { table, surface: 'fk' };
  compareSet(
    table,
    'fk',
    foreignKeys(pgConfig),
    foreignKeys(sqliteConfig),
    drifts
  );
  renderCtx = { table, surface: 'check' };
  compareSet(
    table,
    'check',
    checkKeys(pgConfig),
    checkKeys(sqliteConfig),
    drifts
  );
  renderCtx = { table, surface: 'primaryKey' };
  compareSet(
    table,
    'primaryKey',
    primaryKeyKeys(pgConfig),
    primaryKeyKeys(sqliteConfig),
    drifts
  );

  return drifts;
}

function compareSet(
  table: string,
  surface: string,
  pg: Set<string>,
  lite: Set<string>,
  drifts: Drift[]
): void {
  for (const key of [...new Set([...pg, ...lite])].sort()) {
    if (!pg.has(key) || !lite.has(key)) {
      drifts.push(
        makeDrift(
          table,
          surface,
          key,
          pg.has(key) ? 'present' : '<missing>',
          lite.has(key) ? 'present' : '<missing>'
        )
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Enumerate the real table pairs
// ---------------------------------------------------------------------------

function suffixBase(name: string): string | null {
  if (name.endsWith('Pg')) return name.slice(0, -2);
  if (name.endsWith('Sqlite')) return name.slice(0, -6);
  return null;
}

function realPairs(): Map<string, { pg: any; sqlite: any }> {
  const entries = Object.entries(schema) as [string, any][];
  const pg = new Map<string, any>();
  const lite = new Map<string, any>();
  for (const [name, value] of entries) {
    const base = suffixBase(name);
    if (base === null) continue;
    if (name.endsWith('Pg')) pg.set(base, value);
    else lite.set(base, value);
  }
  const pairs = new Map<string, { pg: any; sqlite: any }>();
  for (const base of new Set([...pg.keys(), ...lite.keys()])) {
    pairs.set(base, { pg: pg.get(base), sqlite: lite.get(base) });
  }
  return pairs;
}

const EXPECTED_PAIR_COUNT = 25;

// Tables targeted by a standalone `pgPolicy(...).link(table)` exported from any
// schema module. Such a policy enables RLS on its linked table without mutating
// the table's own config (policies stays empty, enableRLS stays false), so the
// comparator must consult this set. Today no policy is exported, so it is empty.
function linkedPolicyTables(): Set<unknown> {
  const out = new Set<unknown>();
  for (const mod of Object.values(SCHEMA_MODULES)) {
    for (const value of Object.values(mod)) {
      if (is(value, PgPolicy)) {
        const linked = (value as any)._linkedTable;
        if (linked !== undefined && linked !== null) out.add(linked);
      }
    }
  }
  return out;
}

// Every Drizzle table object exported by every schema module (drizzle-kit
// discovers tables by `is(exportValue, Table)` across the whole directory glob,
// regardless of export name). Used to prove no orphan / no missing table.
function collectSchemaTables(): Set<unknown> {
  const out = new Set<unknown>();
  for (const mod of Object.values(SCHEMA_MODULES)) {
    for (const value of Object.values(mod)) {
      if (is(value, Table)) out.add(value);
    }
  }
  return out;
}

/**
 * FK TARGET-OBJECT IDENTITY (Round 22, §3 / R22.6): every live FK's referenced
 * object (`reference().foreignTable`) must be the SAME OBJECT (`===`) as a table
 * the schema registry exports (`collectSchemaTables()`). An FK that points at an
 * UNEXPORTED or same-named-but-different object (e.g. an inline
 * `pgTable('files', …)`) is a §8 hazard the token comparison alone cannot see:
 * the schema-qualified target name would match while the referenced OBJECT is a
 * different table. Returns ALL offenders (not just the first) as
 * `<table> -> <fkName> -> <targetUniqueName>` strings; the live census fails the
 * suite if the list is non-empty. Today there are 0 violations — this is a guard.
 */
function liveForeignTargetOffenders(
  tables: Iterable<unknown> = collectSchemaTables()
): string[] {
  // Build the exported-table sets PER DIALECT (Round 23, §12 / R23.12): a pg FK's
  // target must be in the PG set, a sqlite FK's target in the SQLITE set. A
  // cross-dialect target (a pg FK pointing at a sqlite table object, or vice
  // versa) is an offender — the old single UNION could not see that.
  const pgExported = new Set<unknown>();
  const sqliteExported = new Set<unknown>();
  for (const t of tables) {
    if (safeIs(t, PgTable)) pgExported.add(t);
    else if (safeIs(t, SQLiteTable)) sqliteExported.add(t);
  }
  const out: string[] = [];
  // Walk each dialect's tables with its OWN config reader and its OWN exported
  // set. A table whose config CANNOT be extracted is recorded as an offender
  // (fail closed) — never silently skipped (the old `continue`).
  const walk = (exported: Set<unknown>, readConfig: (t: any) => any): void => {
    for (const t of exported) {
      const tableName = getTableName(t as any);
      let cfg: any;
      try {
        cfg = readConfig(t as any);
      } catch {
        out.push(`${tableName} -> <config-extraction-failed>`);
        continue;
      }
      for (const fk of cfg.foreignKeys ?? []) {
        const ref = fk.reference();
        const target = ref.foreignTable;
        if (!exported.has(target)) {
          let targetName = '<unresolved>';
          try {
            targetName = getTableUniqueName(target);
          } catch {
            // leave the placeholder
          }
          out.push(
            `${tableName} -> ${foreignKeyName(fk, ref)} -> ${targetName}`
          );
        }
      }
    }
  };
  walk(pgExported, pgTableConfig);
  walk(sqliteExported, sqliteTableConfig);
  return out.sort();
}

/**
 * LIVE DUPLICATE-TABLE-NAME CENSUS (Round 25, §4 / R25.4): two DISTINCT
 * exported table objects of the SAME dialect with the same SQL name are an
 * offender — drizzle-kit would emit two `CREATE TABLE` statements for one
 * name. Brand-filtered by dialect (as `liveForeignTargetOffenders`): a pg
 * table and a sqlite table that share a SQL name are NOT duplicates of each
 * other (they are the two halves of a pair). Returns one `<dialect>.<name>`
 * entry per duplicated (dialect, name), sorted; the live census asserts [].
 *
 * Two refinements made while wiring it (Round 25 part 2):
 *   - DISTINCT OBJECTS ONLY: the same table object exported twice
 *     (`export const users = usersPg`) is ONE table, so a source that lists one
 *     object twice is not a duplicate.
 *   - The pg SQL name is SCHEMA-QUALIFIED: `pgSchema('audit').table('files')`
 *     and `public.files` are two names and two `CREATE TABLE`s, not one. The
 *     key is FRAMED so no `(schema, name)` pair can collide with another (the
 *     R23.11 rule for `getTableUniqueName`). SQLite has no schemas.
 */
function liveDuplicateTableNameOffenders(
  tables: Iterable<unknown> = collectSchemaTables()
): string[] {
  // The key's name component is the name the ENGINE compares (the stored
  // 63-byte name on pg — R26.8; the ASCII fold on SQLite — R25.10); the
  // spellings written under one key are kept apart, so an offender names them
  // AS WRITTEN (`Files,files`).
  const spellings = new Map<string, { dialect: string; names: Set<string> }>();
  const dups = new Set<string>();
  for (const t of new Set(tables)) {
    const dialect = safeIs(t, PgTable)
      ? 'pg'
      : safeIs(t, SQLiteTable)
        ? 'sqlite'
        : null;
    if (dialect === null) continue;
    const schema =
      dialect === 'pg'
        ? String((t as any)[(Table as any).Symbol.Schema] ?? 'public')
        : '';
    const name = getTableName(t as any);
    const key = frameParts(dialect, schema, duplicateKey(name, true, dialect));
    const known = spellings.get(key);
    if (known) {
      dups.add(key);
      known.names.add(name);
    } else {
      spellings.set(key, { dialect, names: new Set([name]) });
    }
  }
  return [...dups].sort().map((key) => {
    const [, schema] = unframeParts(key);
    const { dialect, names } = spellings.get(key)!;
    const written = [...names].sort().join(',');
    // The default pg schema prints as the bare name (the kept format).
    return schema === '' || schema === 'public'
      ? `${dialect}.${written}`
      : `${dialect}.${schema}.${written}`;
  });
}

/**
 * LIVE DUPLICATE INDEX-NAME CENSUS (Round 25, §9 / R25.9): namespace I is ONE
 * SCHEMA, so two DISTINCT exported table objects of the SAME dialect and the
 * SAME schema that use one index name are an offender even when each table is
 * clean by itself — "index names must be unique across all relations within
 * the same schema" (PostgreSQL, CREATE TABLE; see the block comment at
 * `duplicateMemberNames`). Built like `liveDuplicateTableNameOffenders`:
 * brand-filtered by dialect (a pg table and a sqlite table that share an index
 * name are the two halves of a pair, NOT duplicates), DISTINCT objects only,
 * and a FRAMED `(dialect, schema, name)` key — pg has schemas, SQLite has none.
 *
 * Every I member WITH A NAME counts, as the dialect's DDL names an index
 * (`MEMBER_NAMESPACE`, Round 26, part 2 / R26.5): on PostgreSQL a unique
 * constraint, a composite primary key and a column-level `.unique()` all
 * create an index under that name, alongside plain and unique indexes; on
 * SQLite a unique constraint and a column-level `.unique()` are WRITTEN
 * `CREATE UNIQUE INDEX `<name>``, and a composite primary key is written
 * WITHOUT its name and counts for nothing. An UNNAMED index contributes
 * nothing — drizzle-kit's pg loader derives its name from the table
 * (`<table>_<columns joined by _>_index`, drizzle-kit 0.31.11
 * `bin.cjs:16918-16920`, used at `:17160`; the sqlite loader of that version
 * leaves the name unset, `bin.cjs:18680`). The EMPTY index name is a NAME on
 * SQLite and no name on PostgreSQL, as the two loaders read it (R26.6). A
 * table whose config cannot be read is an offender too (fail closed, as
 * `liveForeignTargetOffenders` does).
 *
 * Round 26, part 3 / R26.9: every TABLE name is also a member of this same
 * namespace, filed under the same key as the index names (exact after
 * `pgIdentifier` on PostgreSQL; the ASCII fold on SQLite). An index is a
 * relation on PostgreSQL, so its name must differ from every relation of the
 * schema, tables included; on SQLite an index name must differ from every
 * table name, ignoring ASCII case. An index name that hits a table name is
 * therefore an offender naming that table, even when the index sits on the
 * very table bearing the name. Views, materialized views, sequences, enum
 * types, schemas and roles are NOT members — outside this slice (D29 (e)).
 *
 * Returns one `<dialect>.<name> -> <table>[, <table>]` per duplicated name
 * (the default pg schema prints as the bare name, the tables are sorted, the
 * empty name prints `<empty>`), the whole list sorted; the live census
 * asserts [].
 */
function liveDuplicateIndexNameOffenders(
  tables: Iterable<unknown> = collectSchemaTables()
): string[] {
  const out: string[] = [];
  // FRAMED `(dialect, schema, index name)` -> the DISTINCT table OBJECTS using it.
  const users = new Map<string, Set<unknown>>();
  // The spellings written under each key — `Foo` and `foo` under one SQLite
  // name (R25.10), so an offender names them AS WRITTEN.
  const spellings = new Map<string, Set<string>>();
  // R26.9: the TABLE objects (and spellings) filed under each key — a table
  // name is a member of the index namespace, so an index name equal to a
  // table name is an offender even on its own table.
  const relationObjects = new Map<string, Set<unknown>>();
  const relationSpellings = new Map<string, Set<string>>();
  for (const t of new Set(tables)) {
    const dialect = safeIs(t, PgTable)
      ? 'pg'
      : safeIs(t, SQLiteTable)
        ? 'sqlite'
        : null;
    if (dialect === null) continue;
    {
      const schema =
        dialect === 'pg'
          ? String((t as any)[(Table as any).Symbol.Schema] ?? 'public')
          : '';
      const tableName = getTableName(t as any);
      const key = frameParts(
        dialect,
        schema,
        duplicateKey(tableName, true, dialect)
      );
      if (!relationObjects.has(key)) relationObjects.set(key, new Set());
      if (!relationSpellings.has(key)) relationSpellings.set(key, new Set());
      relationObjects.get(key)!.add(t);
      relationSpellings.get(key)!.add(tableName);
    }
    let cfg: any;
    try {
      // One call per branch: the two readers are generic and cannot be called
      // as a union.
      cfg =
        dialect === 'pg'
          ? pgTableConfig(t as any)
          : sqliteTableConfig(t as any);
    } catch {
      out.push(
        `${dialect}.${getTableName(t as any)} -> <config-extraction-failed>`
      );
      continue;
    }
    const schema =
      dialect === 'pg'
        ? String((t as any)[(Table as any).Symbol.Schema] ?? 'public')
        : '';
    for (const m of tableMembers(cfg, dialect)) {
      if (m.name === undefined || !inNamespace(m, 'I')) continue;
      // The name the ENGINE compares: the stored 63-byte name on pg (R26.8);
      // on SQLite the ASCII fold of every name the dialect writes as an
      // index name (R25.10; Round 26 part 2 / R26.5).
      const key = frameParts(
        dialect,
        schema,
        duplicateKey(m.name, m.foldsInSqlite, dialect)
      );
      if (!users.has(key)) users.set(key, new Set<unknown>());
      if (!spellings.has(key)) spellings.set(key, new Set<string>());
      users.get(key)!.add(t);
      spellings.get(key)!.add(m.name);
    }
  }
  for (const [key, objects] of users) {
    const relations = relationObjects.get(key);
    const hitsTable = relations !== undefined && relations.size > 0;
    if (objects.size < 2 && !hitsTable) continue;
    const [dialect, schema] = unframeParts(key);
    const allSpellings = new Set([
      ...spellings.get(key)!,
      ...(relationSpellings.get(key) ?? []),
    ]);
    const name = [...allSpellings].sort().map(printedName).join(',');
    const owners = [
      ...new Set([
        ...[...objects].map((o) => getTableName(o as any)),
        ...[...(relations ?? [])].map((o) => getTableName(o as any)),
      ]),
    ].sort();
    const label =
      schema === '' || schema === 'public'
        ? `${dialect}.${name}`
        : `${dialect}.${schema}.${name}`;
    out.push(`${label} -> ${owners.join(', ')}`);
  }
  return out.sort();
}

/**
 * LIVE APP-GENERATOR BEHAVIOUR CENSUS (Round 23, §2 / R23.2; extended Round 24,
 * §2 / R24.3–R24.4): for every live table (both dialects) and every column that
 * carries an insert-time generator (`defaultFn`) OR an update-time generator
 * (`onUpdateFn`), run the approved BEHAVIOUR contract for its generator NAME and
 * record every offender as `<dialect>.<table>.<column>.<hook> <reason>` — the
 * hook is `defaultFn` or `onUpdateFn`, so the failing hook is reported BY NAME.
 * An UNMAPPED generator (whose `generatorName` raises `SqlIdentityError`) is
 * SKIPPED — it already fails the suite through the fail-closed control (R19.7);
 * skipping avoids a double report and keeps the throw from escaping. An APPROVED
 * name with NO behaviour contract is an OFFENDER (`no-contract`, R24.4) — a
 * source-map entry without a reviewed contract must fail, not be skipped. Only
 * the two APPROVED, reviewed generators (`now`, `uuid-v4-weak`) are ever
 * executed. Returns ALL offenders; the live census asserts the list is EMPTY.
 */
function liveAppGeneratorBehaviourOffenders(
  tables: Iterable<unknown> = collectSchemaTables()
): string[] {
  const out: string[] = [];
  // The two generator-bearing hooks, each with its OWN property name so the
  // offender string distinguishes the insert hook from the update hook.
  const HOOKS: ReadonlyArray<{
    prop: 'defaultFn' | 'onUpdateFn';
    label: string;
  }> = [
    { prop: 'defaultFn', label: 'defaultFn' },
    { prop: 'onUpdateFn', label: 'onUpdateFn' },
  ];
  const walk = (
    dialect: string,
    own: unknown[],
    readConfig: (t: any) => any
  ): void => {
    for (const t of own) {
      const tableName = getTableName(t as any);
      let cfg: any;
      try {
        cfg = readConfig(t as any);
      } catch {
        // Round 25, §7 / R25.7: a config that cannot be extracted is an
        // OFFENDER (fail closed, as `liveForeignTargetOffenders` does) — never
        // a silent skip.
        out.push(`${dialect}.${tableName} -> <config-extraction-failed>`);
        continue;
      }
      for (const c of cfg.columns ?? []) {
        for (const { prop, label } of HOOKS) {
          const fn = c?.[prop];
          if (typeof fn !== 'function') continue;
          let name: string;
          try {
            name = generatorName(fn);
          } catch (e) {
            if (e instanceof SqlIdentityError) continue; // unmapped -> skip
            throw e;
          }
          const contract = APP_GENERATOR_BEHAVIOUR[name];
          // Round 24, §2 / R24.4: an approved name with NO reviewed contract is
          // an OFFENDER, not a silent skip — adding a name to the source map
          // without a behaviour contract must fail.
          if (contract === undefined) {
            out.push(`${dialect}.${tableName}.${c.name}.${label} no-contract`);
            continue;
          }
          // Round 25, §7 / R25.7: a contract — or the generator inside it —
          // that THROWS is an offender naming its hook (`threw`), never an
          // exception that escapes the census without a name.
          let result: BehaviourResult;
          try {
            result = contract(fn);
          } catch {
            out.push(`${dialect}.${tableName}.${c.name}.${label} threw`);
            continue;
          }
          if (!result.ok)
            out.push(
              `${dialect}.${tableName}.${c.name}.${label} ${result.reason}`
            );
        }
      }
    }
  };
  // Round 25, §7 / R25.7: every table is sorted by dialect with a BRAND check
  // and read with its OWN config reader under its OWN label (as
  // `liveForeignTargetOffenders` does) — never by whichever reader happens not
  // to throw on a foreign table, and never under the other dialect's label.
  const pgTables: unknown[] = [];
  const sqliteTables: unknown[] = [];
  for (const t of tables) {
    if (safeIs(t, PgTable)) pgTables.push(t);
    else if (safeIs(t, SQLiteTable)) sqliteTables.push(t);
  }
  walk('pg', pgTables, pgTableConfig);
  walk('sqlite', sqliteTables, sqliteTableConfig);
  return out.sort();
}

// ---------------------------------------------------------------------------
// LIVE NULL-ORDERING CENSUS (Round 23, §13 / R23.13).
// ---------------------------------------------------------------------------
//
// The gate's sort-order NORMALISATION (indexAscTok / indexNullsTok) maps pg's
// materialised `{order:'asc',nulls:'last'}` and sqlite's absent config both to
// `default`, so the gate compares DEFINITIONS and reports NO drift (D8). But the
// two ENGINES default NULL placement differently:
//   - PostgreSQL: ASC -> NULLS LAST,  DESC -> NULLS FIRST
//   - SQLite:     ASC -> NULLS FIRST, DESC -> NULLS LAST
// The difference is OBSERVABLE only over a NULLABLE indexed column (a NOT NULL
// column can never be NULL). This census makes the D8 deferral auditable: for
// every pg index (unique or not), for every indexed column, compute pg's
// effective NULL placement (explicit `indexConfig.nulls`, else the engine
// default for its order) and sqlite's (the engine default for the same order),
// and record an offender when they differ AND the pg column is NULLABLE. The
// result is pinned to an EXACT set (index names + instance count) so a NEW
// nullable-column index trips the gate loudly.
const EXPECTED_NULLS_ORDERING_INDEXES: string[] = [
  'attachments.attachments_file_idx',
  'attachments.attachments_owner_idx',
  'audit_entries.idx_audit_entries_actor',
  'audit_entries.idx_audit_entries_community_created_at',
  'auth_throttle.auth_throttle_community_idx',
  'community_archive_custody.community_archive_custody_custodian_idx',
  'community_map_configs.community_map_configs_static_map_file_idx',
  'community_sovereignty_requests.community_sovereignty_requests_due_notice_idx',
  'export_jobs.export_jobs_requested_by_created_idx',
  'files.files_community_idx',
  'files.files_storage_key_idx',
  'files.files_user_idx',
  'import_manifests.import_manifests_created_by_idx',
  'import_manifests.import_manifests_status_committed_at_idx',
  'login_codes.login_codes_community_idx',
  'places.places_community_coordinates_idx',
  'places.places_photo_url_idx',
  'speakers.speakers_bio_audio_url_idx',
  'speakers.speakers_cultural_role_idx',
  'stories.stories_audio_url_idx',
  'stories.stories_image_url_idx',
  'users.idx_users_community_email',
  'users.idx_users_reset_password_token',
  'users.users_community_email_normalized_unique',
  'users.users_email_normalized_idx',
  'users.users_null_community_email_normalized_unique',
  'users.users_username_normalized_unique',
];
const EXPECTED_NULLS_ORDERING_INSTANCE_COUNT = 34;

/**
 * The effective NULL placement for a pg index column: the explicit
 * `indexConfig.nulls` when set, else pg's engine default for its order
 * (`asc` -> `last`, `desc` -> `first`). Returns `undefined` for a non-column.
 */
function pgEffectiveNulls(col: any): 'first' | 'last' | undefined {
  if (typeof col?.name !== 'string') return undefined;
  const cfg = col.indexConfig;
  const order = cfg?.order === 'desc' ? 'desc' : 'asc';
  const explicit = cfg?.nulls;
  if (explicit === 'first' || explicit === 'last') return explicit;
  return order === 'asc' ? 'last' : 'first';
}

/** SQLite's engine default NULL placement for the same order. */
function sqliteEffectiveNulls(col: any): 'first' | 'last' | undefined {
  if (typeof col?.name !== 'string') return undefined;
  const order = col?.indexConfig?.order === 'desc' ? 'desc' : 'asc';
  return order === 'asc' ? 'first' : 'last';
}

/**
 * Every observable NULL-ordering difference over the LIVE pg schema, as
 * `<table>.<index> [<column>]` strings (ALL offenders, sorted). A difference is
 * observable only when the pg column is NULLABLE. Today this is exactly 34
 * instances across 27 indexes (see EXPECTED_NULLS_ORDERING_*).
 */
function liveNullsOrderingOffenders(
  tables: Iterable<unknown> = collectSchemaTables()
): string[] {
  const out: string[] = [];
  for (const t of tables) {
    if (!safeIs(t, PgTable)) continue;
    let cfg: any;
    try {
      cfg = pgTableConfig(t as any);
    } catch {
      continue;
    }
    const tableName = cfg.name;
    // Round 25, §4 / R25.4: `colByName` is name-keyed and last-write-wins.
    // Refuse a duplicate physical name rather than read the NULLABILITY of the
    // wrong column.
    assertUniqueColumnNames('pg', tableName, cfg.columns);
    const colByName = new Map<string, any>(
      (cfg.columns as any[]).map((c: any) => [c.name, c])
    );
    for (const idx of cfg.indexes ?? []) {
      const ic = idx.config;
      const idxName = indexName(ic.name);
      for (const col of ic.columns ?? []) {
        if (typeof col?.name !== 'string') continue;
        const pgNulls = pgEffectiveNulls(col);
        const liteNulls = sqliteEffectiveNulls(col);
        if (pgNulls === undefined || pgNulls === liteNulls) continue;
        const realCol = colByName.get(col.name);
        if (realCol?.notNull === true) continue; // NOT NULL -> not observable
        out.push(`${tableName}.${idxName} [${col.name}]`);
      }
    }
  }
  return out.sort();
}

// ---------------------------------------------------------------------------
// R17 BLOCKER B: non-table DDL objects are INVISIBLE to the table-coverage
// control no more. drizzle-kit collects pg enums / tables / sequences / roles /
// policies / views / matviews and sqlite tables / views from the SAME directory
// glob, but `collectSchemaTables()` only sees `Table`. A one-sided DDL object
// (a view, a matview, a pg enum, a sequence, a schema, a role, an unlinked
// policy) is a §8 violation the coverage control never saw. This classifier
// walks EVERY export of EVERY schema module and NAMES each offender + its kind,
// listing ALL offenders (not just the first). Detection uses the exported
// runtime classes / `isPgEnum` (verified at runtime on drizzle-orm 0.45.4).
// ---------------------------------------------------------------------------
type NonTableDdlKind =
  | 'pgView'
  | 'pgMatView'
  | 'sqliteView'
  | 'pgEnum'
  | 'pgSequence'
  | 'pgSchema'
  | 'pgRole'
  | 'unlinkedPolicy';

interface NonTableDdlOffender {
  module: string;
  exportName: string;
  kind: NonTableDdlKind;
}

/** Classify one export value as a non-table DDL kind, or `undefined`. */
function nonTableDdlKind(value: unknown): NonTableDdlKind | undefined {
  if (is(value, Table)) return undefined;
  if (is(value, PgView)) return 'pgView';
  if (is(value, PgMaterializedView)) return 'pgMatView';
  if (is(value, SQLiteView)) return 'sqliteView';
  if (isPgEnum(value)) return 'pgEnum';
  if (is(value, PgSequence)) return 'pgSequence';
  if (is(value, PgSchema)) return 'pgSchema';
  if (is(value, PgRole)) return 'pgRole';
  if (is(value, PgPolicy)) {
    // A policy linked to a table is fine (the RLS control handles it); an
    // UNLINKED policy is one-sided DDL.
    const linked = (value as any)._linkedTable;
    return linked === undefined || linked === null
      ? 'unlinkedPolicy'
      : undefined;
  }
  return undefined;
}

/**
 * All non-table DDL offenders across an iterable of exports (named + typed).
 *
 * Accepts either:
 *   - a raw value (module / exportName blank),
 *   - a `[exportName, value]` pair (a synthetic control naming its export), or
 *   - a `[module, exportName, value]` triple (the live control, which names the
 *     module too).
 *
 * The `module` is carried through so a failure message names every offender's
 * module + export name + kind (Round 18, §5).
 */
function nonTableDdlOffenders(
  values: Iterable<unknown>
): NonTableDdlOffender[] {
  const out: NonTableDdlOffender[] = [];
  for (const entry of values) {
    let module = '';
    let exportName = '';
    let value: unknown;
    if (Array.isArray(entry)) {
      if (entry.length >= 3) {
        // [module, exportName, value]
        module = typeof entry[0] === 'string' ? entry[0] : '';
        exportName = typeof entry[1] === 'string' ? entry[1] : '';
        value = entry[2];
      } else {
        // [exportName, value]
        exportName = typeof entry[0] === 'string' ? entry[0] : '';
        value = entry[1];
      }
    } else {
      value = entry;
    }
    const kind = nonTableDdlKind(value);
    if (kind) out.push({ module, exportName, kind });
  }
  return out;
}

/**
 * The live non-table DDL offenders, DEDUPLICATED by object identity (Round 18,
 * §5). `SCHEMA_MODULES` contains BOTH a module and `index.ts` (which re-exports
 * the modules' exports), so ONE object exported from a module and re-exported
 * from `index.ts` is ONE offender — the FIRST module + export name is reported.
 * Returns the named offender list (empty == no live non-table DDL) plus the
 * per-kind COUNTS computed from the DEDUPLICATED list (so one view is
 * `pgView: 1`, never `pgView: 2`).
 */
function classifyNonTableDdl(): {
  offenders: NonTableDdlOffender[];
  counts: Record<NonTableDdlKind, number>;
} {
  const counts: Record<NonTableDdlKind, number> = {
    pgView: 0,
    pgMatView: 0,
    sqliteView: 0,
    pgEnum: 0,
    pgSequence: 0,
    pgSchema: 0,
    pgRole: 0,
    unlinkedPolicy: 0,
  };
  const seen = new Set<unknown>();
  const offenders: NonTableDdlOffender[] = [];
  for (const [moduleName, mod] of Object.entries(SCHEMA_MODULES)) {
    for (const [exportName, value] of Object.entries(mod)) {
      const kind = nonTableDdlKind(value);
      if (!kind) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      offenders.push({ module: moduleName, exportName, kind });
      counts[kind]++;
    }
  }
  return { offenders, counts };
}

// The actual `.ts` filenames in src/db/schema/, read at runtime. The package is
// ESM (`"type": "module"`) so `import.meta.url` is valid and `fileURLToPath`
// resolves the directory relative to THIS file (tests/db/).
function schemaDirListing(): string[] {
  const dir = fileURLToPath(new URL('../../src/db/schema/', import.meta.url));
  return readdirSync(dir)
    .filter((f) => f.endsWith('.ts'))
    .sort();
}

function collectRealDrifts(): Drift[] {
  const pairs = realPairs();
  const linked = linkedPolicyTables();
  const drifts: Drift[] = [];
  for (const [base, { pg, sqlite }] of pairs) {
    if (!pg || !sqlite) {
      drifts.push(
        makeDrift(
          base,
          'pair',
          'presence',
          pg ? 'present' : '<missing>',
          sqlite ? 'present' : '<missing>'
        )
      );
      continue;
    }
    drifts.push(
      ...comparePair(
        base,
        pgTableConfig(pg),
        sqliteTableConfig(sqlite),
        linked,
        pg,
        sqlite
      )
    );
  }
  return drifts.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

// ---------------------------------------------------------------------------
// Known differences (pinned, justified, shrink-only)
// ---------------------------------------------------------------------------

interface KnownDifference {
  /** Stable identifier used in failure output. */
  id: string;
  reason: string;
  issue: string;
  /**
   * For a KEY-SET entry (one entry justifying a SET of drift keys, e.g. the 21
   * timestamp defaults): the exact keys this entry
   * accounts for. Staleness is then evaluated PER KEY, so fixing ONE key of the
   * set is reported by name even while the other keys keep the entry alive.
   * Omitted for single-drift entries, whose `id` IS the key.
   */
  keys?: Iterable<string>;
  /** True when this entry accounts for the given drift. */
  match: (drift: Drift) => boolean;
}

// Exactly the 21 `<table>.<created_at|updated_at>.default` keys that carry the
// pg `sqlExpr` vs sqlite `app` timestamp default today. An EXACT set, not a
// `^(.*)\.` wildcard: a NEW table's timestamp default difference must FAIL the
// gate, not be silently accepted. Shrink-only — adding a table to the schema
// without adding it here
// fails the gate until the entry is justified.
const TIMESTAMP_DEFAULT_KEYS = new Set<string>([
  'attachments.created_at.default',
  'auditEntries.created_at.default',
  'communities.created_at.default',
  'communities.updated_at.default',
  'communityMapConfigs.created_at.default',
  'communityMapConfigs.updated_at.default',
  'externalMediaLinks.created_at.default',
  'places.created_at.default',
  'places.updated_at.default',
  'speakers.created_at.default',
  'speakers.updated_at.default',
  'stories.created_at.default',
  'stories.updated_at.default',
  'storyPlaces.created_at.default',
  'storyPlaces.updated_at.default',
  'storySpeakers.created_at.default',
  'storySpeakers.updated_at.default',
  'themes.created_at.default',
  'themes.updated_at.default',
  'users.created_at.default',
  'users.updated_at.default',
]);

const timestampDefaultRule = (drift: Drift): boolean => {
  // pg `.defaultNow()` (SQL now()) vs sqlite `$defaultFn(() => new Date())` on a
  // timestamp column: both produce "now" via the dialect-appropriate mechanism.
  // The key set is EXACT (see TIMESTAMP_DEFAULT_KEYS); the `\.default$` anchor
  // means a literal-VALUE drift (now keyed `.defaultValue`) can never match it,
  // and the line regex pins the shape pair (sqlExpr vs app) as a second guard.
  if (!TIMESTAMP_DEFAULT_KEYS.has(drift.key)) return false;
  return /pg=sqlExpr sqlite=app$/.test(drift.line);
};

// Exactly the five UUID columns whose pg type is `uuid` and sqlite type is
// `text`. The pair `PgUUID <=> SQLiteText` is justified ONLY here: PostgreSQL
// rejects a non-UUID string with 22P02 and lowercases its input, while SQLite
// accepts arbitrary text. An EXACT set — a NEW column adopting the pair FAILS
// the gate. Keys are `<tableBase>.<sqlColumnName>.typeSig` (SQL column name).
const UUID_TYPED_COLUMNS = new Set<string>([
  'files.id.typeSig',
  'attachments.file_id.typeSig',
  'communityMedia.file_id.typeSig',
  'communityMapConfigs.static_map_file_id.typeSig',
  'importManifests.source_file_id.typeSig',
]);

// Exactly the six themes coordinate columns whose pg type is numeric(10,6) and
// sqlite type is `real`. Justified ONLY here because
// ThemesRepository.roundCoordinate() rounds every write to 6 decimals on both
// backends; PlacesRepository has no such helper. An EXACT set — a NEW column
// adopting the pair FAILS the gate.
const THEMES_COORDINATE_COLUMNS = new Set<string>([
  'themes.center_lat.typeSig',
  'themes.center_long.typeSig',
  'themes.sw_boundary_lat.typeSig',
  'themes.sw_boundary_long.typeSig',
  'themes.ne_boundary_lat.typeSig',
  'themes.ne_boundary_long.typeSig',
]);

// Exactly the two `files` JSON columns whose pg type is `jsonb` and sqlite
// type is the tolerant custom `text` type (#192 slice 2 as revised by the
// Greptile P1 review fix). The pair `PgJsonb <=> SQLiteCustomColumn` is
// justified ONLY here: the custom type's DDL is plain `text` (drizzle-kit
// generate emits no SQLite migration), but its driver mapping returns
// non-JSON legacy text as the raw string instead of throwing inside the
// mapping like `text({ mode: 'json' })` did. An EXACT set — a NEW column
// adopting the pair FAILS the gate.
const FILES_TOLERANT_JSON_COLUMNS = new Set<string>([
  'files.metadata.typeSig',
  'files.cultural_restrictions.typeSig',
]);

// ---------------------------------------------------------------------------
// TOTAL type-pair MEMBERSHIP pin (one entry per real column, 302 total)
// ---------------------------------------------------------------------------
//
// The allowed-pair list above is a SET OF PAIRS, not a set of columns, so it
// cannot see a column move from one allowed pair to another allowed pair (the
// pair itself stays in the allowed set). The sharpest form of that blind spot:
// replacing pg `bigint('expires_at', { mode: 'number' })` with
// `pgInteger('expires_at')` on `sessions.expires_at` changes the column's pair
// from `PgBigInt53 <=> SQLiteInteger` to `PgInteger <=> SQLiteInteger` — BOTH
// pairs already occur elsewhere, so the observed pair set, the column count,
// the stale count and the drift count all stay the same and the gate stays
// GREEN, while PostgreSQL `integer` (int32) would reject present-day
// Unix-millisecond expiry values that SQLite `integer` (int64) accepts.
//
// This pin closes the CLASS, not just the integer family: it is a TOTAL
// function from every real column to the exact type-signature PAIR it
// currently uses, and the gate asserts the runtime-observed membership is
// EXACTLY this array (same strings, same order). A column may not move between
// ANY two pairs — widening OR narrowing — without a deliberate, reviewable
// edit here.
//
// Entry format: `<pair>|<tableBase>.<sqlColumnName>`, sorted. The pair string
// is exactly what the comparator builds (`${pgSig} <=> ${liteSig}`, spaces
// around `<=>`); the column part is the SQL column name (the same identity the
// drift key uses), NOT the JS property name. Covers ALL 302 columns — the eight
// allowed pairs AND the three unlisted column-conditional pairs — so it is
// total. (#192 slice 2 moved files.metadata and files.cultural_restrictions
// from the unlisted `PgJsonb <=> SQLiteText` pair to the allowed
// `PgJsonb <=> SQLiteTextJson` one; the Greptile P1 review fix then moved
// the same two columns from `SQLiteTextJson` to the unlisted
// `PgJsonb <=> SQLiteCustomColumn` pair — a tolerant custom `text` type
// with identical DDL whose driver mapping cannot throw on non-JSON legacy
// text. Both moves were reviewable edits here, no other column moved.)
//
// WIDTH CONTRACT (the truth this pin freezes per column):
//   - PostgreSQL `integer` is INT32 (max 2,147,483,647); PostgreSQL `bigint` is
//     INT64; SQLite `integer` is INT64 (SQLite has no narrower integer type).
//   - `PgInteger <=> SQLiteInteger` is therefore a WIDTH-MISMATCHED but
//     value-compatible pairing: safe ONLY for columns whose values fit in int32
//     (IDs, counters, small ordinals). It is NOT safe for a millisecond
//     timestamp or a byte count.
//   - `PgBigInt53 <=> SQLiteInteger` is the WIDTH-EXACT pairing (int64 <-> int64)
//     and is what every millisecond-timestamp and byte-size column uses.
//   - The pin freezes, per column, which of the two widths PostgreSQL may use.
//     Changing a column's pg integer width is a DELIBERATE act: it requires
//     updating this pin (and re-justifying the width against the column range).
const EXPECTED_TYPE_PAIR_MEMBERSHIP: string[] = [
  'PgBigInt53 <=> SQLiteInteger|authThrottle.blocked_until',
  'PgBigInt53 <=> SQLiteInteger|authThrottle.window_started_at',
  'PgBigInt53 <=> SQLiteInteger|claimTokens.consumed_at',
  'PgBigInt53 <=> SQLiteInteger|claimTokens.created_at',
  'PgBigInt53 <=> SQLiteInteger|claimTokens.expires_at',
  'PgBigInt53 <=> SQLiteInteger|claimTokens.superseded_at',
  'PgBigInt53 <=> SQLiteInteger|communities.deprovisioned_at',
  'PgBigInt53 <=> SQLiteInteger|communityArchiveCustody.created_at',
  'PgBigInt53 <=> SQLiteInteger|communityArchiveCustody.destroyed_at',
  'PgBigInt53 <=> SQLiteInteger|communityArchiveCustody.retention_until',
  'PgBigInt53 <=> SQLiteInteger|communityArchiveCustody.updated_at',
  'PgBigInt53 <=> SQLiteInteger|communitySovereigntyRequests.cancelled_at',
  'PgBigInt53 <=> SQLiteInteger|communitySovereigntyRequests.completed_at',
  'PgBigInt53 <=> SQLiteInteger|communitySovereigntyRequests.effective_at',
  'PgBigInt53 <=> SQLiteInteger|communitySovereigntyRequests.notice_ends_at',
  'PgBigInt53 <=> SQLiteInteger|communitySovereigntyRequests.requested_at',
  'PgBigInt53 <=> SQLiteInteger|communitySovereigntyRequests.updated_at',
  'PgBigInt53 <=> SQLiteInteger|communityStewards.designated_at',
  'PgBigInt53 <=> SQLiteInteger|communityStewards.updated_at',
  'PgBigInt53 <=> SQLiteInteger|exportJobs.cleaned_up_at',
  'PgBigInt53 <=> SQLiteInteger|exportJobs.completed_at',
  'PgBigInt53 <=> SQLiteInteger|exportJobs.created_at',
  'PgBigInt53 <=> SQLiteInteger|exportJobs.expires_at',
  'PgBigInt53 <=> SQLiteInteger|exportJobs.manifest_byte_size',
  'PgBigInt53 <=> SQLiteInteger|exportJobs.zip_byte_size',
  'PgBigInt53 <=> SQLiteInteger|exportTokens.created_at',
  'PgBigInt53 <=> SQLiteInteger|exportTokens.downloaded_at',
  'PgBigInt53 <=> SQLiteInteger|exportTokens.expires_at',
  'PgBigInt53 <=> SQLiteInteger|files.byte_size',
  'PgBigInt53 <=> SQLiteInteger|files.size',
  'PgBigInt53 <=> SQLiteInteger|importManifests.committed_at',
  'PgBigInt53 <=> SQLiteInteger|importManifests.created_at',
  'PgBigInt53 <=> SQLiteInteger|installationBootstrap.completed_at',
  'PgBigInt53 <=> SQLiteInteger|loginCodes.created_at',
  'PgBigInt53 <=> SQLiteInteger|loginCodes.expires_at',
  'PgBigInt53 <=> SQLiteInteger|loginCodes.superseded_at',
  'PgBigInt53 <=> SQLiteInteger|loginCodes.used_at',
  'PgBigInt53 <=> SQLiteInteger|sessions.absolute_expires_at',
  'PgBigInt53 <=> SQLiteInteger|sessions.admin_code_step_up_expires_at',
  'PgBigInt53 <=> SQLiteInteger|sessions.created_at',
  'PgBigInt53 <=> SQLiteInteger|sessions.expires_at',
  'PgBigInt53 <=> SQLiteInteger|sessions.idle_expires_at',
  'PgBigInt53 <=> SQLiteInteger|sessions.last_seen_at',
  'PgBigInt53 <=> SQLiteInteger|sessions.revoked_at',
  'PgBigInt53 <=> SQLiteInteger|themes.community_id',
  'PgBoolean <=> SQLiteBoolean|communities.beta',
  'PgBoolean <=> SQLiteBoolean|communities.is_active',
  'PgBoolean <=> SQLiteBoolean|communities.public_stories',
  'PgBoolean <=> SQLiteBoolean|communityMapConfigs.expose_mapbox_credentials',
  'PgBoolean <=> SQLiteBoolean|communityMapConfigs.mapbox_3d',
  'PgBoolean <=> SQLiteBoolean|communityMapConfigs.three_dimensional',
  'PgBoolean <=> SQLiteBoolean|files.is_active',
  'PgBoolean <=> SQLiteBoolean|places.is_restricted',
  'PgBoolean <=> SQLiteBoolean|speakers.elder_status',
  'PgBoolean <=> SQLiteBoolean|speakers.is_active',
  'PgBoolean <=> SQLiteBoolean|stories.is_restricted',
  'PgBoolean <=> SQLiteBoolean|themes.active',
  'PgBoolean <=> SQLiteBoolean|users.is_active',
  'PgDoublePrecision <=> SQLiteReal|communityMapConfigs.bearing',
  'PgDoublePrecision <=> SQLiteReal|communityMapConfigs.center_latitude',
  'PgDoublePrecision <=> SQLiteReal|communityMapConfigs.center_longitude',
  'PgDoublePrecision <=> SQLiteReal|communityMapConfigs.north_east_latitude',
  'PgDoublePrecision <=> SQLiteReal|communityMapConfigs.north_east_longitude',
  'PgDoublePrecision <=> SQLiteReal|communityMapConfigs.pitch',
  'PgDoublePrecision <=> SQLiteReal|communityMapConfigs.south_west_latitude',
  'PgDoublePrecision <=> SQLiteReal|communityMapConfigs.south_west_longitude',
  'PgDoublePrecision <=> SQLiteReal|communityMapConfigs.zoom',
  'PgDoublePrecision <=> SQLiteReal|places.latitude',
  'PgDoublePrecision <=> SQLiteReal|places.longitude',
  'PgInteger <=> SQLiteInteger|attachments.attachable_id',
  'PgInteger <=> SQLiteInteger|attachments.community_id',
  'PgInteger <=> SQLiteInteger|attachments.file_size',
  'PgInteger <=> SQLiteInteger|attachments.ordinal',
  'PgInteger <=> SQLiteInteger|attachments.owner_id',
  'PgInteger <=> SQLiteInteger|auditEntries.actor_id',
  'PgInteger <=> SQLiteInteger|auditEntries.community_id',
  'PgInteger <=> SQLiteInteger|authThrottle.community_id',
  'PgInteger <=> SQLiteInteger|authThrottle.failures',
  'PgInteger <=> SQLiteInteger|claimTokens.community_id',
  'PgInteger <=> SQLiteInteger|claimTokens.consumed_by',
  'PgInteger <=> SQLiteInteger|claimTokens.issued_by',
  'PgInteger <=> SQLiteInteger|communityArchiveCustody.community_id',
  'PgInteger <=> SQLiteInteger|communityArchiveCustody.custodian_user_id',
  'PgInteger <=> SQLiteInteger|communityMapConfigs.community_id',
  'PgInteger <=> SQLiteInteger|communityMedia.community_id',
  'PgInteger <=> SQLiteInteger|communitySovereigntyRequests.cancelled_by',
  'PgInteger <=> SQLiteInteger|communitySovereigntyRequests.community_id',
  'PgInteger <=> SQLiteInteger|communitySovereigntyRequests.initiated_by',
  'PgInteger <=> SQLiteInteger|communityStewards.community_id',
  'PgInteger <=> SQLiteInteger|communityStewards.designated_by',
  'PgInteger <=> SQLiteInteger|communityStewards.user_id',
  'PgInteger <=> SQLiteInteger|exportJobs.community_id',
  'PgInteger <=> SQLiteInteger|exportJobs.requested_by',
  'PgInteger <=> SQLiteInteger|exportTokens.community_id',
  'PgInteger <=> SQLiteInteger|exportTokens.requested_by',
  'PgInteger <=> SQLiteInteger|externalMediaLinks.community_id',
  'PgInteger <=> SQLiteInteger|externalMediaLinks.ordinal',
  'PgInteger <=> SQLiteInteger|externalMediaLinks.story_id',
  'PgInteger <=> SQLiteInteger|files.community_id',
  'PgInteger <=> SQLiteInteger|files.uploaded_by',
  'PgInteger <=> SQLiteInteger|importManifests.community_id',
  'PgInteger <=> SQLiteInteger|importManifests.created_by',
  'PgInteger <=> SQLiteInteger|importManifests.row_count',
  'PgInteger <=> SQLiteInteger|installationBootstrap.admin_user_id',
  'PgInteger <=> SQLiteInteger|installationBootstrap.community_id',
  'PgInteger <=> SQLiteInteger|installationBootstrap.id',
  'PgInteger <=> SQLiteInteger|loginCodes.community_id',
  'PgInteger <=> SQLiteInteger|loginCodes.created_by',
  'PgInteger <=> SQLiteInteger|loginCodes.user_id',
  'PgInteger <=> SQLiteInteger|places.community_id',
  'PgInteger <=> SQLiteInteger|sessions.revoked_by',
  'PgInteger <=> SQLiteInteger|sessions.user_id',
  'PgInteger <=> SQLiteInteger|speakers.birth_year',
  'PgInteger <=> SQLiteInteger|speakers.birthplace_id',
  'PgInteger <=> SQLiteInteger|speakers.community_id',
  'PgInteger <=> SQLiteInteger|stories.community_id',
  'PgInteger <=> SQLiteInteger|stories.created_by',
  'PgInteger <=> SQLiteInteger|stories.interview_location_id',
  'PgInteger <=> SQLiteInteger|stories.interviewer_id',
  'PgInteger <=> SQLiteInteger|storyPlaces.community_id',
  'PgInteger <=> SQLiteInteger|storyPlaces.place_id',
  'PgInteger <=> SQLiteInteger|storyPlaces.sort_order',
  'PgInteger <=> SQLiteInteger|storyPlaces.story_id',
  'PgInteger <=> SQLiteInteger|storySpeakers.community_id',
  'PgInteger <=> SQLiteInteger|storySpeakers.sort_order',
  'PgInteger <=> SQLiteInteger|storySpeakers.speaker_id',
  'PgInteger <=> SQLiteInteger|storySpeakers.story_id',
  'PgInteger <=> SQLiteInteger|users.community_id',
  'PgInteger <=> SQLiteInteger|users.sign_in_count',
  'PgJsonb <=> SQLiteCustomColumn|files.cultural_restrictions',
  'PgJsonb <=> SQLiteCustomColumn|files.metadata',
  'PgJsonb <=> SQLiteTextJson|auditEntries.resource_ids',
  'PgJsonb <=> SQLiteTextJson|importManifests.mappings',
  'PgJsonb <=> SQLiteTextJson|importManifests.normalized_rows',
  'PgJsonb <=> SQLiteTextJson|importManifests.result_summary',
  'PgJsonb <=> SQLiteTextJson|importManifests.row_errors',
  'PgJsonb <=> SQLiteTextJson|importManifests.staged_file_ids',
  'PgJsonb <=> SQLiteTextJson|places.media_urls',
  'PgJsonb <=> SQLiteTextJson|stories.media_urls',
  'PgJsonb <=> SQLiteTextJson|stories.tags',
  'PgNumericNumber:numeric(10,6) <=> SQLiteReal|themes.center_lat',
  'PgNumericNumber:numeric(10,6) <=> SQLiteReal|themes.center_long',
  'PgNumericNumber:numeric(10,6) <=> SQLiteReal|themes.ne_boundary_lat',
  'PgNumericNumber:numeric(10,6) <=> SQLiteReal|themes.ne_boundary_long',
  'PgNumericNumber:numeric(10,6) <=> SQLiteReal|themes.sw_boundary_lat',
  'PgNumericNumber:numeric(10,6) <=> SQLiteReal|themes.sw_boundary_long',
  'PgSerial <=> SQLiteInteger|attachments.id',
  'PgSerial <=> SQLiteInteger|auditEntries.id',
  'PgSerial <=> SQLiteInteger|claimTokens.id',
  'PgSerial <=> SQLiteInteger|communities.id',
  'PgSerial <=> SQLiteInteger|exportTokens.id',
  'PgSerial <=> SQLiteInteger|externalMediaLinks.id',
  'PgSerial <=> SQLiteInteger|importManifests.id',
  'PgSerial <=> SQLiteInteger|loginCodes.id',
  'PgSerial <=> SQLiteInteger|places.id',
  'PgSerial <=> SQLiteInteger|speakers.id',
  'PgSerial <=> SQLiteInteger|stories.id',
  'PgSerial <=> SQLiteInteger|storyPlaces.id',
  'PgSerial <=> SQLiteInteger|storySpeakers.id',
  'PgSerial <=> SQLiteInteger|themes.id',
  'PgSerial <=> SQLiteInteger|users.id',
  'PgText <=> SQLiteText|attachments.attachable_type',
  'PgText <=> SQLiteText|attachments.content_type',
  'PgText <=> SQLiteText|attachments.filename',
  'PgText <=> SQLiteText|attachments.owner_type',
  'PgText <=> SQLiteText|attachments.role',
  'PgText <=> SQLiteText|attachments.url',
  'PgText <=> SQLiteText|auditEntries.action',
  'PgText <=> SQLiteText|auditEntries.ip_address',
  'PgText <=> SQLiteText|auditEntries.outcome',
  'PgText <=> SQLiteText|auditEntries.resource_type',
  'PgText <=> SQLiteText|auditEntries.user_agent',
  'PgText <=> SQLiteText|authThrottle.key',
  'PgText <=> SQLiteText|authThrottle.kind',
  'PgText <=> SQLiteText|claimTokens.token_hash',
  'PgText <=> SQLiteText|communities.country',
  'PgText <=> SQLiteText|communities.cultural_settings',
  'PgText <=> SQLiteText|communities.description',
  'PgText <=> SQLiteText|communities.description_plain',
  'PgText <=> SQLiteText|communities.locale',
  'PgText <=> SQLiteText|communities.name',
  'PgText <=> SQLiteText|communities.slug',
  'PgText <=> SQLiteText|communityArchiveCustody.custodian_type',
  'PgText <=> SQLiteText|communityArchiveCustody.destruction_attestation_ref',
  'PgText <=> SQLiteText|communityArchiveCustody.status',
  'PgText <=> SQLiteText|communityMapConfigs.basemap_style',
  'PgText <=> SQLiteText|communityMapConfigs.mapbox_access_token',
  'PgText <=> SQLiteText|communityMapConfigs.mapbox_style_url',
  'PgText <=> SQLiteText|communityMapConfigs.projection',
  'PgText <=> SQLiteText|communityMapConfigs.protomaps_api_key',
  'PgText <=> SQLiteText|communityMapConfigs.protomaps_basemap_style',
  'PgText <=> SQLiteText|communityMapConfigs.style_url',
  'PgText <=> SQLiteText|communityMedia.kind',
  'PgText <=> SQLiteText|communitySovereigntyRequests.id',
  'PgText <=> SQLiteText|communitySovereigntyRequests.initiated_by_role',
  'PgText <=> SQLiteText|communitySovereigntyRequests.kind',
  'PgText <=> SQLiteText|communitySovereigntyRequests.state',
  'PgText <=> SQLiteText|exportJobs.id',
  'PgText <=> SQLiteText|exportJobs.manifest_checksum',
  'PgText <=> SQLiteText|exportJobs.manifest_storage_key',
  'PgText <=> SQLiteText|exportJobs.status',
  'PgText <=> SQLiteText|exportJobs.zip_checksum',
  'PgText <=> SQLiteText|exportJobs.zip_storage_key',
  'PgText <=> SQLiteText|exportJobs.zip_upload_id',
  'PgText <=> SQLiteText|exportTokens.artifact',
  'PgText <=> SQLiteText|exportTokens.job_id',
  'PgText <=> SQLiteText|exportTokens.token_hash',
  'PgText <=> SQLiteText|externalMediaLinks.url',
  'PgText <=> SQLiteText|files.checksum',
  'PgText <=> SQLiteText|files.filename',
  'PgText <=> SQLiteText|files.mime_type',
  'PgText <=> SQLiteText|files.original_name',
  'PgText <=> SQLiteText|files.path',
  'PgText <=> SQLiteText|files.storage_key',
  'PgText <=> SQLiteText|files.url',
  'PgText <=> SQLiteText|importManifests.kind',
  'PgText <=> SQLiteText|importManifests.source_file_name',
  'PgText <=> SQLiteText|importManifests.status',
  'PgText <=> SQLiteText|installationBootstrap.setup_id',
  'PgText <=> SQLiteText|loginCodes.code_hash',
  'PgText <=> SQLiteText|loginCodes.purpose',
  'PgText <=> SQLiteText|places.cultural_significance',
  'PgText <=> SQLiteText|places.description',
  'PgText <=> SQLiteText|places.description_plain',
  'PgText <=> SQLiteText|places.name',
  'PgText <=> SQLiteText|places.photo_url',
  'PgText <=> SQLiteText|places.region',
  'PgText <=> SQLiteText|places.type_of_place',
  'PgText <=> SQLiteText|sessions.id',
  'PgText <=> SQLiteText|sessions.kind',
  'PgText <=> SQLiteText|sessions.token_hash',
  'PgText <=> SQLiteText|speakers.affiliation',
  'PgText <=> SQLiteText|speakers.bio',
  'PgText <=> SQLiteText|speakers.bio_audio_url',
  'PgText <=> SQLiteText|speakers.birth_date',
  'PgText <=> SQLiteText|speakers.cultural_role',
  'PgText <=> SQLiteText|speakers.name',
  'PgText <=> SQLiteText|speakers.photo_url',
  'PgText <=> SQLiteText|stories.audio_url',
  'PgText <=> SQLiteText|stories.description',
  'PgText <=> SQLiteText|stories.description_plain',
  'PgText <=> SQLiteText|stories.image_url',
  'PgText <=> SQLiteText|stories.language',
  'PgText <=> SQLiteText|stories.privacy_level',
  'PgText <=> SQLiteText|stories.slug',
  'PgText <=> SQLiteText|stories.title',
  'PgText <=> SQLiteText|stories.topic',
  'PgText <=> SQLiteText|stories.topic_normalized',
  'PgText <=> SQLiteText|storyPlaces.cultural_context',
  'PgText <=> SQLiteText|storySpeakers.story_role',
  'PgText <=> SQLiteText|themes.description',
  'PgText <=> SQLiteText|themes.mapbox_access_token',
  'PgText <=> SQLiteText|themes.mapbox_style_url',
  'PgText <=> SQLiteText|themes.name',
  'PgText <=> SQLiteText|users.current_sign_in_ip',
  'PgText <=> SQLiteText|users.display_name',
  'PgText <=> SQLiteText|users.email',
  'PgText <=> SQLiteText|users.email_normalized',
  'PgText <=> SQLiteText|users.first_name',
  'PgText <=> SQLiteText|users.last_name',
  'PgText <=> SQLiteText|users.password_algorithm',
  'PgText <=> SQLiteText|users.password_hash',
  'PgText <=> SQLiteText|users.password_params',
  'PgText <=> SQLiteText|users.password_salt',
  'PgText <=> SQLiteText|users.password_verifier',
  'PgText <=> SQLiteText|users.reset_password_token',
  'PgText <=> SQLiteText|users.role',
  'PgText <=> SQLiteText|users.username',
  'PgText <=> SQLiteText|users.username_normalized',
  'PgUUID <=> SQLiteText|attachments.file_id',
  'PgUUID <=> SQLiteText|communityMapConfigs.static_map_file_id',
  'PgUUID <=> SQLiteText|communityMedia.file_id',
  'PgUUID <=> SQLiteText|files.id',
  'PgUUID <=> SQLiteText|importManifests.source_file_id',
  'ts(ms) <=> ts(ms)|attachments.created_at',
  'ts(ms) <=> ts(ms)|auditEntries.created_at',
  'ts(ms) <=> ts(ms)|communities.created_at',
  'ts(ms) <=> ts(ms)|communities.updated_at',
  'ts(ms) <=> ts(ms)|communityMapConfigs.created_at',
  'ts(ms) <=> ts(ms)|communityMapConfigs.updated_at',
  'ts(ms) <=> ts(ms)|externalMediaLinks.created_at',
  'ts(ms) <=> ts(ms)|files.created_at',
  'ts(ms) <=> ts(ms)|files.updated_at',
  'ts(ms) <=> ts(ms)|places.created_at',
  'ts(ms) <=> ts(ms)|places.updated_at',
  'ts(ms) <=> ts(ms)|speakers.created_at',
  'ts(ms) <=> ts(ms)|speakers.updated_at',
  'ts(ms) <=> ts(ms)|stories.created_at',
  'ts(ms) <=> ts(ms)|stories.date_interviewed',
  'ts(ms) <=> ts(ms)|stories.updated_at',
  'ts(ms) <=> ts(ms)|storyPlaces.created_at',
  'ts(ms) <=> ts(ms)|storyPlaces.updated_at',
  'ts(ms) <=> ts(ms)|storySpeakers.created_at',
  'ts(ms) <=> ts(ms)|storySpeakers.updated_at',
  'ts(ms) <=> ts(ms)|themes.created_at',
  'ts(ms) <=> ts(ms)|themes.updated_at',
  'ts(ms) <=> ts(ms)|users.created_at',
  'ts(ms) <=> ts(ms)|users.last_login_at',
  'ts(ms) <=> ts(ms)|users.last_sign_in_at',
  'ts(ms) <=> ts(ms)|users.remember_created_at',
  'ts(ms) <=> ts(ms)|users.reset_password_sent_at',
  'ts(ms) <=> ts(ms)|users.updated_at',
];

/**
 * The runtime membership, computed the SAME way the comparator builds a pair:
 * `${pgSig} <=> ${liteSig}|<tableBase>.<sqlColumnName>`, sorted. Kept as a
 * separate function (not inlined into the assertion) so the controls below can
 * reuse it and so the diff path is exercised independently of the pin.
 *
 * Round 25, §4 / R25.4 step 4: `pairs` defaults to today's source (the way
 * `liveAppGeneratorBehaviourOffenders(tables = …)` does) so a control can inject
 * a duplicate. A duplicate physical name on EITHER dialect throws BEFORE the
 * last-write-wins map is built — a pin must never silently shrink.
 */
function observedTypePairMembership(
  pairs: Map<string, { pg: any; sqlite: any }> = realPairs()
): string[] {
  const out: string[] = [];
  for (const [base, { pg, sqlite }] of pairs) {
    if (!pg || !sqlite) continue;
    assertUniqueColumnNames('pg', base, pgTableConfig(pg).columns);
    assertUniqueColumnNames('sqlite', base, sqliteTableConfig(sqlite).columns);
    const pgCols = new Map<string, any>(
      pgTableConfig(pg).columns.map((c: any) => [c.name, c])
    );
    for (const lite of sqliteTableConfig(sqlite).columns as any[]) {
      const p = pgCols.get(lite.name);
      if (!p) continue;
      const pair = `${pgTypeSignature(p)} <=> ${sqliteTypeSignature(lite)}`;
      out.push(`${pair}|${base}.${lite.name}`);
    }
  }
  return out.sort();
}

/**
 * A precise, name-the-difference report between the expected pin and an
 * observed membership. Dumping 302 strings is useless; this returns at most one
 * line per differing column:
 *   - in the pin but not observed -> `<col>: expected <pair>, observed <missing>`;
 *   - observed but not in the pin -> `<col>: not in the pin (observed <pair>)`;
 *   - in both, different pair    -> `<col>: expected <pair>, observed <pair>`.
 * The result is sorted (empty == the two are equal as sets AND as arrays).
 */
function diffTypePairMembership(
  expected: string[],
  observed: string[]
): string[] {
  const split = (e: string): [string, string] => {
    const i = e.indexOf('|');
    return [e.slice(i + 1), e.slice(0, i)];
  };
  // Round 25, §4 / R25.5: built through `uniqueKeyMap` — a repeated
  // `<table>.<column>` key must THROW, never keep only its last entry.
  const expMap = uniqueKeyMap('EXPECTED type-pair pin', expected.map(split));
  const obsMap = uniqueKeyMap(
    'observed type-pair membership',
    observed.map(split)
  );
  const cols = new Set([...expMap.keys(), ...obsMap.keys()]);
  const out: string[] = [];
  for (const col of [...cols].sort()) {
    const e = expMap.get(col);
    const o = obsMap.get(col);
    if (e === o) continue;
    if (e === undefined) out.push(`${col}: not in the pin (observed ${o})`);
    else if (o === undefined)
      out.push(`${col}: expected ${e}, observed <missing>`);
    else out.push(`${col}: expected ${e}, observed ${o}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// DEFAULT-GENERATOR membership pin (one entry per shape-differing column, 24)
// ---------------------------------------------------------------------------
//
// The 24 columns whose pg and sqlite default SHAPES differ are the ones where
// the allowlist exception SUBSTITUTES for a direct comparison (the two sides
// use DIFFERENT mechanisms, so `.default`/`.defaultValue` never compare them
// directly). The exception's justification ("both produce now") is only true if
// the actual generator is pinned — so this pin records, per column, the exact
// generator IDENTITY on each side:
//   `<tableBase>.<sqlColumnName>|pg=<generator identity>|sqlite=<generator identity>`
// sorted. The column part is the SQL column name (the same identity the drift
// key uses).
//
// WHY EXACTLY 24 and not all 53 defaulted columns: the 29 `literal <=> literal`
// columns are compared DIRECTLY by `.defaultValue`, so a one-sided change is
// already caught; a change on BOTH sides preserves cross-dialect parity, which
// is what this gate checks (the same is true of `notNull`, `enumValues`, …).
// The 24 are different in kind: their two sides are NEVER compared directly
// (the mechanisms differ), so the exception stands in for the comparison — and
// therefore the exception must pin the actual mechanisms its justification
// relies on.
//
// MECHANISM vs CONTENT: PostgreSQL's default is a DATABASE default (`now()`,
// `gen_random_uuid()`) while SQLite's is an APPLICATION default (`$defaultFn`);
// the two are different mechanisms by design, so they are never compared
// directly — which is exactly why each side's generator is pinned here. The
// `files.id` UUID generator is `Math.random()`-based (NOT a CSPRNG); the name
// `uuid-v4-weak` records that; the weakness is tracked separately and is NOT
// changed by this slice. Changing a default is a DELIBERATE act: it requires
// updating this pin.
//
// STRUCTURED (Round 13): each side records the TWO INDEPENDENT facets
// `{ db, app }` — the DATABASE default (`column.default`) and the APPLICATION
// generator (`column.defaultFn`) — not one mutually-exclusive string. This is
// what catches a hidden database default behind an app generator (which the
// primary `defaultShape()` cannot see). The array is compared by DEEP EQUALITY
// of the whole array (so ordering drift is caught too).
const EXPECTED_DEFAULT_GENERATORS: {
  col: string;
  pg: { db: string; app: string };
  sqlite: { db: string; app: string };
}[] = [
  {
    col: 'attachments.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'auditEntries.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'communities.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'communities.updated_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'communityMapConfigs.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'communityMapConfigs.updated_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'externalMediaLinks.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'files.created_at',
    pg: { db: 'none', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'files.id',
    pg: { db: 'sqlExpr:q:t:17:gen_random_uuid()', app: 'none' },
    sqlite: { db: 'none', app: 'app:uuid-v4-weak' },
  },
  {
    col: 'files.updated_at',
    pg: { db: 'none', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'places.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'places.updated_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'speakers.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'speakers.updated_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'stories.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'stories.updated_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'storyPlaces.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'storyPlaces.updated_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'storySpeakers.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'storySpeakers.updated_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'themes.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'themes.updated_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'users.created_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
  {
    col: 'users.updated_at',
    pg: { db: 'sqlExpr:q:t:5:now()', app: 'none' },
    sqlite: { db: 'none', app: 'app:now' },
  },
];

/**
 * The runtime membership over EVERY column whose pg and sqlite default shapes
 * differ, computed the SAME way the pin is built: one structured entry per
 * column, `pg`/`sqlite` each `{ db, app }`, sorted by column. Kept as a separate
 * function so the controls can reuse it and the diff path is exercised
 * independently of the pin.
 *
 * Round 25, §4 / R25.4 step 4: `pairs` defaults to today's source so a control
 * can inject a duplicate. A duplicate physical name on EITHER dialect throws
 * BEFORE the last-write-wins map is built — a pin must never silently shrink.
 */
function observedDefaultGenerators(
  pairs: Map<string, { pg: any; sqlite: any }> = realPairs()
): {
  col: string;
  pg: { db: string; app: string };
  sqlite: { db: string; app: string };
}[] {
  const out: {
    col: string;
    pg: { db: string; app: string };
    sqlite: { db: string; app: string };
  }[] = [];
  for (const [base, { pg, sqlite }] of pairs) {
    if (!pg || !sqlite) continue;
    assertUniqueColumnNames('pg', base, pgTableConfig(pg).columns);
    assertUniqueColumnNames('sqlite', base, sqliteTableConfig(sqlite).columns);
    const pgCols = new Map<string, any>(
      pgTableConfig(pg).columns.map((c: any) => [c.name, c])
    );
    for (const lite of sqliteTableConfig(sqlite).columns as any[]) {
      const p = pgCols.get(lite.name);
      if (!p) continue;
      if (defaultShape(p) !== defaultShape(lite)) {
        out.push({
          col: `${base}.${lite.name}`,
          pg: defaultFacets(p),
          sqlite: defaultFacets(lite),
        });
      }
    }
  }
  return out.sort((a, b) => (a.col < b.col ? -1 : a.col > b.col ? 1 : 0));
}

/**
 * A precise, name-the-difference report between the expected default-generator
 * pin and an observed membership. Dumping 24 structured entries is useless; this
 * returns at most one line per differing column, naming the difference PER
 * FACET:
 *   - in the pin but not observed -> `<col>: expected <identities>, observed <missing>`
 *   - observed but not in the pin -> `<col>: not in the pin`
 *   - in both, different          -> `<col>: expected <identities>, observed <identities>`
 * where `<identities>` is
 * `pg.db=… pg.app=… sqlite.db=… sqlite.app=…`.
 * The result is sorted (empty == the two are equal as sets AND as arrays).
 */
function diffDefaultGenerators(
  expected: { col: string; pg: DefaultFacets; sqlite: DefaultFacets }[],
  observed: { col: string; pg: DefaultFacets; sqlite: DefaultFacets }[]
): string[] {
  const fmt = (e: { pg: DefaultFacets; sqlite: DefaultFacets }): string =>
    `pg.db=${e.pg.db} pg.app=${e.pg.app} sqlite.db=${e.sqlite.db} sqlite.app=${e.sqlite.app}`;
  // Round 25, §4 / R25.5: built through `uniqueKeyMap` — a repeated column key
  // must THROW, never keep only its last entry.
  const expMap = uniqueKeyMap(
    'EXPECTED default-generator pin',
    expected.map((e) => [e.col, e] as [string, (typeof expected)[number]])
  );
  const obsMap = uniqueKeyMap(
    'observed default generators',
    observed.map((o) => [o.col, o] as [string, (typeof observed)[number]])
  );
  const cols = new Set([...expMap.keys(), ...obsMap.keys()]);
  const out: string[] = [];
  for (const col of [...cols].sort()) {
    const e = expMap.get(col);
    const o = obsMap.get(col);
    if (e && o && fmt(e) === fmt(o)) continue;
    if (e === undefined) out.push(`${col}: not in the pin`);
    else if (o === undefined)
      out.push(`${col}: expected ${fmt(e)}, observed <missing>`);
    else out.push(`${col}: expected ${fmt(e)}, observed ${fmt(o)}`);
  }
  return out;
}
// ---------------------------------------------------------------------------
// Allowed TYPE-SIGNATURE pairs (bidirectional, shrink-only)
// ---------------------------------------------------------------------------
//
// A pair occurring today that is NOT listed -> FAIL. A listed pair that no
// longer occurs -> FAIL (the list can only shrink). Enumerated explicitly:
// never a prefix or pattern. Derived from the runtime inventory (302 columns).
//
// COLUMN-CONDITIONAL pairs are deliberately NOT here. Three pairs are justified
// ONLY for specific columns and live as exact-key KNOWN_DIFFERENCES entries
// instead (so a NEW column adopting them FAILS the gate):
//   - `PgUUID <=> SQLiteText` — only the five UUID columns.
//   - `PgNumericNumber:numeric(10,6) <=> SQLiteReal` — only the six themes
//     coordinate columns (ThemesRepository.roundCoordinate() rounds every write
//     to 6 decimals; PlacesRepository has no such helper).
//   - `PgJsonb <=> SQLiteCustomColumn` — only the two `files` JSON columns
//     (tolerant custom `text` type; see `files.tolerant-json.typeSig`).
const ALLOWED_TYPE_SIGNATURE_PAIRS = new Set<string>([
  'PgBigInt53 <=> SQLiteInteger',
  'PgBoolean <=> SQLiteBoolean',
  'PgDoublePrecision <=> SQLiteReal',
  'PgInteger <=> SQLiteInteger',
  'PgJsonb <=> SQLiteTextJson',
  'PgSerial <=> SQLiteInteger',
  'PgText <=> SQLiteText',
  'ts(ms) <=> ts(ms)',
]);

// The type-signature pairs that occur today and are NOT in the allowed list —
// i.e. the known, deliberately-unlisted drift. Derived from the comparator:
// the pairs of the real drifts whose surface is `typeSig` and whose pair is
// absent from the allowed list. (`PgJsonb <=> SQLiteText`, the two `files.*`
// columns, left this set in #192 slice 2 when the columns became
// `text({ mode: 'json' })`; the Greptile P1 review fix then moved them to
// the tolerant custom type, so they are drift again under the new pair
// `PgJsonb <=> SQLiteCustomColumn`, covered by the exact-key
// `files.tolerant-json.typeSig` entry below.)
function observedUnlistedTypeSigPairs(): string[] {
  const out = new Set<string>();
  for (const d of collectRealDrifts()) {
    if (!d.key.endsWith('.typeSig')) continue;
    const m = /pg=(.+) sqlite=(.+)$/.exec(d.line);
    if (!m) continue;
    if (!ALLOWED_TYPE_SIGNATURE_PAIRS.has(`${m[1]} <=> ${m[2]}`)) {
      out.add(`${m[1]} <=> ${m[2]}`);
    }
  }
  return [...out].sort();
}

const KNOWN_DIFFERENCES: KnownDifference[] = [
  {
    id: 'files.tolerant-json.typeSig',
    reason:
      "COLUMN-conditional pair PgJsonb <=> SQLiteCustomColumn, justified ONLY for the two `files` JSON columns listed in `keys`. #192 slice 2 first made them the allowed `PgJsonb <=> SQLiteTextJson` pair, but `text({ mode: 'json' })` JSON.parses inside Drizzle's driver mapping, so any SQLite/D1 read of a row whose legacy text is not valid JSON threw before application code could tolerate it (Greptile P1 on the #192 review; community exports included). The SQLite columns are now a tolerant custom `text` type (src/db/schema/files.ts): identical `text` DDL — drizzle-kit generate still emits no SQLite migration — whose `fromDriver` returns the raw string on parse failure. An EXACT key set (not a `PgJsonb <=> SQLiteCustomColumn` global allowlist entry): a NEW column adopting this pair is UNMATCHED and FAILS the gate. The value regex pins the direction (pg=PgJsonb sqlite=SQLiteCustomColumn).",
    issue: '#192',
    keys: FILES_TOLERANT_JSON_COLUMNS,
    match: (d) =>
      FILES_TOLERANT_JSON_COLUMNS.has(d.key) &&
      /pg=PgJsonb sqlite=SQLiteCustomColumn$/.test(d.line),
  },
  // `files.metadata.typeSig` and `files.cultural_restrictions.typeSig`
  // were previously retired by #192 slice 2 (allowed `PgJsonb <=>
  // SQLiteTextJson` pair) and are now covered by
  // `files.tolerant-json.typeSig` above. The list is shrink-only, so a
  // fixed drift's entry is removed, never kept.
  {
    id: 'files.created_at.default',
    reason:
      'pg default shape none (NOT NULL, no default; caller must supply) vs sqlite app ($defaultFn). Fix is a JS-only $defaultFn on the pg column while keeping PG column_default IS NULL (required by scripts/test-postgres-migration-regressions.ts).',
    issue: '#192',
    // Pin the SHAPE pair (none vs app): this entry justifies a shape drift only.
    // A literal-VALUE drift on this column now lives under `.defaultValue` and
    // MUST NOT be matched here.
    match: (d) =>
      d.key === 'files.created_at.default' &&
      /pg=none sqlite=app$/.test(d.line),
  },
  {
    id: 'files.updated_at.default',
    reason:
      'Same class as files.created_at.default: pg none vs sqlite app timestamp default; later slice adds a JS-only $defaultFn to the pg column.',
    issue: '#192',
    match: (d) =>
      d.key === 'files.updated_at.default' &&
      /pg=none sqlite=app$/.test(d.line),
  },
  {
    id: 'files.id.default',
    reason:
      'pg default shape sqlExpr (uuid defaultRandom()) vs sqlite app (JS $defaultFn UUID). Same class as the timestamp defaults. Separately, the sqlite variant builds the UUID from Math.random() (src/db/schema/files.ts) instead of a CSPRNG — a known weakness tracked for a later slice, not this task.',
    issue: '#192',
    // Pin the SHAPE pair (sqlExpr vs app): a value drift under `.defaultValue`
    // must not be masked by this entry.
    match: (d) =>
      d.key === 'files.id.default' && /pg=sqlExpr sqlite=app$/.test(d.line),
  },
  {
    id: 'uuid.typeSig',
    reason:
      'COLUMN-conditional pair PgUUID <=> SQLiteText, justified ONLY for the five UUID columns listed in `keys`. PostgreSQL rejects a non-UUID string with 22P02 and lowercases its input; SQLite accepts arbitrary text. An EXACT key set (not a `PgUUID <=> SQLiteText` global allowlist entry): a NEW column adopting this pair is UNMATCHED and FAILS the gate. The value regex pins the direction (pg=PgUUID sqlite=SQLiteText).',
    issue: '#192',
    keys: UUID_TYPED_COLUMNS,
    match: (d) =>
      UUID_TYPED_COLUMNS.has(d.key) &&
      /pg=PgUUID sqlite=SQLiteText$/.test(d.line),
  },
  {
    id: 'themes.coordinates.typeSig',
    reason:
      'COLUMN-conditional pair PgNumericNumber:numeric(10,6) <=> SQLiteReal, justified ONLY for the six themes coordinate columns listed in `keys`: pg declares an exact decimal numeric(10,6) and sqlite a float `real`, but both backends receive the SAME value because ThemesRepository.roundCoordinate() (src/repositories/themes.repository.ts:123) rounds every write to 6 decimals. PlacesRepository has no such helper. An EXACT key set: a NEW column adopting this pair (e.g. places.latitude) is UNMATCHED and FAILS the gate. The value regex pins pg=PgNumericNumber:numeric(10,6) sqlite=SQLiteReal.',
    issue: '#192',
    keys: THEMES_COORDINATE_COLUMNS,
    match: (d) =>
      THEMES_COORDINATE_COLUMNS.has(d.key) &&
      /pg=PgNumericNumber:numeric\(10,6\) sqlite=SQLiteReal$/.test(d.line),
  },
  {
    id: 'timestamp.default.sql-vs-app',
    reason:
      'Dialect-appropriate default mechanism: pg .defaultNow() (SQL now()) vs sqlite $defaultFn(() => new Date()). Both produce "now", but NOT the same instant: pg now() is the TRANSACTION start time (identical for every row of a transaction), while the sqlite generator is the JS WALL CLOCK at insert time. The difference is NOT invisible even for a single-row insert: the insert can occur AFTER the PostgreSQL transaction started, so pg now() is the earlier transaction-start instant while the sqlite generator is the later wall-clock instant. The difference is accepted for now. Rule fires only while a real drift of this shape exists (one-directional, shrink-only).',
    issue: '#192',
    keys: TIMESTAMP_DEFAULT_KEYS,
    match: timestampDefaultRule,
  },
  {
    id: 'registry.communityMedia',
    reason:
      'communityMedia (communityMediaPg/communityMediaSqlite) is not registered in the sqliteTables/postgresTables maps in src/db/dialect.ts; six repositories select it by hand. Registering it and removing the hand-rolled selections is a later slice. This entry pins ONLY the accepted state pg=<missing> sqlite=<missing> (missing from BOTH maps, exactly as this reason says): a ONE-SIDED registration (present on one dialect, missing on the other) is a product-semantics asymmetry SPEC-V2 §8 forbids and MUST NOT be accepted here. When communityMedia is registered on BOTH sides registryDrifts() emits no drift and this entry goes stale (reported by the per-entry staleness pass).',
    issue: '#192',
    // The KEY alone (`registry.communityMedia.registered`) is identical for every
    // value combination, so a key-only match accepted a one-sided registration
    // that merely REPLACED the accepted state. The value part is therefore
    // anchored at END of line (`$`): only `pg=<missing> sqlite=<missing>` is
    // accepted; `pg=present sqlite=<missing>` and `pg=<missing> sqlite=present`
    // are both rejected. The `$` anchor also means a different key can never
    // satisfy the pattern.
    match: (d) =>
      d.key === 'registry.communityMedia.registered' &&
      /pg=<missing> sqlite=<missing>$/.test(d.line),
  },
];

// ---------------------------------------------------------------------------
// Registry completeness
// ---------------------------------------------------------------------------

const entityKind = Symbol.for('drizzle:entityKind');

/** Minimal object that `dialectOf` (via drizzle `is`) accepts as a PgDatabase. */
class FakePgDatabase {}
(FakePgDatabase as any)[entityKind] = 'PgDatabase';

function registryDriftsFor(
  sqliteMap: Record<string, unknown>,
  pgMap: Record<string, unknown>
): Drift[] {
  const drifts: Drift[] = [];
  const pairs = realPairs();
  for (const base of [...pairs.keys()].sort()) {
    const inSqlite = base in sqliteMap;
    const inPg = base in pgMap;
    // PRESENCE — keep the existing `${base}.registered` drift and its exact
    // line format: the `registry.communityMedia` exception pins it.
    if (!inSqlite || !inPg) {
      drifts.push(
        makeDrift(
          'registry',
          `${base}.registered`,
          '',
          inPg ? 'present' : '<missing>',
          inSqlite ? 'present' : '<missing>'
        )
      );
    }
    // IDENTITY — a map entry that is present but is the WRONG table object is a
    // drift (the `DialectTables = typeof sqliteTables` cast means tsc cannot
    // catch a copy-paste of the sqlite object into the pg map). Key
    // `registry.<base>.identity` cannot collide with `.registered`.
    const pair = pairs.get(base)!;
    const expectedPg = pair.pg;
    const expectedSqlite = pair.sqlite;
    const actualPg = pgMap[base];
    const actualSqlite = sqliteMap[base];
    const pgOk = !inPg || actualPg === expectedPg;
    const liteOk = !inSqlite || actualSqlite === expectedSqlite;
    if (!pgOk || !liteOk) {
      const render = (present: boolean, actual: unknown, expected: unknown) =>
        !present ? '<missing>' : actual === expected ? 'expected' : 'other';
      drifts.push(
        makeDrift(
          'registry',
          `${base}.identity`,
          '',
          render(inPg, actualPg, expectedPg),
          render(inSqlite, actualSqlite, expectedSqlite)
        )
      );
    }
  }
  // EXTRA KEYS — neither map may contain a key that is not a base in
  // realPairs(). Reported under a distinct `registry.extraKeys` key.
  const known = new Set(pairs.keys());
  const extra = [...new Set([...Object.keys(sqliteMap), ...Object.keys(pgMap)])]
    .filter((k) => !known.has(k))
    .sort();
  if (extra.length > 0) {
    drifts.push(makeDrift('registry', 'extraKeys', '', extra.join(','), ''));
  }
  return drifts.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function registryDrifts(): Drift[] {
  const sqliteMap = tablesFor({}) as Record<string, unknown>;
  const pgMap = tablesFor(new FakePgDatabase()) as Record<string, unknown>;
  return registryDriftsFor(sqliteMap, pgMap);
}

// ---------------------------------------------------------------------------
// Staleness of the known-differences list (per ENTRY and per KEY)
// ---------------------------------------------------------------------------
//
// An entry with no live drift is stale by ID. A key-set entry (`keys` present,
// e.g. the 21 timestamp defaults) is judged PER KEY: it
// stays alive while ONE of its keys still matches, but every key of the set that
// no longer matches an observed drift is itself stale and is reported as
// `id::key`. Without the per-key pass, fixing one of the 21 timestamp defaults
// left the entry alive on the other 20 and the fixed key was never named (only
// the pinned total count caught the change, not the identity of the key).
function staleKnownDifferences(all: Drift[]): string[] {
  const out = KNOWN_DIFFERENCES.filter((k) => !all.some((d) => k.match(d))).map(
    (k) => k.id
  );
  for (const k of KNOWN_DIFFERENCES) {
    if (!k.keys) continue;
    for (const key of k.keys) {
      if (!all.some((d) => d.key === key && k.match(d))) {
        out.push(`${k.id}::${key}`);
      }
    }
  }
  return out;
}

export {
  SCHEMA_MODULES,
  makeDrift,
  defaultShape,
  canonicalLiteral,
  APP_DEFAULT_GENERATOR_NAMES,
  approvedGeneratorSource,
  UUID_V4_RE,
  APP_GENERATOR_BEHAVIOUR,
  normalizeGeneratorSource,
  generatorSource,
  generatorName,
  appGeneratorSource,
  appGeneratorName,
  defaultGenerator,
  dbDefaultIdentity,
  kitEscapeSingleQuotes,
  kitIsPgArrayType,
  kitBuildArrayString,
  pgKitDefaultDdl,
  pgKitDefaultTakesJsonBranch,
  pgKitDefaultDdlComparable,
  dbLiteralValue,
  nonFiniteDefaultSpellings,
  decimalLiteral,
  fractionalDigits,
  defaultExceedsScaleReason,
  pgDeclaredNumericScale,
  pgKitSqlDefaultDdl,
  pgDefaultExceedsScaleReason,
  PG_INTEGER_SQL_TYPES,
  pgIsIntegerColumn,
  pgNonIntegerDefaultReason,
  pgNonIntegerTextReason,
  sqliteIsRowidAlias,
  sqliteRowidAliasLiteralReason,
  sqliteRowidAliasSqlReason,
  sqliteKitSqlDefaultDdl,
  nonFiniteDefaultTextReason,
  stripOuterParens,
  nonBareSqlDefaultReason,
  sqliteKitDefaultDdl,
  appDefaultIdentity,
  defaultFacets,
  isDualDefault,
  generatedIdentity,
  generatedIdentityConfig,
  onUpdateIdentity,
  isAutoIncrement,
  isColumnChunk,
  formatSql,
  safeIs,
  isTextChunk,
  textOf,
  canonicalChunks,
  MAX_RENDER_DEPTH,
  SqlIdentityError,
  fr,
  frameParts,
  unframeParts,
  VIEW_BASE_CONFIG,
  TABLE_SCHEMA,
  TABLE_NAME,
  TABLE_IS_ALIAS,
  isSubqueryChunk,
  renderSql,
  inlineParamContent,
  inlineParamKind,
  encodeNode,
  node,
  renderFailures,
  renderCtx,
  safeRender,
  safeIdentity,
  columnNames,
  duplicateColumnNames,
  pgIdentifier,
  sqliteFold,
  duplicateKey,
  repeatedNames,
  assertUniqueColumnNames,
  uniqueKeyMap,
  MEMBER_NAMESPACE,
  inNamespace,
  withoutThrowing,
  memberName,
  printedName,
  tableMembers,
  unrecordedRenderer,
  unnamedMemberIdentity,
  duplicateMemberNames,
  sortToken,
  indexAscTok,
  indexNullsTok,
  usingTok,
  onlyTok,
  opclassTok,
  indexColumnToken,
  indexColumnsToken,
  uniqueColumnsToken,
  whereToken,
  indexName,
  uniqueKeys,
  nonUniqueIndexes,
  normalizeAction,
  foreignKeyName,
  foreignKeys,
  checkKeys,
  pgTypeSignature,
  sqliteTypeSignature,
  primaryKeyKeys,
  rlsEnabled,
  comparePair,
  compareSet,
  suffixBase,
  realPairs,
  EXPECTED_PAIR_COUNT,
  linkedPolicyTables,
  collectSchemaTables,
  liveForeignTargetOffenders,
  liveDuplicateTableNameOffenders,
  liveDuplicateIndexNameOffenders,
  liveAppGeneratorBehaviourOffenders,
  EXPECTED_NULLS_ORDERING_INDEXES,
  EXPECTED_NULLS_ORDERING_INSTANCE_COUNT,
  pgEffectiveNulls,
  sqliteEffectiveNulls,
  liveNullsOrderingOffenders,
  nonTableDdlKind,
  nonTableDdlOffenders,
  classifyNonTableDdl,
  schemaDirListing,
  collectRealDrifts,
  TIMESTAMP_DEFAULT_KEYS,
  timestampDefaultRule,
  UUID_TYPED_COLUMNS,
  THEMES_COORDINATE_COLUMNS,
  FILES_TOLERANT_JSON_COLUMNS,
  EXPECTED_TYPE_PAIR_MEMBERSHIP,
  observedTypePairMembership,
  diffTypePairMembership,
  EXPECTED_DEFAULT_GENERATORS,
  observedDefaultGenerators,
  diffDefaultGenerators,
  ALLOWED_TYPE_SIGNATURE_PAIRS,
  observedUnlistedTypeSigPairs,
  KNOWN_DIFFERENCES,
  entityKind,
  FakePgDatabase,
  registryDriftsFor,
  registryDrifts,
  staleKnownDifferences,
  setRenderCtx,
};

export type {
  Drift,
  DefaultShape,
  DefaultGenerator,
  BehaviourResult,
  BehaviourContract,
  DefaultFacets,
  DecimalLiteral,
  SqlFailure,
  MemberKind,
  MemberNamespace,
  TableMember,
  DuplicateMemberNames,
  NonTableDdlKind,
  NonTableDdlOffender,
  KnownDifference,
};
