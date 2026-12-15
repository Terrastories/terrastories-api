/**
 * Cross-dialect schema parity gate (#192 slice 1).
 *
 * docs/SPEC-V2.md §8: "There is one canonical logical relational schema and
 * behavior contract. Dialect-specific Drizzle definitions or migration files
 * are allowed when tooling requires them, but SQLite/D1 and PostgreSQL may not
 * expose different product semantics."
 *
 * This gate compares every `*Pg` / `*Sqlite` Drizzle table pair at RUNTIME
 * (via `getTableConfig`, never from snapshot JSON) and fails the build on any
 * NEW drift. Known, justified differences live in `KNOWN_DIFFERENCES` below;
 * that list is bidirectional and shrink-only:
 *   - a drift NOT covered by the list  -> FAIL (new drift),
 *   - a list entry that no longer matches a real drift -> FAIL (the list can
 *     only shrink; fixing a drift must remove its entry).
 *
 * Two surfaces pin CONTENT, not just shape, because there the allowlist
 * exception SUBSTITUTES for a direct comparison (the two dialects use
 * different default MECHANISMS, so `.default`/`.defaultValue` never compare
 * them directly):
 *   - `.defaultExpr` / `.defaultFn` drift keys — when BOTH sides use the SAME
 *     non-literal mechanism (`sqlExpr` or `app`), the STRUCTURED identity
 *     (both facets, `{ db, app }`) is compared (0 live drifts today).
 *   - EXPECTED_DEFAULT_GENERATORS — the 24 columns whose default SHAPES differ
 *     are pinned by per-side STRUCTURED identity: the DATABASE default
 *     (`column.default`) and the APPLICATION generator (`column.defaultFn`) are
 *     two INDEPENDENT facets, each recorded per side.
 *
 * App-generator fingerprints are NORMALISED: comments are stripped and
 * whitespace outside string/template/regex literals is minimised to the
 * separators tokenisation needs, so reformatting a `$defaultFn` body does
 * not change the fingerprint. Any changed token — including whitespace
 * INSIDE a literal — does, and an unmapped generator then fails closed.
 * See `normalizeGeneratorSource`.
 *
 * HOW TO UPDATE THE PINS: run this file and read the failure — it names the
 * pin. Update only pins the schema change legitimately moves:
 * `EXPECTED_PAIR_COUNT`, the column total + `EXPECTED_TYPE_PAIR_MEMBERSHIP`,
 * `SCHEMA_MODULES` (and its import) for a new module, `KNOWN_DIFFERENCES`
 * (exact keys; shrink-only — fixing a drift removes its entry),
 * `EXPECTED_DEFAULT_GENERATORS`, and the normalised keys in
 * `APP_DEFAULT_GENERATOR_NAMES` for an intended generator-token change.
 * Several censuses also hard-code counts (tables, indexes, columns); update
 * those in the same change, with the justification beside the pin.
 *
 * The three remaining value-producing mechanisms are compared by CONTENT, not
 * presence: `generated` (what the DATABASE computes — including its
 * `mode`, since pg `generatedAlwaysAs` is always `stored` while SQLite defaults
 * to `virtual`), `generatedIdentity` (pg-only; `type` + optional sequence), and
 * `$onUpdateFn` (what an UPDATE writes when it omits the column, compared by the
 * generator's NAMED identity). All three are 0-live today (blind-spot fix).
 *
 * A column that declares BOTH a database default AND an app generator is a
 * cross-dialect divergence by itself (PostgreSQL evaluates `col.defaultFn`
 * first — the app generator wins; SQLite evaluates `col.default` first — a
 * non-null database default is sent as a bound parameter, a null one is skipped
 * and the app generator runs; see the renderer/facets notes), so it is a HARD
 * drift under the `.dualDefault` key with NO allowlist entry (0 live occurrences
 * today). The DDL surface differs on both sides regardless of the runtime path.
 *
 * SQL expressions (CHECKs, partial-index predicates, SQL defaults) are compared
 * by a FRAMED identity in which every Drizzle chunk KIND has its own node:
 * template text is ONLY a `StringChunk` (`t`); an IDENTIFIER
 * (`sql.identifier(…)`) is `i`; an ALIASED expression is `a`; a `Subquery` is
 * `u`; a pg enum is `g`; a `Table` is `T`; a `View` is `V`; a `SQLWrapper`
 * (any object with a `getSQL` FUNCTION — Drizzle's own rule) is `w`, carrying
 * the FRAMED rendering of `chunk.getSQL()` PLUS the parens flag (Drizzle emits
 * `(`…`)` unless `chunk.shouldOmitSQLParens?.()` is TRUTHY); a `Placeholder`
 * is the only `x` node; and the type-tagged primitives are `s`/`n`/`b`/`B`
 * (bigint)/`d` (Date)/`N` (null)/`z` (undefined). The grammar, the detection
 * order and the dispatch-order table are documented at the renderer
 * (`renderSql`).
 *
 * FAIL CLOSED ON UNSUPPORTED CHUNKS: the renderer is NO LONGER
 * "TOTAL (never throws)". A chunk it cannot render to a faithful identity — an
 * unsupported kind, a cycle, depth exhaustion, a throwing `getSQL()`, an
 * unmappable `Param`, a `symbol`/`function` chunk — raises a typed
 * `SqlIdentityError` instead of returning a COMPARABLE marker (a shared marker
 * was a shared identity: two DIFFERENT broken expressions compared EQUAL). The
 * comparator wraps every render in `safeRender`, which records a NAMED failure
 * `{ table, surface, reason }`; the main gate test AND a live-schema control
 * (R19.7) FAIL if any live CHECK / partial-index predicate / index expression
 * / `generated.as` / default renders a failure (today the count is 0). So an
 * unsupported chunk kind can never pass CI silently, and two broken
 * expressions can never compare EQUAL.
 *
 * FLATTEN-AND-MERGE PRE-PASS: before
 * framing, `renderSql` canonicalises the chunk list the way Drizzle EMITS it
 * (`buildQueryFromSourceParams`): ONLY a BRANDED `SQL` (`is(chunk, SQL)`) is
 * INLINED (its `queryChunks` spliced into the parent) and ADJACENT
 * `StringChunk`s are MERGED by concatenating their text. A plain object that
 * merely HAS a `queryChunks` array is NOT `SQL` and is NOT flattened (Drizzle
 * renders it by its own rule — a `getSQL` wrapper -> `w` — or fails closed).
 * So the identity follows the emitted SQL, not the
 * syntax typed — an expression written directly and the same expression wrapped
 * in another SQL template (extracting a CHECK/index predicate into a helper)
 * produce the SAME identity, while columns and bound values stay
 * type-tagged. A `SQL.Aliased` is NOT nested SQL (it has `.sql`, not
 * `.queryChunks`) and keeps its own `a` node.
 *
 * A DEFAULT IS SQL ONLY WHEN DRIZZLE BRANDS IT SQL. The same rule governs
 * every place that asks "is this value a `SQL`": the BRAND — `is(value,
 * SQL)` — never "has a `queryChunks` array" (Drizzle and drizzle-kit both
 * decide by the brand; `safeIs` below turns `is()`'s throw on a
 * prototype-less object into `false`, and `is()` returns `false` for
 * non-objects and `null`, so an explicit `null` default stays a literal).
 * A LITERAL that happens to carry `queryChunks: []` —
 * `Object.assign(new Date(0), { queryChunks: [] })`, which `.default()`
 * accepts without a cast — is therefore a LITERAL here too. Duck typing
 * called it SQL and skipped the literal mirrors: the two DDL texts the
 * tool writes for it (PostgreSQL `'1970-01-01T00:00:00.000Z'`, SQLite
 * `'"1970-01-01T00:00:00.000Z"'`) were never compared.
 *
 * EMPTY TEXT CHUNKS ARE ALL DROPPED: `canonicalChunks` drops EVERY empty
 * `StringChunk`, not only those after the first. `sql.fromList([col])` and
 * `sql.join([col])` produce ONE chunk (the column) while ``sql`${col}` ``
 * produces THREE (`text('')`, column, `text('')`); all three emit the SAME
 * SQL, so they must get the SAME identity.
 *
 * `SQL.Aliased` STRICTNESS: the `a` node deliberately carries BOTH the
 * inner SQL AND the alias, which is MORE than Drizzle emits when an
 * aliased expression is INTERPOLATED into a SQL template — there Drizzle
 * emits ONLY the escaped alias. The gate's identity is therefore STRICTER
 * than the emitted SQL in this context, so it can produce a FALSE
 * POSITIVE, never a false negative.
 *
 * `safeIs` guards the `is()` gate: Drizzle's `is(value, type)` reads
 * `Object.getPrototypeOf(value).constructor`, which THROWS on a prototype-less
 * object (`Object.create(null)`). The renderer never calls `is()` on such a
 * value (it is prototype-safe); a prototype-less unsupported object FAILS
 * CLOSED.
 *
 * COMPOSITE IDENTITIES ARE INJECTIVE: primary keys, unique/index column
 * lists, unique/index rules, foreign keys and CHECKs are built with
 * `frameParts(...)` (each component length-prefixed), so a component
 * containing `|`/`,` can never collide. An explicit `null` database
 * default is a LITERAL (`literal:null`), not an absence — only
 * `undefined` is `none` — and the FK identity includes the target schema
 * (`getTableUniqueName`).
 *
 * Read-only with respect to the product: this file changes no schema, no
 * migration, no runtime code.
 */
import { beforeEach, describe, it, expect } from 'vitest';
import {
  getTableConfig as pgTableConfig,
  pgTable,
  text as pgText,
  integer as pgInteger,
  bigint as pgBigint,
  boolean as pgBoolean,
  index as pgIndex,
  check as pgCheck,
  customType as pgCustomType,
  unique as pgUnique,
  uniqueIndex as pgUniqueIndex,
  primaryKey as pgPrimaryKey,
  date as pgDate,
  timestamp as pgTimestamp,
  doublePrecision as pgDoublePrecision,
  smallint as pgSmallint,
  serial as pgSerial,
  smallserial as pgSmallSerial,
  bigserial as pgBigSerial,
  real as pgReal,
  jsonb as pgJsonb,
  numeric as pgNumeric,
  decimal as pgDecimal,
  uuid as pgUuid,
  foreignKey as pgForeignKey,
  pgPolicy,
  PgPolicy,
  pgView,
  pgMaterializedView,
  PgView,
  PgMaterializedView,
  PgSequence,
  PgSchema,
  pgSchema,
  PgRole,
  PgTable,
  PgDialect,
  isPgEnum,
  pgEnum,
} from 'drizzle-orm/pg-core';
import {
  getTableConfig as sqliteTableConfig,
  sqliteTable,
  text as sqliteText,
  integer as sqliteInteger,
  numeric as sqliteNumeric,
  real as sqliteReal,
  index as sqliteIndex,
  uniqueIndex as sqliteUniqueIndex,
  primaryKey as sqlitePrimaryKey,
  check as sqliteCheck,
  customType as sqliteCustomType,
  unique as sqliteUnique,
  foreignKey as sqliteForeignKey,
  SQLiteView,
  SQLiteTable,
  sqliteView,
} from 'drizzle-orm/sqlite-core';
import {
  getTableName,
  getTableUniqueName,
  is,
  sql,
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
import { sessionsPg } from '../../src/db/schema/sessions.js';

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
// NORMALISED runtime source (`generatorSource`: comments stripped and
// whitespace outside literals minimised — see `normalizeGeneratorSource`
// below; string/template/regex literal contents are preserved verbatim) and
// mapped to a stable, human-meaningful name. The name is what the pin
// records; the normalised source is what the map is keyed by. This map is a
// REVIEWED CONTRACT: a generator whose normalised source is NOT in this map
// FAILS CLOSED (`generatorName` raises `SqlIdentityError`), so an
// unregistered generator can never silently inherit an accepted exception.
// Keys are the normalised TRANSFORMER re-print observed under vitest: a
// transformer change that alters TOKENS (not merely comments or formatting
// whitespace) makes the generator UNMAPPED and the 24-entry pin FAILS LOUDLY,
// so a human re-maps and re-pins (fail loud, not fail silent).
//   - `now`          : `()=>new Date()` (the 23 timestamp app defaults).
//   - `uuid-v4-weak` : the Math.random()-based UUID v4 generator on `files.id`
//     (weakness: Math.random(), NOT a CSPRNG — a known, separately tracked
//     issue; the name records it honestly).
const APP_DEFAULT_GENERATOR_NAMES: Record<string, string> = {
  '()=>new Date()': 'now',
  '()=>{return"xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g,function(c){const r=Math.random()*16|0;const v=c==="x"?r:r&3|8;return v.toString(16);});}':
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
// GENERATOR-SOURCE NORMALISATION (S23, #365): strip comments and minimise
// whitespace OUTSIDE literals to the separators tokenisation needs, so
// reformatting a `$defaultFn` body (indentation, line breaks, comment text —
// e.g. in `src/db/schema/files.ts`) does not break the gate. Literal CONTENTS
// are data and are preserved verbatim: whitespace inside a string, a template
// literal's text, or a regex literal still changes the fingerprint, as does
// any changed token. The lexer is deliberately small and deterministic; it
// only ever runs on `Function.prototype.toString` output for `$defaultFn` /
// `$onUpdateFn` values.
// ---------------------------------------------------------------------------

type GeneratorTokenKind =
  'word' | 'number' | 'string' | 'template' | 'regex' | 'punct';

interface GeneratorToken {
  kind: GeneratorTokenKind;
  text: string;
}

/** Longest-first, so the first `startsWith` hit is the longest operator. */
const GENERATOR_OPERATORS: readonly string[] =
  '>>>= ... === !== >>> **= <<= >>= &&= ||= ??= => == != <= >= && || ?? ?. ++ -- += -= *= /= %= &= |= ^= << >> **'.split(
    ' '
  );

/** Words after which a `/` opens a regex literal rather than division. */
const GENERATOR_REGEX_AFTER_WORD = new Set(
  'return typeof void delete new in of instanceof case yield await throw else do'.split(
    ' '
  )
);

function isGeneratorWordChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) > 127;
}

function isGeneratorWordStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch) || ch.charCodeAt(0) > 127;
}

function isGeneratorDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

function lexGeneratorString(
  src: string,
  start: number
): { text: string; next: number } {
  const quote = src[start];
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    i++;
    if (ch === quote) break;
  }
  return { text: src.slice(start, i), next: i };
}

function lexGeneratorTemplate(
  src: string,
  start: number
): { text: string; next: number } {
  let text = '`';
  let i = start + 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      text += src.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === '`') {
      text += '`';
      i++;
      return { text, next: i };
    }
    if (ch === '$' && src[i + 1] === '{') {
      // Template TEXT is verbatim; the `${…}` interior is code and is
      // normalised like any other code (nested templates recurse).
      const inner = lexGeneratorCode(src, i + 2, true);
      text += '${' + joinGeneratorTokens(inner.tokens) + '}';
      i = inner.next;
      if (src[i] === '}') i++;
      continue;
    }
    text += ch;
    i++;
  }
  return { text, next: i };
}

function lexGeneratorRegex(
  src: string,
  start: number
): { text: string; next: number } {
  let i = start + 1;
  let inClass = false;
  let classChars = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      if (inClass) classChars++;
      continue;
    }
    if (ch === '[' && !inClass) {
      inClass = true;
      classChars = 0;
      i++;
      continue;
    }
    if (ch === ']' && inClass) {
      // A `]` immediately after `[` or `[^` is a literal member, not the end.
      const literalBracket =
        classChars === 0 || (classChars === 1 && src[i - 1] === '^');
      if (!literalBracket) inClass = false;
      classChars++;
      i++;
      continue;
    }
    if (inClass) classChars++;
    if (ch === '/' && !inClass) {
      i++;
      break;
    }
    if (ch === '\n') break;
    i++;
  }
  while (i < src.length && isGeneratorWordChar(src[i])) i++;
  return { text: src.slice(start, i), next: i };
}

function lexGeneratorNumber(
  src: string,
  start: number
): { text: string; next: number } {
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (isGeneratorWordChar(ch)) {
      i++;
      // Exponent sign (`1e-7`, `1E+21`) belongs to the number token.
      if (
        (ch === 'e' || ch === 'E') &&
        (src[i] === '+' || src[i] === '-') &&
        isGeneratorDigit(src[i + 1])
      )
        i++;
      continue;
    }
    if (ch === '.' && isGeneratorDigit(src[i + 1])) {
      i++;
      continue;
    }
    break;
  }
  return { text: src.slice(start, i), next: i };
}

function generatorRegexAllowed(prev: GeneratorToken | undefined): boolean {
  if (!prev) return true;
  if (prev.kind === 'word') return GENERATOR_REGEX_AFTER_WORD.has(prev.text);
  if (prev.kind !== 'punct') return false;
  return (
    prev.text !== ')' &&
    prev.text !== ']' &&
    prev.text !== '}' &&
    prev.text !== '++' &&
    prev.text !== '--'
  );
}

function lexGeneratorCode(
  src: string,
  start: number,
  stopAtBrace: boolean
): { tokens: GeneratorToken[]; next: number } {
  const tokens: GeneratorToken[] = [];
  let i = start;
  let braceDepth = 0;
  while (i < src.length) {
    const ch = src[i];
    if (' \t\n\r\f\v'.includes(ch)) {
      i++;
      continue;
    }
    // Comments carry no behaviour: skip them entirely.
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (stopAtBrace && ch === '}' && braceDepth === 0) break;
    if (ch === '{') {
      braceDepth++;
      tokens.push({ kind: 'punct', text: '{' });
      i++;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      tokens.push({ kind: 'punct', text: '}' });
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const s = lexGeneratorString(src, i);
      tokens.push({ kind: 'string', text: s.text });
      i = s.next;
      continue;
    }
    if (ch === '`') {
      const t = lexGeneratorTemplate(src, i);
      tokens.push({ kind: 'template', text: t.text });
      i = t.next;
      continue;
    }
    if (ch === '/' && generatorRegexAllowed(tokens[tokens.length - 1])) {
      const r = lexGeneratorRegex(src, i);
      tokens.push({ kind: 'regex', text: r.text });
      i = r.next;
      continue;
    }
    if (isGeneratorWordStart(ch)) {
      let j = i + 1;
      while (j < src.length && isGeneratorWordChar(src[j])) j++;
      tokens.push({ kind: 'word', text: src.slice(i, j) });
      i = j;
      continue;
    }
    if (isGeneratorDigit(ch) || (ch === '.' && isGeneratorDigit(src[i + 1]))) {
      const n = lexGeneratorNumber(src, i);
      tokens.push({ kind: 'number', text: n.text });
      i = n.next;
      continue;
    }
    let matched = '';
    for (const op of GENERATOR_OPERATORS) {
      if (!src.startsWith(op, i)) continue;
      // `?.` followed by a digit is `?` + a `.5` number, not optional chaining.
      if (op === '?.' && isGeneratorDigit(src[i + 2])) continue;
      matched = op;
      break;
    }
    if (matched) {
      tokens.push({ kind: 'punct', text: matched });
      i += matched.length;
      continue;
    }
    tokens.push({ kind: 'punct', text: ch });
    i++;
  }
  return { tokens, next: i };
}

/**
 * Whether joining two adjacent tokens needs a separating space so the join
 * re-tokenises to the same two tokens (`return new`, `a + +b`, `/re/ in x` …).
 * Everywhere else the whitespace is pure formatting and is dropped.
 */
function generatorTokensNeedSpace(
  prev: GeneratorToken,
  next: GeneratorToken
): boolean {
  const last = prev.text[prev.text.length - 1] ?? '';
  const first = next.text[0] ?? '';
  if (isGeneratorWordChar(last) && isGeneratorWordChar(first)) return true;
  if (prev.kind === 'regex' && isGeneratorWordChar(first)) return true;
  if (prev.kind === 'number' && first === '.') return true;
  if (last === '+' && first === '+') return true;
  if (last === '-' && first === '-') return true;
  if (last === '/' && (first === '/' || first === '*')) return true;
  return false;
}

function joinGeneratorTokens(tokens: GeneratorToken[]): string {
  let out = '';
  let prev: GeneratorToken | undefined;
  for (const tok of tokens) {
    if (prev && generatorTokensNeedSpace(prev, tok)) out += ' ';
    out += tok.text;
    prev = tok;
  }
  return out;
}

/**
 * The NORMALISED source of a generator function: comments stripped,
 * whitespace outside literals minimised, literal contents verbatim. Two
 * generators that differ only in comments/formatting share a fingerprint;
 * two that differ in any token (including whitespace INSIDE a string,
 * template text or regex literal) do not. The input is the TRANSFORMER's
 * re-print of the function, not the file's original text.
 */
function normalizeGeneratorSource(src: string): string {
  return joinGeneratorTokens(lexGeneratorCode(src, 0, false).tokens);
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
//     the exact observable set and R23.13 pins it to 32 instances across 26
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
const EXPECTED_NULLS_ORDERING_INSTANCE_COUNT = 32;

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
 * observable only when the pg column is NULLABLE. Today this is exactly 32
 * instances across 26 indexes (see EXPECTED_NULLS_ORDERING_*).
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
   * timestamp defaults or the 4 themes indexes): the exact keys this entry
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
// gate, not be silently accepted (same fix already applied to the themes
// indexes). Shrink-only — adding a table to the schema without adding it here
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

// Exactly the four themes indexes the `themes.indexes` reason names. A fifth
// pg-only themes index must FAIL the gate, not be silently accepted.
// Keys carry the NEW FRAMED identity format (Round 21, §2):
//   `frameParts(name, colsToken, 'where=<rendered>', 'using=<tok>',
//               'only=<tok>')` with each column token
//   `frameParts(colName, 'asc=<tok>', 'nulls=<tok>', 'opclass=<tok>')` and
//   `colsToken` the column tokens joined with `,`. All four are default
//   b-tree, no predicate, default op-class, no ON ONLY. PASTED VERBATIM from
//   the runtime drift keys (never hand-written).
const THEMES_INDEX_KEYS = new Set<string>([
  'themes.index.23:idx_themes_community_id|66:12:community_id|11:asc=default|13:nulls=default|15:opclass=default|6:where=|13:using=default|12:only=default',
  'themes.index.17:idx_themes_active|59:6:active|11:asc=default|13:nulls=default|15:opclass=default|6:where=|13:using=default|12:only=default',
  'themes.index.15:idx_themes_name|57:4:name|11:asc=default|13:nulls=default|15:opclass=default|6:where=|13:using=default|12:only=default',
  'themes.index.27:idx_themes_community_active|126:12:community_id|11:asc=default|13:nulls=default|15:opclass=default,6:active|11:asc=default|13:nulls=default|15:opclass=default|6:where=|13:using=default|12:only=default',
]);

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
    id: 'themes.indexes',
    reason:
      'themesSqlite declares no indexes; themesPg has idx_themes_community_id, idx_themes_active, idx_themes_name, idx_themes_community_active. Performance/semantics gap, not a correctness bug; needs an additive SQLite migration (later slice). This entry pins the accepted DIRECTION: the four named indexes are present on PostgreSQL ONLY and missing from SQLite (pg=present sqlite=<missing>). The reverse (pg=<missing> sqlite=present) is a product-semantics asymmetry SPEC-V2 §8 forbids and MUST NOT be accepted here.',
    issue: '#192',
    // Match EXACTLY the four index keys the reason names — never a `themes.index.*`
    // prefix, which would silently accept a fifth, un-justified pg-only index.
    keys: THEMES_INDEX_KEYS,
    // The KEY alone is identical for every value combination (an index drift key
    // is name+columns), so a key-only match accepted the REVERSED gap — an index
    // moved from pg to sqlite keeps the same key with the values swapped
    // (`pg=<missing> sqlite=present`), leaving the gate green while a pg index
    // silently disappeared. The value part is therefore anchored at END of line
    // (`$`): only `pg=present sqlite=<missing>` is accepted; `pg=<missing>
    // sqlite=present` is rejected. The `$` anchor also means a different key can
    // never satisfy the pattern. `keys` is kept unchanged: the per-key staleness
    // machinery depends on it.
    match: (d) =>
      THEMES_INDEX_KEYS.has(d.key) &&
      /pg=present sqlite=<missing>$/.test(d.line),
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
// e.g. the 21 timestamp defaults or the 4 themes indexes) is judged PER KEY: it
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

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

describe('schema dialect parity (#192)', () => {
  it('enumerates exactly 25 table pairs with identical pg/sqlite table sets', () => {
    const pairs = realPairs();
    expect(pairs.size).toBe(EXPECTED_PAIR_COUNT);
    const missing: string[] = [];
    for (const [base, { pg, sqlite }] of pairs) {
      if (!pg) missing.push(`${base}: missing *Pg`);
      if (!sqlite) missing.push(`${base}: missing *Sqlite`);
    }
    expect(missing).toEqual([]);
  });

  it('pins the type-signature pair inventory (bidirectional, shrink-only)', () => {
    // Enumerate the pair of every column. The set of pairs that occur must equal
    // the allowed list PLUS the known-unlisted drift. A new pair (not listed)
    // or a listed pair that no longer occurs both fail here.
    const seen = new Map<string, number>();
    for (const [base, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      // Round 25, §4 / R25.4: this join is name-keyed and last-write-wins; a
      // duplicate physical name on either side must THROW here, never collapse.
      assertUniqueColumnNames('pg', base, pgTableConfig(pg).columns);
      assertUniqueColumnNames(
        'sqlite',
        base,
        sqliteTableConfig(sqlite).columns
      );
      const pgCols = new Map<string, any>(
        pgTableConfig(pg).columns.map((c: any) => [c.name, c])
      );
      for (const lite of sqliteTableConfig(sqlite).columns as any[]) {
        const p = pgCols.get(lite.name);
        if (!p) continue;
        const pair = `${pgTypeSignature(p)} <=> ${sqliteTypeSignature(lite)}`;
        seen.set(pair, (seen.get(pair) ?? 0) + 1);
      }
    }
    const seenPairs = new Set(seen.keys());
    const unlisted = [...seenPairs].filter(
      (p) => !ALLOWED_TYPE_SIGNATURE_PAIRS.has(p)
    );
    const staleAllowed = [...ALLOWED_TYPE_SIGNATURE_PAIRS].filter(
      (p) => !seenPairs.has(p)
    );
    // No allowed pair may go stale (the list is shrink-only), and the unlisted
    // set must be exactly the three column-conditional pairs that are no longer
    // globally allowed. Every unlisted pair must be FULLY covered by an
    // exact-key KNOWN_DIFFERENCES entry (asserted below).
    const EXPECTED_UNLISTED = [
      'PgJsonb <=> SQLiteCustomColumn',
      'PgNumericNumber:numeric(10,6) <=> SQLiteReal',
      'PgUUID <=> SQLiteText',
    ];
    expect({ staleAllowed: staleAllowed.sort() }).toEqual({ staleAllowed: [] });
    expect(observedUnlistedTypeSigPairs()).toEqual(EXPECTED_UNLISTED);
    expect(unlisted.sort()).toEqual(EXPECTED_UNLISTED);
    // 302 columns compared.
    const total = [...seen.values()].reduce((a, b) => a + b, 0);
    expect(total).toBe(302);
    expect(seenPairs.size).toBe(
      ALLOWED_TYPE_SIGNATURE_PAIRS.size + unlisted.length
    );
  });

  it('A: the TOTAL type-pair membership pin is exact, complete and ordered (302 columns)', () => {
    // Control 1 — the pin is exact and complete. The observed membership must
    // equal the pin as a SET (same columns, same pairs) AND as an ARRAY (same
    // order), and both must hold exactly 302 entries. The array compare is what
    // catches ordering drift; the length pins catch an added/removed column.
    const observed = observedTypePairMembership();
    expect(observed.length).toBe(302);
    expect(EXPECTED_TYPE_PAIR_MEMBERSHIP.length).toBe(302);
    // Set equality (order-independent) — names any difference precisely.
    expect(
      diffTypePairMembership(EXPECTED_TYPE_PAIR_MEMBERSHIP, observed)
    ).toEqual([]);
    // Array equality (order-sensitive) — the pin is stored sorted.
    expect(observed).toEqual(EXPECTED_TYPE_PAIR_MEMBERSHIP);
  });

  it('A: the membership comparison is NOT vacuous — a removed entry is named', () => {
    // Control 2 — remove ONE entry from a COPY of the pin and require the diff to
    // report EXACTLY that one column as the difference. This proves the diff
    // logic detects a missing entry and names it (not a 302-line dump).
    const copy = EXPECTED_TYPE_PAIR_MEMBERSHIP.filter(
      (e) => e !== 'PgBigInt53 <=> SQLiteInteger|sessions.expires_at'
    );
    expect(copy.length).toBe(301);
    const observed = observedTypePairMembership();
    const diff = diffTypePairMembership(copy, observed);
    expect(diff).toEqual([
      'sessions.expires_at: not in the pin (observed PgBigInt53 <=> SQLiteInteger)',
    ]);
    // And the full pin produces no diff (the control is not always-firing).
    expect(
      diffTypePairMembership(EXPECTED_TYPE_PAIR_MEMBERSHIP, observed)
    ).toEqual([]);
  });

  it('A: a bigint->integer narrowing transition produces a DIFFERENT membership string', () => {
    // Control 3 — the exact blind spot. A pg `bigint` column vs a sqlite
    // `integer` column and the SAME pair with pg `integer` vs sqlite `integer`
    // must produce DIFFERENT membership strings, so the pin distinguishes the
    // narrowing (int64 -> int32) that the pair-set allowlist could not see.
    const pgBig = pgTable('a_narrow', {
      t: pgBigint('t', { mode: 'number' }),
    });
    const liteInt = sqliteTable('a_narrow', { t: sqliteInteger('t') });
    const pgInt = pgTable('a_narrow', { t: pgInteger('t') });
    const membershipOf = (pgT: any): string => {
      const pgCols = new Map<string, any>(
        pgTableConfig(pgT).columns.map((c: any) => [c.name, c])
      );
      const lite = sqliteTableConfig(liteInt).columns[0] as any;
      const p = pgCols.get(lite.name)!;
      const pair = `${pgTypeSignature(p)} <=> ${sqliteTypeSignature(lite)}`;
      return `${pair}|a_narrow.${lite.name}`;
    };
    const bigMember = membershipOf(pgBig);
    const intMember = membershipOf(pgInt);
    expect(bigMember).toBe('PgBigInt53 <=> SQLiteInteger|a_narrow.t');
    expect(intMember).toBe('PgInteger <=> SQLiteInteger|a_narrow.t');
    // The narrowing changes the membership string — the pin sees it.
    expect(bigMember).not.toBe(intMember);
  });

  it('A: a widening transition (integer->bigint) ALSO changes the membership string', () => {
    // Control 5 — widening must fail too, not only narrowing. The pg side's
    // integer type changing in EITHER direction moves the column between the two
    // groups. Assert both directions against the same sqlite `integer` column.
    const liteInt = sqliteTable('a_widen', { t: sqliteInteger('t') });
    const pgInt = pgTable('a_widen', { t: pgInteger('t') });
    const pgBig = pgTable('a_widen', { t: pgBigint('t', { mode: 'number' }) });
    const membershipOf = (pgT: any): string => {
      const pgCols = new Map<string, any>(
        pgTableConfig(pgT).columns.map((c: any) => [c.name, c])
      );
      const lite = sqliteTableConfig(liteInt).columns[0] as any;
      const p = pgCols.get(lite.name)!;
      return `${pgTypeSignature(p)} <=> ${sqliteTypeSignature(lite)}|a_widen.${
        lite.name
      }`;
    };
    const intMember = membershipOf(pgInt);
    const bigMember = membershipOf(pgBig);
    expect(intMember).toBe('PgInteger <=> SQLiteInteger|a_widen.t');
    expect(bigMember).toBe('PgBigInt53 <=> SQLiteInteger|a_widen.t');
    // Both directions differ from the integer baseline.
    expect(bigMember).not.toBe(intMember);
  });

  it('A: the live schema has BOTH width groups non-empty and distinct', () => {
    // Control 4 — a real-schema control. The live `sessions.expires_at` is in
    // the width-exact `PgBigInt53 <=> SQLiteInteger` group and the live
    // `sessions.user_id` is in the width-mismatched `PgInteger <=> SQLiteInteger`
    // group, so the two groups are provably non-empty and distinct (the pin is
    // not comparing two empty sets).
    const observed = observedTypePairMembership();
    expect(observed).toContain(
      'PgBigInt53 <=> SQLiteInteger|sessions.expires_at'
    );
    expect(observed).toContain('PgInteger <=> SQLiteInteger|sessions.user_id');
    const bigIntCols = observed.filter((e) =>
      e.startsWith('PgBigInt53 <=> SQLiteInteger|')
    );
    const intCols = observed.filter((e) =>
      e.startsWith('PgInteger <=> SQLiteInteger|')
    );
    expect(bigIntCols.length).toBe(45);
    expect(intCols.length).toBe(60);
  });
  it('reports no drift outside the pinned known-differences list, and no stale list entry', () => {
    const drifts = collectRealDrifts();
    const registry = registryDrifts();
    // S23 (#365): a render failure must fail THIS gate directly, not only
    // through the separate R19.7 live-schema control.
    expect(renderFailures).toEqual([]);
    // A type-signature drift whose pair IS in the bidirectional allowed list is
    // an EXPECTED difference, not new drift — the pair list is the allowlist for
    // the `typeSig` surface. Anything else on that surface is new drift.
    const isAllowedTypeSig = (d: Drift): boolean => {
      if (!d.key.endsWith('.typeSig')) return false;
      const m = /pg=(.+) sqlite=(.+)$/.exec(d.line);
      return !!m && ALLOWED_TYPE_SIGNATURE_PAIRS.has(`${m[1]} <=> ${m[2]}`);
    };
    const all = [...drifts, ...registry];

    const unmatched = all.filter(
      (d) => !isAllowedTypeSig(d) && !KNOWN_DIFFERENCES.some((k) => k.match(d))
    );
    const staleAll = staleKnownDifferences(all);

    const schemaLines = drifts.length;
    const registryLines = registry.length;
    const allowedTypeSigLines = drifts.filter(isAllowedTypeSig).length;
    const allowlistedLines = drifts.filter((d) =>
      KNOWN_DIFFERENCES.some((k) => k.match(d))
    ).length;

    const report = [
      `Compared ${realPairs().size} table pairs; ${schemaLines} schema drift line(s), ${registryLines} registry drift line(s).`,
      `typeSig pairs allowed: ${allowedTypeSigLines}; allowlisted: ${allowlistedLines}; unmatched: ${unmatched.length}; stale: ${staleAll.length}.`,
      unmatched.length
        ? `NEW DRIFT (not allowlisted):\n${unmatched.map((d) => d.line).join('\n')}`
        : '',
      staleAll.length
        ? `STALE KNOWN-DIFFERENCE ENTRIES / KEYS (fix must remove them):\n${staleAll.join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    expect({
      unmatched: unmatched.map((d) => d.line),
      stale: staleAll,
    }).toEqual({
      unmatched: [],
      stale: [],
    });
    // Fail with the full deterministic report.
    if (unmatched.length || staleAll.length) throw new Error(report);
    // Pin the counts the brief requires (41 schema + 1 registry, 0/0). The 41 =
    // the 39 these lines held after #192 slice 2 retired the two `files.*`
    // jsonb-vs-text typeSig drifts PLUS the same two drifts back under the
    // tolerant custom pair (`PgJsonb <=> SQLiteCustomColumn`, exact-key entry
    // `files.tolerant-json.typeSig`): the custom type changes this gate's
    // typeSig rendering while its DDL stays plain `text` (drizzle-kit
    // generate emits no SQLite migration).
    expect({
      schemaLines,
      registryLines,
      allowedTypeSigLines,
      allowlistedLines,
    }).toEqual({
      schemaLines: 41,
      registryLines: 1,
      allowedTypeSigLines: 0,
      allowlistedLines: 41,
    });
  });

  it('every unlisted typeSig pair is FULLY covered by an exact-key entry (key membership checked)', () => {
    // A pair that is unlisted AND not fully covered is a FAILURE — that is the
    // whole point of moving the column-conditional pairs out of the global
    // allowlist. For each unlisted pair, EVERY drift carrying that pair must be
    // matched by a KNOWN_DIFFERENCES entry.
    //
    // Round 19, §9: the coverage assertion must ALSO check the MATCHED entry's
    // DECLARED key membership. Asking only "does SOME entry match this drift?"
    // lets an entry whose MATCHER is broader than its declared `keys` satisfy the
    // coverage (the exact weakness the sentinel control R17.9 hunts). So for
    // each covered drift we find the matching entry AND assert its declared
    // `keys` set CONTAINS the drift's key.
    const drifts = collectRealDrifts().filter((d) =>
      d.key.endsWith('.typeSig')
    );
    const unlisted = observedUnlistedTypeSigPairs();
    const uncovered: string[] = [];
    for (const pair of unlisted) {
      for (const d of drifts) {
        const m = /pg=(.+) sqlite=(.+)$/.exec(d.line);
        if (!m || `${m[1]} <=> ${m[2]}` !== pair) continue;
        const entry = KNOWN_DIFFERENCES.find((k) => k.match(d));
        if (!entry) {
          uncovered.push(`${pair} :: ${d.key}`);
          continue;
        }
        // The matched entry must DECLARE the drift's key in its exact `keys` set
        // (single-drift entries have no `keys`; their `id` IS the key).
        const declared = entry.keys
          ? new Set(entry.keys)
          : new Set<string>([entry.id]);
        if (!declared.has(d.key)) {
          uncovered.push(
            `${pair} :: ${d.key} (matched ${entry.id} but key not declared)`
          );
        }
      }
    }
    expect(uncovered).toEqual([]);
  });

  it('the observed UUID/numeric column key sets equal the pinned sets', () => {
    // A.4 — the two exact key sets are exhaustive. Compute the observed set of
    // columns carrying each column-conditional pair and compare to the pin.
    const observedUuid = new Set<string>();
    const observedNumeric = new Set<string>();
    for (const [base, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      // Round 25, §4 / R25.4: same name-keyed join as the inventory above.
      assertUniqueColumnNames('pg', base, pgTableConfig(pg).columns);
      assertUniqueColumnNames(
        'sqlite',
        base,
        sqliteTableConfig(sqlite).columns
      );
      const pgCols = new Map<string, any>(
        pgTableConfig(pg).columns.map((c: any) => [c.name, c])
      );
      for (const lite of sqliteTableConfig(sqlite).columns as any[]) {
        const p = pgCols.get(lite.name);
        if (!p) continue;
        const pgSig = pgTypeSignature(p);
        const liteSig = sqliteTypeSignature(lite);
        const key = `${base}.${lite.name}.typeSig`;
        if (pgSig === 'PgUUID' && liteSig === 'SQLiteText')
          observedUuid.add(key);
        if (
          pgSig === 'PgNumericNumber:numeric(10,6)' &&
          liteSig === 'SQLiteReal'
        )
          observedNumeric.add(key);
      }
    }
    expect([...observedUuid].sort()).toEqual([...UUID_TYPED_COLUMNS].sort());
    expect([...observedNumeric].sort()).toEqual(
      [...THEMES_COORDINATE_COLUMNS].sort()
    );
    expect(observedUuid.size).toBe(5);
    expect(observedNumeric.size).toBe(6);
  });

  it('R23.2: the LIVE app-generator behaviour census is EMPTY (every approved generator satisfies its contract)', () => {
    // Round 23, §2: run the approved BEHAVIOUR contract for every live app
    // generator (both dialects) and require ZERO offenders. An UNMAPPED generator
    // is skipped (it already fails R19.7); only `now` / `uuid-v4-weak` run.
    expect(liveAppGeneratorBehaviourOffenders()).toEqual([]);
  });

  it('R23.13: the LIVE NULL-ordering census is EXACTLY the pinned 32 instances / 26 indexes (D8 made executable)', () => {
    // Round 23, §13: the observable NULL-ordering differences (ASC pg NULLS LAST
    // vs sqlite NULLS FIRST, DESC the reverse) over NULLABLE indexed columns are
    // pinned to an exact set. A NEW nullable-column index (or a NOT NULL column
    // becoming nullable) trips this loudly; the wrong D8 pair
    // (`claim_tokens.community_id` is NOT NULL) is NOT in the set.
    const offenders = liveNullsOrderingOffenders();
    const indexNames = [
      ...new Set(offenders.map((o) => o.split(' [')[0])),
    ].sort();
    expect(offenders.length).toBe(EXPECTED_NULLS_ORDERING_INSTANCE_COUNT);
    expect(indexNames).toEqual(EXPECTED_NULLS_ORDERING_INDEXES);
    // The D8 pair that is NOT observable (claim_tokens.community_id is NOT NULL).
    expect(
      offenders.some((o) =>
        o.startsWith('claim_tokens.claim_tokens_community_idx')
      )
    ).toBe(false);
  });

  it('confirms the SQLite integer-primary-key hasDefault artifact does NOT surface as drift', () => {
    // communityMapConfigs.community_id, communityStewards.community_id,
    // communityArchiveCustody.community_id, installationBootstrap.id all report
    // hasDefault=true on the SQLite side (rowid alias). Under the primaryKey()
    // -> none classification rule they must NOT appear as drift, and must NOT be
    // in the known-differences list. Assert BOTH: no drift key, AND the SQLite
    // column classifies as `none` (its `default` is undefined; only `hasDefault`
    // is true — the Drizzle representation artifact).
    const drifts = collectRealDrifts();
    const artifactKeys = [
      'communityMapConfigs.community_id.default',
      'communityStewards.community_id.default',
      'communityArchiveCustody.community_id.default',
      'installationBootstrap.id.default',
    ];
    for (const key of artifactKeys) {
      expect(drifts.some((d) => d.key === key)).toBe(false);
    }

    // Independently confirm the artifact columns classify as `none` on the
    // SQLite side even though `hasDefault === true`.
    const pairs = realPairs();
    const artifactColumns: [string, string][] = [
      ['communityMapConfigs', 'community_id'],
      ['communityStewards', 'community_id'],
      ['communityArchiveCustody', 'community_id'],
      ['installationBootstrap', 'id'],
    ];
    for (const [table, col] of artifactColumns) {
      const sqliteCfg = sqliteTableConfig(pairs.get(table)!.sqlite);
      const column = sqliteCfg.columns.find((c: any) => c.name === col);
      expect(column).toBeDefined();
      expect(column!.hasDefault).toBe(true);
      expect(column!.default).toBeUndefined();
      expect(defaultShape(column)).toBe('none');
    }
  });
});

// ---------------------------------------------------------------------------
// Negative controls: prove the comparator detects each drift class.
// Built from SYNTHETIC table pairs; the real schema is never mutated.
// ---------------------------------------------------------------------------

describe('schema dialect parity comparator (negative controls)', () => {
  it('detects a column present on only one side', () => {
    const pg = pgTable('neg_col', { id: pgText('id').primaryKey() });
    const lite = sqliteTable('neg_col', {
      id: sqliteText('id').primaryKey(),
      extra: sqliteText('extra'),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(drifts.some((d) => d.key === 'neg.column.extra.presence')).toBe(
      true
    );
  });

  it('detects a notNull difference', () => {
    const pg = pgTable('neg_nn', { a: pgText('a').notNull() });
    const lite = sqliteTable('neg_nn', { a: sqliteText('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) => d.key === 'neg.a.notNull' && /pg=true sqlite=false/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a typeSig difference', () => {
    // pg text vs sqlite integer: `PgText <=> SQLiteInteger` is NOT an allowed
    // pair, so the signature comparison reports it.
    const pg = pgTable('neg_dt', { a: pgText('a') });
    const lite = sqliteTable('neg_dt', { a: sqliteInteger('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.typeSig' &&
          /pg=PgText sqlite=SQLiteInteger/.test(d.line)
      )
    ).toBe(true);
    // The coarse `dataType` surface is GONE (replaced, not duplicated).
    expect(drifts.some((d) => d.key === 'neg.a.dataType')).toBe(false);
  });

  it('does NOT report an ALLOWED type-signature pair as drift (shrink-only list)', () => {
    // `PgText <=> SQLiteText` is in the allowed list: an expected difference,
    // never drift. The list is what makes the typeSig surface bidirectional.
    const pg = pgTable('neg_sig_ok', { a: pgText('a') });
    const lite = sqliteTable('neg_sig_ok', { a: sqliteText('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(drifts.some((d) => d.key === 'neg.a.typeSig')).toBe(false);
  });

  it('detects a pg numeric(10,3) vs sqlite real pair (precision is visible)', () => {
    const pg = pgTable('neg_num', {
      a: pgDecimal('a', { precision: 10, scale: 3, mode: 'number' }),
    });
    const lite = sqliteTable('neg_num', { a: sqliteReal('a') });
    const pgSig = pgTypeSignature(pgTableConfig(pg).columns[0] as any);
    const liteSig = sqliteTypeSignature(
      sqliteTableConfig(lite).columns[0] as any
    );
    // The declared precision is part of the signature: (10,3) != (10,6).
    expect(pgSig).toBe('PgNumericNumber:numeric(10,3)');
    expect(`${pgSig} <=> ${liteSig}`).not.toBe(
      'PgNumericNumber:numeric(10,6) <=> SQLiteReal'
    );
    expect(ALLOWED_TYPE_SIGNATURE_PAIRS.has(`${pgSig} <=> ${liteSig}`)).toBe(
      false
    );
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.typeSig' &&
          /pg=PgNumericNumber:numeric\(10,3\) sqlite=SQLiteReal/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a pg timestamp(6) vs sqlite ts(ms) pair', () => {
    const pg = pgTable('neg_tsprec', {
      a: pgTimestamp('a', { precision: 6 }),
    });
    const lite = sqliteTable('neg_tsprec', {
      a: sqliteInteger('a', { mode: 'timestamp_ms' }),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.typeSig' &&
          /pg=ts\(p=6\) sqlite=ts\(ms\)/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a sqlite seconds timestamp vs pg ts(ms)', () => {
    const pg = pgTable('neg_tssec', {
      a: pgTimestamp('a', { precision: 3 }),
    });
    const lite = sqliteTable('neg_tssec', {
      a: sqliteInteger('a', { mode: 'timestamp' }),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.typeSig' && /pg=ts\(ms\) sqlite=ts\(s\)/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a pg integer vs sqlite real pair (same coarse dataType)', () => {
    // Both are `number` under the old `dataType` comparison — invisible there.
    const pg = pgTable('neg_intreal', { a: pgInteger('a') });
    const lite = sqliteTable('neg_intreal', { a: sqliteReal('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.typeSig' &&
          /pg=PgInteger sqlite=SQLiteReal/.test(d.line)
      )
    ).toBe(true);
  });

  it('classifies a pg uuid vs sqlite text pair by signature, not coarse dataType', () => {
    // Both are `string` under the old `dataType` comparison — invisible there.
    // The SIGNATURE distinguishes them (`PgUUID` vs `SQLiteText`). The pair is
    // NO LONGER globally allowed: it is a column-conditional pair justified only
    // for the five UUID columns via an exact-key KNOWN_DIFFERENCES entry, so the
    // comparator reports it as a drift (suppressed only for those exact keys).
    const pg = pgTable('neg_uuid', { a: pgUuid('a') });
    const lite = sqliteTable('neg_uuid', { a: sqliteText('a') });
    const pgCol = pgTableConfig(pg).columns[0] as any;
    const liteCol = sqliteTableConfig(lite).columns[0] as any;
    expect(pgCol.dataType).toBe(liteCol.dataType); // coarse kinds are equal
    const pgSig = pgTypeSignature(pgCol);
    const liteSig = sqliteTypeSignature(liteCol);
    expect(pgSig).toBe('PgUUID');
    expect(liteSig).toBe('SQLiteText');
    expect(pgSig).not.toBe(liteSig); // the signature distinguishes them
    // Not in the global allowlist anymore — it is column-conditional.
    expect(ALLOWED_TYPE_SIGNATURE_PAIRS.has(`${pgSig} <=> ${liteSig}`)).toBe(
      false
    );
    // The comparator DOES report the typeSig drift for a non-UUID column.
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(drifts.some((d) => d.key === 'neg.a.typeSig')).toBe(true);
    // But the UUID entry's matcher rejects this non-listed key.
    const uuidEntry = KNOWN_DIFFERENCES.find((k) => k.id === 'uuid.typeSig')!;
    const typeSigDrift = drifts.find((d) => d.key === 'neg.a.typeSig')!;
    expect(uuidEntry.match(typeSigDrift)).toBe(false);
  });

  it('A.2: a NEW column adopting the UUID pair is rejected (matcher returns false)', () => {
    // Synthetic pair: pg `uuid` vs sqlite `text` on a table that is NOT one of
    // the five. Its typeSig drift key is not in the UUID key set, so the entry's
    // matcher returns false — it would be an UNMATCHED drift and fail the gate.
    const pg = pgTable('neg_uuid_new', { a: pgUuid('a') });
    const lite = sqliteTable('neg_uuid_new', { a: sqliteText('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const typeSig = drifts.find((d) => d.key === 'neg.a.typeSig')!;
    expect(typeSig).toBeDefined();
    // Prove the rejection is because of the KEY, not the values: the line still
    // carries the exact expected value pattern.
    expect(typeSig.line).toMatch(/pg=PgUUID sqlite=SQLiteText$/);
    const uuidEntry = KNOWN_DIFFERENCES.find((k) => k.id === 'uuid.typeSig')!;
    expect(uuidEntry.match(typeSig)).toBe(false);
    // And no allowlist entry at all may claim it.
    expect(KNOWN_DIFFERENCES.some((k) => k.match(typeSig))).toBe(false);
  });

  it('A.3: a NEW column adopting the numeric pair is rejected (matcher returns false)', () => {
    // Same shape with pg decimal(10,6) vs sqlite real on a non-themes table.
    const pg = pgTable('neg_num_new', {
      a: pgDecimal('a', { precision: 10, scale: 6, mode: 'number' }),
    });
    const lite = sqliteTable('neg_num_new', { a: sqliteReal('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const typeSig = drifts.find((d) => d.key === 'neg.a.typeSig')!;
    expect(typeSig).toBeDefined();
    // The value pattern matches exactly; the rejection is purely the KEY.
    expect(typeSig.line).toMatch(
      /pg=PgNumericNumber:numeric\(10,6\) sqlite=SQLiteReal$/
    );
    const themesEntry = KNOWN_DIFFERENCES.find(
      (k) => k.id === 'themes.coordinates.typeSig'
    )!;
    expect(themesEntry.match(typeSig)).toBe(false);
    expect(KNOWN_DIFFERENCES.some((k) => k.match(typeSig))).toBe(false);
  });

  it('detects a missing index', () => {
    const pg = pgTable('neg_idx', { a: pgText('a') }, (t) => [
      pgIndex('neg_idx_a').on(t.a),
    ]);
    const lite = sqliteTable('neg_idx', { a: sqliteText('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key ===
            'neg.index.9:neg_idx_a|54:1:a|11:asc=default|13:nulls=default|15:opclass=default|6:where=|13:using=default|12:only=default' &&
          /pg=present sqlite=<missing>/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a foreign key with a different onDelete', () => {
    const pg = pgTable('neg_fk', {
      communityId: pgInteger('community_id').references(
        () => communitiesPg.id,
        { onDelete: 'cascade' }
      ),
    });
    const lite = sqliteTable('neg_fk', {
      communityId: sqliteInteger('community_id').references(
        () => communitiesSqlite.id,
        { onDelete: 'set null' }
      ),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    // The onDelete action is part of the FK identity string, so a differing
    // action surfaces as two set-difference lines: the pg variant and the sqlite
    // variant. Both must be reported for the gate to catch the mismatch.
    expect(
      drifts.some(
        (d) =>
          d.key.startsWith('neg.fk.') &&
          d.key.includes('cascade') &&
          /pg=present sqlite=<missing>/.test(d.line)
      )
    ).toBe(true);
    expect(
      drifts.some(
        (d) =>
          d.key.startsWith('neg.fk.') &&
          d.key.includes('set null') &&
          /pg=<missing> sqlite=present/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a missing CHECK constraint', () => {
    const pg = pgTable('neg_ck', { a: pgText('a') }, (t) => [
      pgCheck('neg_ck_a_check', sql`${t.a} in ('x')`),
    ]);
    const lite = sqliteTable('neg_ck', { a: sqliteText('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key ===
            `neg.check.${frameParts(
              'neg_ck_a_check',
              "q:c:11:6:neg_ck1:a,t:9: in ('x')"
            )}` && /pg=present sqlite=<missing>/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a literal default present on pg but absent on sqlite', () => {
    // Regression for the false negative fixed in this slice: a LITERAL default
    // (`.default(true)`) is stored as a raw boolean, not a `queryChunks` object.
    // Under the old object-only rule BOTH sides classified `none` and no drift
    // was reported. It MUST now be detected.
    const pg = pgTable('neg_lit_pg', { a: pgBoolean('a').default(true) });
    const lite = sqliteTable('neg_lit_pg', { a: sqliteInteger('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.default' && /pg=literal sqlite=none/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a literal default present on sqlite but absent on pg', () => {
    const pg = pgTable('neg_lit_lite', { a: pgInteger('a') });
    const lite = sqliteTable('neg_lit_lite', {
      a: sqliteInteger('a').default(0),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.default' && /pg=none sqlite=literal/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects different literal default VALUES on the two sides', () => {
    // Both sides are `literal` shape, so a shape-only comparison would MISS
    // this. The literal-value comparison must surface it with both values shown.
    const pg = pgTable('neg_lit_val', { a: pgBoolean('a').default(true) });
    const lite = sqliteTable('neg_lit_val', {
      a: sqliteInteger('a', { mode: 'boolean' }).default(false),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.defaultValue' &&
          /pg=boolean:true sqlite=boolean:false/.test(d.line)
      )
    ).toBe(true);
  });

  it('does not treat a pg integer default 1 and a pg boolean default true as equal', () => {
    // Type-distinct primitives must not collide: `1` vs `true`.
    const pg = pgTable('neg_lit_type', { a: pgInteger('a').default(1) });
    const lite = sqliteTable('neg_lit_type', {
      a: sqliteInteger('a', { mode: 'boolean' }).default(true),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    // dataType also differs (number vs boolean), but the default-value drift
    // must be present too with the distinct stringified values.
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.defaultValue' &&
          /pg=number:1 sqlite=boolean:true/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a literal default on the nullable side even when notNull also differs', () => {
    // The literal-default path must not be short-circuited by other drift on
    // the same column: notNull differs AND the nullable (sqlite) side carries a
    // literal default. BOTH lines must be reported.
    const pg = pgTable('neg_lit_nn', { a: pgText('a').notNull() });
    const lite = sqliteTable('neg_lit_nn', {
      a: sqliteText('a').default('x'),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) => d.key === 'neg.a.notNull' && /pg=true sqlite=false/.test(d.line)
      )
    ).toBe(true);
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.default' && /pg=none sqlite=literal/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a pg LITERAL default vs a sqlite SQL-expression default (item 1)', () => {
    // The core bug this slice closes: a constant default on one side and a
    // timestamp/expression default on the other. Under the OLD 3-value bucket
    // both classified `sql` and NO drift was reported. Under the 4-value shape
    // they are `literal` vs `sqlExpr` and MUST be detected.
    const pg = pgTable('neg_lit_vs_expr', { a: pgBoolean('a').default(true) });
    const lite = sqliteTable('neg_lit_vs_expr', {
      a: sqliteText('a').default(sql`'now'`),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.default' && /pg=literal sqlite=sqlExpr/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a sqlite LITERAL default vs a pg SQL-expression default (item 1 mirror)', () => {
    const pg = pgTable('neg_expr_vs_lit', {
      a: pgText('a').default(sql`'now'`),
    });
    const lite = sqliteTable('neg_expr_vs_lit', {
      a: sqliteInteger('a').default(0),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.default' && /pg=sqlExpr sqlite=literal/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a bigint literal default and does NOT throw (item 2)', () => {
    // `JSON.stringify(10n)` throws; the canonical serializer must be total.
    // Both sides are literal so the value comparison (and bigint canonical-
    // ization) actually runs. `bigint:10` vs `number:10` must be distinct.
    const pg = pgTable('neg_bigint', {
      a: pgBigint('a', { mode: 'bigint' }).default(10n),
    });
    const lite = sqliteTable('neg_bigint', {
      a: sqliteInteger('a').default(10),
    });
    let drifts: ReturnType<typeof comparePair>;
    expect(() => {
      drifts = comparePair('neg', pgTableConfig(pg), sqliteTableConfig(lite));
    }).not.toThrow();
    expect(
      drifts!.some(
        (d) =>
          d.key === 'neg.a.defaultValue' &&
          /pg=bigint:10 sqlite=number:10/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects an array literal default present on pg but absent on sqlite (item 2)', () => {
    const pg = pgTable('neg_arr', { a: pgText('a').array().default([]) });
    const lite = sqliteTable('neg_arr', { a: sqliteText('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.default' && /pg=literal sqlite=none/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects $onUpdateFn present on pg but absent on sqlite (item 3)', () => {
    const pg = pgTable('neg_onupdate', {
      a: pgText('a').$onUpdateFn(() => 'x'),
    });
    const lite = sqliteTable('neg_onupdate', { a: sqliteText('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    // Compared by CONTENT now: pg carries an (unmapped) generator that FAILS
    // CLOSED to a NAMED `<render-failed:unmappable>` marker (Round 22, §2), so
    // it is never a comparable `app:unmapped:` value; sqlite is `none`.
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.onUpdateFn' &&
          /pg=<render-failed:unmappable> sqlite=none/.test(d.line)
      )
    ).toBe(true);
  });

  it('detects a generated column present on one side only (item 3)', () => {
    const pg = pgTable('neg_generated', {
      a: pgText('a'),
      b: pgText('b').generatedAlwaysAs(sql`'x'`),
    });
    const lite = sqliteTable('neg_generated', {
      a: sqliteText('a'),
      b: sqliteText('b'),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    // Compared by CONTENT now: pg has a `stored` generated expr, sqlite `none`.
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.b.generated' &&
          /pg=expr:sqlExpr:q:t:3:'x';type:always;mode:stored sqlite=none/.test(
            d.line
          )
      )
    ).toBe(true);
  });

  it('detects an autoIncrement (serial vs plain integer) difference (item 3)', () => {
    // pg `serial` auto-generates; a plain sqlite integer does not. The
    // normalized semantic must surface the mismatch.
    const pg = pgTable('neg_autoinc', { a: pgInteger('a').primaryKey() });
    const lite = sqliteTable('neg_autoinc', {
      a: sqliteInteger('a').primaryKey({ autoIncrement: true }),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.autoIncrement' && /pg=false sqlite=true/.test(d.line)
      )
    ).toBe(true);
  });

  it('does NOT mask a literal-VALUE drift under a key-only `.default` entry (finding 1)', () => {
    // Regression for finding 1: the `files.id.default` entry justifies a SHAPE
    // drift (sqlExpr vs app) and is now pinned to that shape pair. A future
    // literal-VALUE drift on the same column is emitted under `.defaultValue`
    // and MUST be reported as UNMATCHED (i.e. it would fail the gate).
    const valueDrift: Drift = {
      key: 'files.id.defaultValue',
      line: '[SCHEMA DRIFT] files.id.defaultValue: pg=string:aaaaaaaa-1111 sqlite=string:bbbbbbbb-2222',
    };
    const filesIdEntry = KNOWN_DIFFERENCES.find(
      (k) => k.id === 'files.id.default'
    )!;
    expect(filesIdEntry.match(valueDrift)).toBe(false);
    // And no allowlist entry at all may claim it.
    expect(KNOWN_DIFFERENCES.some((k) => k.match(valueDrift))).toBe(false);
  });

  it('does NOT mask a fifth, un-named themes index (finding 2)', () => {
    // The `themes.indexes` entry names exactly four indexes. A fifth pg-only
    // index must NOT be matched by it.
    const fifthDrift: Drift = {
      key: 'themes.index.21:idx_themes_created_at|64:10:created_at|11:asc=default|13:nulls=default|15:opclass=default|6:where=|13:using=default|12:only=default',
      line: '[SCHEMA DRIFT] themes.index.21:idx_themes_created_at|64:10:created_at|11:asc=default|13:nulls=default|15:opclass=default|6:where=|13:using=default|12:only=default: pg=present sqlite=<missing>',
    };
    const themesEntry = KNOWN_DIFFERENCES.find(
      (k) => k.id === 'themes.indexes'
    )!;
    expect(themesEntry.match(fifthDrift)).toBe(false);

    // And the comparator actually emits the extra drift for a synthetic themes
    // pair that carries a fifth pg-only index, while still matching the four
    // named ones.
    const pg = pgTable(
      'themes',
      {
        id: pgText('id').primaryKey(),
        community_id: pgText('community_id'),
        active: pgText('active'),
        name: pgText('name'),
        created_at: pgText('created_at'),
      },
      (t) => [
        pgIndex('idx_themes_community_id').on(t.community_id),
        pgIndex('idx_themes_active').on(t.active),
        pgIndex('idx_themes_name').on(t.name),
        pgIndex('idx_themes_community_active').on(t.community_id, t.active),
        pgIndex('idx_themes_created_at').on(t.created_at),
      ]
    );
    const lite = sqliteTable('themes', {
      id: sqliteText('id').primaryKey(),
      community_id: sqliteText('community_id'),
      active: sqliteText('active'),
      name: sqliteText('name'),
      created_at: sqliteText('created_at'),
    });
    const drifts = comparePair(
      'themes',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const fifth = drifts.find(
      (d) =>
        d.key ===
        'themes.index.21:idx_themes_created_at|64:10:created_at|11:asc=default|13:nulls=default|15:opclass=default|6:where=|13:using=default|12:only=default'
    );
    expect(fifth).toBeDefined();
    expect(themesEntry.match(fifth!)).toBe(false);
    // The four named indexes are still matched by the entry.
    for (const key of THEMES_INDEX_KEYS) {
      const d = drifts.find((x) => x.key === key);
      expect(d).toBeDefined();
      expect(themesEntry.match(d!)).toBe(true);
    }
  });

  it('themes.indexes: the live accepted direction (pg=present sqlite=<missing>) still matches', () => {
    // Control 1 — the entry must NOT go stale: for each of the four real keys a
    // live drift ending in `pg=present sqlite=<missing>` must exist and be
    // matched by the exception's OWN predicate (looked up by id, not copied).
    const themesEntry = KNOWN_DIFFERENCES.find(
      (k) => k.id === 'themes.indexes'
    )!;
    const drifts = collectRealDrifts();
    for (const key of THEMES_INDEX_KEYS) {
      const live = drifts.find(
        (d) => d.key === key && /pg=present sqlite=<missing>$/.test(d.line)
      );
      expect(live).toBeDefined();
      expect(themesEntry.match(live!)).toBe(true);
    }
  });

  it('themes.indexes: the reversed gap (pg=<missing> sqlite=present) is NOT accepted', () => {
    // Control 2 — an index MOVED from pg to sqlite keeps the same key with the
    // values reversed. The entry must reject it, otherwise a disappeared pg
    // index leaves the gate green.
    const themesEntry = KNOWN_DIFFERENCES.find(
      (k) => k.id === 'themes.indexes'
    )!;
    const reversed: Drift = {
      key: 'themes.index.17:idx_themes_active|59:6:active|11:asc=default|13:nulls=default|15:opclass=default|6:where=|13:using=default|12:only=default',
      line: '[SCHEMA DRIFT] themes.index.17:idx_themes_active|59:6:active|11:asc=default|13:nulls=default|15:opclass=default|6:where=|13:using=default|12:only=default: pg=<missing> sqlite=present',
    };
    expect(themesEntry.match(reversed)).toBe(false);
    // And no allowlist entry at all may claim the reversed gap.
    expect(KNOWN_DIFFERENCES.some((k) => k.match(reversed))).toBe(false);
  });

  it('themes.indexes: every KNOWN_DIFFERENCES matcher pins the pg/sqlite VALUES (class sweep)', () => {
    // Control 3 — the class sweep. Each entry must pin the pg/sqlite VALUES, not
    // merely the key, so a reversed or different-valued drift can never be
    // silently accepted. A key-only matcher is the defect this slice closes.
    //
    // FIXED (E1): probe the two sides SEPARATELY. Mutating BOTH values at once
    // let a matcher that pins only ONE side (e.g. `/pg=none/` without the sqlite
    // part) pass. Now we mutate ONLY the pg value (sqlite keeps its real value)
    // and ONLY the sqlite value, and require the matcher to reject BOTH mutants.
    // We also iterate EVERY matched drift (`all.filter(...)`, asserting it is
    // non-empty) instead of only the first, so multi-key entries are probed on
    // every key.
    const keyOnly: string[] = [];
    const all = [...collectRealDrifts(), ...registryDrifts()];
    for (const entry of KNOWN_DIFFERENCES) {
      const matched = all.filter((d) => entry.match(d));
      if (matched.length === 0) {
        keyOnly.push(`${entry.id} (no live drift to probe)`);
        continue;
      }
      for (const real of matched) {
        const m = /^(.*: )pg=(\S+) sqlite=(\S+)$/.exec(real.line);
        expect(m).not.toBeNull();
        const pgMutant: Drift = {
          key: real.key,
          line: `${m![1]}pg=<MUTATED> sqlite=${m![3]}`,
        };
        const liteMutant: Drift = {
          key: real.key,
          line: `${m![1]}pg=${m![2]} sqlite=<MUTATED>`,
        };
        if (entry.match(pgMutant)) keyOnly.push(`${entry.id} (pg side)`);
        if (entry.match(liteMutant)) keyOnly.push(`${entry.id} (sqlite side)`);
      }
    }
    expect(keyOnly).toEqual([]);
  });

  it('emits a value-drift key DISTINCT from the shape-drift key (finding 1)', () => {
    // Same table+column, both literal but with different values -> value drift.
    // Its key must be `.defaultValue`, never the shape key `.default`.
    const pg = pgTable('neg_key_distinct', { a: pgBoolean('a').default(true) });
    const lite = sqliteTable('neg_key_distinct', {
      a: sqliteInteger('a', { mode: 'boolean' }).default(false),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const valueDrift = drifts.find((d) =>
      /pg=boolean:true sqlite=boolean:false/.test(d.line)
    );
    expect(valueDrift).toBeDefined();
    expect(valueDrift!.key).toBe('neg.a.defaultValue');
    expect(valueDrift!.key).not.toBe('neg.a.default');

    // A pure shape drift on the same column keeps the `.default` key.
    const pg2 = pgTable('neg_key_shape', { a: pgBoolean('a').default(true) });
    const lite2 = sqliteTable('neg_key_shape', { a: sqliteInteger('a') });
    const shapeDrifts = comparePair(
      'neg',
      pgTableConfig(pg2),
      sqliteTableConfig(lite2)
    );
    const shapeDrift = shapeDrifts.find((d) =>
      /pg=literal sqlite=none/.test(d.line)
    );
    expect(shapeDrift).toBeDefined();
    expect(shapeDrift!.key).toBe('neg.a.default');
    expect(shapeDrift!.key).not.toBe(valueDrift!.key);
  });

  it('timestamp rule ignores a `.defaultValue` line but fires on the shape line', () => {
    // The exact-key timestamp rule must not match a literal-VALUE drift
    // (now keyed `.defaultValue`) and must still match the sqlExpr-vs-app shape
    // drift for a listed table's created_at/updated_at.
    const valueDrift: Drift = {
      key: 'communities.created_at.defaultValue',
      line: '[SCHEMA DRIFT] communities.created_at.defaultValue: pg=string:x sqlite=string:y',
    };
    const shapeDrift: Drift = {
      key: 'communities.created_at.default',
      line: '[SCHEMA DRIFT] communities.created_at.default: pg=sqlExpr sqlite=app',
    };
    expect(timestampDefaultRule(valueDrift)).toBe(false);
    expect(timestampDefaultRule(shapeDrift)).toBe(true);
    // A non-timestamp column can never match the rule.
    const otherCol: Drift = {
      key: 'communities.locale.default',
      line: '[SCHEMA DRIFT] communities.locale.default: pg=sqlExpr sqlite=app',
    };
    expect(timestampDefaultRule(otherCol)).toBe(false);
  });

  it('item 6: a NEW table timestamp default is NOT matched (exact key set)', () => {
    // The rule is an EXACT key set, not a `^(.*)\.` wildcard: a brand-new
    // table's created_at sqlExpr-vs-app drift must be UNMATCHED (new drift).
    const newTable: Drift = {
      key: 'brandNewTable.created_at.default',
      line: '[SCHEMA DRIFT] brandNewTable.created_at.default: pg=sqlExpr sqlite=app',
    };
    expect(timestampDefaultRule(newTable)).toBe(false);
    expect(KNOWN_DIFFERENCES.some((k) => k.match(newTable))).toBe(false);
    // All 21 real keys still match.
    for (const key of TIMESTAMP_DEFAULT_KEYS) {
      const d: Drift = {
        key,
        line: `[SCHEMA DRIFT] ${key}: pg=sqlExpr sqlite=app`,
      };
      expect(timestampDefaultRule(d)).toBe(true);
    }
    expect(TIMESTAMP_DEFAULT_KEYS.size).toBe(21);
  });

  // -------------------------------------------------------------------------
  // FIX 1: the FK TARGET TABLE is part of the identity
  // -------------------------------------------------------------------------

  it('FIX 1: an FK pointing at a DIFFERENT table is detected (same explicit name, same target columns)', () => {
    // Control 1 — the exact blind spot. Both sides use the SAME explicit
    // constraint name and the SAME target column name, so ONLY the target table
    // differs. Every synthetic table here has a column literally named `name`,
    // i.e. the shape that defeated the old code: `ref.foreignTable.name` was
    // that COLUMN OBJECT (`[object Object]`) on both sides, so the two tokens
    // collided and NOTHING reported the drift.
    const targetAPg = pgTable('neg_fk_tgt_a_pg', {
      id: pgText('id').primaryKey(),
      name: pgText('name'),
    });
    const targetBPg = pgTable('neg_fk_tgt_b_pg', {
      id: pgText('id').primaryKey(),
      name: pgText('name'),
    });
    const targetASqlite = sqliteTable('neg_fk_tgt_a_lite', {
      id: sqliteText('id').primaryKey(),
      name: sqliteText('name'),
    });
    const targetBSqlite = sqliteTable('neg_fk_tgt_b_lite', {
      id: sqliteText('id').primaryKey(),
      name: sqliteText('name'),
    });
    const pgSrc = pgTable(
      'neg_fk_tgt_src_pg',
      { id: pgText('id').primaryKey(), aId: pgInteger('a_id') },
      (t) => [
        pgForeignKey({
          name: 'neg_fk_same_name',
          columns: [t.aId],
          foreignColumns: [targetAPg.id],
        }),
      ]
    );
    const liteSrc = sqliteTable(
      'neg_fk_tgt_src_lite',
      { id: sqliteText('id').primaryKey(), aId: sqliteInteger('a_id') },
      (t) => [
        sqliteForeignKey({
          name: 'neg_fk_same_name',
          columns: [t.aId],
          foreignColumns: [targetBSqlite.id],
        }),
      ]
    );
    // Both target tables are `name`-bearing, so under the OLD expression both
    // tokens rendered the same `[object Object]` target.
    expect(targetAPg.name).toBeDefined();
    expect(targetBSqlite.name).toBeDefined();
    const drifts = comparePair(
      'neg',
      pgTableConfig(pgSrc),
      sqliteTableConfig(liteSrc)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.fk.'));
    expect(hit.length).toBe(2);
    expect(
      hit.some(
        (d) => d.key.includes('neg_fk_tgt_a_pg') && /pg=present/.test(d.line)
      )
    ).toBe(true);
    expect(
      hit.some(
        (d) =>
          d.key.includes('neg_fk_tgt_b_lite') && /sqlite=present/.test(d.line)
      )
    ).toBe(true);
    // The broken `[object Object]` / `undefined` target must not reappear.
    expect(hit.some((d) => d.key.includes('[object Object]'))).toBe(false);
    expect(hit.some((d) => d.key.includes('undefined'))).toBe(false);
    void targetASqlite;
  });

  it('FIX 1: the same pair pointing at the SAME table is NOT a drift', () => {
    // Control 2 — identical to control 1 except BOTH sides point at the SAME
    // target table: the tokens are equal, so nothing is reported.
    const targetPg = pgTable('neg_fk_same_tgt_pg', {
      id: pgText('id').primaryKey(),
      name: pgText('name'),
    });
    const targetLite = sqliteTable('neg_fk_same_tgt_pg', {
      id: sqliteText('id').primaryKey(),
      name: sqliteText('name'),
    });
    const pgSrc = pgTable(
      'neg_fk_same_tgt_src_pg',
      { id: pgText('id').primaryKey(), aId: pgInteger('a_id') },
      (t) => [
        pgForeignKey({
          name: 'neg_fk_same_name',
          columns: [t.aId],
          foreignColumns: [targetPg.id],
        }),
      ]
    );
    const liteSrc = sqliteTable(
      'neg_fk_same_tgt_src_lite',
      { id: sqliteText('id').primaryKey(), aId: sqliteInteger('a_id') },
      (t) => [
        sqliteForeignKey({
          name: 'neg_fk_same_name',
          columns: [t.aId],
          foreignColumns: [targetLite.id],
        }),
      ]
    );
    const drifts = comparePair(
      'neg',
      pgTableConfig(pgSrc),
      sqliteTableConfig(liteSrc)
    );
    expect(drifts.filter((d) => d.key.startsWith('neg.fk.'))).toEqual([]);
  });

  it('FIX 1: a differing TARGET COLUMN name is detected (same name, same target table)', () => {
    // Control 4 — same explicit constraint name, same target table, but the FK
    // references a DIFFERENT target column -> drift.
    // FIXED (E3): both target tables use the SAME SQL table name
    // (`neg_fk_col_tgt`), so the differing target COLUMN is the ONLY cause of
    // the drift. Previously the pg target was `neg_fk_col_pg` and the sqlite
    // target `neg_fk_col_lite` — different tables — so the test was not
    // actually testing a column difference.
    const targetPg = pgTable('neg_fk_col_tgt', {
      id: pgText('id').primaryKey(),
      name: pgText('name'),
      alt: pgText('alt'),
    });
    const targetLite = sqliteTable('neg_fk_col_tgt', {
      id: sqliteText('id').primaryKey(),
      name: sqliteText('name'),
      alt: sqliteText('alt'),
    });
    const pgSrc = pgTable(
      'neg_fk_col_src_pg',
      { id: pgText('id').primaryKey(), aId: pgInteger('a_id') },
      (t) => [
        pgForeignKey({
          name: 'neg_fk_same_name',
          columns: [t.aId],
          foreignColumns: [targetPg.id],
        }),
      ]
    );
    const liteSrc = sqliteTable(
      'neg_fk_col_src_lite',
      { id: sqliteText('id').primaryKey(), aId: sqliteInteger('a_id') },
      (t) => [
        sqliteForeignKey({
          name: 'neg_fk_same_name',
          columns: [t.aId],
          foreignColumns: [targetLite.alt],
        }),
      ]
    );
    const drifts = comparePair(
      'neg',
      pgTableConfig(pgSrc),
      sqliteTableConfig(liteSrc)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.fk.'));
    expect(hit.length).toBe(2);
    // The referenced-column lists are FRAMED components (Round 21, §2): decode
    // the to-list (framed index [3]) and split its `fr()`-framed column names.
    const toColsOf = (key: string): string[] =>
      unframeParts(unframeParts(key.split('.fk.')[1])[3]);
    expect(hit.some((d) => toColsOf(d.key).includes('id'))).toBe(true);
    expect(hit.some((d) => toColsOf(d.key).includes('alt'))).toBe(true);
  });

  it('FIX 1: every real FK token carries a REAL target table name (never [object Object]/undefined)', () => {
    // Proves the fix on the real schema: the target component of every FK token
    // is a real SQL table name. Under the old expression 24 of the 49 pg tokens
    // rendered `[object Object]` or `undefined`.
    let fkCount = 0;
    const targets = new Set<string>();
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      for (const cfg of [pgTableConfig(pg), sqliteTableConfig(sqlite)]) {
        for (const key of foreignKeys(cfg)) {
          fkCount++;
          // Round 23, §11: the target component is ITSELF a framed pair
          // `frameParts(schema, tableName)`, so decode it twice.
          const toTableParts = unframeParts(unframeParts(key)[2]);
          const toTable = `${toTableParts[0]}.${toTableParts[1]}`;
          expect(toTableParts[0]).not.toBe('');
          expect(toTableParts[1]).not.toBe('');
          expect(toTable).not.toBe('[object Object]');
          expect(toTable).not.toBe('undefined');
          targets.add(toTable);
        }
      }
    }
    expect(fkCount).toBe(98); // 49 per dialect
    // Round 23, §11: the target component is the framed `(schema, table)` pair;
    // every live target is `public.<name>` on BOTH dialects (a SQLite table has
    // no schema -> the normalised `public`).
    expect([...targets].sort()).toEqual([
      'public.communities',
      'public.export_jobs',
      'public.files',
      'public.places',
      'public.speakers',
      'public.stories',
      'public.users',
    ]);
  });

  // -------------------------------------------------------------------------
  // FIX 3: per-KEY staleness for key-set known-difference entries
  // -------------------------------------------------------------------------

  it('FIX 3: fixing ONE key of a key-set entry names that key as stale', () => {
    // Control 1: one of the 21 timestamp keys is fixed (no longer drifts). The
    // entry stays alive on the other 20, but the fixed key MUST be reported by
    // name — the old per-entry check could not see it.
    const live = [...TIMESTAMP_DEFAULT_KEYS].map((key): Drift => ({
      key,
      line: `[SCHEMA DRIFT] ${key}: pg=sqlExpr sqlite=app`,
    }));
    const fixedKey = 'communities.created_at.default';
    const stale = staleKnownDifferences(live.filter((d) => d.key !== fixedKey));
    expect(stale).toContain(`timestamp.default.sql-vs-app::${fixedKey}`);
    // Only that ONE key is reported for this entry (the other 20 stay live).
    expect(
      stale.filter((x) => x.startsWith('timestamp.default.sql-vs-app::'))
    ).toEqual([`timestamp.default.sql-vs-app::${fixedKey}`]);
  });

  it('FIX 3: all keys of a key-set entry live -> nothing stale (today)', () => {
    // Control 2: today's state — all 21 timestamp keys drift as expected.
    const live = [...TIMESTAMP_DEFAULT_KEYS].map((key): Drift => ({
      key,
      line: `[SCHEMA DRIFT] ${key}: pg=sqlExpr sqlite=app`,
    }));
    expect(
      staleKnownDifferences(live).filter((x) =>
        x.startsWith('timestamp.default.sql-vs-app::')
      )
    ).toEqual([]);
    // All 25 keys (21 timestamp + 4 themes) are live, so the gate reports 0.
    expect(TIMESTAMP_DEFAULT_KEYS.size + THEMES_INDEX_KEYS.size).toBe(25);
    expect(
      staleKnownDifferences([...collectRealDrifts(), ...registryDrifts()])
    ).toEqual([]);
  });

  it('FIX 3: a key-set entry with NO live drift is stale by id AND names every key', () => {
    // Control 3: nothing drifts -> the entry is reported by id and every one of
    // its keys is named. Single-drift entries (no `keys`) are still id-only.
    const stale = staleKnownDifferences([]);
    expect(stale).toContain('themes.indexes');
    for (const key of THEMES_INDEX_KEYS) {
      expect(stale).toContain(`themes.indexes::${key}`);
    }
    expect(stale).toContain('files.created_at.default');
    // The 21 timestamp keys are each named too.
    for (const key of TIMESTAMP_DEFAULT_KEYS) {
      expect(stale).toContain(`timestamp.default.sql-vs-app::${key}`);
    }
  });

  // -------------------------------------------------------------------------
  // Item 1: column-level `.unique()`
  // -------------------------------------------------------------------------

  it('item 1: a one-sided column-level `.unique()` is detected (pg only)', () => {
    // Drizzle's column `.unique()` sets `isUnique`, producing NEITHER a unique
    // constraint nor a unique index. Removing it from one side must be drift.
    const pg = pgTable('neg_coluniq_pg', {
      a: pgText('a').unique(),
    });
    const lite = sqliteTable('neg_coluniq_pg', { a: sqliteText('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key.startsWith('neg.unique.') &&
          /pg=present sqlite=<missing>/.test(d.line)
      )
    ).toBe(true);
  });

  it('item 1: a one-sided column-level `.unique()` is detected (sqlite only)', () => {
    const pg = pgTable('neg_coluniq_lite', { a: pgText('a') });
    const lite = sqliteTable('neg_coluniq_lite', {
      a: sqliteText('a').unique(),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key.startsWith('neg.unique.') &&
          /pg=<missing> sqlite=present/.test(d.line)
      )
    ).toBe(true);
  });

  it('item 1: both real column-level uniques fold in with the SAME uniqueName (0 new drift)', () => {
    // communities.slug and sessions.token_hash carry `.unique()` on BOTH sides
    // with the SAME `uniqueName`; folding them in must add no drift. Also prove
    // the committed comparator sees them (the old uniqueKeys() did not).
    //
    // The identity's leading slot is `column.uniqueName` (NOT the column name):
    // this test additionally asserts that the pg and sqlite `uniqueName` values
    // are EQUAL for every real column-level unique — that equality is the fact
    // that makes the cross-dialect comparison work at all. A column whose two
    // dialects derived DIFFERENT uniqueNames would be a latent false positive.
    const pairs = realPairs();
    let folded = 0;
    for (const [base, { pg, sqlite }] of pairs) {
      if (!pg || !sqlite) continue;
      const pc = pgTableConfig(pg);
      const lc = sqliteTableConfig(sqlite);
      const pgU = uniqueKeys(pc);
      const liteU = uniqueKeys(lc);
      const pgColU = (pc.columns as any[]).filter((c) => c.isUnique === true);
      const liteColU = (lc.columns as any[]).filter((c) => c.isUnique === true);
      for (const c of pgColU) {
        const key = frameParts(
          c.uniqueName,
          uniqueColumnsToken([c]),
          'where=',
          'using=default',
          'only=default',
          'nnd=false'
        );
        expect(pgU.has(key)).toBe(true);
        expect(liteU.has(key)).toBe(true);
        // The two dialects derive the SAME uniqueName for this column.
        const liteCol = liteColU.find((x) => x.name === c.name);
        expect(liteCol, `${base}.${c.name} missing on sqlite`).toBeDefined();
        expect(liteCol.uniqueName).toBe(c.uniqueName);
        expect(typeof c.uniqueName).toBe('string');
        folded++;
      }
      // DELIBERATE TRIPWIRE (E4; Round 22, §R22.14) — INTENTIONAL, NOT A BUG.
      // The comparator compares the unique RULE (its `name|cols|where|nnd`
      // identity), NOT the FORM (column-level `.unique()` vs table
      // `unique()`/`uniqueIndex()`). This extra pin is STRICTER than SPEC-V2 §8:
      // it catches an accidental ONE-SIDED form divergence early. Drizzle's
      // snapshot representation differs between a column `.unique()` and a
      // table-level unique()/uniqueIndex(), so if one side ever switched form for
      // a rule the other kept, this count would diverge before the rule-identity
      // compare could mask it. That is the SAFE, loud direction (it fails loudly
      // on an equivalent refactor instead of silently accepting a form change).
      // THIS PIN IS AN INTENTIONAL TRIPWIRE: when a form refactor is GENUINELY
      // EQUIVALENT (both dialects still express the SAME unique rule, only the
      // Drizzle form changed), REMOVE this `expect(pgColU.length).toBe(liteColU.length)`
      // line — do not weaken the rule-identity compare to absorb it.
      expect(pgColU.length).toBe(liteColU.length);
      void base;
    }
    // Exactly the two real column-level uniques (communities.slug,
    // sessions.token_hash) exist and both sides agree.
    expect(folded).toBe(2);
  });

  // -------------------------------------------------------------------------
  // FIX A: a column-level `nulls: 'not distinct'` unique is DETECTED
  // (previously the column-level branch hardcoded `nnd=false`, so a pg
  // column-level `.unique({ nulls: 'not distinct' })` vs an ordinary sqlite
  // column-level `.unique()` compared EQUAL).
  // -------------------------------------------------------------------------

  it('FIX A.1: a pg column-level `nulls: not distinct` unique vs an ordinary sqlite one IS a drift (same explicit name)', () => {
    // The exact blind spot. BOTH sides use the SAME explicit unique name and
    // column-level `.unique(name)` form, so the ONLY thing that can explain a
    // drift is the NULL RULE (`uniqueType`), never a name difference.
    const pg = pgTable('neg_uq_nnd', {
      a: pgText('a').unique('neg_uq_nnd', { nulls: 'not distinct' }),
    });
    const lite = sqliteTable('neg_uq_nnd', {
      a: sqliteText('a').unique('neg_uq_nnd'),
    });
    const pc = pgTableConfig(pg);
    const lc = sqliteTableConfig(lite);
    // The pg side carries the rule; the sqlite side cannot express it.
    expect((pc.columns[0] as any).uniqueType).toBe('not distinct');
    expect((lc.columns[0] as any).uniqueType).toBeUndefined();
    const drifts = comparePair('neg', pc, lc);
    const hit = drifts.filter((d) => d.key.startsWith('neg.unique.'));
    expect(hit.length).toBe(2);
    // The pg identity carries nnd=true, the sqlite identity nnd=false.
    expect(
      hit.some((d) => d.key.includes('nnd=true') && /pg=present/.test(d.line))
    ).toBe(true);
    expect(
      hit.some(
        (d) => d.key.includes('nnd=false') && /sqlite=present/.test(d.line)
      )
    ).toBe(true);
    // Same explicit name on BOTH sides, so the drift is carried by nnd only.
    const names = hit.map((d) => unframeParts(d.key.split('.unique.')[1])[0]);
    expect(new Set(names)).toEqual(new Set(['neg_uq_nnd']));
  });

  it('FIX A.2: two ORDINARY column-level uniques (same explicit name) are NOT a drift', () => {
    // Control 2 — no false positive. Both sides ordinary -> both nnd=false.
    const pg = pgTable('neg_uq_ord', {
      a: pgText('a').unique('neg_uq_ord'),
    });
    const lite = sqliteTable('neg_uq_ord', {
      a: sqliteText('a').unique('neg_uq_ord'),
    });
    const pc = pgTableConfig(pg);
    const lc = sqliteTableConfig(lite);
    expect((pc.columns[0] as any).uniqueType).toBeUndefined();
    expect((lc.columns[0] as any).uniqueType).toBeUndefined();
    expect([...uniqueKeys(pc)]).toEqual([
      '10:neg_uq_ord|22:1:a|15:opclass=default|6:where=|13:using=default|12:only=default|9:nnd=false',
    ]);
    expect([...uniqueKeys(lc)]).toEqual([
      '10:neg_uq_ord|22:1:a|15:opclass=default|6:where=|13:using=default|12:only=default|9:nnd=false',
    ]);
    expect(
      comparePair('neg', pc, lc).filter((d) => d.key.startsWith('neg.unique.'))
    ).toEqual([]);
  });

  it('FIX A.3: SQLite cannot express the null rule (uniqueType is undefined on both ordinary sides)', () => {
    // Control 3 — documents WHY a one-sided drift is the correct outcome and
    // not a gate bug: the sqlite column-level `.unique()` builder has no config
    // parameter, so `uniqueType` is ALWAYS undefined there; the pg ordinary
    // `.unique()` also leaves it undefined. Only the pg `not distinct` variant
    // sets it.
    const pgOrd = pgTable('neg_uq_probe_ord', {
      a: pgText('a').unique('neg_uq_probe_ord'),
    });
    const liteOrd = sqliteTable('neg_uq_probe_ord', {
      a: sqliteText('a').unique('neg_uq_probe_ord'),
    });
    expect((pgTableConfig(pgOrd).columns[0] as any).uniqueType).toBeUndefined();
    expect(
      (sqliteTableConfig(liteOrd).columns[0] as any).uniqueType
    ).toBeUndefined();
    // And the pg not-distinct variant is the ONLY one that sets it.
    const pgNnd = pgTable('neg_uq_probe_nnd', {
      a: pgText('a').unique('neg_uq_probe_nnd', { nulls: 'not distinct' }),
    });
    expect((pgTableConfig(pgNnd).columns[0] as any).uniqueType).toBe(
      'not distinct'
    );
    // No real column-level unique carries the option: every real uniqueType is
    // undefined, so the pinned drift counts do not move (asserted here and by
    // the pinned 30/1/0/0 counts in the gate).
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      for (const c of pgTableConfig(pg).columns as any[]) {
        if (c.isUnique === true) expect(c.uniqueType).toBeUndefined();
      }
      for (const c of sqliteTableConfig(sqlite).columns as any[]) {
        if (c.isUnique === true) expect(c.uniqueType).toBeUndefined();
      }
    }
  });

  // -------------------------------------------------------------------------
  // FIX 2 (corrected): the column-level `.unique()` identity uses
  // `column.uniqueName` in the leading name slot, NOT the column name
  // -------------------------------------------------------------------------

  it('FIX 2.1: a pg column-level `.unique()` vs a sqlite table-level unique CONSTRAINT (realistic names) is NOT a drift', () => {
    // Control 1 — form-independence with REALISTIC names. Semantically the SAME
    // rule (unique over `slug`), expressed in the two different Drizzle forms:
    //   pg:     a COLUMN-level `.unique('communities_slug_unique')` on `slug`
    //   sqlite: a TABLE-level `sqliteUnique('communities_slug_unique').on(t.slug)`
    // The leading name slot is `column.uniqueName`, which Drizzle derives as
    // `<table>_<column>_unique` on BOTH dialects, so both FRAMED tokens are
    // exactly
    // `23:communities_slug_unique|25:4:slug|15:opclass=default|6:where=|13:using=default|12:only=default|9:nnd=false`
    // and nothing drifts.
    //
    // This is the control the PREVIOUS commit failed: with the leading slot set
    // to the COLUMN NAME (`c.name`) the pg token's name component was `slug`
    // while the sqlite token's was `communities_slug_unique`
    // — a FALSE POSITIVE, i.e.
    // exactly the form-difference this branch exists to absorb. The old control
    // only passed because it named the column `a` AND the constraint `a`.
    // NOTE: a sqlite table-level `unique()` does NOT set the column's `isUnique`
    // (only the column builder does), so this is a genuine form-vs-form compare.
    const pg = pgTable('communities', {
      slug: pgText('slug').unique('communities_slug_unique'),
    });
    const lite = sqliteTable(
      'communities',
      { slug: sqliteText('slug') },
      (t) => [sqliteUnique('communities_slug_unique').on(t.slug)]
    );
    const pc = pgTableConfig(pg);
    const lc = sqliteTableConfig(lite);
    const expected =
      '23:communities_slug_unique|25:4:slug|15:opclass=default|6:where=|13:using=default|12:only=default|9:nnd=false';
    expect([...uniqueKeys(pc)]).toEqual([expected]);
    expect([...uniqueKeys(lc)]).toEqual([expected]);
    expect(
      comparePair('neg', pc, lc).filter((d) => d.key.startsWith('neg.unique.'))
    ).toEqual([]);
  });

  it('FIX 2.2: auto-derived uniqueNames agree across dialects (no explicit name)', () => {
    // Control 2 — auto-derived names. Neither side names the rule: the pg side is
    // a column-level `.unique()` with NO explicit name on a column `slug` in a
    // table `x`; the sqlite side is the table-level equivalent. Drizzle derives
    // `x_slug_unique` on both, so both FRAMED tokens are exactly
    // `13:x_slug_unique|25:4:slug|15:opclass=default|6:where=|13:using=default|12:only=default|9:nnd=false`
    // and nothing drifts.
    const pg = pgTable('x', { slug: pgText('slug').unique() });
    const lite = sqliteTable('x', { slug: sqliteText('slug') }, (t) => [
      sqliteUnique('x_slug_unique').on(t.slug),
    ]);
    const pc = pgTableConfig(pg);
    const lc = sqliteTableConfig(lite);
    const expected =
      '13:x_slug_unique|25:4:slug|15:opclass=default|6:where=|13:using=default|12:only=default|9:nnd=false';
    expect([...uniqueKeys(pc)]).toEqual([expected]);
    expect([...uniqueKeys(lc)]).toEqual([expected]);
    expect(
      comparePair('neg', pc, lc).filter((d) => d.key.startsWith('neg.unique.'))
    ).toEqual([]);
  });

  it('FIX 2.3: a column-level `.unique()` on a DIFFERENT column is detected', () => {
    // Control 3: same form on both sides, different column -> drift. The pg side
    // declares `.unique()` on `slug`; the sqlite side declares it on `other`.
    // The names are realistic and DIFFERENT per table, so the drift is carried
    // by the column component, not by an accidentally-equal name.
    const pg = pgTable('neg_uq_form_b', {
      slug: pgText('slug').unique('neg_uq_form_b_slug_unique'),
    });
    const lite = sqliteTable(
      'neg_uq_form_b',
      { slug: sqliteText('slug'), other: sqliteText('other') },
      (t) => [sqliteUnique('neg_uq_form_b_other_unique').on(t.other)]
    );
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.unique.'));
    expect(hit.length).toBe(2);
    expect(
      hit.some(
        (d) =>
          d.key.includes('4:slug|') &&
          d.key.includes('neg_uq_form_b_slug_unique') &&
          /pg=present/.test(d.line)
      )
    ).toBe(true);
    expect(
      hit.some(
        (d) =>
          d.key.includes('5:other|') &&
          d.key.includes('neg_uq_form_b_other_unique') &&
          /sqlite=present/.test(d.line)
      )
    ).toBe(true);
  });

  it('FIX 2.4: a pg `nullsNotDistinct` unique constraint vs a column-level `.unique()` is detected', () => {
    // Control 4: the `nnd` component differs (true vs false). This is
    // app-visible: pg then treats NULLs as equal, sqlite does not. Both sides
    // carry the SAME name, so only `nnd` can explain the drift.
    const pg = pgTable('neg_uq_form_d', { slug: pgText('slug') }, (t) => [
      pgUnique('neg_uq_form_d_slug_unique').on(t.slug).nullsNotDistinct(),
    ]);
    const lite = sqliteTable('neg_uq_form_d', {
      slug: sqliteText('slug').unique('neg_uq_form_d_slug_unique'),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.unique.'));
    expect(hit.length).toBe(2);
    expect(
      hit.some((d) => d.key.includes('nnd=true') && /pg=present/.test(d.line))
    ).toBe(true);
    expect(
      hit.some(
        (d) => d.key.includes('nnd=false') && /sqlite=present/.test(d.line)
      )
    ).toBe(true);
  });

  it('FIX 2.5: a NAME-ONLY difference is a DELIBERATE drift (naming-convention, not semantic)', () => {
    // Control 5: the rule is identical (unique over `slug`, not partial, default
    // NULLS DISTINCT) but the two dialects NAME it differently:
    //   pg:     column-level `.unique('name_a')` on `slug`
    //   sqlite: table-level `sqliteUnique('name_b').on(t.slug)`
    // The gate REPORTS this, deliberately. WHY: the identity is
    // `name|cols|where|nnd`, and the repo convention is that both dialects name
    // the same rule IDENTICALLY (every real unique does: the four
    // `*_community_id_id_unique` composites and `users_email_community_unique`
    // are a pg unique CONSTRAINT and a sqlite unique INDEX with the SAME name
    // and columns, and the two real column-level uniques derive the same
    // `<table>_<column>_unique` on both sides). A constraint name is not
    // app-visible, so a mismatch is NOT a semantic difference — but surfacing it
    // loudly as a naming-convention drift is preferable to silently ignoring it,
    // because the convention is what keeps the two schemas legible side by side.
    const pg = pgTable('neg_uq_name', {
      slug: pgText('slug').unique('name_a'),
    });
    const lite = sqliteTable(
      'neg_uq_name',
      { slug: sqliteText('slug') },
      (t) => [sqliteUnique('name_b').on(t.slug)]
    );
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.unique.'));
    expect(hit.length).toBe(2);
    expect(
      hit.some((d) => d.key.includes('6:name_a|') && /pg=present/.test(d.line))
    ).toBe(true);
    expect(
      hit.some(
        (d) => d.key.includes('6:name_b|') && /sqlite=present/.test(d.line)
      )
    ).toBe(true);
    // Both tokens agree on everything EXCEPT the name: same column, same empty
    // predicate, same `nnd=false`.
    const keys = hit.map((d) => d.key.split('.unique.')[1]).sort();
    expect(keys).toEqual([
      '6:name_a|25:4:slug|15:opclass=default|6:where=|13:using=default|12:only=default|9:nnd=false',
      '6:name_b|25:4:slug|15:opclass=default|6:where=|13:using=default|12:only=default|9:nnd=false',
    ]);
  });

  it('FIX 2: no REAL table pair mixes the column-level and constraint/index unique forms for the same rule', () => {
    // Evidence for the report: the two real column-level uniques
    // (communities.slug, sessions.token_hash) appear as column-level on BOTH
    // sides, never as a constraint/index on one side and column-level on the
    // other. A mixed pair would be a latent false-drift (or a masked one).
    const mixed: string[] = [];
    for (const [base, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      const pc = pgTableConfig(pg);
      const lc = sqliteTableConfig(sqlite);
      // FIX 2 (E2): use `c.uniqueName` (the CONSTRAINT/index name), NOT
      // `c.name` (the COLUMN name). The sets `pgOther`/`liteOther` hold
      // constraint/index NAMES (e.g. `communities_slug_unique`), so comparing a
      // column name (`slug`) against them could never match for realistic names
      // — which is why this control silently passed during an earlier mutation
      // probe. `uniqueName` is the correct field.
      const nameOf = (c: any) => c.uniqueName as string;
      const pgCol = new Set(
        (pc.columns as any[]).filter((c) => c.isUnique === true).map(nameOf)
      );
      const liteCol = new Set(
        (lc.columns as any[]).filter((c) => c.isUnique === true).map(nameOf)
      );
      const pgOther = new Set<string>([
        ...(pc.uniqueConstraints ?? []).map((u: any) => u.name as string),
        ...(pc.indexes ?? [])
          .filter((i: any) => i.config.unique === true)
          .map((i: any) => i.config.name as string),
      ]);
      const liteOther = new Set<string>([
        ...(lc.uniqueConstraints ?? []).map((u: any) => u.name as string),
        ...(lc.indexes ?? [])
          .filter((i: any) => i.config.unique === true)
          .map((i: any) => i.config.name as string),
      ]);
      for (const n of pgCol)
        if (liteOther.has(n))
          mixed.push(`${base}: ${n} pg=column lite=constraint/index`);
      for (const n of liteCol)
        if (pgOther.has(n))
          mixed.push(`${base}: ${n} lite=column pg=constraint/index`);
    }
    expect(mixed).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // Item 2: unique/index identity includes `where` and `nullsNotDistinct`
  // -------------------------------------------------------------------------

  it('item 2: a differing `where` on a NON-unique index is detected', () => {
    const pg = pgTable('neg_where_idx', { a: pgText('a') }, (t) => [
      pgIndex('neg_where_idx_a')
        .on(t.a)
        .where(sql`${t.a} is not null`),
    ]);
    const lite = sqliteTable('neg_where_idx', { a: sqliteText('a') }, (t) => [
      sqliteIndex('neg_where_idx_a')
        .on(t.a)
        .where(sql`${t.a} is not empty`),
    ]);
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.index.'));
    expect(hit.length).toBe(2);
    expect(hit.some((d) => /pg=present sqlite=<missing>/.test(d.line))).toBe(
      true
    );
    expect(hit.some((d) => /pg=<missing> sqlite=present/.test(d.line))).toBe(
      true
    );
  });

  it('item 2: a differing `where` on a UNIQUE index is detected', () => {
    const pg = pgTable('neg_where_uq', { a: pgText('a') }, (t) => [
      pgUniqueIndex('neg_where_uq_a')
        .on(t.a)
        .where(sql`${t.a} is not null`),
    ]);
    const lite = sqliteTable('neg_where_uq', { a: sqliteText('a') }, (t) => [
      sqliteUniqueIndex('neg_where_uq_a')
        .on(t.a)
        .where(sql`${t.a} is not empty`),
    ]);
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.unique.'));
    expect(hit.length).toBe(2);
  });

  it('item 2: a pg unique CONSTRAINT vs a sqlite PARTIAL unique index (same name+cols) is detected', () => {
    // The exact hole Opus named: pg would reject inserts sqlite accepts.
    const pg = pgTable('neg_partial', { a: pgText('a') }, (t) => [
      pgUnique('neg_partial_a').on(t.a),
    ]);
    const lite = sqliteTable('neg_partial', { a: sqliteText('a') }, (t) => [
      sqliteUniqueIndex('neg_partial_a')
        .on(t.a)
        .where(sql`${t.a} is not null`),
    ]);
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.unique.'));
    expect(hit.length).toBe(2);
    // The pg side has an empty predicate; the sqlite side carries one.
    expect(
      hit.some(
        (d) =>
          d.key.includes(
            '6:where=|13:using=default|12:only=default|9:nnd=false'
          ) && /pg=present/.test(d.line)
      )
    ).toBe(true);
    expect(
      hit.some(
        (d) =>
          d.key.includes('q:c:17:11:neg_partial1:a,t:12: is not null') &&
          /sqlite=present/.test(d.line)
      )
    ).toBe(true);
  });

  it('item 2: a differing `nullsNotDistinct` is detected', () => {
    const pg = pgTable('neg_nnd', { a: pgText('a') }, (t) => [
      pgUnique('neg_nnd_a').on(t.a).nullsNotDistinct(),
    ]);
    const lite = sqliteTable('neg_nnd', { a: sqliteText('a') }, (t) => [
      sqliteUniqueIndex('neg_nnd_a').on(t.a),
    ]);
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.unique.'));
    expect(hit.length).toBe(2);
    expect(hit.some((d) => d.key.includes('nnd=true'))).toBe(true);
    expect(hit.some((d) => d.key.includes('nnd=false'))).toBe(true);
  });

  it('item 2: all 9 real partial indexes still compare equal today', () => {
    const pairs = realPairs();
    let partialSeen = 0;
    for (const [, { pg, sqlite }] of pairs) {
      if (!pg || !sqlite) continue;
      const pc = pgTableConfig(pg);
      const lc = sqliteTableConfig(sqlite);
      const liteIdx = lc.indexes ?? [];
      for (const i of pc.indexes ?? []) {
        if (i.config.where) {
          partialSeen++;
          const key = `${i.config.name}|${indexColumnsToken(
            i.config.columns
          )}|where=${whereToken(i.config.where)}`;
          const inLite = liteIdx.some(
            (j: any) =>
              j.config.unique === i.config.unique &&
              `${j.config.name}|${indexColumnsToken(
                j.config.columns
              )}|where=${whereToken(j.config.where)}` === key
          );
          expect(inLite).toBe(true);
        }
      }
    }
    expect(partialSeen).toBe(9);
  });

  // -------------------------------------------------------------------------
  // Item 3: CHECK compared by name AND rendered expression
  // -------------------------------------------------------------------------

  it('item 3: a same-name/different-expression CHECK is detected', () => {
    const pg = pgTable(
      'neg_ck_expr',
      { a: pgText('a'), b: pgText('b') },
      (t) => [pgCheck('same_name', sql`${t.a} in ('x')`)]
    );
    const lite = sqliteTable(
      'neg_ck_expr',
      { a: sqliteText('a'), b: sqliteText('b') },
      (t) => [sqliteCheck('same_name', sql`${t.b} in ('x')`)]
    );
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.check.'));
    expect(hit.length).toBe(2);
    expect(
      hit.some((d) => d.key.includes('c:17:11:neg_ck_expr1:a,t:9: in'))
    ).toBe(true);
    expect(
      hit.some((d) => d.key.includes('c:17:11:neg_ck_expr1:b,t:9: in'))
    ).toBe(true);
  });

  it('item 3: all 30 real CHECKs still compare equal today', () => {
    const pairs = realPairs();
    let seen = 0;
    for (const [, { pg, sqlite }] of pairs) {
      if (!pg || !sqlite) continue;
      const pgChecks = checkKeys(pgTableConfig(pg));
      const liteChecks = checkKeys(sqliteTableConfig(sqlite));
      expect([...pgChecks].sort()).toEqual([...liteChecks].sort());
      seen += pgChecks.size;
    }
    expect(seen).toBe(30);
  });

  // -------------------------------------------------------------------------
  // Item 4: composite primary keys compared as an ORDERED sequence
  // -------------------------------------------------------------------------

  it('item 4: a composite-PK column ORDER difference is detected', () => {
    const pg = pgTable('neg_pk', { a: pgText('a'), b: pgText('b') }, (t) => [
      pgPrimaryKey({ columns: [t.a, t.b] }),
    ]);
    const lite = sqliteTable(
      'neg_pk',
      { a: sqliteText('a'), b: sqliteText('b') },
      (t) => [sqlitePrimaryKey({ columns: [t.b, t.a] })]
    );
    const pgKeys = primaryKeyKeys(pgTableConfig(pg));
    const liteKeys = primaryKeyKeys(sqliteTableConfig(lite));
    // The composite PK is an ORDERED sequence: [a,b] != [b,a].
    expect([...pgKeys]).toEqual(['1:a|1:b']);
    expect([...liteKeys]).toEqual(['1:b|1:a']);
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.primaryKey.'));
    expect(hit.length).toBe(2);
    expect(
      hit.some(
        (d) => d.key === 'neg.primaryKey.1:a|1:b' && /pg=present/.test(d.line)
      )
    ).toBe(true);
    expect(
      hit.some(
        (d) =>
          d.key === 'neg.primaryKey.1:b|1:a' && /sqlite=present/.test(d.line)
      )
    ).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Item 7: index column sort order + nulls
  // -------------------------------------------------------------------------

  it('item 7: an asc-vs-desc index column difference is detected', () => {
    const pg = pgTable('neg_sort', { a: pgText('a') }, (t) => [
      pgIndex('neg_sort_a').on(t.a.desc()),
    ]);
    const lite = sqliteTable('neg_sort', { a: sqliteText('a') }, (t) => [
      sqliteIndex('neg_sort_a').on(t.a),
    ]);
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.index.'));
    expect(hit.length).toBe(2);
    expect(hit.some((d) => d.key.includes('asc=desc'))).toBe(true);
    expect(hit.some((d) => d.key.includes('asc=default'))).toBe(true);
  });

  it('item 7: a `nulls: last` difference is detected', () => {
    const pg = pgTable('neg_nulls', { a: pgText('a') }, (t) => [
      pgIndex('neg_nulls_a').on(t.a.nullsFirst()),
    ]);
    // sqlite has no per-column nulls ordering; emulate an explicit `last` by
    // pinning the pg side to its default and the sqlite side to a non-default
    // indexConfig via a raw SQL expression is not possible, so assert the
    // normalized tokens directly: pg `nullsFirst()` -> nulls=first, unset ->
    // nulls=default.
    const pgDefault = pgTable('neg_nulls_d', { a: pgText('a') }, (t) => [
      pgIndex('neg_nulls_d_a').on(t.a),
    ]);
    const lite = sqliteTable('neg_nulls', { a: sqliteText('a') }, (t) => [
      sqliteIndex('neg_nulls_a').on(t.a),
    ]);
    expect(
      indexColumnToken(
        (pgTableConfig(pgDefault).indexes[0] as any).config.columns[0]
      )
    ).toBe('1:a|11:asc=default|13:nulls=default|15:opclass=default');
    expect(
      indexColumnToken((pgTableConfig(pg).indexes[0] as any).config.columns[0])
    ).toBe('1:a|11:asc=default|11:nulls=first|15:opclass=default');
    expect(
      indexColumnToken(
        (sqliteTableConfig(lite).indexes[0] as any).config.columns[0]
      )
    ).toBe('1:a|11:asc=default|13:nulls=default|15:opclass=default');
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.index.'));
    expect(hit.length).toBe(2);
    expect(hit.some((d) => d.key.includes('nulls=first'))).toBe(true);
    expect(hit.some((d) => d.key.includes('nulls=default'))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Item 8: expression index columns
  // -------------------------------------------------------------------------

  it('item 8: two different SQL-expression index columns are detected', () => {
    const pg = pgTable(
      'neg_expr_idx',
      { a: pgText('a'), b: pgText('b') },
      (t) => [pgIndex('neg_expr_idx_ab').on(sql`lower(${t.a})`)]
    );
    const lite = sqliteTable(
      'neg_expr_idx',
      { a: sqliteText('a'), b: sqliteText('b') },
      (t) => [sqliteIndex('neg_expr_idx_ab').on(sql`upper(${t.a})`)]
    );
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.index.'));
    expect(hit.length).toBe(2);
    expect(
      hit.some(
        (d) => d.key.includes('4:expr|') && d.key.includes('q:t:6:lower(')
      )
    ).toBe(true);
    expect(
      hit.some(
        (d) => d.key.includes('4:expr|') && d.key.includes('q:t:6:upper(')
      )
    ).toBe(true);
    // The old `name|undefined` collision is gone: neither key renders undefined.
    expect(hit.some((d) => d.key.includes('undefined'))).toBe(false);
  });

  // -------------------------------------------------------------------------
  // Item 9: missing negative controls (primary / enumValues / registry)
  // -------------------------------------------------------------------------

  it('item 9: a `primary` difference is detected', () => {
    const pg = pgTable('neg_primary', {
      a: pgText('a').primaryKey(),
      b: pgText('b'),
    });
    const lite = sqliteTable('neg_primary', {
      a: sqliteText('a'),
      b: sqliteText('b'),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) => d.key === 'neg.a.primary' && /pg=true sqlite=false/.test(d.line)
      )
    ).toBe(true);
  });

  it('item 9: an `enumValues` difference is detected', () => {
    const pg = pgTable('neg_enum', {
      a: pgText('a', { enum: ['x', 'y'] }),
    });
    const lite = sqliteTable('neg_enum', {
      a: sqliteText('a', { enum: ['x', 'z'] }),
    });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.enumValues' &&
          /pg=\["x","y"\] sqlite=\["x","z"\]/.test(d.line)
      )
    ).toBe(true);
  });

  it('item 9: registry drift is detected for a table pair missing from the registry', () => {
    // A synthetic pair name that is not in the dialect registry must surface as
    // a registry drift. `registryDrifts` enumerates realPairs(), so simulate the
    // same shape the real check produces.
    const drift: Drift = {
      key: 'registry.syntheticMissing.registered',
      line: '[SCHEMA DRIFT] registry.syntheticMissing.registered: pg=<missing> sqlite=<missing>',
    };
    expect(
      KNOWN_DIFFERENCES.some(
        (k) => k.id === 'registry.communityMedia' && k.match(drift)
      )
    ).toBe(false);
    // And the real registry check still reports exactly the one known drift.
    expect(registryDrifts().map((d) => d.key)).toEqual([
      'registry.communityMedia.registered',
    ]);
  });

  // -------------------------------------------------------------------------
  // FIX B: the `registry.communityMedia` exception accepts ONLY the
  // both-missing state, never a one-sided registration
  // -------------------------------------------------------------------------

  it('FIX B.1: the real both-missing registry drift still matches the exception', () => {
    // The live accepted state: communityMedia is missing from BOTH maps. The
    // exception must still match it so it does not go stale and the pinned
    // counts do not move.
    const live = registryDrifts().find(
      (d) => d.key === 'registry.communityMedia.registered'
    );
    expect(live).toBeDefined();
    expect(live!.line).toBe(
      '[SCHEMA DRIFT] registry.communityMedia.registered: pg=<missing> sqlite=<missing>'
    );
    const entry = KNOWN_DIFFERENCES.find(
      (k) => k.id === 'registry.communityMedia'
    )!;
    expect(entry.match(live!)).toBe(true);
  });

  it('FIX B.2: a one-sided PG registration is NOT accepted', () => {
    // Same key, but pg=present sqlite=<missing>: a product-semantics asymmetry
    // the exception must reject (it only pins both-missing).
    const oneSidedPg: Drift = {
      key: 'registry.communityMedia.registered',
      line: '[SCHEMA DRIFT] registry.communityMedia.registered: pg=present sqlite=<missing>',
    };
    const entry = KNOWN_DIFFERENCES.find(
      (k) => k.id === 'registry.communityMedia'
    )!;
    expect(entry.match(oneSidedPg)).toBe(false);
  });

  it('FIX B.3: a one-sided SQLITE registration is NOT accepted', () => {
    const oneSidedSqlite: Drift = {
      key: 'registry.communityMedia.registered',
      line: '[SCHEMA DRIFT] registry.communityMedia.registered: pg=<missing> sqlite=present',
    };
    const entry = KNOWN_DIFFERENCES.find(
      (k) => k.id === 'registry.communityMedia'
    )!;
    expect(entry.match(oneSidedSqlite)).toBe(false);
  });

  // -------------------------------------------------------------------------
  // B: registry IDENTITY + EXTRA-KEY checks
  // -------------------------------------------------------------------------

  it('B.1: today the registry drift set is exactly the one communityMedia.registered line', () => {
    expect(registryDrifts().map((d) => d.key)).toEqual([
      'registry.communityMedia.registered',
    ]);
    expect(registryDrifts()).toHaveLength(1);
  });

  it('B.2: a synthetic map with the WRONG object for a base produces the identity drift', () => {
    // Copy the real maps, then put the SQLITE table object into the pg map for
    // `themes` (the copy-paste hazard the `DialectTables` cast cannot catch).
    // The copy is REQUIRED: `tablesFor()` returns the SHARED module-level
    // object (`src/db/dialect.ts:135`), so assigning into it would permanently
    // corrupt the real registry for every later assertion in this file.
    const sqliteMap = { ...tablesFor({}) } as Record<string, unknown>;
    const pgMap = { ...tablesFor(new FakePgDatabase()) } as Record<
      string,
      unknown
    >;
    const realThemes = realPairs().get('themes')!;
    pgMap.themes = realThemes.sqlite; // WRONG object (sqlite in the pg map)
    const drifts = registryDriftsFor(sqliteMap, pgMap);
    const identity = drifts.find((d) => d.key === 'registry.themes.identity');
    expect(identity).toBeDefined();
    // pg side is `other` (present but wrong); sqlite side is `expected`.
    expect(identity!.line).toBe(
      '[SCHEMA DRIFT] registry.themes.identity: pg=other sqlite=expected'
    );
    // The `.registered` presence drift must NOT fire (themes is present in both).
    expect(drifts.some((d) => d.key === 'registry.themes.registered')).toBe(
      false
    );
  });

  it('B.3: a synthetic map with an EXTRA key produces the extra-keys drift', () => {
    // Copy the real maps — `tablesFor()` returns the SHARED module-level object,
    // so adding a key to it would corrupt the real registry for every later
    // assertion in this file.
    const sqliteMap = { ...tablesFor({}) } as Record<string, unknown>;
    const pgMap = { ...tablesFor(new FakePgDatabase()) } as Record<
      string,
      unknown
    >;
    pgMap.bogusExtra = pgMap.themes; // a key that is not a realPairs() base
    const drifts = registryDriftsFor(sqliteMap, pgMap);
    const extra = drifts.find((d) => d.key === 'registry.extraKeys');
    expect(extra).toBeDefined();
    expect(extra!.line).toBe(
      '[SCHEMA DRIFT] registry.extraKeys: pg=bogusExtra sqlite='
    );
  });

  it('B.5: the registry controls never mutate the shared table maps', () => {
    // `tablesFor()` returns the SHARED module-level maps
    // (`src/db/dialect.ts:135` returns `postgresTables` / `sqliteTables`, not a
    // copy), so a control that assigns into them corrupts the real registry for
    // every later assertion in this file. The suite then passes only by accident
    // of declaration order — proven with Vitest's shuffle flag. B.2 and B.3
    // therefore operate on COPIES; this control is the regression tripwire that
    // the shared maps are still pristine.
    const pairs = realPairs();
    const pgShared = tablesFor(new FakePgDatabase()) as Record<string, unknown>;
    const sqliteShared = tablesFor({}) as Record<string, unknown>;
    // `communityMedia` is deliberately NOT registered (it is the one known
    // registry drift), so the registered bases are the pair bases minus it.
    const expectedBases = [...pairs.keys()]
      .filter((b) => b !== 'communityMedia')
      .sort();
    expect(Object.keys(pgShared).sort()).toEqual(expectedBases);
    expect(Object.keys(sqliteShared).sort()).toEqual(expectedBases);
    for (const [base, { pg, sqlite }] of pairs) {
      if (base === 'communityMedia') continue;
      expect(pgShared[base]).toBe(pg);
      expect(sqliteShared[base]).toBe(sqlite);
    }
  });

  it('B.4: the live communityMedia both-missing drift still matches its exception', () => {
    const live = registryDrifts().find(
      (d) => d.key === 'registry.communityMedia.registered'
    );
    expect(live).toBeDefined();
    const entry = KNOWN_DIFFERENCES.find(
      (k) => k.id === 'registry.communityMedia'
    )!;
    expect(entry.match(live!)).toBe(true);
  });

  it('item 10: $onUpdateFn is compared by content (both directions)', () => {
    const pg = pgTable('neg_onupdate2', {
      a: pgText('a').$onUpdateFn(() => 'x'),
    });
    const lite = sqliteTable('neg_onupdate2', { a: sqliteText('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    // Round 22, §2: an unmapped generator FAILS CLOSED to a NAMED
    // `<render-failed:unmappable>` marker (never a comparable `app:unmapped:`).
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.onUpdateFn' &&
          /pg=<render-failed:unmappable> sqlite=none/.test(d.line)
      )
    ).toBe(true);

    const pg2 = pgTable('neg_onupdate3', { a: pgText('a') });
    const lite2 = sqliteTable('neg_onupdate3', {
      a: sqliteText('a').$onUpdateFn(() => 'x'),
    });
    const drifts2 = comparePair(
      'neg',
      pgTableConfig(pg2),
      sqliteTableConfig(lite2)
    );
    expect(
      drifts2.some(
        (d) =>
          d.key === 'neg.a.onUpdateFn' &&
          /pg=none sqlite=<render-failed:unmappable>/.test(d.line)
      )
    ).toBe(true);
  });

  // -------------------------------------------------------------------------
  // FIX 5: PostgreSQL row-level security is a ONE-SIDED feature, so it must be
  // compared (see `rlsEnabled()`).
  // -------------------------------------------------------------------------

  it('FIX 5.1: pg RLS enabled vs an sqlite table with no RLS concept is detected', () => {
    // Built with the REAL builder: drizzle 0.45.4's `pgTable(...)` returns an
    // object carrying `.enableRLS()`, which sets `PgTable.Symbol.EnableRLS` on
    // the table so `getTableConfig()` reports `enableRLS === true`. No config
    // spreading was needed for this control.
    const pg = pgTable('neg_rls_on', {
      id: pgText('id').primaryKey(),
    }).enableRLS();
    const lite = sqliteTable('neg_rls_on', {
      id: sqliteText('id').primaryKey(),
    });
    const pc = pgTableConfig(pg);
    const lc = sqliteTableConfig(lite);
    // The asymmetry that makes this a drift: pg carries the flag, sqlite has no
    // such key at all.
    expect(pc.enableRLS).toBe(true);
    expect('enableRLS' in lc).toBe(false);
    const hit = comparePair('neg', pc, lc).filter((d) => d.key === 'neg.rls');
    expect(hit).toHaveLength(1);
    expect(hit[0].line).toBe('[SCHEMA DRIFT] neg.rls: pg=true sqlite=false');
  });

  it('FIX 5.2 (flipped): a policy array with RLS DISABLED IS a drift', () => {
    // Today's real situation for a table with NO policy: pg reports `false`,
    // sqlite has no property at all, and `undefined` normalizes to `false`
    // rather than to a drift.
    const pg = pgTable('neg_rls_off', { id: pgText('id').primaryKey() });
    const lite = sqliteTable('neg_rls_off', {
      id: sqliteText('id').primaryKey(),
    });
    const pc = pgTableConfig(pg);
    const lc = sqliteTableConfig(lite);
    expect(pc.enableRLS).toBe(false);
    expect('enableRLS' in lc).toBe(false);
    expect(rlsEnabled(pc)).toBe(false);
    expect(rlsEnabled(lc)).toBe(false);
    expect(comparePair('neg', pc, lc).some((d) => d.key === 'neg.rls')).toBe(
      false
    );
    // FLIPPED (D): a policy array with `enableRLS === false` is NOT inert.
    // drizzle-kit emits ENABLE ROW LEVEL SECURITY whenever a table has ANY
    // policy, even with enableRLS false (verified in bin.cjs CREATE TABLE and
    // ALTER TABLE). So a pg table carrying a policy vs its sqlite counterpart
    // IS a drift. Route: construct the config directly (the comparator works on
    // plain config objects); the real `pgPolicy` builder route is covered by the
    // standalone-linked-policy control below.
    const withPolicy = {
      ...pc,
      enableRLS: false,
      policies: [{ name: 'p', for: 'select' }],
    };
    expect(rlsEnabled(withPolicy)).toBe(true);
    const hit = comparePair('neg', withPolicy, lc).filter(
      (d) => d.key === 'neg.rls'
    );
    expect(hit).toHaveLength(1);
    expect(hit[0].line).toBe('[SCHEMA DRIFT] neg.rls: pg=true sqlite=false');
    // The enabled FLAG alone (no policies) is still a drift.
    const enabled = { ...pc, enableRLS: true, policies: [] };
    expect(
      comparePair('neg', enabled, lc).some((d) => d.key === 'neg.rls')
    ).toBe(true);
  });

  it('FIX 5.4 (new): a standalone pgPolicy(...).link(table) enables RLS on the linked table', () => {
    // Drizzle's standalone policy syntax sets `policy._linkedTable = table`
    // WITHOUT mutating the table, so the linked table still reports
    // `enableRLS === false` AND `policies.length === 0` — it slips past both the
    // comparator and the real-schema pin. Built with the REAL `pgPolicy` builder
    // and `.link()`.
    const pg = pgTable('neg_rls_linked', { id: pgText('id').primaryKey() });
    const lite = sqliteTable('neg_rls_linked', {
      id: sqliteText('id').primaryKey(),
    });
    const policy = pgPolicy('neg_rls_linked_policy', { for: 'select' });
    policy.link(pg);
    const pc = pgTableConfig(pg);
    const lc = sqliteTableConfig(lite);
    // The whole point: the linked table's own config is UNCHANGED.
    expect(pc.enableRLS).toBe(false);
    expect(pc.policies.length).toBe(0);
    // rlsEnabled consults the linked set (keyed by the table OBJECT).
    const linked = new Set<unknown>([pg]);
    expect(rlsEnabled(pc, pg, linked)).toBe(true);
    expect(rlsEnabled(lc, undefined, linked)).toBe(false);
    const hit = comparePair('neg', pc, lc, linked, pg).filter(
      (d) => d.key === 'neg.rls'
    );
    expect(hit).toHaveLength(1);
    expect(hit[0].line).toBe('[SCHEMA DRIFT] neg.rls: pg=true sqlite=false');
    // Without the linked set the table looks RLS-disabled (proves the set is
    // what flips it).
    expect(comparePair('neg', pc, lc).some((d) => d.key === 'neg.rls')).toBe(
      false
    );
  });

  it('FIX 5.5 (new): no policy object is exported unattached and no real table has a linked policy today', () => {
    // Every exported policy in the schema modules is attached to a table, and no
    // real table is the target of a standalone linked policy. Today there are no
    // exported policies at all, so both sets are empty.
    let policyCount = 0;
    for (const mod of Object.values(SCHEMA_MODULES)) {
      for (const value of Object.values(mod)) {
        if (is(value, PgPolicy)) {
          policyCount++;
          expect((value as any)._linkedTable).toBeDefined();
        }
      }
    }
    expect(policyCount).toBe(0);
    expect(linkedPolicyTables().size).toBe(0);
  });

  it('FIX 5.3: all 25 real pg tables report enableRLS === false and 0 policies', () => {
    const pairs = realPairs();
    expect(pairs.size).toBe(25);
    const rlsOn: string[] = [];
    const withPolicies: string[] = [];
    let sqliteWithFlag = 0;
    for (const [base, { pg, sqlite }] of pairs) {
      const pc = pgTableConfig(pg);
      const lc = sqliteTableConfig(sqlite);
      expect(typeof pc.enableRLS, `${base}.enableRLS`).toBe('boolean');
      if (pc.enableRLS !== false) rlsOn.push(base);
      expect(Array.isArray(pc.policies), `${base}.policies`).toBe(true);
      if (pc.policies.length !== 0) withPolicies.push(base);
      if ('enableRLS' in lc) sqliteWithFlag++;
    }
    expect({ rlsOn, withPolicies, sqliteWithFlag }).toEqual({
      rlsOn: [],
      withPolicies: [],
      sqliteWithFlag: 0,
    });
    // The pin is explicit: no real drift on the surface today.
    expect(collectRealDrifts().filter((d) => d.key.endsWith('.rls'))).toEqual(
      []
    );
  });

  // -------------------------------------------------------------------------
  // FIX 6: the FK NAME slot never carries a non-SQL value
  // -------------------------------------------------------------------------

  it('FIX 6: the FK name fallback never leaks a non-SQL value into the identity', () => {
    // `getName()` does not throw for any real FK, so the fallback is unreachable
    // today — but it used to be `ref.name`, which is the FK config's `name` slot
    // VERBATIM: a string only for the 12 explicitly-named real FKs, `undefined`
    // for the other 37. Unguarded, a throw would inject the literal `undefined`
    // into the identity. Prove the guarded fallback is total and string-only.
    const target = pgTable('neg_fkname_tgt', {
      id: pgText('id').primaryKey(),
      name: pgText('name'),
    });
    const src = pgTable(
      'neg_fkname_src',
      { id: pgText('id').primaryKey(), tId: pgText('t_id') },
      (t) => [pgForeignKey({ columns: [t.tId], foreignColumns: [target.id] })]
    );
    const fk = pgTableConfig(src).foreignKeys[0] as any;
    const ref = fk.reference();
    // The real API answers with a string (the derived name).
    expect(typeof foreignKeyName(fk, ref)).toBe('string');
    // An UNNAMED FK's `ref.name` is `undefined` (verified: 37 of the 49 real
    // pg FKs), so the old fallback would have produced the string `undefined`.
    expect(ref.name).toBeUndefined();
    const throwing = {
      getName() {
        throw new Error('foreign key name is not defined');
      },
    };
    expect(foreignKeyName(throwing, ref)).toBe('<unnamed-fk>');
    expect(foreignKeyName(throwing, ref)).not.toBe('undefined');
    // A string `ref.name` (the 12 explicitly-named FKs) is still honoured.
    expect(foreignKeyName(throwing, { name: 'explicit_fk' })).toBe(
      'explicit_fk'
    );
    // The FIX 1 shape, for contrast: the TARGET table's `name` is a COLUMN
    // object (`ref.foreignTable.name`), which is why the target table must be
    // read through `getTableName()` and never through `.name`.
    expect(typeof ref.foreignTable.name).toBe('object');
    // Every real FK token's name slot is a non-empty, non-`undefined` string.
    let checked = 0;
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      for (const cfg of [pgTableConfig(pg), sqliteTableConfig(sqlite)]) {
        for (const key of foreignKeys(cfg)) {
          const name = unframeParts(key)[0];
          expect(name.length).toBeGreaterThan(0);
          expect(name).not.toBe('undefined');
          expect(name).not.toBe('[object Object]');
          checked++;
        }
      }
    }
    expect(checked).toBe(98); // 49 per dialect
  });

  // -------------------------------------------------------------------------
  // C: no orphan / no missing table across ALL schema modules
  // -------------------------------------------------------------------------

  it('C.1: the collected table objects across all modules are exactly the 50 in realPairs()', () => {
    const collected = collectSchemaTables();
    const expected = new Set<unknown>();
    for (const [, { pg, sqlite }] of realPairs()) {
      if (pg) expected.add(pg);
      if (sqlite) expected.add(sqlite);
    }
    expect(collected.size).toBe(50);
    expect(expected.size).toBe(50);
    // No orphan: every collected table is one of the 50.
    for (const t of collected) expect(expected.has(t)).toBe(true);
    // No missing: every one of the 50 appears in the collected set.
    for (const t of expected) expect(collected.has(t)).toBe(true);
    expect(collected).toEqual(expected);
  });

  it('C.2: a synthetic ORPHAN table is reported as uncovered (control is not vacuous)', () => {
    // Build the same "expected" set from realPairs(), then add an orphan probe
    // table that no pair knows about. The orphan must be reported as uncovered.
    const expected = new Set<unknown>();
    for (const [, { pg, sqlite }] of realPairs()) {
      if (pg) expected.add(pg);
      if (sqlite) expected.add(sqlite);
    }
    const orphan = pgTable('orphan_probe', {
      id: pgInteger('id').primaryKey(),
    });
    const collected = new Set<unknown>([...collectSchemaTables(), orphan]);
    const uncovered = [...collected].filter((t) => !expected.has(t));
    expect(uncovered).toEqual([orphan]);
  });

  it('C.3: the imported module set equals the actual directory listing', () => {
    const imported = Object.keys(SCHEMA_MODULES).sort();
    const onDisk = schemaDirListing();
    expect(onDisk).toEqual(imported);
    expect(onDisk.length).toBe(19);
  });

  // -------------------------------------------------------------------------
  // B: the JS PROPERTY NAME is compared across dialects (getTableColumns)
  // -------------------------------------------------------------------------

  it('B.1: the real schema has ZERO cross-dialect JS-property mismatches', () => {
    // Control 1 — today's state. `getTableColumns()` is keyed by the JS property
    // name; for every SQL column present on both sides the two JS property names
    // must be identical, so the collected `.jsKey` drifts are empty.
    const jsKeyDrifts = collectRealDrifts().filter((d) =>
      d.key.endsWith('.jsKey')
    );
    expect(jsKeyDrifts).toEqual([]);
  });

  it('B.2: a synthetic JS-property mismatch (pg communityId vs sqlite community) is detected', () => {
    // Control 2 — the SAME SQL column name (`community_id`) with DIFFERENT JS
    // property names on the two sides. The comparator must emit exactly one
    // `.jsKey` drift with the right key and the right values. Both table objects
    // are passed (6th arg) so the check is active.
    const pg = pgTable('b_jskey', {
      communityId: pgInteger('community_id'),
    });
    const lite = sqliteTable('b_jskey', {
      community: sqliteInteger('community_id'),
    });
    const drifts = comparePair(
      'b_jskey',
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
    const hit = drifts.filter((d) => d.key.endsWith('.jsKey'));
    expect(hit.length).toBe(1);
    expect(hit[0].key).toBe('b_jskey.community_id.jsKey');
    expect(hit[0].line).toBe(
      '[SCHEMA DRIFT] b_jskey.community_id.jsKey: pg=communityId sqlite=community'
    );
  });

  it('B.3: the reverse mismatch (pg community vs sqlite communityId) is detected too', () => {
    // Control 3 — the mirror direction. The check is symmetric, not one-sided.
    const pg = pgTable('b_jskey_rev', {
      community: pgInteger('community_id'),
    });
    const lite = sqliteTable('b_jskey_rev', {
      communityId: sqliteInteger('community_id'),
    });
    const drifts = comparePair(
      'b_jskey_rev',
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
    const hit = drifts.filter((d) => d.key.endsWith('.jsKey'));
    expect(hit.length).toBe(1);
    expect(hit[0].key).toBe('b_jskey_rev.community_id.jsKey');
    expect(hit[0].line).toBe(
      '[SCHEMA DRIFT] b_jskey_rev.community_id.jsKey: pg=community sqlite=communityId'
    );
  });

  it('B.4: MATCHING property names produce NO jsKey drift (the check is not always-firing)', () => {
    // Control 4 — the same JS property name on both sides yields no drift. This
    // is the control that proves the check is not simply "always reports".
    const pg = pgTable('b_jskey_ok', {
      communityId: pgInteger('community_id'),
    });
    const lite = sqliteTable('b_jskey_ok', {
      communityId: sqliteInteger('community_id'),
    });
    const drifts = comparePair(
      'b_jskey_ok',
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
    expect(drifts.filter((d) => d.key.endsWith('.jsKey'))).toEqual([]);
  });

  it('B.5: real columns genuinely have JS property names != SQL names (the check is non-vacuous)', () => {
    // Control 5 — at least one real column has a JS property name different from
    // its SQL column name (e.g. `communityId` vs `community_id`). Without this,
    // a naive implementation that compared the property name against the SQL
    // name would pass vacuously. `getTableColumns()` keys by JS property; the
    // column's `.name` is the SQL name.
    let differing = 0;
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      for (const [jsKey, column] of Object.entries(
        getTableColumns(pg as any)
      )) {
        if ((column as any).name !== jsKey) differing++;
      }
    }
    expect(differing).toBeGreaterThan(0);
    // A concrete witness: sessions.user_id is exposed as `userId` (JS property
    // name differs from the SQL column name).
    const sessions = getTableColumns(sessionsPg as any);
    expect(sessions.userId).toBeDefined();
    expect((sessions.userId as any).name).toBe('user_id');
  });
});

// ---------------------------------------------------------------------------
// A (Round 12): the DEFAULT-GENERATOR pin — mechanism AND content, not shape.
// The 24 columns whose pg/sqlite default SHAPES differ are the ones where the
// allowlist exception SUBSTITUTES for a direct comparison; these controls prove
// the pin is exact, complete, non-vacuous, and rejects a changed generator.
// ---------------------------------------------------------------------------

describe('schema dialect parity default-generator pin (#192 round 12)', () => {
  it('A.1: the default-generator pin is exact, complete and ordered (24 shape-differing columns)', () => {
    // Control 1 — exact and complete. Observed membership must equal the pin as
    // a SET (same columns, same identities) AND as an ARRAY (same order), and
    // both must hold exactly 24 entries. The array compare catches ordering
    // drift; the length pins catch an added/removed shape difference.
    const observed = observedDefaultGenerators();
    expect(observed.length).toBe(24);
    expect(EXPECTED_DEFAULT_GENERATORS.length).toBe(24);
    expect(
      diffDefaultGenerators(EXPECTED_DEFAULT_GENERATORS, observed)
    ).toEqual([]);
    expect(observed).toEqual(EXPECTED_DEFAULT_GENERATORS);
  });

  it('A.2: the default-generator comparison is NOT vacuous — a removed entry is named', () => {
    // Control 2 — remove ONE entry from a COPY of the pin and require the diff
    // to report EXACTLY that one column, then prove the full pin is empty.
    const copy = EXPECTED_DEFAULT_GENERATORS.filter(
      (e) => e.col !== 'users.created_at'
    );
    expect(copy.length).toBe(23);
    const observed = observedDefaultGenerators();
    expect(diffDefaultGenerators(copy, observed)).toEqual([
      'users.created_at: not in the pin',
    ]);
    expect(
      diffDefaultGenerators(EXPECTED_DEFAULT_GENERATORS, observed)
    ).toEqual([]);
  });

  it('A.3: the pinned set is EXACTLY the set of shape-differing columns (24)', () => {
    // Control 3 — the pin's column set equals the runtime shape-differing set.
    const observed = observedDefaultGenerators();
    const pinCols = new Set(EXPECTED_DEFAULT_GENERATORS.map((e) => e.col));
    const obsCols = new Set(observed.map((e) => e.col));
    expect([...pinCols].sort()).toEqual([...obsCols].sort());
    expect(pinCols.size).toBe(24);
    // Independent recomputation of the shape-differing set (not via the pin).
    const shapeDiff = new Set<string>();
    for (const [base, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      // Round 25, §4 / R25.4: same name-keyed join. A duplicated SQLITE column
      // would add its `<table>.<column>` key twice and the Set would collapse
      // it — exactly the silent shrink this recount exists to exclude.
      assertUniqueColumnNames('pg', base, pgTableConfig(pg).columns);
      assertUniqueColumnNames(
        'sqlite',
        base,
        sqliteTableConfig(sqlite).columns
      );
      const pgCols = new Map<string, any>(
        pgTableConfig(pg).columns.map((c: any) => [c.name, c])
      );
      for (const lite of sqliteTableConfig(sqlite).columns as any[]) {
        const p = pgCols.get(lite.name);
        if (!p) continue;
        if (defaultShape(p) !== defaultShape(lite))
          shapeDiff.add(`${base}.${lite.name}`);
      }
    }
    expect([...shapeDiff].sort()).toEqual([...pinCols].sort());
    expect(shapeDiff.size).toBe(24);
  });

  it('A.4: a changed pg SQL expression is rejected (identity differs)', () => {
    // Control 4 — synthetic. sqlite `.default(sql\`…\`)` classifies `sqlExpr`;
    // pg `.$defaultFn(fn)` classifies `app` (both verified at runtime).
    const lite = sqliteTable('a_expr', {
      a: sqliteText('a').default(sql`now()`),
    });
    const liteCol = sqliteTableConfig(lite).columns[0] as any;
    expect(defaultShape(liteCol)).toBe('sqlExpr');
    expect(defaultGenerator(liteCol)).toBe('sqlExpr:q:t:5:now()');

    const pgNow = pgTable('a_expr_pg', {
      a: pgText('a').default(sql`now()`),
    });
    const pgNowCol = pgTableConfig(pgNow).columns[0] as any;
    expect(defaultGenerator(pgNowCol)).toBe('sqlExpr:q:t:5:now()');

    const pgBad = pgTable('a_expr_bad', {
      a: pgText('a').default(sql`TIMESTAMP '2000-01-01 00:00:00'`),
    });
    const pgBadCol = pgTableConfig(pgBad).columns[0] as any;
    // The identity DIFFERS from the now() baseline — the pin would reject it.
    expect(defaultGenerator(pgBadCol)).toBe(
      "sqlExpr:q:t:31:TIMESTAMP '2000-01-01 00:00:00'"
    );
    expect(defaultGenerator(pgBadCol)).not.toBe(defaultGenerator(pgNowCol));
  });

  it('A.5: a changed app generator is rejected, and a reformat of the same generator never yields a second identity', () => {
    // Control 5 — `() => new Date()` -> app:now; `() => new Date(0)` source is
    // NOT in the map -> the generator FAILS CLOSED (Round 22, §2): computing its
    // identity raises `SqlIdentityError('unmappable')` rather than yielding a
    // comparable `app:unmapped:…`.
    // REFORMATS (R25.14): the fingerprint is the transformer's re-print (D19),
    // so a reformat of ONE generator has no guaranteed rendering. The property
    // asserted here is printer-independent: for each reformat the gate either
    // gives the SAME name or fails closed (`unmappable`); it never gives a
    // second comparable identity. Which outcome a given variant gets is a
    // fact about the current printer (vite 8 / oxc), NOT asserted here. The
    // variants below survive prettier (a block body; a body carrying a
    // comment) and are written in this test file, so they are transformed
    // like live code. (The previous control compared two identical texts —
    // prettier had erased the extra spaces — and so tested nothing.)
    const mk = (fn: any) => pgTable('a_app', { a: pgText('a').$defaultFn(fn) });
    const nowCol = pgTableConfig(mk(() => new Date())).columns[0] as any;
    const zeroCol = pgTableConfig(mk(() => new Date(0))).columns[0] as any;
    const blockCol = pgTableConfig(
      mk(() => {
        return new Date();
      })
    ).columns[0] as any;
    const commentCol = pgTableConfig(
      mk(() => {
        // a timestamp
        return new Date();
      })
    ).columns[0] as any;
    const uuidReformatCol = pgTableConfig(
      mk(() => {
        return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(
          /[xy]/g,
          function (c) {
            const r = (Math.random() * 16) | 0;
            const v = c === 'x' ? r : (r & 3) | 8;
            return v.toString(16);
          }
        );
      })
    ).columns[0] as any;
    expect(defaultShape(nowCol)).toBe('app');
    expect(defaultGenerator(nowCol)).toBe('app:now');
    // Unmapped -> FAIL CLOSED (never a comparable `app:unmapped:` identity).
    expect(() => defaultGenerator(zeroCol)).toThrow(SqlIdentityError);
    // The reformat property: same name, or fail closed — never a second
    // comparable identity. No outcome is pinned per variant.
    const identityOrUnmappable = (col: any): string => {
      try {
        return defaultGenerator(col);
      } catch (e) {
        if (e instanceof SqlIdentityError) return 'unmappable';
        throw e;
      }
    };
    for (const [label, col, sameName] of [
      ['now, block body', blockCol, 'app:now'],
      ['now, body with a comment', commentCol, 'app:now'],
      [
        'uuid generator, reformat without its comment',
        uuidReformatCol,
        'app:uuid-v4-weak',
      ],
    ] as const) {
      const identity = identityOrUnmappable(col);
      expect(
        identity === sameName || identity === 'unmappable',
        `${label}: expected ${sameName} or unmappable, got ${identity}`
      ).toBe(true);
    }
  });

  it('A.6: the named-generator map has no stale entries and no unmapped live generator', () => {
    // Control 6 — every map key is the source of a generator ACTUALLY present in
    // the live schema, and every live `app` default IS mapped (0 unmapped).
    const liveSources = new Set<string>();
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      for (const cfg of [pgTableConfig(pg), sqliteTableConfig(sqlite)]) {
        for (const c of cfg.columns as any[]) {
          if (defaultShape(c) === 'app') liveSources.add(appGeneratorSource(c));
        }
      }
    }
    // No stale map entry: every key appears in the live schema. The failure
    // message carries the live sources as JSON strings, paste-ready for the
    // next re-map (R25.14).
    for (const key of Object.keys(APP_DEFAULT_GENERATOR_NAMES)) {
      expect(
        liveSources.has(key),
        `stale map key: ${JSON.stringify(key)}; live generator source(s): ${[...liveSources].map((s) => JSON.stringify(s)).join(', ')}`
      ).toBe(true);
    }
    // No unmapped live generator. The failure message carries each unmapped
    // live source as a JSON string (R25.14).
    const unmapped = [...liveSources].filter(
      (s) => APP_DEFAULT_GENERATOR_NAMES[s] === undefined
    );
    expect(
      unmapped,
      `unmapped live generator source(s): ${unmapped.map((s) => JSON.stringify(s)).join(', ')}`
    ).toEqual([]);
    // Both known generators are present.
    expect(liveSources.size).toBe(2);
  });

  it('A.7: same-mechanism CONTENT is compared (sqlExpr -> .defaultExpr, app -> .defaultFn)', () => {
    // Control 7 — two pg + two sqlite columns where BOTH sides are sqlExpr:
    // SAME expression -> no drift; DIFFERENT -> exactly one .defaultExpr drift.
    const pgSame = pgTable('a_same_expr', {
      a: pgText('a').default(sql`now()`),
    });
    const liteSame = sqliteTable('a_same_expr', {
      a: sqliteText('a').default(sql`now()`),
    });
    const sameDrifts = comparePair(
      'a_same_expr',
      pgTableConfig(pgSame),
      sqliteTableConfig(liteSame)
    );
    expect(sameDrifts.filter((d) => d.key.endsWith('.defaultExpr'))).toEqual(
      []
    );

    const pgDiff = pgTable('a_diff_expr', {
      a: pgText('a').default(sql`now()`),
    });
    const liteDiff = sqliteTable('a_diff_expr', {
      a: sqliteText('a').default(sql`CURRENT_TIMESTAMP`),
    });
    const diffDrifts = comparePair(
      'a_diff_expr',
      pgTableConfig(pgDiff),
      sqliteTableConfig(liteDiff)
    );
    const exprHit = diffDrifts.filter((d) => d.key.endsWith('.defaultExpr'));
    expect(exprHit.length).toBe(1);
    expect(exprHit[0].key).toBe('a_diff_expr.a.defaultExpr');
    expect(exprHit[0].line).toBe(
      '[SCHEMA DRIFT] a_diff_expr.a.defaultExpr: pg=db=sqlExpr:q:t:5:now();app=none sqlite=db=sqlExpr:q:t:17:CURRENT_TIMESTAMP;app=none'
    );

    // Repeat for app -> .defaultFn.
    const pgAppSame = pgTable('a_same_app', {
      a: pgText('a').$defaultFn((() => new Date()) as any),
    });
    const liteAppSame = sqliteTable('a_same_app', {
      a: sqliteText('a').$defaultFn((() => new Date()) as any),
    });
    expect(
      comparePair(
        'a_same_app',
        pgTableConfig(pgAppSame),
        sqliteTableConfig(liteAppSame)
      ).filter((d) => d.key.endsWith('.defaultFn'))
    ).toEqual([]);

    const pgAppDiff = pgTable('a_diff_app', {
      a: pgText('a').$defaultFn((() => new Date()) as any),
    });
    const liteAppDiff = sqliteTable('a_diff_app', {
      a: sqliteText('a').$defaultFn((() => new Date(0)) as any),
    });
    const fnHit = comparePair(
      'a_diff_app',
      pgTableConfig(pgAppDiff),
      sqliteTableConfig(liteAppDiff)
    ).filter((d) => d.key.endsWith('.defaultFn'));
    expect(fnHit.length).toBe(1);
    expect(fnHit[0].key).toBe('a_diff_app.a.defaultFn');
    // Round 22, §2: the unmapped sqlite generator FAILS CLOSED to a NAMED
    // `<render-failed:unmappable>` marker (never a comparable `app:unmapped:`).
    expect(fnHit[0].line).toMatch(
      /^\[SCHEMA DRIFT\] a_diff_app\.a\.defaultFn: pg=db=none;app=app:now sqlite=db=none;app=<render-failed:unmappable>$/
    );
    // The synthetic unmapped generator is a NAMED failure, not a silent value.
    expect(
      renderFailures.some(
        (f) =>
          f.table === 'a_diff_app' &&
          f.surface === 'default:a' &&
          f.reason === 'unmappable'
      )
    ).toBe(true);
    renderFailures.length = 0;
  });

  it('A.8: real-schema control — live users.created_at and files.id identities', () => {
    // Control 8 — the live identities the brief names, in structured form.
    const observed = observedDefaultGenerators();
    const usersCreated = observed.find((e) => e.col === 'users.created_at');
    expect(usersCreated).toBeDefined();
    expect(usersCreated!.pg).toEqual({
      db: 'sqlExpr:q:t:5:now()',
      app: 'none',
    });
    expect(usersCreated!.sqlite).toEqual({ db: 'none', app: 'app:now' });
    const filesId = observed.find((e) => e.col === 'files.id');
    expect(filesId).toBeDefined();
    expect(filesId!.pg).toEqual({
      db: 'sqlExpr:q:t:17:gen_random_uuid()',
      app: 'none',
    });
    expect(filesId!.sqlite).toEqual({
      db: 'none',
      app: 'app:uuid-v4-weak',
    });
    // 0 live drifts on the two new keys today.
    const drifts = collectRealDrifts();
    expect(drifts.filter((d) => d.key.endsWith('.defaultExpr'))).toEqual([]);
    expect(drifts.filter((d) => d.key.endsWith('.defaultFn'))).toEqual([]);
    expect(drifts.filter((d) => d.key.endsWith('.dualDefault'))).toEqual([]);
  });

  it('A.9 (A4.1): the live schema has NO dual default (0 across all 50 tables)', () => {
    // Control A4.1 — count every live column (both dialects, all tables) that
    // declares BOTH a database default AND an app generator. Must be 0; report
    // the number so a future dual default is a visible, deliberate change.
    // Iterate ALL exported tables (not just the 25 pairs): the schema set has
    // 50 tables (the count the no-orphan control above also pins). NOTE: the
    // brief said "65 tables"; the repo's own no-orphan control pins 50 exported
    // Table objects, so 50 is the tested reality and is used here.
    let dualCount = 0;
    let tables = 0;
    for (const t of collectSchemaTables()) {
      tables++;
      const cfg = is(t, Table)
        ? String((t as any).constructor?.name ?? '').includes('Pg')
          ? pgTableConfig(t as any)
          : sqliteTableConfig(t as any)
        : null;
      for (const c of (cfg?.columns as any[]) ?? []) {
        if (isDualDefault(defaultFacets(c))) dualCount++;
      }
    }
    expect(tables).toBe(50);
    expect(dualCount).toBe(0);
  });

  it('A.10 (A4.2): a synthetic dual default is detected (facets + .dualDefault drift)', () => {
    // Control A4.2 — a synthetic SQLite column with BOTH `.$defaultFn` and
    // `.default(sql\`0\`)`: facets must be { db: 'sqlExpr:q:t:1:0', app: 'app:now' }
    // and the comparator must emit a `.dualDefault` drift for it.
    const lite = sqliteTable('a_dual', {
      a: sqliteText('a')
        .$defaultFn((() => new Date()) as any)
        .default(sql`0`),
    });
    const col = sqliteTableConfig(lite).columns[0] as any;
    expect(defaultFacets(col)).toEqual({
      db: 'sqlExpr:q:t:1:0',
      app: 'app:now',
    });
    // Primary shape is STILL `app` (the masking the facets fix).
    expect(defaultShape(col)).toBe('app');

    const pg = pgTable('a_dual', { a: pgText('a') });
    const drifts = comparePair(
      'a_dual',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const dual = drifts.filter((d) => d.key.endsWith('.dualDefault'));
    expect(dual.length).toBe(1);
    expect(dual[0].key).toBe('a_dual.a.dualDefault');
    expect(dual[0].line).toBe(
      '[SCHEMA DRIFT] a_dual.a.dualDefault: pg=<missing> sqlite=present'
    );
  });

  it('A.11 (A4.3): the dual-default drift is one-sided and precise (pg both, sqlite app only)', () => {
    // Control A4.3 — pg side has BOTH facets, sqlite side has ONLY the app
    // generator -> exactly one `.dualDefault` drift, `pg=present sqlite=<missing>`.
    const pg = pgTable('a_dual_1s', {
      a: pgText('a')
        .$defaultFn((() => new Date()) as any)
        .default(sql`0`),
    });
    const lite = sqliteTable('a_dual_1s', {
      a: sqliteText('a').$defaultFn((() => new Date()) as any),
    });
    const drifts = comparePair(
      'a_dual_1s',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const dual = drifts.filter((d) => d.key.endsWith('.dualDefault'));
    expect(dual.length).toBe(1);
    expect(dual[0].key).toBe('a_dual_1s.a.dualDefault');
    expect(dual[0].line).toBe(
      '[SCHEMA DRIFT] a_dual_1s.a.dualDefault: pg=present sqlite=<missing>'
    );
  });

  it('A.12 (A4.4): both sides dual -> one .dualDefault drift (present/present)', () => {
    // Control A4.4 — both sides declare both facets -> one `.dualDefault` drift
    // with `pg=present sqlite=present`.
    const pg = pgTable('a_dual_2s', {
      a: pgText('a')
        .$defaultFn((() => new Date()) as any)
        .default(sql`0`),
    });
    const lite = sqliteTable('a_dual_2s', {
      a: sqliteText('a')
        .$defaultFn((() => new Date()) as any)
        .default(sql`0`),
    });
    const drifts = comparePair(
      'a_dual_2s',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const dual = drifts.filter((d) => d.key.endsWith('.dualDefault'));
    expect(dual.length).toBe(1);
    expect(dual[0].line).toBe(
      '[SCHEMA DRIFT] a_dual_2s.a.dualDefault: pg=present sqlite=present'
    );
  });

  it('A.13 (A4.5): the structured identity distinguishes a hidden db default', () => {
    // Control A4.5 — app-only vs app + `.default(sql\`0\`)`: the structured
    // identities DIFFER (db facet), while the plain `app` facet alone is
    // IDENTICAL for both (that is the masking this round fixes).
    const appOnly = sqliteTable('a_mask', {
      a: sqliteText('a').$defaultFn((() => new Date()) as any),
    });
    const appOnlyCol = sqliteTableConfig(appOnly).columns[0] as any;
    const dual = sqliteTable('a_mask2', {
      a: sqliteText('a')
        .$defaultFn((() => new Date()) as any)
        .default(sql`0`),
    });
    const dualCol = sqliteTableConfig(dual).columns[0] as any;
    // The app facet is identical (the blind spot).
    expect(appDefaultIdentity(appOnlyCol)).toBe('app:now');
    expect(appDefaultIdentity(dualCol)).toBe('app:now');
    // The structured identities differ (the fix).
    expect(defaultFacets(appOnlyCol)).not.toEqual(defaultFacets(dualCol));
    expect(defaultFacets(appOnlyCol)).toEqual({ db: 'none', app: 'app:now' });
    expect(defaultFacets(dualCol)).toEqual({
      db: 'sqlExpr:q:t:1:0',
      app: 'app:now',
    });
  });

  it('A.14 (A4.8): a changed db facet is rejected (structured identity differs)', () => {
    // Control A4.8 — same column with `sqlExpr:q:t:5:now()` vs
    // `sqlExpr:q:t:24:now() + interval '1 day'` -> different structured identities.
    const nowCol = sqliteTableConfig(
      sqliteTable('a_dbfacet', { a: sqliteText('a').default(sql`now()`) })
    ).columns[0] as any;
    const plusCol = sqliteTableConfig(
      sqliteTable('a_dbfacet2', {
        a: sqliteText('a').default(sql`now() + interval '1 day'`),
      })
    ).columns[0] as any;
    expect(defaultFacets(nowCol).db).toBe('sqlExpr:q:t:5:now()');
    expect(defaultFacets(plusCol).db).toBe(
      "sqlExpr:q:t:24:now() + interval '1 day'"
    );
    expect(defaultFacets(nowCol)).not.toEqual(defaultFacets(plusCol));
  });

  it('A.15 (A4.9): the primary shape is unchanged for a dual-default column', () => {
    // Control A4.9 — a column with BOTH facets still has primary shape `app`,
    // so the `.default` drift key and the allowlist see EXACTLY what they saw
    // before this round (the 24 accepted differences keep their shape pairs).
    const dual = sqliteTableConfig(
      sqliteTable('a_shape', {
        a: sqliteText('a')
          .$defaultFn((() => new Date()) as any)
          .default(sql`0`),
      })
    ).columns[0] as any;
    expect(defaultShape(dual)).toBe('app');
    // And no live column's primary shape changed: the shape-differing set is
    // still exactly the 24 pinned columns (A.3 already proves this).
    expect(observedDefaultGenerators().length).toBe(24);
  });
});

// ---------------------------------------------------------------------------
// B (Round 12): the STRUCTURAL SQL renderer. The old renderer collapsed
// distinct predicates (array element boundaries, bound-value types); these
// controls prove the new renderer distinguishes them while remaining
// behaviour-preserving on the real schema.
// ---------------------------------------------------------------------------

/** The OLD (lossy) renderer, reimplemented for the behaviour-preservation control only. */
function renderSqlOld(v: any): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(renderSqlOld).join(', ');
  if (isColumnChunk(v)) return `«${v.name}»`;
  if (Array.isArray(v.queryChunks))
    return v.queryChunks.map(renderSqlOld).join('');
  if (v.value !== undefined) return String(v.value);
  return `<${v?.constructor?.name ?? 'unknown'}>`;
}

/** The 9 real partial-index predicates, pinned so a renderer change cannot silently alter them. */
const EXPECTED_PARTIAL_PREDICATES: string[] = [
  '«ip_address» IS NOT NULL OR «user_agent» IS NOT NULL',
  "«kind» = 'erasure' AND «state» in ('requested', 'executing', 'completed')",
  "«state» = 'notice'",
  "«state» = 'notice'",
  "«state» in ('requested', 'executing')",
  "«status» = 'generating'",
  '«cleaned_up_at» IS NULL',
  '«community_id» IS NULL',
  '«reset_password_token» IS NOT NULL',
];

// Compute, for every real table pair and every identity surface (unique /
// index / check), the OLD (renderSqlOld) and NEW (renderSql) pg-vs-sqlite
// equality VERDICT, plus whether framing SPLIT any set (newSet.size >=
// oldSet.size must hold; a split is a size increase, never a merge). Shared by
// the redefined B.1 / B.15 and by R15.6.
function framingVerdicts(): {
  changedVerdicts: number;
  splitViolations: string[];
} {
  const eqSet = (a: Set<string>, b: Set<string>) =>
    a.size === b.size && [...a].every((x) => b.has(x));
  let changedVerdicts = 0;
  const splitViolations: string[] = [];
  for (const [base, { pg, sqlite }] of realPairs()) {
    if (!pg || !sqlite) continue;
    const pc = pgTableConfig(pg);
    const lc = sqliteTableConfig(sqlite);
    const surfaces: [string, (c: any, r: (v: any) => string) => Set<string>][] =
      [
        ['unique', uniqueKeys],
        ['index', nonUniqueIndexes],
        ['check', checkKeys],
      ];
    for (const [name, build] of surfaces) {
      const pgOld = build(pc, renderSqlOld);
      const pgNew = build(pc, renderSql);
      const liteOld = build(lc, renderSqlOld);
      const liteNew = build(lc, renderSql);
      if (eqSet(pgOld, liteOld) !== eqSet(pgNew, liteNew)) changedVerdicts++;
      if (pgNew.size < pgOld.size)
        splitViolations.push(`${base}.${name}.pg ${pgOld.size}->${pgNew.size}`);
      if (liteNew.size < liteOld.size)
        splitViolations.push(
          `${base}.${name}.sqlite ${liteOld.size}->${liteNew.size}`
        );
    }
  }
  return { changedVerdicts, splitViolations };
}

describe('schema dialect parity structural SQL renderer (#192 round 12)', () => {
  it('B.1: framing changes NO live pg-vs-sqlite verdict and can only SPLIT (never merge)', () => {
    // Control 1 (REDEFINED, Round 15) — the framed renderer necessarily changes
    // the identity STRINGS, so comparing raw strings is meaningless. Instead:
    //   - for every real table pair and every identity surface (unique / index /
    //     check), compute the OLD (renderSqlOld) and NEW (renderSql) pg-vs-sqlite
    //     equality VERDICT and require 0 changed verdicts;
    //   - assert the framing can only SPLIT, never merge: for every surface and
    //     side, newSet.size >= oldSet.size.
    // A live split does NOT occur (the live schema has no colliding predicates —
    // 0 Param / 0 array chunks, see B.7 / B.14); the split case is covered by the
    // synthetic controls R15.1 / R15.2.
    const { changedVerdicts, splitViolations } = framingVerdicts();
    expect(changedVerdicts).toBe(0);
    expect(splitViolations).toEqual([]);
    // And the comparator's set surfaces (unique/index/check) are unchanged:
    // the live drift count stays 41 (asserted by the main gate).
    expect(collectRealDrifts().length).toBe(41);
  });

  it('B.2: the 9 real partial-index predicates render EXACTLY the pinned readable strings and compare EQUAL', () => {
    // Control 2 — keep the existing "9 real partial indexes compare equal"
    // control AND pin the 9 expected READABLE strings (via `formatSql`); also
    // assert the 9 FRAMED index identities (name + framed predicate, via
    // `renderSql`) are pairwise DISTINCT. (Two real predicates share the same
    // readable text `«state» = 'notice'` but live on DIFFERENT indexes, so the
    // framed identity includes the index name to stay distinct.)
    const readable: string[] = [];
    const framed: string[] = [];
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      const pc = pgTableConfig(pg);
      const lc = sqliteTableConfig(sqlite);
      const liteIdx = lc.indexes ?? [];
      for (const i of pc.indexes ?? []) {
        if (i.config.where) {
          readable.push(formatSql(i.config.where));
          framed.push(`${i.config.name}|${renderSql(i.config.where)}`);
          const key = `${i.config.name}|${indexColumnsToken(
            i.config.columns
          )}|where=${whereToken(i.config.where)}`;
          const inLite = liteIdx.some(
            (j: any) =>
              j.config.unique === i.config.unique &&
              `${j.config.name}|${indexColumnsToken(
                j.config.columns
              )}|where=${whereToken(j.config.where)}` === key
          );
          expect(inLite).toBe(true);
        }
      }
    }
    expect(readable.length).toBe(9);
    expect([...readable].sort()).toEqual(
      [...EXPECTED_PARTIAL_PREDICATES].sort()
    );
    // The 9 FRAMED index identities are pairwise distinct (no two real partial
    // indexes collide under framing).
    expect(new Set(framed).size).toBe(9);
  });

  it('B.3: array element boundaries are preserved (one comma-element vs two elements differ)', () => {
    // Control 3 — `['standard, device']` (ONE element) vs `['standard','device']`
    // (TWO elements) must render DIFFERENTLY. Each element is LENGTH-PREFIXED.
    const pg = pgTable('b_arr', { kind: pgText('kind') });
    const col = pgTableConfig(pg).columns[0];
    const one = renderSql(sql`${col} in ${['standard, device']}`);
    const two = renderSql(sql`${col} in ${['standard', 'device']}`);
    expect(one).toBe(
      'q:c:13:5:b_arr4:kind,t:4: in ,l:21:s:16:standard, device'
    );
    expect(two).toBe(
      'q:c:13:5:b_arr4:kind,t:4: in ,l:23:s:8:standard,s:6:device'
    );
    expect(one).not.toBe(two);
    // The READABLE formatting path pins the pre-Round-15 strings.
    expect(formatSql(sql`${col} in ${['standard, device']}`)).toBe(
      '«kind» in [20:str:standard, device]'
    );
    expect(formatSql(sql`${col} in ${['standard', 'device']}`)).toBe(
      '«kind» in [12:str:standard|10:str:device]'
    );
    // The OLD renderer collapsed them (both '«kind» in standard, device').
    expect(renderSqlOld(sql`${col} in ${['standard, device']}`)).toBe(
      renderSqlOld(sql`${col} in ${['standard', 'device']}`)
    );
  });

  it('B.4: typed parameters are distinguished (bound number/string/bool vs literal)', () => {
    // Control 4 — bound number vs literal; bound number vs bound string; bound
    // bool vs literal bool — all must differ.
    const pg = pgTable('b_param', { kind: pgText('kind') });
    const col = pgTableConfig(pg).columns[0];
    const numParam = renderSql(sql`${col} = ${1}`);
    const litOne = renderSql(sql`${col} = 1`);
    const strParam = renderSql(sql`${col} = ${'1'}`);
    const boolParam = renderSql(sql`${col} = ${true}`);
    const litTrue = renderSql(sql`${col} = true`);
    expect(numParam).toBe('q:c:15:7:b_param4:kind,t:3: = ,n:1:1');
    expect(litOne).toBe('q:c:15:7:b_param4:kind,t:4: = 1');
    expect(strParam).toBe('q:c:15:7:b_param4:kind,t:3: = ,s:1:1');
    expect(boolParam).toBe('q:c:15:7:b_param4:kind,t:3: = ,b:4:true');
    expect(litTrue).toBe('q:c:15:7:b_param4:kind,t:7: = true');
    expect(numParam).not.toBe(litOne);
    expect(numParam).not.toBe(strParam);
    expect(boolParam).not.toBe(litTrue);
    // The READABLE formatting path pins the pre-Round-15 strings.
    expect(formatSql(sql`${col} = ${1}`)).toBe('«kind» = num:1');
    expect(formatSql(sql`${col} = 1`)).toBe('«kind» = 1');
    expect(formatSql(sql`${col} = ${'1'}`)).toBe('«kind» = str:1');
    expect(formatSql(sql`${col} = ${true}`)).toBe('«kind» = bool:true');
    expect(formatSql(sql`${col} = true`)).toBe('«kind» = true');
    // The OLD renderer collapsed the number/string/bool params into the literal.
    expect(renderSqlOld(sql`${col} = ${1}`)).toBe(
      renderSqlOld(sql`${col} = 1`)
    );
    expect(renderSqlOld(sql`${col} = ${1}`)).toBe(
      renderSqlOld(sql`${col} = ${'1'}`)
    );
  });

  it('B.5: a same-parameter CHECK pair still compares EQUAL (renderer is not always-different)', () => {
    // Control 5 — both sides use the SAME bound parameter -> NO check drift.
    const pg = pgTable('b_same_param', { a: pgText('a') }, (t) => [
      pgCheck('b_same_param_ck', sql`${t.a} = ${1}`),
    ]);
    const lite = sqliteTable('b_same_param', { a: sqliteText('a') }, (t) => [
      sqliteCheck('b_same_param_ck', sql`${t.a} = ${1}`),
    ]);
    const drifts = comparePair(
      'b_same_param',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.filter((d) => d.key.startsWith('b_same_param.check.'))
    ).toEqual([]);
  });

  it('B.6: a cross-dialect parameter-type mismatch IS caught (bound number vs bound string)', () => {
    // Control 6 — pg bound number vs sqlite bound string, same SQL column, same
    // check name -> exactly one check drift.
    const pg = pgTable('b_mismatch_param', { a: pgText('a') }, (t) => [
      pgCheck('b_mismatch_param_ck', sql`${t.a} = ${1}`),
    ]);
    const lite = sqliteTable(
      'b_mismatch_param',
      { a: sqliteText('a') },
      (t) => [sqliteCheck('b_mismatch_param_ck', sql`${t.a} = ${'1'}`)]
    );
    const drifts = comparePair(
      'b_mismatch_param',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) =>
      d.key.startsWith('b_mismatch_param.check.')
    );
    expect(hit.length).toBe(2); // pg variant + sqlite variant (set difference)
    // The pg identity carries n:1:1, the sqlite identity s:1:1.
    expect(
      hit.some((d) => d.key.includes('n:1:1') && /pg=present/.test(d.line))
    ).toBe(true);
    expect(
      hit.some((d) => d.key.includes('s:1:1') && /sqlite=present/.test(d.line))
    ).toBe(true);
  });

  it('B.7: the live schema has ZERO bound parameters in CHECK / partial-index predicates', () => {
    // Control 7 — documents that this is a blind-spot fix, not a live-bug fix.
    const countParams = (v: any): number => {
      let n = 0;
      const walk = (x: any) => {
        if (x === null || x === undefined || typeof x !== 'object') return;
        if (is(x, Param)) {
          n++;
          return;
        }
        if (Array.isArray(x)) {
          x.forEach(walk);
          return;
        }
        if (isColumnChunk(x)) return;
        if (Array.isArray(x.queryChunks)) {
          x.queryChunks.forEach(walk);
          return;
        }
      };
      walk(v);
      return n;
    };
    let paramCount = 0;
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      for (const cfg of [pgTableConfig(pg), sqliteTableConfig(sqlite)]) {
        for (const c of cfg.checks ?? []) paramCount += countParams(c.value);
        for (const i of cfg.indexes ?? [])
          if (i.config.where) paramCount += countParams(i.config.where);
      }
    }
    expect(paramCount).toBe(0);
  });

  it('B.8: renderSql is TOTAL for LEGITIMATE chunks and FAILS CLOSED for unsupported ones', () => {
    // Control 8 (updated Round 19, §3) — the renderer is no longer "TOTAL (never
    // throws)": a LEGITIMATE chunk (undefined, null, 0, '', [], a plain SQL, a
    // Param) still renders; an UNSUPPORTED chunk (`{}`) now raises
    // `SqlIdentityError` instead of returning a comparable marker.
    expect(() => renderSql(undefined)).not.toThrow();
    expect(() => renderSql(null)).not.toThrow();
    expect(() => renderSql(0)).not.toThrow();
    expect(() => renderSql('')).not.toThrow();
    expect(() => renderSql([])).not.toThrow();
    expect(() => renderSql(sql`x`)).not.toThrow();
    expect(() => renderSql(new Param(1))).not.toThrow();
    // An unsupported plain object FAILS CLOSED (never a garbage identity).
    expect(() => renderSql({})).toThrow(SqlIdentityError);
    // Spot-check the legitimate values; `null` and `undefined` are DISTINCT (§2).
    expect(renderSql(undefined)).toBe('q:z:0:');
    expect(renderSql(null)).toBe('q:N:0:');
    expect(renderSql(undefined)).not.toBe(renderSql(null));
    expect(renderSql(0)).toBe('q:n:1:0');
    expect(renderSql('')).toBe('q:s:0:');
    expect(renderSql([])).toBe('q:l:0:');
  });

  it('B.9 (B3.1): a delimiter-bearing array element is distinguished from two elements', () => {
    // Control B3.1 — sol's exact counterexample: `['withdrawal|str:erasure']`
    // (ONE element that CONTAINS the separator) vs `['withdrawal','erasure']`
    // (TWO elements) must render DIFFERENTLY under length-prefixing.
    const pg = pgTable('b_delim', { kind: pgText('kind') });
    const col = pgTableConfig(pg).columns[0];
    const one = renderSql(sql`${col} in ${['withdrawal|str:erasure']}`);
    const two = renderSql(sql`${col} in ${['withdrawal', 'erasure']}`);
    expect(one).toBe(
      'q:c:15:7:b_delim4:kind,t:4: in ,l:27:s:22:withdrawal|str:erasure'
    );
    expect(two).toBe(
      'q:c:15:7:b_delim4:kind,t:4: in ,l:27:s:10:withdrawal,s:7:erasure'
    );
    expect(one).not.toBe(two);
    // The READABLE formatting path pins the pre-Round-15 strings.
    expect(formatSql(sql`${col} in ${['withdrawal|str:erasure']}`)).toBe(
      '«kind» in [26:str:withdrawal|str:erasure]'
    );
    expect(formatSql(sql`${col} in ${['withdrawal', 'erasure']}`)).toBe(
      '«kind» in [14:str:withdrawal|11:str:erasure]'
    );
    // The Round-12 renderer (elements joined with `|`, each `str:<value>`)
    // COLLAPSED both to `[str:withdrawal|str:erasure]` — the blind spot this
    // length-prefixing closes. (The pre-structural `renderSqlOld` joined with
    // `, ` and so happened to differ here; it is not the renderer that collided.)
    const round12 = (v: any): string => {
      if (Array.isArray(v)) return `[${v.map(round12).join('|')}]`;
      if (typeof v === 'string') return `str:${v}`;
      if (isColumnChunk(v)) return `«${v.name}»`;
      if (Array.isArray(v.queryChunks))
        return v.queryChunks.map(round12).join('');
      if (v.value !== undefined) return String(v.value);
      return `<${v?.constructor?.name ?? 'unknown'}>`;
    };
    expect(round12(sql`${col} in ${['withdrawal|str:erasure']}`)).toBe(
      round12(sql`${col} in ${['withdrawal', 'erasure']}`)
    );
    expect(round12(sql`${col} in ${['withdrawal|str:erasure']}`)).toBe(
      '«kind» in [str:withdrawal|str:erasure]'
    );
  });

  it('B.10 (B3.2): the delimiter case stays distinguished with .inlineParams()', () => {
    // Control B3.2 — both sides `.inlineParams()`: still different. The gate
    // renders the CHUNKS, not the final SQL text, so inlining changes nothing.
    const pg = pgTable('b_delim_inl', { kind: pgText('kind') });
    const col = pgTableConfig(pg).columns[0];
    const one = renderSql(
      sql`${col} in ${['withdrawal|str:erasure']}`.inlineParams()
    );
    const two = renderSql(
      sql`${col} in ${['withdrawal', 'erasure']}`.inlineParams()
    );
    expect(one).toBe(
      'q:c:20:11:b_delim_inl4:kind,t:4: in ,l:27:s:22:withdrawal|str:erasure'
    );
    expect(two).toBe(
      'q:c:20:11:b_delim_inl4:kind,t:4: in ,l:27:s:10:withdrawal,s:7:erasure'
    );
    expect(one).not.toBe(two);
  });

  it('B.11 (B3.3): a Param renders its ENCODER-MAPPED value', () => {
    // Control B3.3 — a Param whose encoder maps 'raw' -> 'MAPPED(raw)': the
    // rendering contains MAPPED(raw) and NOT the raw value as the value.
    const pg = pgTable('b_param_enc', { a: pgText('a') });
    const col = pgTableConfig(pg).columns[0];
    const p = new Param('raw', { mapToDriverValue: () => 'MAPPED(raw)' });
    const rendered = renderSql(sql`${col} = ${p}`);
    expect(rendered).toBe(
      'q:c:17:11:b_param_enc1:a,t:3: = ,p:21:string:11:MAPPED(raw)'
    );
    expect(rendered).toContain('MAPPED(raw)');
    // The raw value 'raw' must not appear as the rendered value.
    expect(rendered).not.toContain('p:string:raw');
    // The READABLE formatting path still renders the readable value.
    expect(formatSql(sql`${col} = ${p}`)).toBe(
      '«a» = param:string:MAPPED(raw)'
    );
  });

  it('B.12 (B3.4): a throwing encoder FAILS CLOSED (not a comparable marker)', () => {
    // Control B3.4 (updated Round 19, §6) — a Param whose encoder throws is now
    // a validation FAILURE (`SqlIdentityError`), not the old comparable
    // `unmappable:unmappable` marker. The READABLE path still degrades.
    const p = new Param('raw', {
      mapToDriverValue: () => {
        throw new Error('boom');
      },
    });
    expect(() => renderSql(p)).toThrow(SqlIdentityError);
    // The READABLE formatting path degrades to the readable `<unmappable>`.
    expect(formatSql(p)).toBe('param:string:<unmappable>');
  });

  it('B.13 (B3.5): a Param TYPE TAG describes the MAPPED value', () => {
    // Control B3.5 — raw number 1, encoder maps it to the STRING '1': the type
    // tag is `string`, not `number`.
    const p = new Param(1, { mapToDriverValue: () => '1' });
    expect(renderSql(p)).toBe('q:p:10:string:1:1');
    // Contrast: without an encoder the raw number keeps `number`.
    expect(renderSql(new Param(1))).toBe('q:p:10:number:1:1');
    // The READABLE formatting path pins the readable values.
    expect(formatSql(p)).toBe('param:string:1');
    expect(formatSql(new Param(1))).toBe('param:number:1');
  });

  it('B.14 (B3.6): the live schema has ZERO array chunks and ZERO Param chunks', () => {
    // Control B3.6 — scan every CHECK expression, partial-index predicate,
    // index expression column and SQL-expression default: 0 array chunks and
    // 0 Param chunks. Therefore the new framing changes NO current identity.
    let arrayChunks = 0;
    let paramChunks = 0;
    const walk = (x: any): void => {
      if (x === null || x === undefined || typeof x !== 'object') return;
      if (is(x, Param)) {
        paramChunks++;
        return;
      }
      if (Array.isArray(x)) {
        // An array chunk is a BOUND LIST; count it and walk elements.
        arrayChunks++;
        x.forEach(walk);
        return;
      }
      if (isColumnChunk(x)) return;
      if (Array.isArray(x.queryChunks)) {
        x.queryChunks.forEach(walk);
        return;
      }
    };
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      for (const cfg of [pgTableConfig(pg), sqliteTableConfig(sqlite)]) {
        for (const c of cfg.checks ?? []) walk(c.value);
        for (const i of cfg.indexes ?? []) {
          if (i.config.where) walk(i.config.where);
          for (const col of i.config.columns ?? []) walk(col);
        }
        for (const c of cfg.columns as any[]) {
          if (c.default && Array.isArray(c.default.queryChunks))
            walk(c.default);
        }
      }
    }
    expect(arrayChunks).toBe(0);
    expect(paramChunks).toBe(0);
  });

  it('B.15 (B3.8): old-vs-new identity comparison — 0 verdicts changed, framing only splits', () => {
    // Control B3.8 (REDEFINED, Round 15) — the framed renderer changes the
    // identity STRINGS, so a raw string compare is meaningless. Recompute the
    // FULL unique/index/check identity sets with the OLD (renderSqlOld) and NEW
    // (renderSql) renderer across all 25 pairs: 0 cross-dialect equality
    // VERDICTS changed, and framing only SPLITS (newSet.size >= oldSet.size).
    const { changedVerdicts, splitViolations } = framingVerdicts();
    expect(changedVerdicts).toBe(0);
    expect(splitViolations).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// R15 (Round 15): the FRAMED identity renderer + index access method / operator
// class / ON ONLY. These controls prove the two Round-14 blockers are closed.
// ---------------------------------------------------------------------------
describe('schema dialect parity framed SQL identity + index access method (#192 round 15)', () => {
  it('R15.1: a column reference vs literal SQL text no longer share one identity', () => {
    // Blocker A's exact counterexample. pg compares a quoted column to a string;
    // sqlite compares a string to a string. Under the OLD renderer both rendered
    // `'«kind»' = '«kind»'` (a collision); the FRAMED renderer distinguishes them.
    const pg = pgTable('r15_col', { kind: pgText('kind') });
    const col = pgTableConfig(pg).columns[0];
    const pgExpr = sql`'${col}' = '«kind»'`;
    const liteExpr = sql`'«kind»' = '«kind»'`;
    expect(renderSql(pgExpr)).not.toBe(renderSql(liteExpr));
    // The OLD renderer was blind (documents the fixed blind spot).
    expect(renderSqlOld(pgExpr)).toBe(renderSqlOld(liteExpr));
  });

  it('R15.2: adjacent bound values are distinguished (no boundary collision)', () => {
    // Blocker A's second counterexample: `${'a'}${'b'}` (TWO values) vs
    // `${'astr:b'}` (ONE value) collided under the Round-12 structural renderer
    // (str: tags joined with no boundary -> both `str:astr:b`); framing splits.
    const two = sql`${'a'}${'b'}`;
    const one = sql`${'astr:b'}`;
    expect(renderSql(two)).not.toBe(renderSql(one));
    // The Round-12 renderer (str: tags, no element boundary) COLLAPSED both to
    // `str:astr:b` — the blind spot the framed length-prefixed nodes close.
    const round12 = (v: any): string => {
      if (Array.isArray(v)) return `[${v.map(round12).join('|')}]`;
      if (typeof v === 'string') return `str:${v}`;
      if (isColumnChunk(v)) return `«${v.name}»`;
      if (Array.isArray(v.queryChunks))
        return v.queryChunks.map(round12).join('');
      if (v.value !== undefined)
        return Array.isArray(v.value) ? v.value.join('') : String(v.value);
      return `<${v?.constructor?.name ?? 'unknown'}>`;
    };
    expect(round12(two)).toBe(round12(one));
    expect(round12(two)).toBe('str:astr:b');
    // (The pre-structural `renderSqlOld` joined raw strings with no tag and so
    // happened to differ here — 'ab' vs 'astr:b'; it is not the renderer that
    // collided. The collision was the Round-12 `str:` renderer above.)
    expect(renderSqlOld(two)).not.toBe(renderSqlOld(one));
  });

  it('R15.3: the access METHOD is part of the index identity (btree vs hash)', () => {
    // Blocker B — a hash index loses B-tree ordering/range capability, so the
    // access method MUST be in the identity. Built with BUILDER columns inside
    // the table callback (a runtime column has no `indexConfig`).
    const pg = pgTable('r15_method', { name: pgText('name') }, (t) => [
      pgIndex('i_btree').on(t.name),
      pgIndex('i_hash').using('hash', t.name),
    ]);
    const lite = sqliteTable(
      'r15_method',
      { name: sqliteText('name') },
      (t) => [sqliteIndex('i_btree').on(t.name)]
    );
    const pgKeys = nonUniqueIndexes(pgTableConfig(pg));
    const liteKeys = nonUniqueIndexes(sqliteTableConfig(lite));
    const btree = [...pgKeys].find((k) => unframeParts(k)[0] === 'i_btree')!;
    const hash = [...pgKeys].find((k) => unframeParts(k)[0] === 'i_hash')!;
    expect(btree).toContain('using=default');
    expect(hash).toContain('using=hash');
    expect(btree).not.toBe(hash);
    // Cross-dialect equivalence survives: the pg btree identity equals the
    // equivalent SQLITE btree identity.
    const liteBtree = [...liteKeys].find(
      (k) => unframeParts(k)[0] === 'i_btree'
    )!;
    expect(btree).toBe(liteBtree);
  });

  it('R15.4: the operator CLASS is part of the index identity', () => {
    // A different operator class changes the index's comparison semantics, so it
    // MUST be in the identity (read from the same `indexConfig` as the order).
    const pg = pgTable('r15_op', { name: pgText('name') }, (t) => [
      pgIndex('i_op').on(t.name.op('text_pattern_ops')),
      pgIndex('i_nop').on(t.name),
    ]);
    const keys = nonUniqueIndexes(pgTableConfig(pg));
    const op = [...keys].find((k) => unframeParts(k)[0] === 'i_op')!;
    const nop = [...keys].find((k) => unframeParts(k)[0] === 'i_nop')!;
    expect(op).toContain('opclass=text_pattern_ops');
    expect(nop).toContain('opclass=default');
    expect(op).not.toBe(nop);
  });

  it('R15.5: every live index attribute is default (concurrently / with are vacuous)', () => {
    // Over every real table pair: every pg index normalizes to
    // `using=default|only=default`, every index column to `opclass=default`;
    // every sqlite index likewise; and there are ZERO non-default
    // `concurrently` / `with` values (the documented out-of-scope limitation is
    // therefore currently vacuous).
    let nonDefaultMethod = 0;
    let nonDefaultOnly = 0;
    let nonDefaultOpclass = 0;
    let concurrently = 0;
    let withValues = 0;
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      for (const cfg of [pgTableConfig(pg), sqliteTableConfig(sqlite)]) {
        for (const i of cfg.indexes ?? []) {
          if (usingTok(i.config) !== 'default') nonDefaultMethod++;
          if (onlyTok(i.config) !== 'default') nonDefaultOnly++;
          // `concurrently` / `with` are pg-only index attributes (absent on the
          // sqlite config type); read them through an `any` cast.
          const raw = i.config as any;
          if (raw.concurrently) concurrently++;
          if (raw.with) withValues++;
          for (const col of i.config.columns ?? [])
            if (opclassTok(col) !== 'default') nonDefaultOpclass++;
        }
      }
    }
    expect(nonDefaultMethod).toBe(0);
    expect(nonDefaultOnly).toBe(0);
    expect(nonDefaultOpclass).toBe(0);
    expect(concurrently).toBe(0);
    expect(withValues).toBe(0);
  });

  it('R15.6: framing never merges and changes no live verdict (explicit Round-15 restatement)', () => {
    // The verdict/size assertions of the redefined B.1 / B.15, stated once more
    // as an explicit Round-15 control: 0 changed verdicts, and
    // newSet.size >= oldSet.size for every surface and side.
    const { changedVerdicts, splitViolations } = framingVerdicts();
    expect(changedVerdicts).toBe(0);
    expect(splitViolations).toEqual([]);
  });

  it('R15.7: the readable formatting path is unchanged (and still collides on the pair)', () => {
    // The 9 pinned readable partial predicates still match `formatSql` exactly.
    const readable: string[] = [];
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      for (const i of pgTableConfig(pg).indexes ?? [])
        if (i.config.where) readable.push(formatSql(i.config.where));
    }
    expect(readable.length).toBe(9);
    expect([...readable].sort()).toEqual(
      [...EXPECTED_PARTIAL_PREDICATES].sort()
    );
    // `formatSql` of the Blocker-A counterexample pair is still EQUAL — proving
    // the collision lives in the IDENTITY renderer only, and the formatting path
    // stays human-readable.
    const pg = pgTable('r15_fmt', { kind: pgText('kind') });
    const col = pgTableConfig(pg).columns[0];
    expect(formatSql(sql`'${col}' = '«kind»'`)).toBe(
      formatSql(sql`'«kind»' = '«kind»'`)
    );
  });

  it('R15.8: the framed renderer renders LEGITIMATE shapes and FAILS CLOSED on unsupported ones', () => {
    // The totality sweep (updated Round 19, §3), re-pointed at the FRAMED
    // `renderSql`: legitimate shapes render; an unsupported `{}` and a throwing
    // encoder now raise `SqlIdentityError`.
    expect(() => renderSql(undefined)).not.toThrow();
    expect(() => renderSql(null)).not.toThrow();
    expect(() => renderSql(0)).not.toThrow();
    expect(() => renderSql('')).not.toThrow();
    expect(() => renderSql([])).not.toThrow();
    expect(() => renderSql(sql`x`)).not.toThrow();
    expect(() => renderSql(new Param(1))).not.toThrow();
    expect(() => renderSql({})).toThrow(SqlIdentityError);
    expect(() =>
      renderSql(
        new Param('x', {
          mapToDriverValue: () => {
            throw new Error('x');
          },
        })
      )
    ).toThrow(SqlIdentityError);
  });
});

// ---------------------------------------------------------------------------
// R16 (Round 16): every Drizzle chunk KIND has its own framed node. The
// Round-15 renderer classified ANY object with a `.value` as template text and
// ANY other object as a bare constructor name. These controls prove an
// IDENTIFIER is no longer template text, and that aliased expressions,
// placeholders and tables no longer collapse onto one identity.
// ---------------------------------------------------------------------------
describe('schema dialect parity chunk-kind discrimination (#192 round 16)', () => {
  it('R16.1: an IDENTIFIER is not SQL TEXT (Name vs StringChunk, bare and inside a CHECK)', () => {
    // The Round-16 blocker's exact counterexample. Drizzle emits a `Name`
    // (`sql.identifier('kind')`) as a QUOTED identifier (`escapeName(value)`)
    // and a `StringChunk` as raw SQL text (`value.join('')` — see
    // drizzle-orm/sql/sql.js). The Round-15 renderer classified ANY object with
    // a `.value` as template text, so both rendered `q:t:4:kind`.
    const identifier = sql.identifier('kind');
    const text = new StringChunk('kind');
    expect(identifier).toBeInstanceOf(Name);
    expect(text).toBeInstanceOf(StringChunk);
    // Bare chunks.
    expect(renderSql(identifier)).toBe('q:i:4:kind');
    expect(renderSql(text)).toBe('q:t:4:kind');
    expect(renderSql(identifier)).not.toBe(renderSql(text));
    // Inside a CHECK-shaped expression.
    const checkWithIdentifier = sql`${identifier} = 'x'`;
    const checkWithText = sql`${text} = 'x'`;
    expect(renderSql(checkWithIdentifier)).toBe("q:i:4:kind,t:6: = 'x'");
    // The text form is ADJACENT text (`''`, `StringChunk('kind')`, `" = 'x'"`),
    // so the flatten-and-merge pre-pass concatenates it into ONE text node.
    expect(renderSql(checkWithText)).toBe("q:t:10:kind = 'x'");
    expect(renderSql(checkWithIdentifier)).not.toBe(renderSql(checkWithText));
    // … and it reaches the gate: the SAME check name carrying the identifier
    // on one side and the text on the other is a check drift (one line per
    // side).
    const pg = pgTable('r16_ident', { kind: pgText('kind') }, () => [
      pgCheck('r16_ident_ck', sql`${sql.identifier('kind')} = 'x'`),
    ]);
    const lite = sqliteTable('r16_ident', { kind: sqliteText('kind') }, () => [
      sqliteCheck('r16_ident_ck', sql`${new StringChunk('kind')} = 'x'`),
    ]);
    const hit = comparePair(
      'r16_ident',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key.startsWith('r16_ident.check.'));
    expect(hit.length).toBe(2);
    expect(
      hit.some((d) => d.key.includes('i:4:kind') && /pg=present/.test(d.line))
    ).toBe(true);
    expect(
      hit.some(
        (d) => d.key.includes('t:10:kind = ') && /sqlite=present/.test(d.line)
      )
    ).toBe(true);
    // The OLD lossy baseline renders them EQUAL — the blind spot, documented.
    expect(renderSqlOld(identifier)).toBe(renderSqlOld(text));
    expect(renderSqlOld(checkWithIdentifier)).toBe(renderSqlOld(checkWithText));
  });

  it('R16.2: an IDENTIFIER is not a bound value', () => {
    // `sql.identifier('kind')` is a quoted identifier; `${'kind'}` is a raw
    // string chunk that Drizzle binds as a query parameter; `sql.param('kind')`
    // is that parameter with its encoder-mapped value. Three different SQL
    // meanings, three different identities.
    const identifier = renderSql(sql.identifier('kind'));
    const bound = renderSql(sql`${'kind'}`);
    const param = renderSql(sql.param('kind'));
    expect(identifier).toBe('q:i:4:kind');
    expect(bound).toBe('q:s:4:kind');
    expect(param).toBe('q:p:13:string:4:kind');
    expect(new Set([identifier, bound, param]).size).toBe(3);
    // And inside a CHECK-shaped expression.
    expect(renderSql(sql`${sql.identifier('kind')} = 'x'`)).not.toBe(
      renderSql(sql`${'kind'} = 'x'`)
    );
  });

  it('R16.3: two different IDENTIFIERS differ', () => {
    const kind = sql.identifier('kind');
    const state = sql.identifier('state');
    expect(renderSql(kind)).toBe('q:i:4:kind');
    expect(renderSql(state)).toBe('q:i:5:state');
    expect(renderSql(kind)).not.toBe(renderSql(state));
    // Inside a CHECK-shaped expression too.
    expect(renderSql(sql`${kind} = 'x'`)).not.toBe(
      renderSql(sql`${state} = 'x'`)
    );
    // Not always-different: the SAME identifier is stable.
    expect(renderSql(sql.identifier('kind'))).toBe(renderSql(kind));
  });

  it('R16.4: two different ALIASED expressions differ (alias AND inner SQL)', () => {
    const xAsA = sql`x`.as('a');
    const xAsB = sql`x`.as('b');
    const yAsA = sql`y`.as('a');
    expect(xAsA).toBeInstanceOf(SQL.Aliased);
    // A `SQL.Aliased` has NO `queryChunks`: the inner query is `.sql`.
    expect('queryChunks' in xAsA).toBe(false);
    // A different ALIAS …
    expect(renderSql(xAsA)).toBe('q:a:10:q:t:1:x::a');
    expect(renderSql(xAsB)).toBe('q:a:10:q:t:1:x::b');
    // … and a different INNER SQL are both part of the identity.
    expect(renderSql(yAsA)).toBe('q:a:10:q:t:1:y::a');
    expect(new Set([xAsA, xAsB, yAsA].map((a) => renderSql(a))).size).toBe(3);
    // Not always-different: the same aliased expression is stable.
    expect(renderSql(sql`x`.as('a'))).toBe(renderSql(xAsA));
    // Nested in another expression it is ONE self-delimiting node.
    expect(renderSql(sql`${xAsA} + 1`)).toBe('q:a:10:q:t:1:x::a,t:4: + 1');
    // The Round-15 renderer rendered ALL THREE as `q:x:7:Aliased`.
  });

  it('R16.5: two different PLACEHOLDERS differ', () => {
    const question = sql.placeholder('?');
    const dollar = sql.placeholder('$1');
    expect(question).toBeInstanceOf(Placeholder);
    expect(renderSql(question)).toBe('q:x:13:Placeholder:?');
    expect(renderSql(dollar)).toBe('q:x:14:Placeholder:$1');
    expect(renderSql(question)).not.toBe(renderSql(dollar));
    // Inside an expression too.
    expect(renderSql(sql`${question} + 1`)).not.toBe(
      renderSql(sql`${dollar} + 1`)
    );
    // Not always-different: the same placeholder is stable.
    expect(renderSql(sql.placeholder('?'))).toBe(renderSql(question));
    // The Round-15 renderer rendered BOTH as `q:x:11:Placeholder`.
  });

  it('R16.6: two different TABLES differ (own `T` node: schema + name + IsAlias)', () => {
    const users = pgTable('r16_users', { id: pgText('id') });
    const places = pgTable('r16_places', { name: pgText('name') });
    const things = pgTable('r16_things', { name: pgText('name') });
    // The circular-`.name` trap: Drizzle assigns the columns onto the table
    // object, so `places.name` is the COLUMN (not a string), and on a table
    // without such a column `.name` is `undefined`. Neither is the SQL name.
    expect(getTableName(places)).toBe('r16_places');
    expect(isColumnChunk(places.name)).toBe(true);
    expect((users as any).name).toBeUndefined();
    // Round 19, §7: a Table is its OWN `T` node (schema + name + IsAlias), not
    // the old `x` + bare-name fallback.
    expect(renderSql(users).startsWith('q:T:')).toBe(true);
    expect(renderSql(users)).toContain('r16_users');
    expect(renderSql(places)).toContain('r16_places');
    expect(renderSql(things)).toContain('r16_things');
    expect(new Set([users, places, things].map((t) => renderSql(t))).size).toBe(
      3
    );
    // Two tables that BOTH have a `name` column still differ, the rendering of
    // such a table leaks no non-SQL value, and inside an expression a table is
    // ONE self-delimiting node.
    expect(renderSql(places)).not.toBe(renderSql(things));
    expect(renderSql(places)).not.toMatch(/\[object Object\]|undefined/);
    expect(renderSql(sql`select * from ${users}`)).not.toBe(
      renderSql(sql`select * from ${places}`)
    );
    // The Round-15 renderer rendered EVERY table as `q:x:7:PgTable`.
  });

  it('R16.7: the live schema is untouched (0 Name / SQL.Aliased / Placeholder chunks)', () => {
    // Round 16 changes NO live identity. Evidence, by walking the real schema:
    //   (a) every live CHECK still compares EQUAL across dialects (30);
    //   (b) every live partial-index predicate still compares EQUAL (9);
    //   (c) the drift count stays 41;
    //   (d) 0 `Name`, 0 `SQL.Aliased` and 0 `Placeholder` chunks in any CHECK /
    //       partial-index predicate / default. (d) goes further: 0 chunk of ANY
    //       kind other than a `SQL` / `StringChunk` / column — exactly the
    //       kinds whose nodes this round left byte-identical.
    const pairs = realPairs();
    let checksSeen = 0;
    let partialSeen = 0;
    /** Counts the Round-16 chunk kinds in one expression graph (cycle-safe). */
    const censusChunks = (root: any) => {
      const counts = {
        name: 0,
        aliased: 0,
        placeholder: 0,
        text: 0,
        param: 0,
        nestedSql: 0,
        others: [] as string[],
      };
      const seen = new Set<unknown>();
      const walk = (x: any, isRoot: boolean): void => {
        if (x === null || typeof x !== 'object' || seen.has(x)) return;
        seen.add(x);
        if (Array.isArray(x)) {
          x.forEach((e) => walk(e, false));
          return;
        }
        if (isColumnChunk(x)) return;
        if (Array.isArray(x.queryChunks)) {
          // A `SQL` chunk that is NOT the expression root is a NESTED SQL
          // fragment — the flatten-and-merge pre-pass would inline it, so a live
          // one would move its identity. Counted to prove there are none live.
          if (!isRoot) counts.nestedSql++;
          x.queryChunks.forEach((e: any) => walk(e, false));
          return;
        }
        if (x instanceof Name) counts.name++;
        else if (x instanceof SQL.Aliased) counts.aliased++;
        else if (x instanceof Placeholder) counts.placeholder++;
        // `StringChunk` and `Param` ARE expected live kinds (the live schema is
        // "0 chunks of ANY kind other than SQL / StringChunk / column"), so they
        // are recognised, not counted as unknown.
        else if (x instanceof StringChunk) counts.text++;
        else if (safeIs(x, Param)) counts.param++;
        else counts.others.push(x?.constructor?.name ?? 'unknown');
        // Chunks nest inside an aliased expression (`.sql`) and a Param may
        // wrap a Placeholder (`.value`).
        if (x instanceof SQL.Aliased) walk(x.sql, false);
        if (safeIs(x, Param)) walk(x.value, false);
      };
      walk(root, true);
      return counts;
    };
    const live = {
      name: 0,
      aliased: 0,
      placeholder: 0,
      text: 0,
      param: 0,
      nestedSql: 0,
      others: [] as string[],
    };
    /** The framed identity of every live CHECK / predicate / default. */
    const liveIdentities: string[] = [];
    const census = (root: any): void => {
      const c = censusChunks(root);
      live.name += c.name;
      live.aliased += c.aliased;
      live.placeholder += c.placeholder;
      live.text += c.text;
      live.param += c.param;
      live.nestedSql += c.nestedSql;
      live.others.push(...c.others);
    };
    for (const [, { pg, sqlite }] of pairs) {
      if (!pg || !sqlite) continue;
      const pc = pgTableConfig(pg);
      const lc = sqliteTableConfig(sqlite);
      // (a) CHECKs.
      const pgChecks = checkKeys(pc);
      const liteChecks = checkKeys(lc);
      expect([...pgChecks].sort()).toEqual([...liteChecks].sort());
      checksSeen += pgChecks.size;
      // (b) Partial-index predicates.
      for (const i of pc.indexes ?? []) {
        if (i.config.where) {
          partialSeen++;
          const key = `${i.config.name}|${indexColumnsToken(
            i.config.columns
          )}|where=${whereToken(i.config.where)}`;
          const inLite = (lc.indexes ?? []).some(
            (j: any) =>
              j.config.unique === i.config.unique &&
              `${j.config.name}|${indexColumnsToken(
                j.config.columns
              )}|where=${whereToken(j.config.where)}` === key
          );
          expect(inLite).toBe(true);
        }
      }
      // (d) Every CHECK expression, partial-index predicate and SQL default,
      // on BOTH dialects.
      for (const cfg of [pc, lc]) {
        for (const c of cfg.checks ?? []) {
          census(c.value);
          liveIdentities.push(renderSql(c.value));
        }
        for (const i of cfg.indexes ?? [])
          if (i.config.where) {
            census(i.config.where);
            liveIdentities.push(renderSql(i.config.where));
          }
        for (const col of cfg.columns as any[])
          if (col.default && Array.isArray(col.default.queryChunks)) {
            census(col.default);
            liveIdentities.push(renderSql(col.default));
          }
      }
    }
    expect(checksSeen).toBe(30);
    expect(partialSeen).toBe(9);
    expect(collectRealDrifts().length).toBe(41);
    // (e) 0 NESTED SQL chunks live: the FLATTENING therefore moves no live
    // identity. (The canonicalisation's rule 3 — dropping an empty text node
    // that is not the first — DOES change 10 live identities; see (f).)
    // (e) 0 NESTED SQL chunks live: the FLATTENING therefore moves no live
    // identity. The raw text-chunk COUNT is still COMPUTED (the report shows
    // it) but NOT pinned as an equality — an incidental helper extraction
    // changes it without changing the comparator's behaviour (§3.2). We pin
    // only the facts the gate's correctness depends on: 0 Name / SQL.Aliased /
    // Placeholder chunks, 0 UNKNOWN-kind chunks (`others`), 0 nested SQL.
    expect(live.name).toBe(0);
    expect(live.aliased).toBe(0);
    expect(live.placeholder).toBe(0);
    expect(live.param).toBe(0);
    expect(live.nestedSql).toBe(0);
    expect(live.others).toEqual([]);
    // (f) CANONICAL FORM (§3.1, pinned): after dropping EVERY empty text node,
    // 0 live identities contain an empty text node at all (neither leading nor
    // inner/trailing). Under the Round-15 renderer 62 STARTED with an empty
    // text node and 10 had a trailing one; each empty node contributes nothing
    // to the emitted SQL. No PIN changed and the drift count stays 41.
    expect(liveIdentities.length).toBe(100);
    expect(liveIdentities.filter((id) => id.includes('t:0:')).length).toBe(0);
    // Not vacuous: the SAME walker sees each of the three discriminated kinds
    // exactly once in a synthetic expression, plus StringChunks and a Param,
    // and the aliased inner SQL is counted as one nested SQL — so the live
    // zeros are real zeros.
    const synthetic = censusChunks(
      sql`${sql.identifier('k')} = ${sql.placeholder('p')} + ${sql`x`.as('a')} ${new StringChunk('t')} ${sql.param('v')}`
    );
    expect(synthetic).toEqual({
      name: 1,
      aliased: 1,
      placeholder: 1,
      text: 8,
      param: 1,
      nestedSql: 1,
      others: [],
    });
  });

  it('R16.8: the framed renderer renders LEGITIMATE kinds and FAILS CLOSED on unsupported objects', () => {
    // The Round-15 totality sweep (R15.8), extended with the chunk kinds Round
    // 16 discriminates (updated Round 19, §3/§7/§8): a `Name`, a `Placeholder`,
    // a `SQL.Aliased`, a Table (`T`) and a View (`V`) render; an UNSUPPORTED
    // plain object (no longer inventing an identity from `name`/`value`) raises
    // `SqlIdentityError`.
    const users = pgTable('r16_total', { id: pgText('id') });
    const view = pgView('r16_total_v', { id: pgText('id') }).existing();
    const renders: [string, unknown][] = [
      ['undefined', undefined],
      ['null', null],
      ['number', 0],
      ['string', ''],
      ['array', []],
      ['SQL', sql`x`],
      ['Param', new Param(1)],
      ['Name', sql.identifier('kind')],
      ['Placeholder', sql.placeholder('?')],
      ['SQL.Aliased', sql`x`.as('a')],
      ['Table', users],
      [
        'Table with a `name` column',
        pgTable('r16_total_n', { name: pgText('name') }),
      ],
      ['View', view],
      [
        'View with a `name` field',
        pgView('r16_total_vn', { name: pgText('name') }).existing(),
      ],
      [
        'View built from a query',
        pgView('r16_total_vq').as((qb) => qb.select().from(users)),
      ],
    ];
    for (const [label, shape] of renders) {
      let out = '';
      expect(() => {
        out = renderSql(shape);
      }, label).not.toThrow();
      expect(typeof out, label).toBe('string');
      expect(out.startsWith('q:'), label).toBe(true);
    }
    // UNSUPPORTED objects FAIL CLOSED (never an invented identity).
    const unsupported: [string, unknown][] = [
      ['plain object', {}],
      ['object with a string name', { name: 'x' }],
      ['object with a string-array value', { value: ['a', 'b'] }],
      ['object without a prototype', Object.create(null)],
      [
        'Param with a throwing encoder',
        new Param('x', {
          mapToDriverValue: () => {
            throw new Error('x');
          },
        }),
      ],
    ];
    for (const [label, shape] of unsupported) {
      expect(() => renderSql(shape), label).toThrow(SqlIdentityError);
    }
    // Round 19, §7: a built View is its OWN `V` node (schema + name + isAlias),
    // not the old identity-less `x` fallback.
    expect(renderSql(view).startsWith('q:V:')).toBe(true);
    expect(renderSql(view)).toContain('r16_total_v');
  });

  it('R16.9: the SAME SQL written two ways has the SAME identity (the Greptile P2)', () => {
    // Drizzle's builder INLINES a nested `SQL` and CONCATENATES text, so an
    // expression wrapped in another SQL template emits the SAME SQL as the
    // directly-written form. The flatten-and-merge pre-pass makes the identity
    // follow that emitted SQL: extracting a predicate into a helper must NOT
    // report false drift. Asserted on BOTH dialects with a SYNTHETIC column
    // (never the shared module-level table maps — the Round-11 order bug).
    const pgCol = pgTableConfig(pgTable('r16_9_pg', { kind: pgText('kind') }))
      .columns[0];
    const liteCol = sqliteTableConfig(
      sqliteTable('r16_9_lite', { kind: sqliteText('kind') })
    ).columns[0];
    for (const col of [pgCol, liteCol]) {
      const direct = sql`${col} = 'x'`;
      const wrapped = sql`${sql`${col} = 'x'`}`;
      expect(renderSql(wrapped)).toBe(renderSql(direct));
      // No nested `q:` node survives the pre-pass (the old extra-`q:` blind spot).
      expect(renderSql(wrapped)).not.toContain(',q:');
    }
    // The pre-flatten FRAMED form (Round 15) added an EXTRA `q:` node and empty
    // text nodes for the wrapped form — the blind spot this pre-pass closes.
    const preFlattenNested = "q:t:0:,q:t:0:,c:4:kind,t:6: = 'x',t:0:";
    expect(preFlattenNested).toContain(',q:');
    expect(renderSql(sql`${sql`${pgCol} = 'x'`}`)).not.toBe(preFlattenNested);
    // `renderSqlOld` (Round 12) never had framed `q:` nodes: it collapses BOTH
    // forms to the same raw text, so it cannot see the blind spot either way.
    expect(renderSqlOld(sql`${sql`${pgCol} = 'x'`}`)).toBe(
      renderSqlOld(sql`${pgCol} = 'x'`)
    );
  });

  it('R16.10: flattening does not merge away the distinctions', () => {
    // The pre-pass must NOT become a universal "stringify everything" fallback:
    // type-tagged nodes (column / bound value / identifier / text) stay distinct.
    const pgCol = pgTableConfig(pgTable('r16_10_pg', { kind: pgText('kind') }))
      .columns[0];
    // A column reference and the SAME text written as a StringChunk differ.
    expect(renderSql(sql`${pgCol} = 'x'`)).not.toBe(
      renderSql(sql`${new StringChunk('kind')} = 'x'`)
    );
    // A column and a bound value differ.
    expect(renderSql(sql`${pgCol} = ${'kind'}`)).not.toBe(
      renderSql(sql`${'kind'} = ${'kind'}`)
    );
    // An identifier and a text chunk differ.
    expect(renderSql(sql`${sql.identifier('kind')} = 'x'`)).not.toBe(
      renderSql(sql`${new StringChunk('kind')} = 'x'`)
    );
    // And a bound number vs a bound string stay distinct after flattening.
    expect(renderSql(sql`${pgCol} = ${1}`)).not.toBe(
      renderSql(sql`${pgCol} = ${'1'}`)
    );
  });

  it('R16.11: the flattening matches Drizzle’s emitted SQL (nested == inlined)', () => {
    // For a column reference, a bound value, a nested SQL and two adjacent text
    // chunks, wrapping the expression in ONE more SQL template (what extracting a
    // helper does) must NOT change the identity — the canonical chunk sequence is
    // the sequence Drizzle EMITS, not the syntax that was typed.
    const pgCol = pgTableConfig(pgTable('r16_11_pg', { kind: pgText('kind') }))
      .columns[0];
    const cases: [string, any][] = [
      ['column reference', sql`${pgCol} = 'x'`],
      ['bound value', sql`${pgCol} = ${1}`],
      ['nested SQL', sql`${sql`${pgCol} = 'x'`}`],
      [
        'two adjacent text chunks',
        sql`${new StringChunk('a')}${new StringChunk('b')}`,
      ],
    ];
    for (const [label, expr] of cases) {
      expect(renderSql(sql`${expr}`), label).toBe(renderSql(expr));
    }
    // Two adjacent text chunks MERGE into one text node (Drizzle emits 'ab').
    expect(renderSql(sql`${new StringChunk('a')}${new StringChunk('b')}`)).toBe(
      'q:t:2:ab'
    );
  });
});

// ---------------------------------------------------------------------------
// Automatic-value / value-constraint mechanisms — CONTENT, not presence
// (#192 round 14).
// ---------------------------------------------------------------------------
//
// `generated` (what the DATABASE computes), `generatedIdentity` (whether/how the
// DATABASE assigns the value) and `$onUpdateFn` (what an UPDATE writes when it
// omits the column) are all VALUE-PRODUCING. Two dialects that declare the same
// mechanism with different content produce different rows for the same app
// action — a SPEC-V2 §8 violation a presence-only check cannot see.
//
// Every control below builds FRESH SYNTHETIC tables (never mutating the shared
// module-level table maps — the Round-11 order-dependency bug) and, where the
// builder cannot express a mechanism (e.g. `generatedIdentity` on a SQLite
// column, which has no such builder), patches the SYNTHETIC column object only.
describe('schema dialect parity automatic-value content (#192 round 14)', () => {
  it('R14.1: the live schema has ZERO generated / onUpdateFn / generatedIdentity columns', () => {
    // Control 1 — the live-schema fact this round is a blind-spot fix for.
    // Probe all 25 pairs (both dialects): 0 columns carry any of the three.
    let generated = 0;
    let onUpdate = 0;
    let identity = 0;
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      for (const cfg of [pgTableConfig(pg), sqliteTableConfig(sqlite)]) {
        for (const col of cfg.columns as any[]) {
          if (col.generated !== undefined && col.generated !== null)
            generated++;
          if (typeof col.onUpdateFn === 'function') onUpdate++;
          if (
            col.generatedIdentity !== undefined &&
            col.generatedIdentity !== null
          )
            identity++;
        }
      }
    }
    expect({ generated, onUpdate, identity }).toEqual({
      generated: 0,
      onUpdate: 0,
      identity: 0,
    });
  });

  it('R14.2: generated with DIFFERENT expressions -> exactly one .generated drift', () => {
    // Control 2 — same expression both sides = no drift; different = one drift.
    const same = (expr: any) => {
      const pg = pgTable('r14_same', {
        a: pgText('a').generatedAlwaysAs(expr),
      });
      const lite = sqliteTable('r14_same', {
        a: sqliteText('a').generatedAlwaysAs(expr, { mode: 'stored' }),
      });
      return comparePair('r14', pgTableConfig(pg), sqliteTableConfig(lite));
    };
    expect(same(sql`1`).some((d) => d.key === 'r14.a.generated')).toBe(false);

    const pg = pgTable('r14_diff', {
      a: pgText('a').generatedAlwaysAs(sql`1`),
    });
    const lite = sqliteTable('r14_diff', {
      a: sqliteText('a').generatedAlwaysAs(sql`2`, { mode: 'stored' }),
    });
    const drifts = comparePair(
      'r14',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key === 'r14.a.generated');
    expect(drifts.length).toBe(1);
    expect(drifts[0].line).toMatch(
      /pg=expr:sqlExpr:q:t:1:1;type:always;mode:stored sqlite=expr:sqlExpr:q:t:1:2;type:always;mode:stored/
    );
  });

  it('R14.3: generated with the SAME expression but a DIFFERENT mode -> drift', () => {
    // Control 3 — pg `stored` vs sqlite `virtual` MUST be reported.
    const pg = pgTable('r14_mode', {
      a: pgText('a').generatedAlwaysAs(sql`1`),
    });
    const lite = sqliteTable('r14_mode', {
      a: sqliteText('a').generatedAlwaysAs(sql`1`),
    });
    const drifts = comparePair(
      'r14',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key === 'r14.a.generated');
    expect(drifts.length).toBe(1);
    expect(drifts[0].line).toMatch(/mode:stored sqlite=.*mode:virtual/);
  });

  it('R14.4: generated present on ONE side only -> drift (missing side `none`)', () => {
    // Control 4 — the one-sided case, identity `none` on the other side.
    const pg = pgTable('r14_one', { a: pgText('a').generatedAlwaysAs(sql`1`) });
    const lite = sqliteTable('r14_one', { a: sqliteText('a') });
    const drifts = comparePair(
      'r14',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key === 'r14.a.generated');
    expect(drifts.length).toBe(1);
    expect(drifts[0].line).toMatch(/pg=expr:.* sqlite=none/);
  });

  it('R14.5: generated with a PLAIN LITERAL expression -> identity contains `literal:`', () => {
    // Control 5 — a non-SQL, non-function `as` renders `literal:`.
    const pg = pgTable('r14_lit', {
      a: pgInteger('a').generatedAlwaysAs(1 as any),
    });
    const cfg = pgTableConfig(pg);
    const id = generatedIdentity(cfg.columns[0]);
    expect(id).toContain('literal:number:1');
    // And a literal vs a different literal is a drift.
    const lite = sqliteTable('r14_lit', {
      a: sqliteInteger('a').generatedAlwaysAs(2 as any),
    });
    const drifts = comparePair('r14', cfg, sqliteTableConfig(lite)).filter(
      (d) => d.key === 'r14.a.generated'
    );
    expect(drifts.length).toBe(1);
    expect(drifts[0].line).toContain('literal:number:1');
    expect(drifts[0].line).toContain('literal:number:2');
  });

  it('R14.6: a `generated.as` CALLBACK is REJECTED (a validation failure), not compared by its source', () => {
    // Control 6 (updated Round 20, §6 / D13) — Drizzle Kit CALLS the function
    // and serialises the RESULT into the DDL, so the printed source is NOT what
    // lands in the schema. The callback form is now a validation FAILURE
    // (`SqlIdentityError('unsupported')`), never a comparable `fn:` identity.
    const pg = pgTable('r14_fn', {
      a: pgText('a').generatedAlwaysAs((() => sql`1`) as any),
    });
    const col = pgTableConfig(pg).columns[0];
    expect(() => generatedIdentity(col)).toThrow(SqlIdentityError);
    // Through the comparator it becomes a NAMED failure on the `generated`
    // surface (never a shared `fn:` identity that two different callbacks could
    // compare EQUAL under).
    renderFailures.length = 0;
    const lite = sqliteTable('r14_fn', {
      a: sqliteText('a').generatedAlwaysAs((() => sql`2`) as any, {
        mode: 'stored',
      }),
    });
    const drifts = comparePair(
      'r14',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key === 'r14.a.generated');
    // Both sides fail closed to the SAME non-comparable marker -> no `fn:` drift.
    expect(drifts.length).toBe(0);
    expect(
      renderFailures.filter(
        (f) =>
          f.table === 'r14' &&
          f.surface === 'a.generated' &&
          f.reason === 'unsupported'
      ).length
    ).toBe(2);
    renderFailures.length = 0;
  });

  it('R14.7: generatedIdentity with a DIFFERENT type (always vs byDefault) -> drift', () => {
    // Control 7 — `type` is semantic. Patch the SYNTHETIC sqlite column only
    // (SQLite has no identity builder).
    const pg = pgTable('r14_gi', {
      a: pgInteger('a').generatedAlwaysAsIdentity(),
    });
    const lite = sqliteTable('r14_gi', { a: sqliteInteger('a') });
    (sqliteTableConfig(lite).columns[0] as any).generatedIdentity = {
      type: 'byDefault',
    };
    const drifts = comparePair(
      'r14',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key === 'r14.a.generatedIdentity');
    expect(drifts.length).toBe(1);
    expect(drifts[0].line).toMatch(/type":"always".*type":"byDefault"/);
  });

  it('R14.8: generatedIdentity with a DIFFERENT sequenceName -> drift', () => {
    // Control 8 — the sequence name is part of the identity.
    const pg = pgTable('r14_gi_seq', {
      a: pgInteger('a').generatedAlwaysAsIdentity({
        sequenceName: 's1',
      } as any),
    });
    const lite = sqliteTable('r14_gi_seq', { a: sqliteInteger('a') });
    (sqliteTableConfig(lite).columns[0] as any).generatedIdentity = {
      type: 'always',
      sequenceOptions: { sequenceName: 's2' },
    };
    const drifts = comparePair(
      'r14',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key === 'r14.a.generatedIdentity');
    expect(drifts.length).toBe(1);
    expect(drifts[0].line).toContain('s1');
    expect(drifts[0].line).toContain('s2');
  });

  it('R14.9: generatedIdentity with an IDENTICAL config on both sides -> NO drift', () => {
    // Control 9 — parity is accepted (the check is not always-firing).
    const pg = pgTable('r14_gi_ok', {
      a: pgInteger('a').generatedAlwaysAsIdentity({ sequenceName: 's' } as any),
    });
    const lite = sqliteTable('r14_gi_ok', { a: sqliteInteger('a') });
    (sqliteTableConfig(lite).columns[0] as any).generatedIdentity = {
      type: 'always',
      sequenceOptions: { sequenceName: 's' } as any,
    };
    const drifts = comparePair(
      'r14',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key === 'r14.a.generatedIdentity');
    expect(drifts.length).toBe(0);
  });

  it('R14.10: $onUpdateFn with DIFFERENT unmapped bodies -> both FAIL CLOSED (two NAMED failures, no comparable identity)', () => {
    // Round 22, §2: an unregistered generator FAILS CLOSED. Two DIFFERENT
    // unmapped generators therefore both raise `SqlIdentityError('unmappable')`
    // and become the SAME non-comparable `<render-failed:unmappable>` marker —
    // they never yield a comparable `app:unmapped:` identity that could silently
    // compare EQUAL (the defect sol found). The failure is NAMED (2 records).
    const pg = pgTable('r14_upd', {
      a: pgText('a').$onUpdateFn((() => 1) as any),
    });
    const lite = sqliteTable('r14_upd', {
      a: sqliteText('a').$onUpdateFn((() => 2) as any),
    });
    renderFailures.length = 0;
    const drifts = comparePair(
      'r14',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key === 'r14.a.onUpdateFn');
    // Both sides fail closed to the SAME marker -> no comparable drift.
    expect(drifts.length).toBe(0);
    // Two NAMED failures (one per side), reason `unmappable`.
    expect(
      renderFailures.filter(
        (f) =>
          f.table === 'r14' &&
          f.surface === 'a.onUpdateFn' &&
          f.reason === 'unmappable'
      ).length
    ).toBe(2);
    renderFailures.length = 0;
  });

  it('R14.11: $onUpdateFn with the SAME body on both sides -> NO drift', () => {
    // Control 11 — the important one: identical generator = parity, accepted.
    // Both sides use IDENTICAL source text so their printed sources match.
    const pg = pgTable('r14_upd_same', {
      a: pgText('a').$onUpdateFn((() => new Date()) as any),
    });
    const lite = sqliteTable('r14_upd_same', {
      a: sqliteText('a').$onUpdateFn((() => new Date()) as any),
    });
    const drifts = comparePair(
      'r14',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key === 'r14.a.onUpdateFn');
    expect(drifts.length).toBe(0);
  });

  it('R14.12: $onUpdateFn present on ONE side only -> drift', () => {
    // Control 12 — one-sided generator, `none` on the other side.
    const pg = pgTable('r14_upd_one', {
      a: pgText('a').$onUpdateFn((() => 1) as any),
    });
    const lite = sqliteTable('r14_upd_one', { a: sqliteText('a') });
    renderFailures.length = 0;
    const drifts = comparePair(
      'r14',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key === 'r14.a.onUpdateFn');
    expect(drifts.length).toBe(1);
    // Round 22, §2: the unmapped pg generator FAILS CLOSED to a NAMED
    // `<render-failed:unmappable>` marker (never `app:unmapped:`); sqlite `none`.
    expect(drifts[0].line).toMatch(/pg=<render-failed:unmappable> sqlite=none/);
    renderFailures.length = 0;
  });

  it('R14.13: the drift VALUES are the identities, not present/<missing>', () => {
    // Control 13 — prove the values are identities for all three mechanisms.
    const pg = pgTable('r14_vals', {
      a: pgText('a').generatedAlwaysAs(sql`1`),
      b: pgText('b').$onUpdateFn((() => 1) as any),
      c: pgInteger('c').generatedAlwaysAsIdentity(),
    });
    const lite = sqliteTable('r14_vals', {
      a: sqliteText('a'),
      b: sqliteText('b'),
      c: sqliteInteger('c'),
    });
    const drifts = comparePair(
      'r14',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    for (const surface of ['generated', 'onUpdateFn', 'generatedIdentity']) {
      const d = drifts.find(
        (x) =>
          x.key ===
          `r14.${surface === 'generated' ? 'a' : surface === 'onUpdateFn' ? 'b' : 'c'}.${surface}`
      );
      expect(d).toBeDefined();
      expect(d!.line).not.toMatch(/present|<missing>/);
      expect(d!.line).toMatch(/sqlite=none/);
    }
  });

  it('R14.14: the 24-entry structured default-generator pin still holds', () => {
    // Control 14 — the pin is unchanged by this round (we did not touch the
    // default facets). Re-assert its exact size and that it is unchanged.
    expect(EXPECTED_DEFAULT_GENERATORS.length).toBe(24);
    // And the named-generator map still maps every live app generator.
    expect(Object.keys(APP_DEFAULT_GENERATOR_NAMES).length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// R17 (Round 17): close the two senior blockers.
//   A. `SQLWrapper` chunks and SQL-valued `Param`s are no longer lost: a
//      wrapper is its own `w` node (framed inner SQL + parens flag), a Param
//      whose mapped value is an SQL encodes that SQL, and an unsupported chunk
//      FAILS CLOSED (raises `SqlIdentityError`; Round 19, §3).
//   B. Non-table DDL objects (views, matviews, enums, sequences, schemas,
//      roles, unlinked policies) are INVISIBLE to the coverage control no more:
//      a fail-closed classifier rejects any exported one.
// Plus the §3 non-blocking items: the matcher-key sentinel (R17.9), the
// `SQL.Aliased` strictness (R17.10) and the self-policing D7 control (R17.11).
// ---------------------------------------------------------------------------
describe('schema dialect parity round-17 blockers + non-blocking (#192)', () => {
  it('R17.1: a SQLWrapper is a `w` node, not an `x` node', () => {
    // Drizzle's own `isSQLWrapper` rule is "object with a `getSQL` function".
    const rendered = renderSql(sql`${{ getSQL: () => sql`x` }}`);
    expect(rendered.startsWith('q:w:')).toBe(true);
    // The framed inner SQL is carried verbatim (`q:t:1:x`).
    expect(rendered).toContain('q:t:1:x');
    expect(rendered).not.toContain('q:x:');
  });

  it('R17.2: two DIFFERENT wrappers differ, and the same wrapper is stable', () => {
    const lengthW = { getSQL: () => sql`length(token_hash)` };
    const substrW = { getSQL: () => sql`substr(token_hash, 1, 1)` };
    const a = renderSql(sql`${lengthW}`);
    const b = renderSql(sql`${substrW}`);
    expect(a).not.toBe(b);
    // The same wrapper twice -> the same identity.
    expect(renderSql(sql`${{ getSQL: () => sql`length(token_hash)` }}`)).toBe(
      a
    );
  });

  it('R17.3: the parens flag is part of the identity', () => {
    const withParen = { getSQL: () => sql`x` };
    const noParen = { getSQL: () => sql`x`, shouldOmitSQLParens: () => true };
    const a = renderSql(sql`${withParen}`);
    const b = renderSql(sql`${noParen}`);
    expect(a.endsWith('|paren')).toBe(true);
    expect(b.endsWith('|noparen')).toBe(true);
    expect(a).not.toBe(b);
  });

  it('R17.4: a Param whose encoder maps to an SQL encodes the SQL (not [object Object])', () => {
    // `sql.param(sql`now()`)` — Drizzle recursively emits the mapped SQL.
    const p = sql.param(sql`now()`);
    const rendered = renderSql(p);
    expect(rendered).toContain('q:t:5:now()');
    expect(rendered).not.toContain('[object Object]');
    // Two such Params with different SQL differ.
    const p2 = sql.param(sql`gen_random_uuid()`);
    expect(renderSql(p2)).not.toBe(rendered);
    // A Param whose mapped value is a Placeholder encodes its TEXT (`.name`).
    const ph = new Param(sql.placeholder('myph'));
    expect(renderSql(ph)).toBe('q:p:9:orig:myph');
  });

  it('R17.5: the unique-expression-index regression REPORTS the drift (SQLWrapper counterexample)', () => {
    // The exact blocker counterexample: a UNIQUE index with the SAME name on
    // each side whose index column is an EXPRESSION built from a SQLWrapper.
    // pg admits distinct tokens `ab`/`acd` (length), sqlite rejects the second
    // (substr(...,1,1)); the two unique rules DIFFER and the gate must say so.
    const pg = pgTable(
      'r17_uqexpr',
      { token_hash: pgText('token_hash').notNull() },
      (t) => [
        pgUniqueIndex('r17_uqexpr_tok').on(
          sql`${{ getSQL: () => sql`length(token_hash)` }}`
        ),
      ]
    );
    const lite = sqliteTable(
      'r17_uqexpr',
      { token_hash: sqliteText('token_hash').notNull() },
      (t) => [
        sqliteUniqueIndex('r17_uqexpr_tok').on(
          sql`${{ getSQL: () => sql`substr(token_hash, 1, 1)` }}`
        ),
      ]
    );
    const drifts = comparePair(
      'r17_uqexpr',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('r17_uqexpr.unique.'));
    // Two set-difference lines (pg variant + sqlite variant).
    expect(hit.length).toBe(2);
    expect(hit.some((d) => /pg=present/.test(d.line))).toBe(true);
    expect(hit.some((d) => /sqlite=present/.test(d.line))).toBe(true);
    // The two identities are genuinely different (length vs substr).
    expect(
      hit.some(
        (d) => d.key.includes('length(token_hash)') && /pg=present/.test(d.line)
      )
    ).toBe(true);
    expect(
      hit.some(
        (d) =>
          d.key.includes('substr(token_hash, 1, 1)') &&
          /sqlite=present/.test(d.line)
      )
    ).toBe(true);
    // Neither side collapsed to `[object Object]`.
    expect(hit.some((d) => d.key.includes('[object Object]'))).toBe(false);

    // R19.1 (§1): the `queryChunks`-BEARING SQLWrapper regression. A wrapper that
    // has BOTH `queryChunks: []` AND `getSQL()` is NOT a branded `SQL`, so the
    // gate must NOT flatten it (the old duck-typed flattening rendered BOTH as
    // `q:` and compared them EQUAL). It is rendered by its `w` rule, so the two
    // different expressions DIFFER and the drift is reported.
    const w1 = { queryChunks: [], getSQL: () => sql`length(token_hash)` };
    const w2 = { queryChunks: [], getSQL: () => sql`substr(token_hash, 1, 1)` };
    expect(renderSql(sql`${w1}`)).not.toBe(renderSql(sql`${w2}`));
    const pg2 = pgTable(
      'r19_uqexpr',
      { token_hash: pgText('token_hash').notNull() },
      (t) => [pgUniqueIndex('r19_uqexpr_tok').on(sql`${w1}`)]
    );
    const lite2 = sqliteTable(
      'r19_uqexpr',
      { token_hash: sqliteText('token_hash').notNull() },
      (t) => [sqliteUniqueIndex('r19_uqexpr_tok').on(sql`${w2}`)]
    );
    const hit2 = comparePair(
      'r19_uqexpr',
      pgTableConfig(pg2),
      sqliteTableConfig(lite2)
    ).filter((d) => d.key.startsWith('r19_uqexpr.unique.'));
    expect(hit2.length).toBe(2);
    expect(
      hit2.some(
        (d) => d.key.includes('length(token_hash)') && /pg=present/.test(d.line)
      )
    ).toBe(true);
    expect(
      hit2.some(
        (d) =>
          d.key.includes('substr(token_hash, 1, 1)') &&
          /sqlite=present/.test(d.line)
      )
    ).toBe(true);
    // The two rendered identities DIFFER (the shared-marker false negative gone).
    expect(hit2.some((d) => d.key.includes('q:'))).toBe(true);
  });

  it('R17.6: FAIL CLOSED synthetic check (the live marker census moved to R19.7)', () => {
    // Round 19, §3: the old live `<no-identity>` marker census is REPLACED by the
    // live validation-failure control R19.7 (the renderer now FAILS CLOSED by
    // raising `SqlIdentityError`, so there is no comparable marker to census).
    // The SYNTHETIC check stays, updated to the new semantics: a wrapper with an
    // EMPTY `getSQL` result is still a distinct `w` node (not silently shared),
    // and a bare unsupported chunk now FAILS CLOSED instead of rendering a marker.
    const emptyWrapper = renderSql(sql`${{ getSQL: () => sql`` }}`);
    const otherWrapper = renderSql(sql`${{ getSQL: () => sql`y` }}`);
    expect(emptyWrapper.startsWith('q:w:')).toBe(true);
    expect(emptyWrapper).not.toBe(otherWrapper);
    // A bare unsupported chunk (no `getSQL`, not a known kind) FAILS CLOSED.
    expect(() => encodeNode({})).toThrow(SqlIdentityError);
  });

  it('R17.7: the live schema exports 0 non-table DDL objects (every kind)', () => {
    const { offenders, counts } = classifyNonTableDdl();
    expect(counts).toEqual({
      pgView: 0,
      pgMatView: 0,
      sqliteView: 0,
      pgEnum: 0,
      pgSequence: 0,
      pgSchema: 0,
      pgRole: 0,
      unlinkedPolicy: 0,
    });
    // The live offender list is EMPTY and NAMED (module + export name + kind):
    // this is the non-vacuous form (R18.11 lives in the Round-18 block).
    expect(offenders).toEqual([]);
  });

  it('R17.8: the classifier is NOT vacuous — synthetic views/matviews ARE detected', () => {
    // Build synthetic non-table DDL objects and prove the SAME classifier flags
    // each one (and the live assertion would fail if one were injected).
    const synthetic: [string, unknown][] = [
      ['pgView', pgView('r17_syn_v', { id: pgText('id') }).existing()],
      [
        'pgMaterializedView',
        pgMaterializedView('r17_syn_mv', { id: pgText('id') }).existing(),
      ],
      [
        'sqliteView',
        sqliteView('r17_syn_sv', { id: sqliteText('id') }).existing(),
      ],
    ];
    const offenders = nonTableDdlOffenders(
      synthetic.map(([name, value]) => [name, value] as [string, unknown])
    );
    expect(offenders.length).toBe(3);
    expect(new Set(offenders.map((o) => o.kind))).toEqual(
      new Set(['pgMatView', 'pgView', 'sqliteView'])
    );
    // Each synthetic export is named in the failure message.
    for (const [name] of synthetic) {
      expect(offenders.some((o) => o.exportName === name)).toBe(true);
    }
  });

  it('R17.9: every KNOWN_DIFFERENCES matcher rejects an UNRELATED key with the SAME values', () => {
    // The sentinel gap: a matcher written as `d.key.startsWith(...)` (or one
    // that ignores the key) would accept a drift on an unrelated key that
    // carries the exact values it pins. For every entry, feed a synthetic drift
    // whose KEY is unrelated but whose VALUES are the ones a real matched drift
    // carries, and require the matcher to REJECT it.
    const all = [...collectRealDrifts(), ...registryDrifts()];
    const bad: string[] = [];
    for (const entry of KNOWN_DIFFERENCES) {
      const matched = all.filter((d) => entry.match(d));
      if (matched.length === 0) {
        bad.push(`${entry.id} (no live drift to probe)`);
        continue;
      }
      for (const real of matched) {
        const unrelated: Drift = {
          key: `unrelated.key.${entry.id}`,
          line: real.line,
        };
        if (entry.match(unrelated))
          bad.push(`${entry.id} (accepted unrelated key)`);
      }
    }
    expect(bad).toEqual([]);
  });

  it('R17.10: the `SQL.Aliased` strictness is visible (Drizzle emits the alias alone)', () => {
    // When an aliased expression is INTERPOLATED into a SQL template, Drizzle
    // emits ONLY the escaped alias (`escapeName(fieldAlias)`,
    // drizzle-orm/sql/sql.js:157). The gate's `a` node is STRICTER (inner SQL +
    // alias), so it can produce a FALSE POSITIVE, never a false negative.
    const aliased = sql`x`.as('a');
    const gateIdentity = renderSql(sql`${aliased} + 1`);
    // The gate identity carries BOTH the inner SQL and the alias.
    expect(gateIdentity).toBe('q:a:10:q:t:1:x::a,t:4: + 1');
    // What Drizzle emits for the interpolated aliased chunk is the alias alone.
    // (Documented from the installed builder; asserted here via the builder's
    // own `buildQueryFromSourceParams`-equivalent: the aliased chunk contributes
    // `escapeName('a')` = `"a"`, i.e. the alias, not the inner SQL.)
    // The divergence: the gate identity carries the inner SQL (`q:t:1:x`) that
    // Drizzle does NOT emit in this context — so the gate is strictly stricter.
    expect(gateIdentity).toContain('q:t:1:x');
    expect(gateIdentity).toContain('::a');
  });

  it('R17.11: 0 live tables declare a non-default schema (self-policing D7)', () => {
    const nonDefault: string[] = [];
    for (const t of collectSchemaTables()) {
      let schemaName: unknown;
      try {
        schemaName = (pgTableConfig(t as any) as any).schema;
      } catch {
        schemaName = (sqliteTableConfig(t as any) as any).schema;
      }
      if (schemaName !== undefined && schemaName !== null) {
        nonDefault.push(`${getTableName(t as any)}:${String(schemaName)}`);
      }
    }
    expect(nonDefault).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// R18 (Round 18): close the three new blockers the orchestrator found.
//   A. A `Subquery` chunk is its OWN `u` node (framed inner SQL + alias +
//      isWith), matched BEFORE the `w` rule — no more 32 KB depth-only identity
//      and no more false-negative where two DIFFERENT subqueries collide.
//   §2 A pg enum is its OWN `g` node (schema-qualified name), matched before the
//      `w` rule and the `x` fallback — no more two-enums-share-one-identity.
//   §3 The renderer is BOUNDED and FAILS CLOSED (Round 19, §3): a `depth` budget
//      checked at every recursive step plus a `seen` cycle set raise
//      `SqlIdentityError` on a self-referential / over-budget wrapper — never the
//      32 KB depth form and never a RangeError.
//   §4 The `w` parens flag uses Drizzle's TRUTHINESS test (not `=== true`).
//   §5 The live non-table-DDL control NAMES every offender (module + export name
//      + kind) and DEDUPLICATES by object identity (no double-counting).
// The live schema has 0 subqueries and 0 pg enums, so the `u` / `g` rules change
// NO live identity; every PIN and the 41-drift count are unchanged.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-18 subquery/enum/guard (#192)', () => {
  it('R18.1: a Subquery is a `u` node, not a `w` node, and the identity is SHORT', () => {
    // A Subquery exposes `getSQL()` at runtime (patched onto the prototype as a
    // side effect of loading drizzle-orm/sql), so the OLD `w` rule caught it and
    // recursed ~1,600 deep — a 31,936-character depth-only identity. The new `u`
    // rule matches it first (brand `Subquery`) and renders inner SQL + alias +
    // isWith.
    const sub = new Subquery(sql`select 1`, {}, 'sub_a', false, []);
    const rendered = renderSql(sql`${sub}`);
    expect(rendered.startsWith('q:u:')).toBe(true);
    // Round 19, §4: alias and isWith are SEPARATE length-prefixed components.
    expect(rendered).toContain('5:sub_a');
    expect(rendered).toContain('7:notWith');
    // The framed inner SQL is carried (`q:t:8:select 1`).
    expect(rendered).toContain('q:t:8:select 1');
    // SHORT — the defect produced a 31,936-character identity.
    expect(rendered.length).toBeLessThan(500);
    expect(rendered).not.toContain('<threw>');
    expect(rendered).not.toContain('depth-exceeded');
  });

  it('R18.2: two subqueries with the SAME alias but DIFFERENT inner SQL differ (false-negative proof)', () => {
    // The exact false negative: both subqueries share the alias `sub`, so a
    // depth-only identity would compare them EQUAL. The `u` node carries the
    // inner SQL, so they DIFFER.
    const a = new Subquery(sql`select 1`, {}, 'sub', false, []);
    const b = new Subquery(sql`select 2`, {}, 'sub', false, []);
    const ra = renderSql(sql`${a}`);
    const rb = renderSql(sql`${b}`);
    expect(ra).not.toBe(rb);
    expect(ra.length).toBeLessThan(500);
    expect(rb.length).toBeLessThan(500);
  });

  it('R18.3: two subqueries with DIFFERENT aliases differ (identical inner SQL)', () => {
    const a = new Subquery(sql`select 1`, {}, 'sub_a', false, []);
    const b = new Subquery(sql`select 1`, {}, 'sub_b', false, []);
    expect(renderSql(sql`${a}`)).not.toBe(renderSql(sql`${b}`));
  });

  it('R18.4: the `isWith` flag is part of the identity', () => {
    // Drizzle emits `escapeName(alias)` for `isWith` and `(<inner sql>) <alias>`
    // otherwise, so `with` vs `notWith` MUST differ.
    const notWith = new Subquery(sql`select 1`, {}, 'sub', false, []);
    const with_ = new Subquery(sql`select 1`, {}, 'sub', true, []);
    const r1 = renderSql(sql`${notWith}`);
    const r2 = renderSql(sql`${with_}`);
    // Round 19, §4: the isWith flag is a separate framed component.
    expect(r1).toContain('7:notWith');
    expect(r2).toContain('4:with');
    expect(r1).not.toBe(r2);
  });

  it('R18.5: a self-referential wrapper FAILS CLOSED (cycle, never a 32 KB form)', () => {
    // A wrapper whose `getSQL()` returns an SQL containing the wrapper itself.
    // Round 19, §3: the cycle is DETECTED and raises `SqlIdentityError` (reason
    // `cycle`), never the old 32 KB depth-only form and never a RangeError.
    const holder: any = { getSQL: () => sql`x` };
    holder.getSQL = () => sql`${holder}`;
    expect(() => renderSql(holder)).toThrow(SqlIdentityError);
  });

  it('R18.6: two different pg enums differ; the same enum is stable; schema-qualified differs', () => {
    const a = pgEnum('mood_a', ['x', 'y']);
    const b = pgEnum('mood_b', ['x', 'y']);
    // A schema-qualified enum: `pgEnum` leaves `schema` undefined, so set it the
    // same way Drizzle's own `pgEnumWithSchema` does (an own `schema` property).
    const aSchema = pgEnum('mood_a', ['x', 'y']);
    (aSchema as any).schema = 'myschema';
    const ra = renderSql(sql`${a}`);
    const rb = renderSql(sql`${b}`);
    expect(ra.startsWith('q:g:')).toBe(true);
    expect(ra).toContain('mood_a');
    expect(ra).not.toBe(rb);
    // The same enum twice -> the same identity.
    expect(renderSql(sql`${a}`)).toBe(ra);
    // A schema-qualified enum differs from the unqualified one.
    expect(renderSql(sql`${aSchema}`)).not.toBe(ra);
    // Round 19, §5: schema and name are SEPARATE framed components (both present).
    expect(renderSql(sql`${aSchema}`)).toContain('myschema');
    expect(renderSql(sql`${aSchema}`)).toContain('mood_a');
  });

  it('R18.7: a DIRECT self-referential wrapper FAILS CLOSED (cycle, no throw of RangeError)', () => {
    // `getSQL()` returns the wrapper itself (the exact Subquery shape). Round 19,
    // §3: the cycle is detected and raises `SqlIdentityError` (never a
    // RangeError / 32 KB form).
    const self: any = { getSQL: () => self };
    expect(() => renderSql(self)).toThrow(SqlIdentityError);
  });

  it('R18.8: two DIFFERENT self-referential wrappers both FAIL CLOSED (never compare EQUAL)', () => {
    // Both are the degenerate cycle shape. Round 19, §3: each raises
    // `SqlIdentityError` (a non-comparable failure), so they can never silently
    // compare EQUAL as the old 32 KB depth form.
    const mk = (): any => {
      const w: any = { getSQL: () => w };
      return w;
    };
    expect(() => renderSql(mk())).toThrow(SqlIdentityError);
    expect(() => renderSql(mk())).toThrow(SqlIdentityError);
  });

  it('R18.9: a LEGITIMATE nested wrapper chain still renders normally (guard does not fire)', () => {
    // A wrapper whose `getSQL()` returns an SQL containing a DIFFERENT wrapper.
    const inner = { getSQL: () => sql`inner_sql` };
    const outer = { getSQL: () => sql`outer(${inner})` };
    const rendered = renderSql(outer);
    expect(rendered.startsWith('q:w:')).toBe(true);
    // The inner wrapper's own framed SQL is inside it.
    expect(rendered).toContain('q:t:9:inner_sql');
    // The guard did NOT fire.
    expect(rendered).not.toContain('depth-exceeded');
    expect(rendered.length).toBeLessThan(500);
  });

  it('R18.10: a truthy non-boolean `shouldOmitSQLParens` is `noparen`, like `() => true`', () => {
    // Drizzle uses a TRUTHINESS test (`sql.js:178`): a wrapper returning `1` is
    // emitted WITHOUT parens. The gate must treat it as `noparen`, and it must
    // DIFFER from a wrapper with no such method (`paren`).
    const truthy = { getSQL: () => sql`x`, shouldOmitSQLParens: () => 1 };
    const yes = { getSQL: () => sql`x`, shouldOmitSQLParens: () => true };
    const none = { getSQL: () => sql`x` };
    const rt = renderSql(sql`${truthy}`);
    const ry = renderSql(sql`${yes}`);
    const rn = renderSql(sql`${none}`);
    expect(rt.endsWith('|noparen')).toBe(true);
    expect(ry.endsWith('|noparen')).toBe(true);
    expect(rn.endsWith('|paren')).toBe(true);
    // The truthy non-boolean and `() => true` are the SAME (both noparen).
    expect(rt).toBe(ry);
    // … and differ from a wrapper with no such method.
    expect(rt).not.toBe(rn);
  });

  it('R18.11: the live non-table DDL offender list is EMPTY and NAMED (module + export + kind)', () => {
    // Replaces the vacuous `nonTableDdlOffenders([])` assertion: the live list
    // itself must be empty, and if it were not, every offender would be named
    // with its module + export name + kind.
    const { offenders, counts } = classifyNonTableDdl();
    expect(offenders).toEqual([]);
    // Not vacuous: a synthetic offender IS named with module + export + kind.
    const syn = nonTableDdlOffenders([
      [
        'sessions.ts',
        'sessionsView',
        pgView('r18_syn_v', { id: pgText('id') }).existing(),
      ],
    ]);
    expect(syn.length).toBe(1);
    expect(syn[0]).toEqual({
      module: 'sessions.ts',
      exportName: 'sessionsView',
      kind: 'pgView',
    });
    // The counts are the zero map (secondary assertion).
    expect(counts.pgView).toBe(0);
  });

  it('R18.12: NO double counting — the same object exported twice is counted ONCE', () => {
    // `SCHEMA_MODULES` contains BOTH a module and `index.ts` (which re-exports
    // the modules' exports). Prove the SAME object exported from a module AND
    // re-exported from the schema index is counted ONCE, through the SAME path
    // the live control uses (dedup by object identity).
    const shared = pgView('r18_dedup_v', { id: pgText('id') }).existing();
    const syntheticModules: Record<string, Record<string, unknown>> = {
      'sessions.ts': { sessionsView: shared },
      'index.ts': { sessionsView: shared },
    };
    const seen = new Set<unknown>();
    const offenders: NonTableDdlOffender[] = [];
    for (const [moduleName, mod] of Object.entries(syntheticModules)) {
      for (const [exportName, value] of Object.entries(mod)) {
        const kind = nonTableDdlKind(value);
        if (!kind) continue;
        if (seen.has(value)) continue;
        seen.add(value);
        offenders.push({ module: moduleName, exportName, kind });
      }
    }
    // ONE offender, reported with the FIRST module + export name.
    expect(offenders.length).toBe(1);
    expect(offenders[0]).toEqual({
      module: 'sessions.ts',
      exportName: 'sessionsView',
      kind: 'pgView',
    });
  });
});

// ---------------------------------------------------------------------------
// R19 (Round 19): mirror Drizzle's dispatch EXACTLY and FAIL CLOSED instead of
// comparing shared markers. R19.1 lives inside R17.5 (the queryChunks-bearing
// SQLWrapper regression, folded into the existing control per §1). The rest:
//   §2  type-tagged primitives; `null` ≠ `undefined`; primitive-aware census.
//   §3  fail closed with table + surface context; depth checked everywhere;
//       cycles detected (never a RangeError / 32 KB form).
//   §4  `isWith` truthiness + separately framed alias.
//   §5  pg enum schema + name as separate components.
//   §6  `Param` mirrors Drizzle (original-value Placeholder, null not encoded).
//   §7  `Table` / `View` own identities (schema + name + alias flag).
//   §8  the `x` fallback no longer invents an identity.
//   §9  the coverage assertion checks the matched entry's declared keys.
// The live schema has 0 subqueries / 0 pg enums / 0 wrappers / 0 bound Param
// chunks / 0 bigint / 0 Date / 0 null chunks on any compared surface, so §1–§8
// change NO live identity; every PIN and the 41-drift count are unchanged.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-19 dispatch-mirror + fail-closed (#192)', () => {
  it('R19.2: type-tagged primitives differ; `null` ≠ `undefined`', () => {
    // §2: `${1n}` and `${2n}` carry the digits (`B`); two Dates carry the
    // timestamp (`d`); `null` (`N`) and `undefined` (`z`) are DISTINCT.
    expect(renderSql(sql`${1n}`)).not.toBe(renderSql(sql`${2n}`));
    expect(renderSql(sql`${1n}`)).toContain('B:');
    expect(renderSql(sql`${new Date(0)}`)).not.toBe(
      renderSql(sql`${new Date(1000)}`)
    );
    expect(renderSql(sql`${new Date(0)}`)).toContain('d:');
    expect(renderSql(sql`${null}`)).not.toBe(renderSql(sql`${undefined}`));
    expect(renderSql(sql`${null}`)).toBe('q:N:0:');
    expect(renderSql(sql`${undefined}`)).toBe('q:z:0:');
  });

  it('R19.3: a `symbol` and a `function` chunk are a VALIDATION FAILURE', () => {
    // §2/§3: not representable -> fail closed, never a comparable identity.
    expect(() => renderSql(sql`${Symbol('x')}`)).toThrow(SqlIdentityError);
    expect(() => renderSql(sql`${() => 1}`)).toThrow(SqlIdentityError);
  });

  it('R19.4: a CYCLIC SQL graph raises SqlIdentityError (never RangeError) and is recorded with table + surface', () => {
    // §3: a SQL whose queryChunks contains itself. The renderer detects the
    // cycle along the current path and raises `SqlIdentityError('cycle')`.
    const cyc: any = sql`x`;
    cyc.queryChunks.push(cyc);
    expect(() => renderSql(cyc)).toThrow(SqlIdentityError);
    // The comparator's surface walk records it with the table + surface name.
    renderFailures.length = 0;
    const pg = pgTable('r19_cyc', { a: pgText('a') }, (t) => [
      pgCheck('r19_cyc_ck', cyc),
    ]);
    const lite = sqliteTable('r19_cyc', { a: sqliteText('a') });
    comparePair('r19_cyc', pgTableConfig(pg), sqliteTableConfig(lite));
    expect(
      renderFailures.some(
        (f) =>
          f.table === 'r19_cyc' && f.surface === 'check' && f.reason === 'cycle'
      )
    ).toBe(true);
    renderFailures.length = 0;
  });

  it('R19.5: an OVER-BUDGET wrapper chain FAILS CLOSED with reason `depth-exceeded`; no shared marker compares EQUAL', () => {
    // §3: the depth budget is CHECKED at every recursive step, so a GENUINE
    // over-budget chain raises `SqlIdentityError('depth-exceeded')` — NOT `cycle`.
    // Each iteration captures the PREVIOUS wrapper in a separate constant, so the
    // chain really nests and never points back at itself (the old
    // `w = { getSQL: () => sql`x(${w})` }` closed over the reassigned variable and
    // built a self-referential cycle, so the depth guard was never exercised).
    // Two DIFFERENT over-budget expressions therefore have NO comparable identity
    // (the old shared `<depth-exceeded>` marker that made them compare EQUAL is
    // gone).
    //
    // Round 22, §4: the budget is now `MAX_RENDER_DEPTH` (32), so a fixed
    // "nine-layer" chain no longer exceeds it. The chain length is DERIVED from
    // the constant (`MAX_RENDER_DEPTH + 2`) and the REAL failing threshold is
    // MEASURED below (Drizzle's `and()`/`or()` add ~2 levels per wrapper, so the
    // minimum failing length is well under `MAX_RENDER_DEPTH + 2`). The control
    // asserts the derived length fails with `depth-exceeded` (not `cycle`) and
    // that a two-level chain still renders (the guard is not over-eager).
    const chain = (levels: number): any => {
      let w: any = { getSQL: () => sql`leaf` };
      for (let i = 0; i < levels; i++) {
        const prev = w;
        w = { getSQL: () => sql`x(${prev})` };
      }
      return w;
    };
    const reasonOf = (fn: () => void): string => {
      try {
        fn();
      } catch (e) {
        if (e instanceof SqlIdentityError) return e.reason;
        throw e;
      }
      throw new Error('expected a SqlIdentityError');
    };
    // MEASURE the minimum chain length that fails with `depth-exceeded`.
    const reasonOrRendered = (fn: () => void): string => {
      try {
        fn();
        return '<rendered>';
      } catch (e) {
        if (e instanceof SqlIdentityError) return e.reason;
        throw e;
      }
    };
    let measuredMin = -1;
    for (let n = 1; n <= MAX_RENDER_DEPTH + 4; n++) {
      if (reasonOrRendered(() => renderSql(chain(n))) === 'depth-exceeded') {
        measuredMin = n;
        break;
      }
    }
    expect(measuredMin).toBeGreaterThan(2); // a two-level chain still renders
    expect(measuredMin).toBeLessThanOrEqual(MAX_RENDER_DEPTH + 2);
    // The DERIVED over-budget length fails with the NAMED reason `depth-exceeded`.
    const over = MAX_RENDER_DEPTH + 2;
    expect(reasonOf(() => renderSql(chain(over)))).toBe('depth-exceeded');
    // A broken render is NOT a comparable identity: it can never equal a good one.
    renderFailures.length = 0;
    renderCtx = { table: 'r19_over', surface: 'check' };
    const broken = safeRender(chain(over));
    const good = safeRender(sql`select 1`);
    expect(broken.startsWith('q:')).toBe(false);
    expect(broken).not.toBe(good);
    renderFailures.length = 0;
    // Report the measured threshold (also stated in the Round-22 report).
    console.log(
      `[R19.5] measured minimum failing chain length = ${measuredMin} (MAX_RENDER_DEPTH=${MAX_RENDER_DEPTH})`
    );
  });

  it('R19.6: a LEGITIMATE two-level wrapper chain still renders the inner wrapper SQL (guard does not fire)', () => {
    // §3: the guard must fire only on cycles / over-budget, never on legitimate
    // nesting (this is R18.9 restated under the new fail-closed semantics).
    const inner = { getSQL: () => sql`inner_sql` };
    const outer = { getSQL: () => sql`outer(${inner})` };
    const rendered = renderSql(outer);
    expect(rendered.startsWith('q:w:')).toBe(true);
    expect(rendered).toContain('q:t:9:inner_sql');
    expect(rendered).not.toContain('depth-exceeded');
    expect(rendered.length).toBeLessThan(500);
  });

  it('R19.7: the LIVE schema produces ZERO validation failures across EVERY surface', () => {
    // §3: the live fail-closed control (replaces R17.6's marker census). Run the
    // full comparator over the live schema — it renders CHECKs, partial-index
    // predicates, index EXPRESSION columns, `generated.as`, database defaults and
    // application defaults — and require ZERO named failures. The failure message
    // names the table + surface when it fails.
    renderFailures.length = 0;
    collectRealDrifts();
    if (renderFailures.length > 0) {
      const named = renderFailures
        .map((f) => `${f.table}.${f.surface}:${f.reason}`)
        .join(', ');
      throw new Error(`live render failures: ${named}`);
    }
    expect(renderFailures).toEqual([]);
  });

  it('R19.8: an UNSUPPORTED chunk in an INDEX EXPRESSION is detected (the surface R17.6 skipped)', () => {
    // §3: the index expression column is a surface the old marker census never
    // walked. A broken expression there is now a NAMED failure.
    renderFailures.length = 0;
    const bad = { nope: true };
    const pg = pgTable('r19_idxexpr', { a: pgText('a') }, (t) => [
      pgIndex('r19_idxexpr_a').on(sql`lower(${bad})`),
    ]);
    const lite = sqliteTable('r19_idxexpr', { a: sqliteText('a') });
    comparePair('r19_idxexpr', pgTableConfig(pg), sqliteTableConfig(lite));
    expect(
      renderFailures.some(
        (f) =>
          f.table === 'r19_idxexpr' &&
          f.surface === 'index' &&
          f.reason === 'unsupported'
      )
    ).toBe(true);
    renderFailures.length = 0;
  });

  it('R19.9: `isWith = 1` and `isWith = true` produce the SAME identity; both differ from `false`', () => {
    // §4: Drizzle tests `isWith` for TRUTHINESS, so a truthy non-boolean is a
    // CTE reference just like `true`.
    const t = new Subquery(sql`select 1`, {}, 's', true, []);
    const one = new Subquery(sql`select 1`, {}, 's', 1 as any, []);
    const f = new Subquery(sql`select 1`, {}, 's', false, []);
    expect(renderSql(sql`${t}`)).toBe(renderSql(sql`${one}`));
    expect(renderSql(sql`${t}`)).not.toBe(renderSql(sql`${f}`));
  });

  it('R19.10: a schema-qualified enum and an unqualified enum whose NAME has a dot differ; stable', () => {
    // §5: schema and name are SEPARATE framed components, so `a.b` (schema a,
    // name b) differs from an unqualified enum literally named `a.b`.
    const q = pgEnum('b', ['x']);
    (q as any).schema = 'a';
    const u = pgEnum('a.b', ['x']);
    expect(renderSql(sql`${q}`)).not.toBe(renderSql(sql`${u}`));
    // The same enum rendered twice is STABLE.
    expect(renderSql(sql`${q}`)).toBe(renderSql(sql`${q}`));
    expect(renderSql(sql`${u}`)).toBe(renderSql(sql`${u}`));
  });

  it('R19.11: `Param` mirrors Drizzle (original Placeholder -> bound; null not encoded)', () => {
    // §6: a Param whose ORIGINAL value is a Placeholder renders as a bound
    // parameter (its text), NOT the encoder-mapped string; a null value is NOT
    // encoded (Drizzle: `value === null ? null : encode`).
    const ph = sql.placeholder('ph');
    const p = new Param(ph, { mapToDriverValue: () => 'MAPPED' });
    const r = renderSql(p);
    expect(r).toBe('q:p:7:orig:ph');
    expect(r).not.toContain('MAPPED');
    // A null value is NOT encoded.
    const pn = new Param(null, { mapToDriverValue: () => 'X' });
    const rn = renderSql(pn);
    expect(rn).toBe('q:p:11:null:4:null');
    expect(rn).not.toContain('X');
  });

  it('R19.12: `Table` / `View` identities carry schema + name + alias flag', () => {
    // §7: two same-named tables in different schemas differ; an aliased table
    // differs from a plain one; two same-named views in different schemas differ.
    const s1 = pgSchema('s1');
    const t1 = s1.table('r19_same', { id: pgText('id') });
    const t2 = pgTable('r19_same', { id: pgText('id') });
    expect(renderSql(t1)).not.toBe(renderSql(t2));
    // Aliased vs plain table.
    const t3 = pgTable('r19_alias', { id: pgText('id') });
    const t4 = pgTable('r19_alias', { id: pgText('id') });
    (t4 as any)[TABLE_IS_ALIAS] = true;
    expect(renderSql(t3)).not.toBe(renderSql(t4));
    // Two same-named views in different schemas.
    const s2 = pgSchema('s2');
    const v1 = pgView('r19_v', { id: pgText('id') }).existing();
    const v2 = s2.view('r19_v', { id: pgText('id') }).existing();
    expect(renderSql(v1)).not.toBe(renderSql(v2));
  });

  it('R19.13: two DIFFERENT unsupported objects sharing a `name` are BOTH validation failures (never equal)', () => {
    // §8: the `x` fallback no longer invents an identity from `name`, so two
    // different unsupported objects that share a `name` cannot compare EQUAL —
    // each is a validation failure recorded with its table + surface.
    renderFailures.length = 0;
    const o1 = { name: 'x' };
    const o2 = { name: 'x' };
    const pg = pgTable('r19_names', { a: pgText('a') }, (t) => [
      pgCheck('r19_names_ck', sql`${o1}`),
    ]);
    const lite = sqliteTable('r19_names', { a: sqliteText('a') });
    comparePair('r19_names', pgTableConfig(pg), sqliteTableConfig(lite));
    // Both objects fail closed (no comparable identity at all).
    expect(() => renderSql(sql`${o1}`)).toThrow(SqlIdentityError);
    expect(() => renderSql(sql`${o2}`)).toThrow(SqlIdentityError);
    expect(
      renderFailures.filter((f) => f.reason === 'unsupported').length
    ).toBeGreaterThanOrEqual(1);
    renderFailures.length = 0;
  });

  it('R19.14: the coverage assertion REJECTS a broad matcher whose declared keys are narrow', () => {
    // §9: the exact weakness the updated coverage assertion closes. A synthetic
    // entry whose MATCHER is broad (accepts any key with the pinned values) but
    // whose DECLARED `keys` set is narrow must be rejected: the matched drift's
    // key is NOT in the declared set.
    const broadEntry: KnownDifference = {
      id: 'synthetic.broad',
      reason: '',
      issue: '#192',
      keys: new Set<string>(['only.this.key.typeSig']),
      match: (d) => /pg=PgUUID sqlite=SQLiteText$/.test(d.line),
    };
    const drift: Drift = {
      key: 'other.key.typeSig',
      line: '[SCHEMA DRIFT] other.key.typeSig: pg=PgUUID sqlite=SQLiteText',
    };
    // The matcher is broad (accepts the drift) …
    expect(broadEntry.match(drift)).toBe(true);
    // … but the declared keys are narrow (do NOT contain the drift's key).
    const declared = new Set(broadEntry.keys);
    expect(declared.has(drift.key)).toBe(false);
  });
});

describe('schema dialect parity round-20 param/column/fk/generator mirror (#192)', () => {
  it('R20.1: a mapped `Param` holding {a:1} vs {b:2} renders DIFFERENT identities (content framed)', () => {
    // §1 (THE BLOCKER): Drizzle inlines `sql.param({a:1})` and `sql.param({b:2})`
    // as different JSON (`mapInlineParam`, `sql.js:203-208`); the old renderer
    // reduced BOTH to `object:[object Object]` -> EQUAL -> a hidden CHECK
    // difference. The identity now carries the framed JSON content.
    const a = renderSql(sql`${sql.param({ a: 1 }) as any}`.inlineParams());
    const b = renderSql(sql`${sql.param({ b: 2 }) as any}`.inlineParams());
    expect(a).not.toBe(b);
    expect(a).toContain('{"a":1}');
    expect(b).toContain('{"b":2}');
    // STABLE.
    expect(renderSql(sql`${sql.param({ a: 1 }) as any}`.inlineParams())).toBe(
      a
    );
  });

  it('R20.2: a mapped `Param` holding the number 1 vs the string "1" renders DIFFERENT identities (kind kept)', () => {
    // §1: the KIND is part of the identity, so a number 1 and the string '1'
    // stay different (they emit the same SQL text `1` in Drizzle, but the gate
    // keeps the kind — a false POSITIVE, the loud direction, D16).
    const n = renderSql(sql`${sql.param(1) as any}`);
    const s = renderSql(sql`${sql.param('1') as any}`);
    expect(n).not.toBe(s);
    expect(n).toContain('number:');
    expect(s).toContain('string:');
  });

  it('R20.3: a mapped `Param` holding a `Date` uses SECOND precision (Drizzle `toString()`)', () => {
    // §1 / C10 (ANCHOR): Drizzle's inline emission is `toString()` (SECOND
    // precision), so two dates in the SAME second emit the SAME SQL and compare
    // EQUAL; two dates in DIFFERENT seconds DIFFER. The millisecond difference
    // inside one second is invisible to Drizzle too — do NOT "fix" that.
    const same = renderSql(
      sql`${sql.param(new Date('2020-01-01T00:00:00.000Z')) as any}`
    );
    const sameMs = renderSql(
      sql`${sql.param(new Date('2020-01-01T00:00:00.999Z')) as any}`
    );
    const other = renderSql(
      sql`${sql.param(new Date('2021-01-01T00:00:00.000Z')) as any}`
    );
    expect(same).toBe(sameMs);
    expect(same).not.toBe(other);
  });

  it('R20.4: a mapped `Param` holding a `bigint` (or a symbol) FAILS with SqlIdentityError("unmappable")', () => {
    // §1: Drizzle's `mapInlineParam` THROWS on a bigint / symbol / function;
    // the gate fails closed (never a comparable identity).
    let reason = '';
    try {
      renderSql(sql`${sql.param(1n) as any}`);
    } catch (e) {
      expect(e).toBeInstanceOf(SqlIdentityError);
      reason = (e as SqlIdentityError).reason;
    }
    expect(reason).toBe('unmappable');
    expect(() => renderSql(sql`${sql.param(Symbol('x')) as any}`)).toThrow(
      SqlIdentityError
    );
  });

  it('R20.5: an ORIGINAL `Placeholder` and an ENCODER-PRODUCED `Placeholder` with the same name render DIFFERENT identities', () => {
    // §1: Drizzle handles the ORIGINAL value BEFORE encoding, so the two are
    // different things and must not share one token (`orig:` vs `enc:`).
    const orig = new Param(new Placeholder('ph_1') as any);
    const enc = new Param('raw', {
      mapToDriverValue: () => new Placeholder('ph_1') as any,
    });
    const a = renderSql(sql`${orig as any}`);
    const b = renderSql(sql`${enc as any}`);
    expect(a).not.toBe(b);
    expect(a).toContain('orig:ph_1');
    expect(b).toContain('enc:ph_1');
  });

  it('R20.6: a wrapper whose `shouldOmitSQLParens()` THROWS FAILS the render (not equal to one returning false)', () => {
    // §2: Drizzle PROPAGATES the exception (`sql.js:177-183`); the old gate
    // substituted `paren`, so a throwing wrapper and one returning false
    // compared EQUAL. A failure is now NAMED, never compared.
    const throwing = {
      getSQL: () => sql`length(token_hash)`,
      shouldOmitSQLParens: () => {
        throw new Error('boom');
      },
    };
    const plain = { getSQL: () => sql`length(token_hash)` };
    expect(() => renderSql(sql`${throwing as any}`)).toThrow(SqlIdentityError);
    const b = renderSql(sql`${plain as any}`);
    expect(b).toContain('|paren');
    // The throwing wrapper has NO comparable identity at all.
    renderFailures.length = 0;
    renderCtx = { table: 'r20_throw', surface: 'check' };
    const broken = safeRender(sql`${throwing as any}`);
    expect(broken.startsWith('q:')).toBe(false);
    expect(broken).not.toBe(b);
    renderFailures.length = 0;
  });

  it('R20.7: the same column name on TWO tables renders DIFFERENT identities (owning relation carried)', () => {
    // §3: the identity carries the owning table's SQL NAME + the column name as
    // SEPARATE framed components (Drizzle's brand `is(v, Column)`, never a
    // duck-type), so a cross-table reference is distinguishable from a local one.
    const tA = pgTable('r20_col_a', { x: pgText('x') });
    const tB = pgTable('r20_col_b', { x: pgText('x') });
    const cA = getTableColumns(tA).x;
    const cB = getTableColumns(tB).x;
    const a = renderSql(sql`${cA as any}`);
    const b = renderSql(sql`${cB as any}`);
    expect(a).not.toBe(b);
    expect(a).toContain('r20_col_a');
    expect(a).toContain('1:x');
    expect(b).toContain('r20_col_b');
    // STABLE.
    expect(renderSql(sql`${cA as any}`)).toBe(a);
  });

  it('R20.8: an FK whose source column list is ["a,b"] differs from one whose source column list is ["a","b"]', () => {
    // §4: each column name is FRAMED before joining (Round 21b: the list is
    // `frameParts(...)`, `|`-joined), so a single column named `a,b` (`3:a,b`)
    // differs from two columns `a`,`b` (`1:a|1:b`).
    const target = pgTable('r20_fk_target', {
      a: pgText('a'),
      b: pgText('b'),
    });
    const mk = (from: any[], to: any[]) => ({
      getName: () => 'r20_fk',
      onDelete: 'cascade',
      onUpdate: 'no action',
      columns: from,
      reference: () => ({
        name: 'r20_fk',
        columns: from,
        foreignTable: target,
        foreignColumns: to,
      }),
    });
    const one = foreignKeys({
      foreignKeys: [mk([{ name: 'a,b' }], [{ name: 'a' }, { name: 'b' }])],
    });
    const two = foreignKeys({
      foreignKeys: [
        mk([{ name: 'a' }, { name: 'b' }], [{ name: 'a' }, { name: 'b' }]),
      ],
    });
    expect(one).not.toEqual(two);
    expect([...one][0]).toContain('3:a,b');
    expect([...two][0]).toContain('1:a|1:b');
    // The component ORDER is unchanged (target table at framed index [2]); a
    // positional parse now goes through `unframeParts` (Round 21, §2 / D21). The
    // target is the framed `(schema, table)` pair (Round 23, §11), so decode
    // twice: `public` + `r20_fk_target`.
    expect(unframeParts(unframeParts([...one][0])[2])).toEqual([
      'public',
      'r20_fk_target',
    ]);
  });

  it('R20.9: the generator fingerprint is the NORMALISED source text (superseded by R21.1–R21.3 and S23)', () => {
    // S23 (#365) supersedes the earlier verbatim contract: comments are
    // stripped and whitespace OUTSIDE literals is minimised, so reformatting
    // a body does not change the fingerprint. Whitespace INSIDE a literal is
    // data and still changes it. The dedicated regex / nested-template /
    // unmapped regressions are R21.1–R21.3 and the S23 controls below.
    expect(generatorSource(() => 'a  b')).not.toBe(
      generatorSource(() => 'a b')
    );
    expect(generatorSource(() => 'a  b')).toContain('a  b');
    const multi = generatorSource(function () {
      return new Date();
    });
    // NORMALISED: newlines and indentation are gone, the tokens remain.
    expect(multi).not.toContain('\n');
    expect(multi).toContain('return new Date()');
  });

  it('R20.10: a `generated.as` CALLBACK FAILS the identity computation (a validation failure), not compared by its source', () => {
    // §6 / D13: Drizzle Kit CALLS the function and serialises the RESULT, so the
    // printed source is not what lands in the schema. The callback form is
    // REJECTED (`SqlIdentityError('unsupported')`), never executed, never compared.
    const col = {
      generated: { as: () => sql`now()`, type: 'stored', mode: 'virtual' },
    };
    let reason = '';
    try {
      generatedIdentity(col);
    } catch (e) {
      expect(e).toBeInstanceOf(SqlIdentityError);
      reason = (e as SqlIdentityError).reason;
    }
    expect(reason).toBe('unsupported');
    expect(() => generatedIdentity(col)).toThrow(SqlIdentityError);
  });
});

// ---------------------------------------------------------------------------
// R21 (Round 21): a LOSSLESS generator fingerprint and INJECTIVE composite
// identities (sol's two blockers + two adjudications).
//   R21.1–R21.3  the generator fingerprint is the EXACT source (regex / nested
//                template / unmapped all stay distinct).
//   R21.4        a native / bound generator FAILS CLOSED.
//   R21.5–R21.8  composite identities are FRAMED, so the PK / unique / index /
//                FK collisions are impossible.
//   R21.9        a mapped `Param` whose `JSON.stringify` yields `undefined` FAILS
//                CLOSED with a NAMED error.
//   R21.10       the wrapper's `shouldOmitSQLParens()` runs BEFORE `getSQL()`.
//   R21.11–R21.12 the FIX 1 FK control and the default-generator pin still hold.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-21 lossless fingerprint + injective identities (#192)', () => {
  it('R21.1: a generator whose REGEX literal differs only in whitespace produces DIFFERENT identities', () => {
    // The old scanner treated the regex's spaces as formatting and collapsed them,
    // so `() => /a  b/.source` and `() => /a b/.source` compared EQUAL. The exact
    // source keeps them distinct (the regex literal is DATA).
    const a = () => /a  b/.source;
    const b = () => /a b/.source;
    expect(generatorSource(a)).not.toBe(generatorSource(b));
    // Round 22, §2: both are UNMAPPED, so `generatorName` FAILS CLOSED for each
    // (never a comparable `app:unmapped:` identity). The exact sources still
    // differ (the line above), which is the losslessness guarantee.
    expect(() => generatorName(a)).toThrow(SqlIdentityError);
    expect(() => generatorName(b)).toThrow(SqlIdentityError);
  });

  it('R21.2: a generator whose NESTED TEMPLATE literal carries significant whitespace produces DIFFERENT identities', () => {
    // The old scanner tracked ONE quote state, so the backtick that opens the
    // inner template ended the outer one and the inner whitespace was collapsed.
    const a = () => `x ${`a  b`} y`;
    const b = () => `x ${`a b`} y`;
    expect(generatorSource(a)).not.toBe(generatorSource(b));
  });

  it('R21.3: an UNMAPPED generator FAILS CLOSED (never an `app:unmapped:` identity)', () => {
    // Round 22, §2: an unregistered generator is not comparable. `generatorName`
    // raises `SqlIdentityError('unmappable')` rather than inventing an
    // `app:unmapped:<source>` identity (which two different unknown generators
    // could share). The exact sources still differ (losslessness is unchanged).
    const a = () => /a  b/.source;
    const b = () => /a b/.source;
    expect(generatorSource(a)).not.toBe(generatorSource(b));
    let reasonA = '';
    let reasonB = '';
    try {
      generatorName(a);
    } catch (e) {
      if (e instanceof SqlIdentityError) reasonA = e.reason;
      else throw e;
    }
    try {
      generatorName(b);
    } catch (e) {
      if (e instanceof SqlIdentityError) reasonB = e.reason;
      else throw e;
    }
    expect(reasonA).toBe('unmappable');
    expect(reasonB).toBe('unmappable');
  });

  it('R21.4: a native / bound generator FAILS CLOSED with SqlIdentityError', () => {
    // Every bound function prints the SAME `[native code]` text, so two different
    // bound generators would otherwise compare EQUAL (D20).
    const bound = (() => 1).bind(null);
    expect(() => generatorSource(bound)).toThrow(SqlIdentityError);
    // A non-function also fails closed.
    expect(() => generatorSource(42 as any)).toThrow(SqlIdentityError);
  });

  it("R21.5: a PK over ['a,b'] differs from a PK over ['a','b']", () => {
    const one = { primaryKeys: [{ columns: [{ name: 'a,b' }] }] };
    const two = { primaryKeys: [{ columns: [{ name: 'a' }, { name: 'b' }] }] };
    expect([...primaryKeyKeys(one)][0]).not.toBe([...primaryKeyKeys(two)][0]);
    // The framed PK decodes back to its ordered column names.
    expect(unframeParts([...primaryKeyKeys(two)][0])).toEqual(['a', 'b']);
  });

  it('R21.6: a unique rule over one column named `a|opclass=default,b` differs from one over `a`,`b`', () => {
    const one = [{ name: 'a|opclass=default,b' }];
    const two = [{ name: 'a' }, { name: 'b' }];
    expect(uniqueColumnsToken(one)).not.toBe(uniqueColumnsToken(two));
  });

  it('R21.7: the same collision is impossible for a NON-UNIQUE index column list', () => {
    const one = [{ name: 'a|asc=default|nulls=default|opclass=default,b' }];
    const two = [{ name: 'a' }, { name: 'b' }];
    expect(indexColumnsToken(one)).not.toBe(indexColumnsToken(two));
  });

  it("R21.8: sol's FK collision differs (constraint name / target table / actions all framed)", () => {
    // FK A: constraint `n` over `a`, targeting the table `x|1:b|y`.
    // FK B: constraint `n|1:a|x` over `b`, targeting the table `y`.
    // Both carry the same referenced column and the same actions; only the framed
    // components differ, so the tokens must differ.
    const targetA = pgTable('x|1:b|y', { b: pgText('b') });
    const targetB = pgTable('y', { b: pgText('b') });
    const mkFk = (
      name: string,
      from: string,
      foreignTable: unknown,
      to: string
    ) => ({
      name,
      columns: [{ name: from }],
      onDelete: 'cascade',
      onUpdate: 'no action',
      getName: () => name,
      reference: () => ({
        name,
        foreignTable,
        foreignColumns: [{ name: to }],
      }),
    });
    const cfgA = { foreignKeys: [mkFk('n', 'a', targetA, 'b')] };
    const cfgB = { foreignKeys: [mkFk('n|1:a|x', 'b', targetB, 'b')] };
    expect([...foreignKeys(cfgA)][0]).not.toBe([...foreignKeys(cfgB)][0]);
  });

  it('R21.9: a mapped `Param` whose `JSON.stringify` yields `undefined` FAILS CLOSED with a NAMED SqlIdentityError', () => {
    // Round 20, adjudication: `JSON.stringify` returning `undefined` flowed into
    // `fr()` as a raw `TypeError`, BYPASSING the named-failure path. It is now a
    // NAMED `SqlIdentityError('unmappable')`.
    const weird = { toJSON: () => undefined };
    let reason = '';
    try {
      inlineParamContent(weird);
    } catch (e) {
      expect(e).toBeInstanceOf(SqlIdentityError);
      reason = (e as SqlIdentityError).reason;
    }
    expect(reason).toBe('unmappable');
    // The whole render surfaces the NAMED failure, never a raw TypeError.
    let caught: unknown = null;
    try {
      renderSql(sql`${sql.param(weird)}`);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(SqlIdentityError);
  });

  it("R21.10: the wrapper's `shouldOmitSQLParens()` is called BEFORE `getSQL()`", () => {
    // Drizzle calls the parens hook first (`drizzle-orm/sql/sql.js:177`); a
    // wrapper whose hook depends on state changed by `getSQL()` must render the
    // same way here.
    const calls: string[] = [];
    const wrapper = {
      getSQL: () => {
        calls.push('getSQL');
        return sql`x`;
      },
      shouldOmitSQLParens: () => {
        calls.push('hook');
        return false;
      },
    };
    renderSql(sql`${wrapper}`);
    expect(calls).toEqual(['hook', 'getSQL']);
  });

  it('R21.11: the FIX 1 FK control still sees every target table through `unframeParts` (98 tokens, 7 target tables)', () => {
    let fkCount = 0;
    const targets = new Set<string>();
    for (const [, { pg, sqlite }] of realPairs()) {
      if (!pg || !sqlite) continue;
      for (const cfg of [pgTableConfig(pg), sqliteTableConfig(sqlite)]) {
        for (const key of foreignKeys(cfg)) {
          fkCount++;
          // Round 23, §11: the target component is ITSELF a framed pair
          // `frameParts(schema, tableName)`, so decode it twice.
          const toTableParts = unframeParts(unframeParts(key)[2]);
          const toTable = `${toTableParts[0]}.${toTableParts[1]}`;
          expect(toTableParts[0]).not.toBe('');
          expect(toTableParts[1]).not.toBe('');
          expect(toTable).not.toBe('[object Object]');
          expect(toTable).not.toBe('undefined');
          targets.add(toTable);
        }
      }
    }
    expect(fkCount).toBe(98); // 49 per dialect
    // Round 23, §11: the target component is the framed `(schema, table)` pair;
    // every live target is `public.<name>` on BOTH dialects (a SQLite table has
    // no schema -> the normalised `public`).
    expect([...targets].sort()).toEqual([
      'public.communities',
      'public.export_jobs',
      'public.files',
      'public.places',
      'public.speakers',
      'public.stories',
      'public.users',
    ]);
  });

  it('R21.12: the live default-generator pin still names exactly `app:now` / `app:uuid-v4-weak` (24 entries, same names)', () => {
    expect(EXPECTED_DEFAULT_GENERATORS.length).toBe(24);
    expect(Object.keys(APP_DEFAULT_GENERATOR_NAMES).length).toBe(2);
    const names = new Set(
      Object.values(APP_DEFAULT_GENERATOR_NAMES).map((n) => `app:${n}`)
    );
    expect(names).toEqual(new Set(['app:now', 'app:uuid-v4-weak']));
    // Every live app generator resolves to a NAMED (never `unmapped`) generator.
    for (const g of EXPECTED_DEFAULT_GENERATORS) {
      expect(g.pg.app).not.toContain('unmapped');
      expect(g.sqlite.app).not.toContain('unmapped');
    }
  });

  it('R21.13: the DEPTH GUARD is what fires — an over-budget chain fails with `depth-exceeded` while two levels still render', () => {
    // Proves the depth guard (not a cycle) is the mechanism: a genuine over-budget
    // wrapper chain (each level captures the previous wrapper) fails with the
    // NAMED reason `depth-exceeded`, while a two-level chain renders normally
    // (R19.6 covers the two-level render; both are kept).
    //
    // Round 22, §4: the budget is `MAX_RENDER_DEPTH` (32), so the chain length is
    // DERIVED (`MAX_RENDER_DEPTH + 2`) and the real failing threshold is measured
    // (R19.5 reports it). A fixed "nine levels" no longer exceeds the budget.
    const chain = (levels: number): any => {
      let w: any = { getSQL: () => sql`leaf` };
      for (let i = 0; i < levels; i++) {
        const prev = w;
        w = { getSQL: () => sql`x(${prev})` };
      }
      return w;
    };
    const reasonOf = (fn: () => void): string => {
      try {
        fn();
      } catch (e) {
        if (e instanceof SqlIdentityError) return e.reason;
        throw e;
      }
      throw new Error('expected a SqlIdentityError');
    };
    const over = MAX_RENDER_DEPTH + 2;
    expect(reasonOf(() => renderSql(chain(over)))).toBe('depth-exceeded');
    // Two levels is well within budget and renders (does not throw).
    const rendered = renderSql(chain(2));
    expect(rendered.startsWith('q:w:')).toBe(true);
    expect(rendered).not.toContain('depth-exceeded');
  });

  it('R21.14: a COMPOSITE FK column list round-trips and a delimiter-bearing name cannot collide', () => {
    // The FK from/to column lists are FRAMED with `frameParts(...)` (Round 21b),
    // so ONE decoder (`unframeParts`) reads every level. A composite list whose
    // columns carry `,` round-trips EXACTLY, and a single column named `a,b`
    // cannot share an identity with two columns `a`,`b`.
    const target = pgTable('r21_fk_target', {
      x: pgText('x'),
      y: pgText('y'),
      z: pgText('z'),
    });
    const mk = (from: any[], to: any[]) => ({
      getName: () => 'r21_fk',
      onDelete: 'cascade',
      onUpdate: 'no action',
      columns: from,
      reference: () => ({
        name: 'r21_fk',
        columns: from,
        foreignTable: target,
        foreignColumns: to,
      }),
    });
    const composite = foreignKeys({
      foreignKeys: [
        mk([{ name: 'a,b' }, { name: 'c' }], [{ name: 'x,y' }, { name: 'z' }]),
      ],
    });
    const key = [...composite][0];
    // from-list is framed index [1], to-list is framed index [3].
    expect(unframeParts(unframeParts(key)[1])).toEqual(['a,b', 'c']);
    expect(unframeParts(unframeParts(key)[3])).toEqual(['x,y', 'z']);
    // A single column `a,b` differs from two columns `a`,`b`.
    const single = foreignKeys({
      foreignKeys: [mk([{ name: 'a,b' }], [{ name: 'x,y' }])],
    });
    const pair = foreignKeys({
      foreignKeys: [
        mk([{ name: 'a' }, { name: 'b' }], [{ name: 'x' }, { name: 'y' }]),
      ],
    });
    expect([...single][0]).not.toBe([...pair][0]);
    expect(unframeParts(unframeParts([...single][0])[1])).toEqual(['a,b']);
    expect(unframeParts(unframeParts([...pair][0])[1])).toEqual(['a', 'b']);
  });

  it('R21.15: `unframeParts` throws LOUDLY on a malformed string (D21)', () => {
    // D21 promises a decode failure is LOUD (a positional parse is a bug). Each
    // malformed shape raises a plain Error — never a silent partial decode.
    expect(() => unframeParts('x:abc')).toThrow(); // non-numeric length
    expect(() => unframeParts('9:abc')).toThrow(); // truncated payload (9 promised, 3 delivered)
    expect(() => unframeParts('3:abc3:def')).toThrow(); // missing "|" separator
    // Round 22, §R22.8: a DANGLING trailing separator (no frame after it) is
    // malformed too — `1:a|` must throw, not silently decode to ['a'].
    expect(() => unframeParts('1:a|')).toThrow(); // dangling "|" separator
    // A well-formed single frame still round-trips (the guard is not over-eager).
    expect(unframeParts('1:a')).toEqual(['a']);
    expect(unframeParts('1:a|1:b')).toEqual(['a', 'b']);
  });
});

// ---------------------------------------------------------------------------
// R22 (Round 22): close sol's three blockers + the hardening/opus findings.
//   R22.1  an EXPLICIT `null` database default is DISTINGUISHED from absence.
//   R22.2  an UNMAPPED app generator FAILS CLOSED (never `app:unmapped:`).
//   R22.3  same-source / different-capture generators do NOT compare EQUAL.
//   R22.4  an OWN `toString` property cannot replace the fingerprint.
//   R22.5  an FK targeting a SAME-NAMED table in ANOTHER schema is DETECTED.
//   R22.6  the live FK target-OBJECT check has TEETH (0 live violations).
//   R22.7  `inlineParamContent` FAILS CLOSED on a non-string `toString()`.
//   R22.11 the column-chunk table name is checked to be a STRING (open question
//          answered: a view column's `getTableName` returns the view's name, a
//          string, so the named failure path does not fire for view columns).
// ---------------------------------------------------------------------------
describe('schema dialect parity round-22 null-default / unmapped-generator / fk-schema (#192)', () => {
  it('R22.1: an EXPLICIT `null` database default is DISTINGUISHED from its ABSENCE', () => {
    // BLOCKER 1: Drizzle stores `.default(null)` as `null` (hasDefault true), and
    // Drizzle Kit serialises it as a REAL default (`'null'::jsonb`). It must NOT
    // classify as an absence. The pg column has an EXPLICIT `.default(null)`; the
    // sqlite column has NO default -> a `.default` DRIFT.
    const pg = pgTable('r22_null', { a: pgText('a').default(null as any) });
    const lite = sqliteTable('r22_null', { a: sqliteText('a') });
    const pgCol = pgTableConfig(pg).columns[0] as any;
    const liteCol = sqliteTableConfig(lite).columns[0] as any;
    // Direct, unambiguous assertion: the two db-default identities DIFFER.
    expect(defaultShape(pgCol)).toBe('literal');
    expect(defaultShape(liteCol)).toBe('none');
    expect(defaultShape(pgCol)).not.toBe(defaultShape(liteCol));
    expect(dbDefaultIdentity(pgCol)).toBe('literal:null');
    expect(dbDefaultIdentity(liteCol)).toBe('none');
    expect(dbDefaultIdentity(pgCol)).not.toBe(dbDefaultIdentity(liteCol));
    // And through the comparator: a `.default` shape drift, pg literal vs sqlite none.
    const drifts = comparePair(
      'r22',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key === 'r22.a.default');
    expect(hit.length).toBe(1);
    expect(hit[0].line).toBe(
      '[SCHEMA DRIFT] r22.a.default: pg=literal sqlite=none'
    );
    // An explicit null is NOT an absence, and a string 'null' is distinct again.
    expect(dbDefaultIdentity({ default: null })).not.toBe('none');
    expect(dbDefaultIdentity({ default: 'null' })).toBe('literal:string:null');
    expect(dbDefaultIdentity({ default: null })).not.toBe(
      dbDefaultIdentity({ default: 'null' })
    );
  });

  it('R22.2: an UNMAPPED app generator FAILS CLOSED (never a comparable `app:unmapped:` identity)', () => {
    // BLOCKER 2: an app generator is only comparable if its EXACT source is
    // EXPLICITLY registered. An unregistered generator must FAIL (named), not
    // yield a comparable `app:unmapped:…` string.
    const makeUpdate = (value: number) => () => value;
    const col = { default: undefined, defaultFn: makeUpdate(1) };
    // The direct computation FAILS CLOSED with a NAMED error.
    let reason = '';
    try {
      defaultGenerator(col);
    } catch (e) {
      expect(e).toBeInstanceOf(SqlIdentityError);
      reason = (e as SqlIdentityError).reason;
    }
    expect(reason).toBe('unmappable');
    // The FACET computation yields a NAMED failure marker, never `app:unmapped:`.
    renderCtx = { table: 'r22', surface: 'default:a' };
    renderFailures.length = 0;
    const facets = defaultFacets(col);
    expect(JSON.stringify(facets)).not.toContain('app:unmapped:');
    expect(facets.app).toContain('render-failed');
    expect(facets.app).toContain('unmappable');
    // A NAMED failure was recorded (table + surface + reason).
    expect(
      renderFailures.some(
        (f) =>
          f.table === 'r22' &&
          f.surface === 'default:a' &&
          f.reason === 'unmappable'
      )
    ).toBe(true);
    renderFailures.length = 0;
  });

  it('R22.3: two generators with the SAME source but DIFFERENT captured values do NOT compare EQUAL', () => {
    // BLOCKER 2: `makeUpdate(1)` and `makeUpdate(2)` print the SAME source but
    // write DIFFERENT values. They must NOT both be plain COMPARABLE identities
    // that are equal — an unregistered generator FAILS CLOSED, so neither is a
    // comparable value.
    const makeUpdate = (value: number) => () => value;
    const a = defaultFacets({ default: undefined, defaultFn: makeUpdate(1) });
    const b = defaultFacets({ default: undefined, defaultFn: makeUpdate(2) });
    const comparable = (f: { app: string }): boolean =>
      !/fail|unmappable|unsupported|render-failed|error/i.test(f.app);
    // They are NOT both comparable-and-equal.
    expect(comparable(a) && comparable(b) && a.app === b.app).toBe(false);
    // Both failed closed with the SAME named marker (not a comparable value).
    expect(a.app).toContain('unmappable');
    expect(b.app).toContain('unmappable');
    renderFailures.length = 0;
  });

  it('R22.4: an OWN `toString` property must NOT change the generator fingerprint', () => {
    // BLOCKER 2: `Function.prototype.toString.call(fn)` reads the REAL source,
    // ignoring an own `toString` property that would otherwise forge it.
    const real = () => 1;
    const forged: any = () => 1;
    forged.toString = () => '() => forged';
    // The fingerprint is the REAL source, identical to a plain clone.
    expect(generatorSource(forged)).toBe(generatorSource(real));
    // The forged text must NEVER appear as the fingerprint.
    expect(generatorSource(forged)).not.toBe('() => forged');
    expect(generatorSource(forged)).not.toContain('forged');
  });

  it('R22.5: an FK targeting a SAME-NAMED table in ANOTHER schema is DETECTED', () => {
    // BLOCKER 3: the FK identity carries the target's SCHEMA-QUALIFIED name, so a
    // same-named table in another schema produces a DIFFERENT token. Both sides
    // use the SAME explicit constraint name, so ONLY the target differs.
    const other = pgSchema('other');
    const otherFiles = other.table('files', {
      id: pgInteger('id').primaryKey(),
    });
    const publicFiles = pgTable('files', {
      id: pgInteger('id').primaryKey(),
    });
    const srcOther = pgTable(
      'r22_fk_src_other',
      { id: pgInteger('id').primaryKey(), fileId: pgInteger('file_id') },
      (t) => [
        pgForeignKey({
          name: 'r22_same_name_fk',
          columns: [t.fileId],
          foreignColumns: [otherFiles.id],
        }),
      ]
    );
    const srcPublic = pgTable(
      'r22_fk_src_public',
      { id: pgInteger('id').primaryKey(), fileId: pgInteger('file_id') },
      (t) => [
        pgForeignKey({
          name: 'r22_same_name_fk',
          columns: [t.fileId],
          foreignColumns: [publicFiles.id],
        }),
      ]
    );
    const otherToken = [...foreignKeys(pgTableConfig(srcOther) as any)];
    const publicToken = [...foreignKeys(pgTableConfig(srcPublic) as any)];
    expect(otherToken.length).toBe(1);
    expect(publicToken.length).toBe(1);
    // The tokens DIFFER (the target component is `other.files` vs `public.files`).
    expect(otherToken[0]).not.toBe(publicToken[0]);
    // The target component (framed index [2]) is the framed `(schema, table)`
    // pair (Round 23, §11): decode twice.
    expect(unframeParts(unframeParts(otherToken[0])[2])).toEqual([
      'other',
      'files',
    ]);
    expect(unframeParts(unframeParts(publicToken[0])[2])).toEqual([
      'public',
      'files',
    ]);
  });

  it('R22.6: the live FK target-OBJECT check has TEETH (0 live violations, injected offender detected)', () => {
    // BLOCKER 3: every live FK's referenced OBJECT must be an exported table.
    // (a) LIVE: 0 violations today.
    expect(liveForeignTargetOffenders()).toEqual([]);
    // (b) TEETH (Round 23, §12 / R23.12 item 5): the exported set contains BOTH
    // the source table AND a DISTINCT exported `public.files`, while the
    // offending FK points at an UNEXPORTED `other.files` (a same-named table in
    // another schema). The per-dialect, brand-checked census must still catch it
    // (the target is not in the PG exported set).
    const other = pgSchema('other');
    const unexportedOtherFiles = other.table('files', {
      id: pgInteger('id').primaryKey(),
    });
    const exportedPublicFiles = pgTable('files', {
      id: pgInteger('id').primaryKey(),
    });
    const src = pgTable(
      'r22_teeth_src',
      { id: pgInteger('id').primaryKey(), fileId: pgInteger('file_id') },
      (t) => [
        pgForeignKey({
          name: 'r22_teeth_fk',
          columns: [t.fileId],
          foreignColumns: [unexportedOtherFiles.id],
        }),
      ]
    );
    const offenders = liveForeignTargetOffenders(
      new Set([src, exportedPublicFiles])
    );
    expect(offenders.length).toBe(1);
    expect(offenders[0]).toContain('r22_teeth_src');
    expect(offenders[0]).toContain('r22_teeth_fk');
    expect(offenders[0]).toContain('other.files');
    // And the real live registry is clean (restored / unchanged).
    expect(liveForeignTargetOffenders()).toEqual([]);
  });

  it('R22.7: `inlineParamContent` FAILS CLOSED on a NON-STRING `toString()` (and a missing callable `toString`)', () => {
    // HARDENING: a `toString()` that returns a NON-STRING must fail closed with a
    // NAMED `SqlIdentityError('unmappable')`, never reach `Buffer.byteLength` as a
    // raw TypeError.
    let reasonA = '';
    try {
      inlineParamContent({ toString: () => 123 });
    } catch (e) {
      expect(e).toBeInstanceOf(SqlIdentityError);
      reasonA = (e as SqlIdentityError).reason;
    }
    expect(reasonA).toBe('unmappable');
    // An object with a `toJSON` and NO callable `toString` also fails closed
    // (Drizzle throws on that input too).
    let reasonB = '';
    try {
      inlineParamContent({ toString: undefined, toJSON: () => 'x' });
    } catch (e) {
      expect(e).toBeInstanceOf(SqlIdentityError);
      reasonB = (e as SqlIdentityError).reason;
    }
    expect(reasonB).toBe('unmappable');
    // A normal object whose `toString()` returns a string still works.
    expect(inlineParamContent({ toString: () => 'hello' })).toBe('hello');
  });

  it('R22.11: a column chunk whose table name is NOT a string FAILS CLOSED (named); a view column is a string', () => {
    // opus N3 open question — ANSWERED at runtime: a column taken from a
    // pgView / sqliteView selection has `.table` = the VIEW, and
    // `getTableName(view)` returns the view's SQL NAME (a STRING), so the named
    // failure path does NOT fire for view columns. The `typeof === 'string'`
    // guard is a DEFENSIVE fail-closed for any exotic column whose `.table`
    // lacks a TableName symbol (it would otherwise reach `fr(undefined)`).
    const realCol: any = pgTableConfig(
      pgTable('r22_col', { a: pgInteger('a') })
    ).columns[0];
    // Override the owning table with a prototype-less object that has no
    // TableName symbol -> getTableName returns undefined -> the named failure.
    realCol.table = Object.create(null);
    let reason = '';
    try {
      encodeNode(realCol, 0, new Set());
    } catch (e) {
      if (e instanceof SqlIdentityError) reason = e.reason;
      else throw e;
    }
    expect(reason).toBe('unmappable');
    // A real view column renders (its table name is a string).
    const v: any = pgView('r22_v', { id: pgInteger('id') });
    const viewCol: any = v.columns.id ?? Object.values(v.columns)[0];
    expect(typeof getTableName(viewCol.table)).toBe('string');
    expect(() => encodeNode(viewCol, 0, new Set())).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Round 23: approved-generator BEHAVIOUR contract + the folded non-blocking
// findings (R23.3–R23.5, R23.7, R23.9, R23.11 collision). The live censuses
// (R23.2 behaviour, R23.13 null-ordering) live in the main describe block.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-23 generator-behaviour + hardening (#192)', () => {
  it('R23.3: an APPROVED `now` SOURCE that captures an epoch-zero `Date` is caught by the behaviour contract', () => {
    // The exact static counterexample sol gave: the printed source is the
    // approved `now` source, but the captured `Date` binding returns epoch zero.
    const epochDefault = Function(
      'Date',
      `return ${approvedGeneratorSource('now')}`
    )(
      class extends Date {
        constructor() {
          super(0);
        }
      }
    );
    // The SOURCE is APPROVED (byte-identical to the map key) — verified at
    // runtime, not assumed.
    const src = Function.prototype.toString.call(epochDefault);
    expect(src).toBe(approvedGeneratorSource('now'));
    expect(generatorName(epochDefault)).toBe('now');
    // The BEHAVIOUR contract REJECTS it (epoch zero is not current).
    expect(APP_GENERATOR_BEHAVIOUR.now(epochDefault).ok).toBe(false);
    expect(APP_GENERATOR_BEHAVIOUR.now(epochDefault).reason).toBe(
      'not-current'
    );
  });

  it('R24.2: an APPROVED `now` SOURCE that captures an INVALID `Date` (NaN) is caught as `not-finite` (R24.1 finiteness guard)', () => {
    // Round 24, §1 / R24.1–R24.2: the SAME exact-source factory as R23.3, but the
    // captured `Date` subclass returns an INVALID date (`super(NaN)`). The source
    // is byte-identical to the approved `now` key, so the SOURCE pin still passes
    // and the identity is `app:now` — but the BEHAVIOUR contract must reject it
    // with the DISTINCT `not-finite` reason (an Invalid Date is a Date, just an
    // invalid one — a different defect from `not-a-date`).
    const invalidDateDefault = Function(
      'Date',
      `return ${approvedGeneratorSource('now')}`
    )(
      class extends Date {
        constructor() {
          super(NaN);
        }
      }
    );
    // The SOURCE is APPROVED (byte-identical to the map key) — verified at
    // runtime, not assumed.
    const src = Function.prototype.toString.call(invalidDateDefault);
    expect(src).toBe(approvedGeneratorSource('now'));
    expect(generatorName(invalidDateDefault)).toBe('now');
    // The BEHAVIOUR contract REJECTS it — `not-finite`, NOT `not-current`.
    const result = APP_GENERATOR_BEHAVIOUR.now(invalidDateDefault);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('not-finite');
  });

  it('R23.4: an APPROVED `uuid-v4-weak` SOURCE with a frozen `Math` is caught as `constant`', () => {
    // Take the source text FROM THE MAP so it is identical by construction.
    const uuidSource = approvedGeneratorSource('uuid-v4-weak');
    const constantUuid = Function(
      'Math',
      `return ${uuidSource}`
    )({
      random: () => 0,
    });
    // The SOURCE is APPROVED.
    expect(generatorName(constantUuid)).toBe('uuid-v4-weak');
    // Frozen Math.random() -> a valid v4 SHAPE but CONSTANT -> `constant`.
    const result = APP_GENERATOR_BEHAVIOUR['uuid-v4-weak'](constantUuid);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('constant');
    // Report the exact string it produced (a valid v4 shape, all zeros).
    const produced = constantUuid() as string;
    expect(produced).toBe('00000000-0000-4000-8000-000000000000');
    expect(UUID_V4_RE.test(produced)).toBe(true);
  });

  it('R23.5: the LIVE generators SATISFY their behaviour contracts (the contract is satisfiable)', () => {
    // The live `now` generator returns a Date within tolerance...
    const nowFn = () => new Date();
    expect(APP_GENERATOR_BEHAVIOUR.now(nowFn)).toEqual({
      ok: true,
      reason: '',
    });
    // ...and the live `uuid-v4-weak` generator returns two DIFFERENT v4 strings.
    const uuidSource = approvedGeneratorSource('uuid-v4-weak');
    const liveUuid = Function('Math', `return ${uuidSource}`)(Math);
    expect(APP_GENERATOR_BEHAVIOUR['uuid-v4-weak'](liveUuid)).toEqual({
      ok: true,
      reason: '',
    });
  });

  it('R23.7: a `default: null` + `$defaultFn` column is STILL flagged as a dual default (prose and behaviour agree)', () => {
    // The corrected prose says a NULL database default is skipped by SQLite and
    // the app generator runs, so the two engines COINCIDE at runtime — but the
    // DDL surface still differs, so the conservative rejection is UNCHANGED.
    const lite = sqliteTable('r23_dual_null', {
      a: sqliteText('a')
        .$defaultFn((() => new Date()) as any)
        .default(null as any),
    });
    const col = sqliteTableConfig(lite).columns[0] as any;
    // The db facet is `literal:null` (≠ none) and the app facet is `app:now`.
    expect(defaultFacets(col)).toEqual({
      db: 'literal:null',
      app: 'app:now',
    });
    // Still a dual default -> the rejection is unchanged.
    expect(isDualDefault(defaultFacets(col))).toBe(true);
    const pg = pgTable('r23_dual_null', { a: pgText('a') });
    const dual = comparePair(
      'r23_dual_null',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    ).filter((d) => d.key.endsWith('.dualDefault'));
    expect(dual.length).toBe(1);
    expect(dual[0].line).toBe(
      '[SCHEMA DRIFT] r23_dual_null.a.dualDefault: pg=<missing> sqlite=present'
    );
  });

  it('R23.9: `generatedIdentity` keeps the storage MODE and `generatedIdentityConfig` keeps the SEQUENCE options', () => {
    // Two generated columns differing ONLY in `mode` ('stored' vs 'virtual')
    // must have DIFFERENT `generatedIdentity` values.
    const stored = generatedIdentity({
      generated: { as: sql`1`, type: 'always', mode: 'stored' },
    });
    const virtual = generatedIdentity({
      generated: { as: sql`1`, type: 'always', mode: 'virtual' },
    });
    expect(stored).not.toBe(virtual);
    expect(stored).toContain('mode:stored');
    expect(virtual).toContain('mode:virtual');
    // Two identity configs differing ONLY in `sequenceOptions` must have
    // DIFFERENT `generatedIdentityConfig` values.
    const seqA = generatedIdentityConfig({
      generatedIdentity: { type: 'always', sequenceOptions: { startWith: 1 } },
    });
    const seqB = generatedIdentityConfig({
      generatedIdentity: { type: 'always', sequenceOptions: { startWith: 5 } },
    });
    expect(seqA).not.toBe(seqB);
  });

  it('R23.8: a NATIVE (non-`SqlIdentityError`) exception through `safeRender` becomes a NAMED `error` failure (never rethrown)', () => {
    // A `StringChunk` whose element `toString()` throws a plain `Error` makes
    // `renderSql` throw a NATIVE error (not a `SqlIdentityError`). `safeRender`
    // must record a NAMED `{ table, surface, reason: 'error' }` failure and
    // return the non-comparable marker — never rethrow.
    const bad = new StringChunk([
      {
        toString() {
          throw new Error('native boom');
        },
      },
    ] as any);
    renderFailures.length = 0;
    renderCtx = { table: 'r23_native', surface: 'check' };
    let out = '';
    expect(() => {
      out = safeRender(sql`${bad}`);
    }).not.toThrow();
    expect(out.startsWith('q:')).toBe(false);
    expect(out).toBe('<render-failed:error>');
    expect(
      renderFailures.some(
        (f) =>
          f.table === 'r23_native' &&
          f.surface === 'check' &&
          f.reason === 'error'
      )
    ).toBe(true);
    renderFailures.length = 0;
    // And `safeIdentity` behaves the same for a native throw.
    renderCtx = { table: 'r23_native', surface: 'default:a' };
    let idOut = '';
    expect(() => {
      idOut = safeIdentity(() => {
        throw new Error('native boom');
      });
    }).not.toThrow();
    expect(idOut).toBe('<render-failed:error>');
    expect(
      renderFailures.some(
        (f) =>
          f.table === 'r23_native' &&
          f.surface === 'default:a' &&
          f.reason === 'error'
      )
    ).toBe(true);
    renderFailures.length = 0;
  });

  it('R23.11: an FK targeting `other.files` produces a DIFFERENT token from one targeting `public.files` (framed pair, no dot-flatten collision)', () => {
    // The framed `(schema, table)` pair means `("a.b","c")` and `("a","b.c")`
    // can never collide. A concrete check: `other.files` differs from
    // `public.files`, and a schema literally named `a.b` with table `c` differs
    // from schema `a` with table `b.c`.
    const mk = (schemaName: string, tableName: string, srcName: string) => {
      // `pgSchema('public')` is rejected by Drizzle; the default schema is
      // expressed with a plain `pgTable`.
      const target =
        schemaName === 'public'
          ? pgTable(tableName, { id: pgInteger('id').primaryKey() })
          : pgSchema(schemaName).table(tableName, {
              id: pgInteger('id').primaryKey(),
            });
      const src = pgTable(
        srcName,
        { id: pgInteger('id').primaryKey(), fileId: pgInteger('file_id') },
        (t) => [
          pgForeignKey({
            name: 'r23_collision_fk',
            columns: [t.fileId],
            foreignColumns: [target.id],
          }),
        ]
      );
      return unframeParts(
        unframeParts([...foreignKeys(pgTableConfig(src) as any)][0])[2]
      );
    };
    expect(mk('other', 'files', 'r23_src_a')).toEqual(['other', 'files']);
    expect(mk('public', 'files', 'r23_src_b')).toEqual(['public', 'files']);
    // The dot-flatten collision: ("a.b","c") vs ("a","b.c").
    const dotPair = mk('a.b', 'c', 'r23_src_c');
    const nestedPair = mk('a', 'b.c', 'r23_src_d');
    expect(dotPair).toEqual(['a.b', 'c']);
    expect(nestedPair).toEqual(['a', 'b.c']);
    expect(dotPair).not.toEqual(nestedPair);
  });
});

// ---------------------------------------------------------------------------
// Round 24: close the non-finite-clock (R24.1–R24.2, above) and update-hook
// (R24.3–R24.5) blind spots, plus the R24.6 comparator fold-in. The live
// behaviour census (R23.2) now visits BOTH `$defaultFn` and `$onUpdateFn`.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-24 clock-finiteness + update-hook census (#192)', () => {
  it('R24.4 (static control): every APPROVED generator name has a BEHAVIOUR contract', () => {
    // Round 24, §2 / R24.4: adding a name to `APP_DEFAULT_GENERATOR_NAMES` (the
    // approved SOURCE map) WITHOUT a matching entry in `APP_GENERATOR_BEHAVIOUR`
    // must fail immediately — otherwise the live census would report a
    // `no-contract` offender only if such a generator happened to appear live.
    // This static control makes the omission a LOUD failure at the map level.
    // `APP_DEFAULT_GENERATOR_NAMES` is keyed by SOURCE and valued by NAME, so we
    // iterate its VALUES (the approved names) — those are the contract keys.
    for (const name of new Set(Object.values(APP_DEFAULT_GENERATOR_NAMES))) {
      expect(
        APP_GENERATOR_BEHAVIOUR[name],
        `approved generator "${name}" has no behaviour contract`
      ).toBeDefined();
    }
    // And the two maps are keyed by the SAME approved names (no orphan contract).
    expect(Object.keys(APP_GENERATOR_BEHAVIOUR).sort()).toEqual(
      [...new Set(Object.values(APP_DEFAULT_GENERATOR_NAMES))].sort()
    );
  });

  it('R24.5: an APPROVED `now` UPDATE hook that captures an epoch-zero `Date` is reported BY NAME while the real-`Date` hook is not', () => {
    // Round 24, §2 / R24.5 (sol's counterexample): attach approved-source `now`
    // update hooks to a pg column and a sqlite column, leaving insert defaults
    // intact. One hook closes over the REAL `Date`, the other over R23.3's
    // epoch-zero `Date`. Both update identities are `app:now` (the identity
    // cannot tell them apart — that is the point), but the BEHAVIOUR census must
    // report the epoch-zero hook BY NAME and NOT the good one.
    const realDateNow = Function(
      'Date',
      `return ${approvedGeneratorSource('now')}`
    )(Date);
    const epochDateNow = Function(
      'Date',
      `return ${approvedGeneratorSource('now')}`
    )(
      class extends Date {
        constructor() {
          super(0);
        }
      }
    );
    // Both sources are APPROVED and byte-identical to the map key.
    expect(Function.prototype.toString.call(realDateNow)).toBe(
      approvedGeneratorSource('now')
    );
    expect(Function.prototype.toString.call(epochDateNow)).toBe(
      approvedGeneratorSource('now')
    );
    // A pg column with the REAL `Date` update hook, a sqlite column with the
    // epoch-zero update hook. Insert defaults are left intact (none), so the
    // insert facet is unaffected.
    const pgT = pgTable('r24_update', {
      a: pgText('a').$onUpdateFn(realDateNow as any),
    });
    const liteT = sqliteTable('r24_update', {
      a: sqliteText('a').$onUpdateFn(epochDateNow as any),
    });
    const pgCol = pgTableConfig(pgT).columns[0] as any;
    const liteCol = sqliteTableConfig(liteT).columns[0] as any;
    // Both update identities are `app:now` — the identity CANNOT tell them apart.
    expect(onUpdateIdentity(pgCol)).toBe('app:now');
    expect(onUpdateIdentity(liteCol)).toBe('app:now');
    // Run the census over the SYNTHETIC table set (both dialects).
    const offenders = liveAppGeneratorBehaviourOffenders([pgT, liteT]);
    // The epoch-zero sqlite hook is reported BY NAME (`not-current`); the real
    // pg hook is NOT reported.
    expect(offenders).toEqual(['sqlite.r24_update.a.onUpdateFn not-current']);
    expect(offenders.some((o) => o.startsWith('pg.'))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// ROUND 25, PART 1 (slice 1) — equal literal defaults whose DDL texts differ.
//
// Reviewer blocker (sol, verbatim): "Equal JavaScript defaults can produce
// different database defaults." Drizzle Kit 0.31.11 serialises a column's
// NON-SQL literal default PER DIALECT (`node_modules/drizzle-kit/bin.cjs`):
//   - PostgreSQL (`generatePgSnapshot`, 17021-17045): a string is quoted and
//     escaped; ELSE a `jsonb`/`json` column -> `'${JSON.stringify(v)}'::<type>`;
//     ELSE a `Date` -> `date` / exactly `timestamp` / full ISO; ELSE an array on
//     an array-typed column -> `'${buildArrayString(...)}'` (16849-16872); ELSE
//     the value RAW.
//   - SQLite (`generateSqliteSnapshot`, 18611-18617): a string is quoted and
//     escaped; ELSE ANY `object` (a `Date`, an array, `null`) -> the JSON string
//     WITH its quotes; ELSE raw.
// The canonical JS VALUE therefore cannot decide: `comparePair` additionally
// compares the two DDL texts under the `.defaultDdl` key (NO allowlist entry).
//
//   R25.1  the same-shape `literal` branch compares the two DDL texts
//          (`pgKitDefaultDdlComparable` vs `sqliteKitDefaultDdl`).
//   R25.6  the same branch derives both JS values from the ALREADY-PROTECTED db
//          facets (`dbLiteralValue`); `literalDefault()` is removed.
//   R25.2  sol's EXACT counterexample, reproduced on the LIVE pair.
//   R25.3  the whole-class sweep (REJECTED / ACCEPTED / Invalid Date) plus the
//          one-sided-literal (shape-drift) verdict.
// ---------------------------------------------------------------------------

describe('schema dialect parity round-25 equal-literal DDL text (#192)', () => {
  it("R25.2: sol's counterexample on the LIVE pair — an equal `Date` default is REJECTED under `users.last_login_at.defaultDdl`", () => {
    // No `src/**` edit: the two LIVE column objects are mutated in place and
    // restored in `finally`.
    const pair = realPairs().get('users')!;
    const pgCol = pgTableConfig(pair.pg).columns.find(
      (c: any) => c.name === 'last_login_at'
    ) as any;
    const liteCol = sqliteTableConfig(pair.sqlite).columns.find(
      (c: any) => c.name === 'last_login_at'
    ) as any;
    expect(pgCol).toBeDefined();
    expect(liteCol).toBeDefined();
    const before = collectRealDrifts().map((d) => d.line);
    const savedPg = pgCol.default;
    const savedLite = liteCol.default;
    const epoch = new Date(0);
    const iso = epoch.toISOString();
    try {
      pgCol.default = epoch;
      liteCol.default = epoch;
      renderFailures.length = 0;
      // (1) The OLD comparison is still blind: both sides are `literal` and the
      // two canonical JS values are EQUAL.
      expect(defaultShape(pgCol)).toBe('literal');
      expect(defaultShape(liteCol)).toBe('literal');
      expect(dbDefaultIdentity(pgCol)).toBe(
        `literal:json:${JSON.stringify(epoch)}`
      );
      expect(dbDefaultIdentity(pgCol)).toBe(dbDefaultIdentity(liteCol));
      // (4) The two texts the INSTALLED drizzle-kit writes, derived here from
      // the column's REAL `getSQLType()` by the cited rules — NOT through the
      // mirror, and without assuming which `Date` branch the column takes.
      const pgSqlType: string = pgCol.getSQLType().toLowerCase();
      const expectPg =
        pgSqlType === 'date'
          ? `'${iso.split('T')[0]}'`
          : pgSqlType === 'timestamp'
            ? `'${iso.replace('T', ' ').slice(0, 23)}'`
            : `'${iso}'`;
      const expectLite = `'${JSON.stringify(epoch)}'`;
      expect(pgKitDefaultDdl(pgCol)).toBe(expectPg);
      expect(sqliteKitDefaultDdl(liteCol)).toBe(expectLite);
      // The live comparator, under the mutation.
      const drifts = collectRealDrifts();
      // No SHAPE (`.default`) and no JS-VALUE (`.defaultValue`) drift: only the
      // new key can see it.
      expect(
        drifts.filter(
          (d) =>
            d.key.startsWith('users.last_login_at.default') &&
            !d.key.endsWith('.defaultDdl')
        )
      ).toEqual([]);
      // (2) The live comparator emits the drift.
      const hit = drifts.filter(
        (d) => d.key === 'users.last_login_at.defaultDdl'
      );
      expect(hit.length).toBe(1);
      expect(hit[0].line).toBe(
        `[SCHEMA DRIFT] users.last_login_at.defaultDdl: pg=${expectPg} sqlite=${expectLite}`
      );
      // (3) UNMATCHED — the file's own matching logic: no KNOWN_DIFFERENCES
      // entry accounts for it, so the gate's `unmatched: 0` pin FAILS with
      // exactly this ONE line.
      expect(
        KNOWN_DIFFERENCES.filter((k) => k.match(hit[0])).map((k) => k.id)
      ).toEqual([]);
      const all = [...drifts, ...registryDrifts()];
      const unmatched = all.filter((d) => {
        const m = /pg=(.+) sqlite=(.+)$/.exec(d.line);
        const allowedTypeSig =
          d.key.endsWith('.typeSig') &&
          !!m &&
          ALLOWED_TYPE_SIGNATURE_PAIRS.has(`${m[1]} <=> ${m[2]}`);
        return !allowedTypeSig && !KNOWN_DIFFERENCES.some((k) => k.match(d));
      });
      expect(unmatched.map((d) => d.line)).toEqual([hit[0].line]);
      // Nothing failed to render: the rejection is the TEXT comparison alone.
      expect(renderFailures).toEqual([]);
    } finally {
      pgCol.default = savedPg;
      liteCol.default = savedLite;
      renderFailures.length = 0;
    }
    // (5) After the restore the live drift list is byte-identical.
    expect(collectRealDrifts().map((d) => d.line)).toEqual(before);
  });

  it('R25.3: the whole-class sweep — equal literals with DIFFERENT DDL texts are REJECTED, identical texts are ACCEPTED', () => {
    const tsMs = () => sqliteInteger('a', { mode: 'timestamp_ms' });
    const jsonLite = () => sqliteText('a', { mode: 'json' });
    const epoch = new Date(0);
    const iso = epoch.toISOString();
    const q = (s: string) => `'${s}'`;
    const j = (v: unknown) => q(JSON.stringify(v));
    interface Row {
      label: string;
      pg: () => any;
      lite: () => any;
      value: any;
      /** What drizzle-kit writes after `DEFAULT` on each side. */
      pgDdl: string;
      liteDdl: string;
    }
    const run = (row: Row): { drifts: Drift[]; pgCol: any; liteCol: any } => {
      const pgT = pgTable('r25_sweep', {
        a: row.pg().default(row.value),
      });
      const liteT = sqliteTable('r25_sweep', {
        a: row.lite().default(row.value),
      });
      const pgCol = pgTableConfig(pgT).columns[0] as any;
      const liteCol = sqliteTableConfig(liteT).columns[0] as any;
      renderFailures.length = 0;
      const drifts = comparePair(
        'r25_sweep',
        pgTableConfig(pgT),
        sqliteTableConfig(liteT)
      );
      return { drifts, pgCol, liteCol };
    };
    const ddlLines = (drifts: Drift[]) =>
      drifts
        .filter((d) => d.key === 'r25_sweep.a.defaultDdl')
        .map((d) => d.line);

    // REJECTED — every row has EQUAL canonical JS values (the JS-value
    // comparison emits nothing) and DIFFERENT DDL texts.
    const rejected: Row[] = [
      {
        label: 'Date(0) on a pg `date` column (bin.cjs:17031-17032)',
        pg: () => pgDate('a'),
        lite: tsMs,
        value: epoch,
        pgDdl: q(iso.split('T')[0]),
        liteDdl: j(epoch),
      },
      {
        label:
          'Date(0) on pg `timestamp` (the HH:MM:SS.sss branch, 17033-17034)',
        pg: () => pgTimestamp('a'),
        lite: tsMs,
        value: epoch,
        pgDdl: q(iso.replace('T', ' ').slice(0, 23)),
        liteDdl: j(epoch),
      },
      {
        label: 'Date(0) on pg `timestamp (3)` (full ISO branch, 17035-17036)',
        pg: () => pgTimestamp('a', { precision: 3 }),
        lite: tsMs,
        value: epoch,
        pgDdl: q(iso),
        liteDdl: j(epoch),
      },
      {
        label: 'an EXPLICIT null (pg raw, sqlite JSON `null`, 17041 / 18615)',
        pg: () => pgText('a'),
        lite: () => sqliteText('a'),
        value: null,
        pgDdl: 'null',
        liteDdl: q('null'),
      },
      {
        label: '[] on a NON-json pg column (pg raw empty string, 17041)',
        pg: () => pgText('a'),
        lite: () => sqliteText('a'),
        value: [],
        pgDdl: '',
        liteDdl: q('[]'),
      },
      {
        label: '[] on a pg array-typed column (buildArrayString, 17038-17039)',
        pg: () => pgInteger('a').array(),
        lite: () => sqliteText('a'),
        value: [],
        pgDdl: q('{}'),
        liteDdl: q('[]'),
      },
      {
        label: '[1, 2] on a pg array-typed column (`{1,2}` vs `[1,2]`)',
        pg: () => pgInteger('a').array(),
        lite: () => sqliteText('a'),
        value: [1, 2],
        pgDdl: q('{1,2}'),
        liteDdl: q('[1,2]'),
      },
      {
        label: 'a Date INSIDE a pg array-typed column (16858-16865)',
        pg: () => pgDate('a').array(),
        lite: () => sqliteText('a'),
        value: [epoch],
        pgDdl: q(`{"${iso.split('T')[0]}"}`),
        liteDdl: j([epoch]),
      },
      {
        label: '{ a: 1 } on a NON-json pg column (pg raw `[object Object]`)',
        pg: () => pgText('a'),
        lite: () => sqliteText('a'),
        value: { a: 1 },
        pgDdl: '[object Object]',
        liteDdl: q('{"a":1}'),
      },
      {
        label: 'a Uint8Array on a NON-json pg column (pg raw `1,2`)',
        pg: () => pgText('a'),
        lite: () => sqliteText('a'),
        value: new Uint8Array([1, 2]),
        pgDdl: '1,2',
        liteDdl: q('{"0":1,"1":2}'),
      },
    ];
    for (const row of rejected) {
      const { drifts, pgCol, liteCol } = run(row);
      // Precondition — the OLD comparison is blind on this row: same shape,
      // equal canonical values, no JS-value drift and no failed render.
      expect(defaultShape(pgCol), row.label).toBe('literal');
      expect(defaultShape(liteCol), row.label).toBe('literal');
      expect(dbDefaultIdentity(pgCol), row.label).toBe(
        dbDefaultIdentity(liteCol)
      );
      expect(
        drifts.filter((d) => d.key === 'r25_sweep.a.defaultValue'),
        row.label
      ).toEqual([]);
      expect(
        drifts.some((d) => d.key === 'r25_sweep.a.default'),
        row.label
      ).toBe(false);
      expect(renderFailures, row.label).toEqual([]);
      // The exact texts of the cited drizzle-kit lines, under the new key.
      expect(pgKitDefaultDdl(pgCol), row.label).toBe(row.pgDdl);
      expect(sqliteKitDefaultDdl(liteCol), row.label).toBe(row.liteDdl);
      expect(ddlLines(drifts), row.label).toEqual([
        `[SCHEMA DRIFT] r25_sweep.a.defaultDdl: pg=${row.pgDdl} sqlite=${row.liteDdl}`,
      ]);
      renderFailures.length = 0;
    }

    // REJECTED — an INVALID Date on a pg `timestamp` column: `toISOString()`
    // throws (bin.cjs:17034), which must become a NAMED failure — never a
    // crash — and a drift (the placeholder never equals the sqlite text).
    {
      const badDate = new Date(NaN);
      renderFailures.length = 0;
      let drifts: Drift[] = [];
      expect(() => {
        drifts = comparePair(
          'r25_bad_date',
          pgTableConfig(
            pgTable('r25_bad_date', {
              a: pgTimestamp('a').default(badDate),
            })
          ),
          sqliteTableConfig(
            sqliteTable('r25_bad_date', {
              a: tsMs().default(badDate),
            })
          )
        );
      }).not.toThrow();
      // Equal canonical values (`json:null` — an Invalid Date stringifies to
      // null), so the JS-value comparison is blind here too.
      expect(
        drifts.filter((d) => d.key === 'r25_bad_date.a.defaultValue')
      ).toEqual([]);
      expect(
        drifts
          .filter((d) => d.key === 'r25_bad_date.a.defaultDdl')
          .map((d) => d.line)
      ).toEqual([
        `[SCHEMA DRIFT] r25_bad_date.a.defaultDdl: pg=<render-failed:error> sqlite=${q('null')}`,
      ]);
      expect(renderFailures).toEqual([
        { table: 'r25_bad_date', surface: 'defaultDdl:a', reason: 'error' },
      ]);
      renderFailures.length = 0;
    }

    // ACCEPTED — identical texts (pg's no-op `::<type>` cast dropped) and NO
    // named failure. These are the live shapes: strings, booleans, numbers and
    // `[]` on four jsonb columns.
    const accepted: Row[] = [
      {
        label: 'a string containing a single quote (both escape it, 8078)',
        pg: () => pgText('a'),
        lite: () => sqliteText('a'),
        value: "it's",
        pgDdl: q("it''s"),
        liteDdl: q("it''s"),
      },
      {
        label: 'true',
        pg: () => pgBoolean('a'),
        lite: () => sqliteInteger('a', { mode: 'boolean' }),
        value: true,
        pgDdl: 'true',
        liteDdl: 'true',
      },
      {
        label: 'false',
        pg: () => pgBoolean('a'),
        lite: () => sqliteInteger('a', { mode: 'boolean' }),
        value: false,
        pgDdl: 'false',
        liteDdl: 'false',
      },
      {
        label: '0',
        pg: () => pgInteger('a'),
        lite: () => sqliteInteger('a'),
        value: 0,
        pgDdl: '0',
        liteDdl: '0',
      },
      {
        label:
          '10n (raw on both sides; the sqlite serializer never reads the type)',
        pg: () => pgBigint('a', { mode: 'bigint' }),
        lite: () => sqliteInteger('a'),
        value: 10n,
        pgDdl: '10',
        liteDdl: '10',
      },
      {
        label: '[] on pg jsonb vs sqlite json text (17029 vs 18615)',
        pg: () => pgJsonb('a'),
        lite: jsonLite,
        value: [],
        pgDdl: q('[]'),
        liteDdl: q('[]'),
      },
      {
        label: '{ a: 1 } on pg jsonb vs sqlite json text',
        pg: () => pgJsonb('a'),
        lite: jsonLite,
        value: { a: 1 },
        pgDdl: q('{"a":1}'),
        liteDdl: q('{"a":1}'),
      },
      {
        label: 'a Date on pg jsonb vs the same Date on sqlite',
        pg: () => pgJsonb('a'),
        lite: jsonLite,
        value: epoch,
        pgDdl: j(epoch),
        liteDdl: j(epoch),
      },
      {
        label:
          'a string ENDING IN `::jsonb` on a jsonb column (string branch: no cast)',
        pg: () => pgJsonb('a'),
        lite: jsonLite,
        value: 'x::jsonb',
        pgDdl: q('x::jsonb'),
        liteDdl: q('x::jsonb'),
      },
    ];
    for (const row of accepted) {
      const { drifts, pgCol, liteCol } = run(row);
      expect(dbDefaultIdentity(pgCol), row.label).toBe(
        dbDefaultIdentity(liteCol)
      );
      expect(
        drifts.filter(
          (d) =>
            d.key === 'r25_sweep.a.defaultDdl' ||
            d.key === 'r25_sweep.a.defaultValue'
        ),
        row.label
      ).toEqual([]);
      expect(renderFailures, row.label).toEqual([]);
      expect(pgKitDefaultDdlComparable(pgCol), row.label).toBe(row.pgDdl);
      expect(sqliteKitDefaultDdl(liteCol), row.label).toBe(row.liteDdl);
      renderFailures.length = 0;
    }
    // The JSON branch's cast is real in the raw pg text and is the ONLY thing
    // dropped (`pg='[]'::jsonb` vs `sqlite='[]'` is the live four-column shape).
    // A builder is not a column: build real tables to get `getSQLType()`.
    const builtCol = (builder: any) =>
      pgTableConfig(pgTable('r25_cast', { a: builder })).columns[0] as any;
    const jsonArrCol = builtCol(pgJsonb('a').default([]));
    expect(pgKitDefaultDdl(jsonArrCol)).toBe(`'[]'::jsonb`);
    expect(pgKitDefaultDdlComparable(jsonArrCol)).toBe(`'[]'`);
    expect(pgKitDefaultTakesJsonBranch(jsonArrCol)).toBe(true);
    // The STRING branch carries no cast, even when the text ends in `::jsonb`.
    const jsonStrCol = builtCol(pgJsonb('a').default('x::jsonb'));
    expect(pgKitDefaultDdl(jsonStrCol)).toBe(`'x::jsonb'`);
    expect(pgKitDefaultDdlComparable(jsonStrCol)).toBe(`'x::jsonb'`);
    expect(pgKitDefaultTakesJsonBranch(jsonStrCol)).toBe(false);
    expect(
      pgKitDefaultTakesJsonBranch(builtCol(pgText('a').default('x')))
    ).toBe(false);

    // THE SWEEP'S ONE-SIDED VERDICT, AS A CONTROL: a literal default present on
    // ONE side only is a SHAPE drift (`<col>.default`), whose line names
    // `literal` on exactly one side; the JS-value and DDL-text comparisons are
    // in the `else if` arm and are NOT reached. All four shape-key allowlist
    // matchers are value-anchored (`pg=none sqlite=app`, `pg=sqlExpr
    // sqlite=app`) and none accepts `literal`, so the line is UNMATCHED and
    // FAILS the gate. A literal HIDDEN under an app generator (shape `app` on
    // both sides) is a `.dualDefault` drift, which has no allowlist entry, and
    // the `.defaultFn` comparison names the hidden db value. Either way a
    // one-sided dialect-dependent literal can never be accepted.
    const oneSided = [
      comparePair(
        'r25_one',
        pgTableConfig(
          pgTable('r25_one', { a: pgText('a').default(epoch as any) })
        ),
        sqliteTableConfig(sqliteTable('r25_one', { a: sqliteText('a') }))
      ),
      comparePair(
        'r25_one',
        pgTableConfig(pgTable('r25_one', { a: pgText('a') })),
        sqliteTableConfig(
          sqliteTable('r25_one', {
            a: sqliteText('a').default(epoch as any),
          })
        )
      ),
      comparePair(
        'r25_one',
        pgTableConfig(
          pgTable('r25_one', {
            a: pgText('a').$defaultFn((() => new Date()) as any),
          })
        ),
        sqliteTableConfig(
          sqliteTable('r25_one', {
            a: sqliteText('a')
              .default(epoch as any)
              .$defaultFn((() => new Date()) as any),
          })
        )
      ),
    ];
    renderFailures.length = 0;
    expect(oneSided.map((d) => d.map((x) => x.key))).toEqual([
      ['r25_one.a.default'],
      ['r25_one.a.default'],
      ['r25_one.a.dualDefault', 'r25_one.a.defaultFn'],
    ]);
    expect(
      oneSided
        .flat()
        .filter((d) => !KNOWN_DIFFERENCES.some((k) => k.match(d)))
        .map((d) => d.line)
    ).toEqual([
      '[SCHEMA DRIFT] r25_one.a.default: pg=literal sqlite=none',
      '[SCHEMA DRIFT] r25_one.a.default: pg=none sqlite=literal',
      '[SCHEMA DRIFT] r25_one.a.dualDefault: pg=<missing> sqlite=present',
      `[SCHEMA DRIFT] r25_one.a.defaultFn: pg=db=none;app=app:now sqlite=db=literal:json:${JSON.stringify(epoch)};app=app:now`,
    ]);
    expect(renderFailures).toEqual([]);
    renderFailures.length = 0;
  });
});

// ---------------------------------------------------------------------------
// Round 25 part 2 — duplicate SQL names that vanish before comparison
// (sol's blocker 2). The CLASS: a DUPLICATE physical name that a
// last-write-wins structure silently collapses BEFORE the gate compares.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-25 duplicate SQL names (#192)', () => {
  const liteTextCol = () => sqliteText('last_login_at');
  /** sol's counterexample, on either dialect: a shadow column declared right
   * BEFORE the original, both with the SQL name `last_login_at`. */
  const shadowed = (dialect: 'pg' | 'sqlite', table = 'r25_dup'): any =>
    dialect === 'pg'
      ? pgTable(table, {
          lastLoginAtShadow: pgText('last_login_at'),
          lastLoginAt: pgText('last_login_at'),
        })
      : sqliteTable(table, {
          lastLoginAtShadow: liteTextCol(),
          lastLoginAt: liteTextCol(),
        });
  const clean = (dialect: 'pg' | 'sqlite', table = 'r25_dup'): any =>
    dialect === 'pg'
      ? pgTable(table, { lastLoginAt: pgText('last_login_at') })
      : sqliteTable(table, { lastLoginAt: liteTextCol() });
  /** The comparator with BOTH table objects, so the JS-property path runs. */
  const compare = (pg: any, lite: any, table = 'r25_dup'): Drift[] => {
    renderFailures.length = 0;
    return comparePair(
      table,
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
  };
  const dupFailure = (table: string, name: string) => ({
    table,
    surface: 'columns',
    reason: `duplicate-column-name:${name}`,
  });

  it('R25.4 (steps 1 + 3): `duplicateColumnNames` names each repeated SQL name once, and ONE raw-array check covers the JS-property duplicate', () => {
    // Step 1 — the detector: sorted, distinct, tolerant of a missing array and
    // of a column without a string name.
    expect(duplicateColumnNames([], 'pg')).toEqual([]);
    expect(duplicateColumnNames(undefined as any, 'pg')).toEqual([]);
    expect(
      duplicateColumnNames(
        [
          { name: 'b' },
          { name: 'a' },
          { name: 'b' },
          { name: 'b' },
          { name: 'a' },
          { name: 7 },
          {},
          null,
        ],
        'pg'
      )
    ).toEqual(['a', 'b']);
    // Step 3 — on REAL builders of both dialects (installed drizzle-orm
    // 0.45.4): the raw `config.columns` array is
    // `Object.values(getTableColumns(table))`, ONE entry per JS property, so
    // two JS properties declaring one SQL name are TWO entries with one name.
    for (const [dialect, readConfig] of [
      ['pg', pgTableConfig],
      ['sqlite', sqliteTableConfig],
    ] as const) {
      const withExtra =
        dialect === 'pg'
          ? pgTable(
              'r25_raw',
              {
                lastLoginAtShadow: pgText('last_login_at'),
                lastLoginAt: pgText('last_login_at'),
              },
              (t) => [pgIndex('r25_raw_idx').on(t.lastLoginAt)]
            )
          : sqliteTable(
              'r25_raw',
              {
                lastLoginAtShadow: liteTextCol(),
                lastLoginAt: liteTextCol(),
              },
              (t) => [sqliteIndex('r25_raw_idx').on(t.lastLoginAt)]
            );
      const cfg = (readConfig as any)(withExtra);
      const byJsKey = Object.values(getTableColumns(withExtra));
      expect(Object.keys(getTableColumns(withExtra)), dialect).toEqual([
        'lastLoginAtShadow',
        'lastLoginAt',
      ]);
      expect(
        cfg.columns.map((c: any) => c.name),
        dialect
      ).toEqual(['last_login_at', 'last_login_at']);
      // The SAME column objects, in the same order — so a check on the raw
      // array is a check on every map built from `getTableColumns`.
      expect(
        cfg.columns.map((c: any, i: number) => c === byJsKey[i]),
        dialect
      ).toEqual([true, true]);
      // The extra-config builder appended an index — never a column.
      expect(cfg.indexes.length, dialect).toBe(1);
      expect(duplicateColumnNames(cfg.columns, dialect), dialect).toEqual([
        'last_login_at',
      ]);
    }
    // Without an explicit SQL name the builder takes the JS property name, so
    // two properties can never share a name.
    expect(
      duplicateColumnNames(
        pgTableConfig(pgTable('r25_plain', { a: pgText(), b: pgText() }))
          .columns,
        'pg'
      )
    ).toEqual([]);
  });

  it("R25.5: sol's counterexample — a PostgreSQL-only duplicate is REJECTED with EXACTLY one NAMED failure (both table objects passed)", () => {
    const pgDup = shadowed('pg');
    const lite = clean('sqlite');
    // The harm: Drizzle's insert builder emits one identifier per insertable
    // JS property (`pg-core/dialect.js:359-362`), so the column is named twice.
    const dialect = new PgDialect() as any;
    const insert: string = dialect.sqlToQuery(
      dialect.buildInsertQuery({
        table: pgDup,
        values: [{ lastLoginAtShadow: 'a', lastLoginAt: 'b' }],
      })
    ).sql;
    expect(insert).toBe(
      'insert into "r25_dup" ("last_login_at", "last_login_at") values ($1, $2)'
    );
    // What the last-write-wins structures below the guard WOULD have kept: ONE
    // SQL-name entry …
    expect(
      new Map(pgTableConfig(pgDup).columns.map((c: any) => [c.name, c])).size
    ).toBe(1);
    // … and an inverted JS-property map holding only the LATER `lastLoginAt`.
    const inverted = new Map(
      Object.entries(getTableColumns(pgDup)).map(
        ([jsKey, c]: [string, any]) => [c.name, jsKey]
      )
    );
    expect([...inverted]).toEqual([['last_login_at', 'lastLoginAt']]);
    // The comparator. EXACTLY one failure: nothing for the sqlite side.
    const drifts = compare(pgDup, lite);
    expect(renderFailures).toEqual([dupFailure('r25_dup', 'last_login_at')]);
    // R19.7's naming — the string the live fail-closed control prints.
    expect(
      renderFailures.map((f) => `${f.table}.${f.surface}:${f.reason}`)
    ).toEqual(['r25_dup.columns:duplicate-column-name:last_login_at']);
    // The pair is REJECTED: no column is compared on a collapsed map.
    expect(drifts).toEqual([]);
    renderFailures.length = 0;
  });

  it('R25.5: the variants — SQLite-only, both sides (two failures), two names (one reason), a clean pair (none)', () => {
    // SQLite-only: the same NAMED failure, on the sqlite side alone.
    compare(clean('pg'), shadowed('sqlite'));
    expect(renderFailures).toEqual([dupFailure('r25_dup', 'last_login_at')]);
    // Both sides, different names: BOTH arrays are checked before anything is
    // returned — one failure per dialect, pg first.
    compare(
      pgTable('r25_dup', {
        emailShadow: pgText('email'),
        email: pgText('email'),
      }),
      shadowed('sqlite')
    );
    expect(renderFailures).toEqual([
      dupFailure('r25_dup', 'email'),
      dupFailure('r25_dup', 'last_login_at'),
    ]);
    // Both sides, the SAME name: two failures, never one.
    compare(shadowed('pg'), shadowed('sqlite'));
    expect(renderFailures).toEqual([
      dupFailure('r25_dup', 'last_login_at'),
      dupFailure('r25_dup', 'last_login_at'),
    ]);
    // Two duplicated names on one side: ONE failure, sorted, comma-joined.
    compare(
      pgTable('r25_two', {
        aShadow: pgText('b'),
        a: pgText('b'),
        bShadow: pgText('a'),
        b: pgText('a'),
      }),
      clean('sqlite', 'r25_two'),
      'r25_two'
    );
    expect(renderFailures).toEqual([dupFailure('r25_two', 'a,b')]);
    // A clean pair: no such failure — and here no failure at all.
    compare(clean('pg'), clean('sqlite'));
    expect(renderFailures).toEqual([]);
    renderFailures.length = 0;
  });

  it("R25.5: sol's counterexample on the LIVE `users` pair is fatal through R19.7", () => {
    // No `src/**` edit: a shadow column is spliced into the live table's
    // `Symbol.Columns` right before `lastLoginAt` (as in the counterexample)
    // and removed again in `finally` — the in-place technique of R25.2.
    const pair = realPairs().get('users')!;
    const SYMBOL = (Table as any).Symbol.Columns;
    const original = (pair.pg as any)[SYMBOL];
    const before = collectRealDrifts().map((d) => d.line);
    expect(before.some((line) => line.includes(' users.'))).toBe(true);
    const shadow = (pgText('last_login_at') as any).build(pair.pg);
    const withShadow: Record<string, unknown> = {};
    for (const [jsKey, col] of Object.entries(original)) {
      if (jsKey === 'lastLoginAt') withShadow.lastLoginAtShadow = shadow;
      withShadow[jsKey] = col;
    }
    try {
      (pair.pg as any)[SYMBOL] = withShadow;
      // The raw array now carries the SQL name twice — exactly what a real
      // `lastLoginAtShadow: pgText('last_login_at')` in `users.ts` produces.
      expect(
        duplicateColumnNames(pgTableConfig(pair.pg).columns, 'pg')
      ).toEqual(['last_login_at']);
      // (1) NAMED, under the exact string R19.7 fails with.
      renderFailures.length = 0;
      const drifts = collectRealDrifts();
      expect(renderFailures).toEqual([
        {
          table: 'users',
          surface: 'columns',
          reason: 'duplicate-column-name:last_login_at',
        },
      ]);
      expect(
        renderFailures.map((f) => `${f.table}.${f.surface}:${f.reason}`)
      ).toEqual(['users.columns:duplicate-column-name:last_login_at']);
      // (2) `users` is REJECTED: the pair contributes NO drift, so the pinned
      // drift lines shrink as well (the count pin fails too).
      expect(
        drifts.filter((d) => d.key.startsWith('users.')).map((d) => d.key)
      ).toEqual([]);
      // (3) Both membership pins REFUSE the collapsed array (step 4).
      expect(() => observedTypePairMembership()).toThrow(
        'duplicate-column-name:last_login_at (pg table users)'
      );
      expect(() => observedDefaultGenerators()).toThrow(
        'duplicate-column-name:last_login_at (pg table users)'
      );
    } finally {
      (pair.pg as any)[SYMBOL] = original;
      renderFailures.length = 0;
    }
    // After the restore the live drift list is byte-identical and nothing fails.
    expect(collectRealDrifts().map((d) => d.line)).toEqual(before);
    expect(renderFailures).toEqual([]);
  });

  it('R25.5: both membership helpers THROW for a duplicate on either dialect and do not for a clean pair', () => {
    type Pairs = Map<string, { pg: any; sqlite: any }>;
    const source = (pg: any, sqlite: any): Pairs =>
      new Map([['r25_pin', { pg, sqlite }]]);
    // Clean: both pins compute normally …
    expect(
      observedTypePairMembership(source(clean('pg'), clean('sqlite')))
    ).toEqual(['PgText <=> SQLiteText|r25_pin.last_login_at']);
    expect(
      observedDefaultGenerators(source(clean('pg'), clean('sqlite')))
    ).toEqual([]);
    // … as they do on the LIVE source (the default): no pin moved.
    expect(observedTypePairMembership().length).toBe(302);
    expect(observedDefaultGenerators().length).toBe(24);
    const pins: ReadonlyArray<[string, (s: Pairs) => number]> = [
      [
        'observedTypePairMembership',
        (s) => observedTypePairMembership(s).length,
      ],
      ['observedDefaultGenerators', (s) => observedDefaultGenerators(s).length],
    ];
    for (const [label, run] of pins) {
      // A pg duplicate (the mapped, last-write-wins side) …
      expect(() => run(source(shadowed('pg'), clean('sqlite'))), label).toThrow(
        'duplicate-column-name:last_login_at (pg table r25_pin)'
      );
      // … and a sqlite duplicate (the enumerated side).
      expect(() => run(source(clean('pg'), shadowed('sqlite'))), label).toThrow(
        'duplicate-column-name:last_login_at (sqlite table r25_pin)'
      );
    }
    // The pin-DIFF maps refuse a repeated key too (the R25.5 sweep). A plain
    // `new Map` keeps only the LAST entry, so an earlier DIFFERING entry for
    // the same column would vanish and the diff would report nothing.
    const member = observedTypePairMembership(
      source(clean('pg'), clean('sqlite'))
    )[0];
    const key = 'r25_pin.last_login_at';
    expect(() => diffTypePairMembership([member, member], [member])).toThrow(
      `duplicate EXPECTED type-pair pin key: ${key}`
    );
    expect(() => diffTypePairMembership([member], [member, member])).toThrow(
      `duplicate observed type-pair membership key: ${key}`
    );
    const gen = EXPECTED_DEFAULT_GENERATORS[0];
    expect(() => diffDefaultGenerators([gen, gen], [gen])).toThrow(
      `duplicate EXPECTED default-generator pin key: ${gen.col}`
    );
    expect(() => diffDefaultGenerators([gen], [gen, gen])).toThrow(
      `duplicate observed default generators key: ${gen.col}`
    );
    // Unique keys still diff exactly as before.
    expect(diffTypePairMembership([member], [member])).toEqual([]);
    expect(diffDefaultGenerators([gen], [gen])).toEqual([]);
  });

  it('R25.4 step 5: the LIVE duplicate-table-name and column-name censuses are EMPTY, and the census reports same-dialect same-name tables only', () => {
    // LIVE — 50 exported `Table` objects: no two of ONE dialect share a SQL
    // name, and no table of either dialect has a duplicate column name.
    const all = collectSchemaTables();
    expect(all.size).toBe(50);
    expect(liveDuplicateTableNameOffenders()).toEqual([]);
    const columnOffenders: string[] = [];
    for (const [dialect, brand, readConfig] of [
      ['pg', PgTable, pgTableConfig],
      ['sqlite', SQLiteTable, sqliteTableConfig],
    ] as const) {
      for (const t of all) {
        if (!safeIs(t, brand)) continue;
        const dups = duplicateColumnNames(
          (readConfig as any)(t).columns,
          dialect
        );
        if (dups.length > 0) {
          columnOffenders.push(
            `${dialect}.${getTableName(t as any)}:${dups.join(',')}`
          );
        }
      }
    }
    expect(columnOffenders).toEqual([]);
    // The NULL-ordering census builds the same name-keyed `colByName` map: it
    // refuses a duplicate too, rather than read the wrong column's nullability.
    expect(() => liveNullsOrderingOffenders(new Set([shadowed('pg')]))).toThrow(
      'duplicate-column-name:last_login_at (pg table r25_dup)'
    );
    // Same dialect, same name: TWO DISTINCT objects are one offender per name.
    const pgFilesA = pgTable('files', { id: pgInteger('id') });
    const pgFilesB = pgTable('files', { id: pgInteger('id').primaryKey() });
    const liteFilesA = sqliteTable('files', { id: sqliteInteger('id') });
    const liteFilesB = sqliteTable('files', {
      id: sqliteInteger('id').primaryKey(),
    });
    expect(liveDuplicateTableNameOffenders([pgFilesA, pgFilesB])).toEqual([
      'pg.files',
    ]);
    expect(liveDuplicateTableNameOffenders([liteFilesA, liteFilesB])).toEqual([
      'sqlite.files',
    ]);
    expect(
      liveDuplicateTableNameOffenders([
        pgFilesA,
        pgFilesB,
        liteFilesA,
        liteFilesB,
      ])
    ).toEqual(['pg.files', 'sqlite.files']);
    // A pg table and a sqlite table that share a SQL name are the two halves
    // of a pair — NOT duplicates of each other.
    expect(liveDuplicateTableNameOffenders([pgFilesA, liteFilesA])).toEqual([]);
    // The SAME object listed twice is ONE table (distinct objects only).
    expect(
      liveDuplicateTableNameOffenders([pgFilesA, pgFilesA, liteFilesA])
    ).toEqual([]);
    // A pg SQL name is SCHEMA-QUALIFIED: `other.files` is a second name …
    const otherFiles = pgSchema('other').table('files', {
      id: pgInteger('id'),
    });
    expect(liveDuplicateTableNameOffenders([pgFilesA, otherFiles])).toEqual([]);
    // … and two of the SAME qualified name are still an offender.
    expect(
      liveDuplicateTableNameOffenders([
        otherFiles,
        pgSchema('other').table('files', { id: pgInteger('id') }),
      ])
    ).toEqual(['pg.other.files']);
    // The key is FRAMED: schema `a.b` + table `c` is NOT schema `a` + table
    // `b.c` (the R23.11 rule for `getTableUniqueName`).
    expect(
      liveDuplicateTableNameOffenders([
        pgSchema('a.b').table('c', { id: pgInteger('id') }),
        pgSchema('a').table('b.c', { id: pgInteger('id') }),
      ])
    ).toEqual([]);
    // The live registry is unchanged.
    expect(liveDuplicateTableNameOffenders()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Round 25 part 3 — duplicate CONSTRAINT / INDEX names (#192): the rest of the
// duplicate-name class of part 2, in the five identity Sets. The two namespaces
// and every source the Sets fold in are listed at `duplicateMemberNames`.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-25 duplicate constraint and index names (#192)', () => {
  type Dialect = 'pg' | 'sqlite';
  type Member =
    | 'uniqueConstraint'
    | 'foreignKey'
    | 'check'
    | 'primaryKey'
    | 'index'
    | 'uniqueIndex';
  const T = 'r25_names';
  const target: Record<Dialect, any> = {
    pg: pgTable(`${T}_tgt`, { id: pgText('id') }),
    sqlite: sqliteTable(`${T}_tgt`, { id: sqliteText('id') }),
  };
  /** The extra-config builders of one dialect. */
  const builders = (dialect: Dialect): Record<string, any> =>
    dialect === 'pg'
      ? {
          unique: pgUnique,
          foreignKey: pgForeignKey,
          check: pgCheck,
          primaryKey: pgPrimaryKey,
          index: pgIndex,
          uniqueIndex: pgUniqueIndex,
        }
      : {
          unique: sqliteUnique,
          foreignKey: sqliteForeignKey,
          check: sqliteCheck,
          primaryKey: sqlitePrimaryKey,
          index: sqliteIndex,
          uniqueIndex: sqliteUniqueIndex,
        };
  /** One extra-config member of `kind`, named `name`. */
  const member = (
    kind: Member,
    dialect: Dialect,
    t: any,
    name: string
  ): any => {
    const b = builders(dialect);
    switch (kind) {
      case 'uniqueConstraint':
        return b.unique(name).on(t.a);
      case 'foreignKey':
        return b.foreignKey({
          columns: [t.a],
          foreignColumns: [target[dialect].id],
          name,
        });
      case 'check':
        return b.check(name, sql`${t.a} <> ''`);
      case 'primaryKey':
        return b.primaryKey({ columns: [t.a, t.b], name });
      case 'index':
        return b.index(name).on(t.a);
      case 'uniqueIndex':
        return b.uniqueIndex(name).on(t.a);
    }
  };
  /** A clean `T` table of one dialect. */
  const clean = (dialect: Dialect): any =>
    dialect === 'pg'
      ? pgTable(T, { a: pgText('a'), b: pgText('b') })
      : sqliteTable(T, { a: sqliteText('a'), b: sqliteText('b') });
  /** A `T` table of one dialect whose extra config is `extra(t)`. */
  const withExtra = (dialect: Dialect, extra: (t: any) => any[]): any =>
    dialect === 'pg'
      ? pgTable(T, { a: pgText('a'), b: pgText('b') }, extra)
      : sqliteTable(T, { a: sqliteText('a'), b: sqliteText('b') }, extra);
  /** `kind` declared ONCE, or TWICE as the SAME builder object. */
  const declared = (
    kind: Member,
    dialect: Dialect,
    times: 1 | 2,
    name = 'r25_dup'
  ): any =>
    withExtra(dialect, (t) => {
      const once = member(kind, dialect, t, name);
      return times === 1 ? [once] : [once, once];
    });
  /** The identity Set `kind` is folded into — the strings the Set computes. */
  const identities = (kind: Member, cfg: any): Set<string> =>
    kind === 'foreignKey'
      ? foreignKeys(cfg)
      : kind === 'check'
        ? checkKeys(cfg)
        : kind === 'primaryKey'
          ? primaryKeyKeys(cfg)
          : kind === 'index'
            ? nonUniqueIndexes(cfg)
            : uniqueKeys(cfg);
  const readConfig = (dialect: Dialect, table: any): any =>
    dialect === 'pg' ? pgTableConfig(table) : sqliteTableConfig(table);
  const compare = (pg: any, lite: any): Drift[] => {
    renderFailures.length = 0;
    return comparePair(
      T,
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
  };
  const failure = (surface: string, reason: string): SqlFailure => ({
    table: T,
    surface,
    reason,
  });
  const cDup = (names: string) =>
    failure('constraints', `duplicate-constraint-name:${names}`);
  const iDup = (names: string) =>
    failure('indexes', `duplicate-index-name:${names}`);
  const unnamedDup = (kind: string, surface: 'constraints' | 'indexes') =>
    failure(surface, `duplicate-unnamed-constraint:${kind}`);
  /** R19.7's naming — the string the live fail-closed control prints. */
  const printed = (): string[] =>
    renderFailures.map((f) => `${f.table}.${f.surface}:${f.reason}`);

  it('R25.9: for each kind, the same entry twice on the pg side only — EXACTLY the named failures, none for sqlite, and the pair REJECTED', () => {
    // A unique constraint and a composite primary key are in BOTH namespaces
    // (PostgreSQL creates an index under the constraint's own name), so a
    // repeated one is reported twice — once per namespace.
    const rows: ReadonlyArray<[Member, SqlFailure[]]> = [
      ['uniqueConstraint', [cDup('r25_dup'), iDup('r25_dup')]],
      ['foreignKey', [cDup('r25_dup')]],
      ['check', [cDup('r25_dup')]],
      ['primaryKey', [cDup('r25_dup'), iDup('r25_dup')]],
      ['index', [iDup('r25_dup')]],
      ['uniqueIndex', [iDup('r25_dup')]],
    ];
    for (const [kind, expected] of rows) {
      // The sqlite side declares the SAME entry once: it is clean, so any
      // failure beyond `expected` would be its.
      const pgTwice = declared(kind, 'pg', 2);
      const liteOnce = declared(kind, 'sqlite', 1);
      const drifts = compare(pgTwice, liteOnce);
      expect(renderFailures, kind).toEqual(expected);
      expect(printed(), kind).toEqual(
        expected.map((f) => `${f.table}.${f.surface}:${f.reason}`)
      );
      // REJECTED: no identity Set is built from the duplicated list.
      expect(drifts, kind).toEqual([]);
      // The blind spot this closes: the two identical pg entries collapse into
      // ONE Set member, equal to the sqlite side's single entry — without the
      // guard the pair compares EQUAL.
      const pgIds = identities(kind, pgTableConfig(pgTwice));
      expect(pgIds.size, kind).toBe(1);
      expect([...pgIds], kind).toEqual([
        ...identities(kind, sqliteTableConfig(liteOnce)),
      ]);
    }
    renderFailures.length = 0;
  });

  it('R25.9: the variants — SQLite-only, both sides (two failures), every case of both dialects before anything is returned, two names (one reason), a clean pair (none)', () => {
    // SQLite-only. SQLite itself silently accepts a repeated constraint name
    // (3.54.1, run for real) — the gate does not: the PostgreSQL half of the
    // ONE logical schema cannot be created.
    compare(clean('pg'), declared('check', 'sqlite', 2, 'dup_check'));
    expect(renderFailures).toEqual([cDup('dup_check')]);
    // Both sides, the same entry: TWO failures, never one — pg first.
    compare(
      declared('foreignKey', 'pg', 2, 'fk_a'),
      declared('foreignKey', 'sqlite', 2, 'fk_a')
    );
    expect(renderFailures).toEqual([cDup('fk_a'), cDup('fk_a')]);
    // Both sides, different duplicates: pg is reported in full (namespace C,
    // then I, then the unnamed case) before sqlite is.
    compare(
      withExtra('pg', (t) => [
        member('index', 'pg', t, 'pg_idx'),
        member('index', 'pg', t, 'pg_idx'),
        member('foreignKey', 'pg', t, 'pg_fk'),
        member('foreignKey', 'pg', t, 'pg_fk'),
        (pgIndex as any)().on(t.b),
        (pgIndex as any)().on(t.b),
      ]),
      withExtra('sqlite', (t) => [
        member('check', 'sqlite', t, 'lite_check'),
        member('check', 'sqlite', t, 'lite_check'),
        member('uniqueIndex', 'sqlite', t, 'lite_uidx'),
        member('uniqueIndex', 'sqlite', t, 'lite_uidx'),
      ])
    );
    expect(renderFailures).toEqual([
      cDup('pg_fk'),
      iDup('pg_idx'),
      unnamedDup('index', 'indexes'),
      cDup('lite_check'),
      iDup('lite_uidx'),
    ]);
    // Two duplicated names in ONE namespace on one side: ONE failure, sorted,
    // comma-joined.
    compare(
      withExtra('pg', (t) => [
        pgIndex('b_idx').on(t.a),
        pgIndex('b_idx').on(t.b),
        pgIndex('a_idx').on(t.a),
        pgIndex('a_idx').on(t.b),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([iDup('a_idx,b_idx')]);
    // The same name THREE times is listed once.
    compare(
      withExtra('pg', (t) => {
        const once = member('check', 'pg', t, 'thrice');
        return [once, once, once];
      }),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([cDup('thrice')]);
    // A clean pair: no such failure — and here no failure at all.
    const drifts = compare(clean('pg'), clean('sqlite'));
    expect(renderFailures).toEqual([]);
    expect(drifts).toEqual([]);
    renderFailures.length = 0;
  });

  it('R25.9: a pair with BOTH a duplicate column name and a duplicate index name reports both — the column guard does not hide the constraint / index one', () => {
    // sol's counterexample shape (R25.5) plus a repeated index name. The column
    // guard rejects the pair and returns first; the index duplicate was already
    // recorded, so one run names both defects.
    const drifts = compare(
      pgTable(T, { aShadow: pgText('a'), a: pgText('a') }, (t) => [
        pgIndex('dup_idx').on(t.a),
        pgIndex('dup_idx').on(t.aShadow),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([
      iDup('dup_idx'),
      { table: T, surface: 'columns', reason: 'duplicate-column-name:a' },
    ]);
    // Rejected by the column guard: no drift at all.
    expect(drifts).toEqual([]);
    renderFailures.length = 0;
  });

  it('R25.9: two DIFFERENT things in ONE namespace with one name are a duplicate, whatever their definitions', () => {
    // A unique constraint and a plain index named alike (I). The C namespace
    // holds the name once.
    compare(
      withExtra('pg', (t) => [
        pgUnique('same').on(t.a),
        pgIndex('same').on(t.b),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([iDup('same')]);
    // A composite primary key and a plain index named alike (I).
    compare(
      withExtra('pg', (t) => [
        member('primaryKey', 'pg', t, 'same'),
        member('index', 'pg', t, 'same'),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([iDup('same')]);
    // A foreign key and a CHECK named alike (C).
    compare(
      withExtra('pg', (t) => [
        member('foreignKey', 'pg', t, 'same'),
        member('check', 'pg', t, 'same'),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([cDup('same')]);
    // A composite primary key and a CHECK named alike (C only — a CHECK
    // creates no index).
    compare(
      withExtra('pg', (t) => [
        member('primaryKey', 'pg', t, 'same'),
        member('check', 'pg', t, 'same'),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([cDup('same')]);
    // The first cross-kind duplicate, on the sqlite side.
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [
        sqliteUnique('same').on(t.a),
        sqliteIndex('same').on(t.b),
      ])
    );
    expect(renderFailures).toEqual([iDup('same')]);
    // Two same-named constraints with DIFFERENT definitions: a name used twice
    // is a duplicate whatever the definitions, on either dialect.
    for (const dialect of ['pg', 'sqlite'] as const) {
      const differ = withExtra(dialect, (t) => [
        builders(dialect).foreignKey({
          columns: [t.a],
          foreignColumns: [target[dialect].id],
          name: 'fk_same',
        }),
        builders(dialect).foreignKey({
          columns: [t.b],
          foreignColumns: [target[dialect].id],
          name: 'fk_same',
        }),
      ]);
      const drifts = compare(
        dialect === 'pg' ? differ : clean('pg'),
        dialect === 'sqlite' ? differ : clean('sqlite')
      );
      expect(renderFailures, dialect).toEqual([cDup('fk_same')]);
      expect(drifts, dialect).toEqual([]);
    }
    // Different names: not a duplicate, whatever the definitions.
    compare(
      withExtra('pg', (t) => [
        pgForeignKey({
          columns: [t.a],
          foreignColumns: [target.pg.id],
          name: 'fk_a',
        }),
        pgForeignKey({
          columns: [t.b],
          foreignColumns: [target.pg.id],
          name: 'fk_b',
        }),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([]);
    renderFailures.length = 0;
  });

  it('R25.9: NOT reported — a plain index and a CHECK that share a name (neither namespace holds it twice); the pair is compared as before', () => {
    const shared = (dialect: Dialect): any =>
      withExtra(dialect, (t) => [
        builders(dialect).index('shared').on(t.a),
        builders(dialect).check('shared', sql`${t.a} <> ''`),
      ]);
    // One-sided: NOT rejected — both entries surface as ordinary presence
    // drifts, each under its own Set.
    const drifts = compare(shared('pg'), clean('sqlite'));
    expect(renderFailures).toEqual([]);
    expect(
      drifts
        .map((d) => {
          const surface = d.key.split('.')[1];
          const name = unframeParts(d.key.slice(`${T}.${surface}.`.length))[0];
          return [
            surface,
            name,
            d.line.endsWith(': pg=present sqlite=<missing>'),
          ];
        })
        .sort()
    ).toEqual([
      ['check', 'shared', true],
      ['index', 'shared', true],
    ]);
    // Both sides: equal Sets, no drift, no failure.
    expect(compare(shared('pg'), shared('sqlite'))).toEqual([]);
    expect(renderFailures).toEqual([]);
    // Positive control in the same test, so a disabled guard fails it: the
    // same CHECK against a FOREIGN KEY of that name IS reported.
    compare(
      withExtra('pg', (t) => [
        member('check', 'pg', t, 'shared'),
        member('foreignKey', 'pg', t, 'shared'),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([cDup('shared')]);
    renderFailures.length = 0;
  });

  it('R25.9: the Set logic is UNCHANGED — two same-named entries whose definitions differ are two identities; identical ones collapse', () => {
    const single = (dialect: Dialect): any =>
      withExtra(dialect, (t) => [
        builders(dialect).foreignKey({
          columns: [t.a],
          foreignColumns: [target[dialect].id],
          name: 'fk_same',
        }),
      ]);
    const differ = (dialect: Dialect): any =>
      withExtra(dialect, (t) => [
        builders(dialect).foreignKey({
          columns: [t.a],
          foreignColumns: [target[dialect].id],
          name: 'fk_same',
        }),
        builders(dialect).foreignKey({
          columns: [t.b],
          foreignColumns: [target[dialect].id],
          name: 'fk_same',
        }),
      ]);
    const pgIds = foreignKeys(pgTableConfig(differ('pg')));
    // DIFFERENT definitions: NOT collapsed — two identities under the one name.
    expect([...pgIds].map((id) => unframeParts(id)[0])).toEqual([
      'fk_same',
      'fk_same',
    ]);
    // What the comparator does with them, as it does today: against a side
    // that declares ONE of the two, ONE `fk` drift (pg=present,
    // sqlite=<missing>) …
    const liteIds = foreignKeys(sqliteTableConfig(single('sqlite')));
    expect(liteIds.size).toBe(1);
    const oneSided: Drift[] = [];
    compareSet(T, 'fk', pgIds, liteIds, oneSided);
    expect(oneSided).toHaveLength(1);
    expect(oneSided[0].line.endsWith(': pg=present sqlite=<missing>')).toBe(
      true
    );
    // … and the same two on both sides: EQUAL Sets, no drift at all.
    const bothSided: Drift[] = [];
    compareSet(
      T,
      'fk',
      pgIds,
      foreignKeys(sqliteTableConfig(differ('sqlite'))),
      bothSided
    );
    expect(bothSided).toEqual([]);
    // IDENTICAL entries collapse into ONE identity — the blind spot of R25.9.
    expect(
      foreignKeys(pgTableConfig(declared('foreignKey', 'pg', 2, 'fk_same')))
        .size
    ).toBe(1);
    // Through `comparePair` the pair is REJECTED before those Sets are built,
    // so the one-sided pair now yields the NAMED failure INSTEAD of that
    // drift — and nothing else.
    expect(compare(differ('pg'), single('sqlite'))).toEqual([]);
    expect(renderFailures).toEqual([cDup('fk_same')]);
    // The COLUMN surfaces are still compared for a rejected pair — only the
    // identity Sets are skipped.
    const rejected = compare(
      pgTable(T, { a: pgText('a').notNull() }, (t) => {
        const once = pgCheck('dup_check', sql`${t.a} <> ''`);
        return [once, once];
      }),
      sqliteTable(T, { a: sqliteText('a') })
    );
    expect(rejected.map((d) => d.line)).toEqual([
      '[SCHEMA DRIFT] r25_names.a.notNull: pg=true sqlite=false',
    ]);
    expect(renderFailures).toEqual([cDup('dup_check')]);
    renderFailures.length = 0;
  });

  it('R25.9: an unnamed pair — two identical unnamed indexes on one table are reported; an unnamed entry joins neither namespace', () => {
    // `index()` with no name is type-legal on PostgreSQL (`index(name?: string)`)
    // and drizzle-kit derives the name from the table later — so both would be
    // named alike: one physical index name, twice.
    const unnamedPair = (
      dialect: Dialect,
      unique: boolean,
      column: 'a' | 'b'
    ): any =>
      withExtra(dialect, (t) => {
        const build = () =>
          (
            (unique
              ? builders(dialect).uniqueIndex
              : builders(dialect).index) as any
          )().on(t[column]);
        return [build(), build()];
      });
    // Plain and unique, on either dialect (the sqlite name is required by
    // type, so that side needs a cast).
    for (const [dialect, unique, kind] of [
      ['pg', false, 'index'],
      ['pg', true, 'uniqueIndex'],
      ['sqlite', false, 'index'],
      ['sqlite', true, 'uniqueIndex'],
    ] as const) {
      const pair = unnamedPair(dialect, unique, 'a');
      const cfg = readConfig(dialect, pair);
      expect(
        cfg.indexes.map((i: any) => i.config.name),
        `${dialect}.${kind}`
      ).toEqual([undefined, undefined]);
      const drifts = compare(
        dialect === 'pg' ? pair : clean('pg'),
        dialect === 'sqlite' ? pair : clean('sqlite')
      );
      expect(renderFailures, kind).toEqual([unnamedDup(kind, 'indexes')]);
      expect(drifts, kind).toEqual([]);
      // The blind spot: the two collapse into ONE Set member.
      expect(identities(kind, cfg).size, kind).toBe(1);
    }
    // NOT a duplicate: two unnamed indexes over DIFFERENT columns.
    compare(
      withExtra('pg', (t) => [
        (pgIndex as any)().on(t.a),
        (pgIndex as any)().on(t.b),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([]);
    // NOT a duplicate: an unnamed entry does not join namespace I, so a NAMED
    // index cannot collide with it here.
    compare(
      withExtra('pg', (t) => [
        (pgIndex as any)().on(t.a),
        pgIndex('named_idx').on(t.a),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([]);
    renderFailures.length = 0;
  });

  it('R25.9: the unnamed pre-check records NOTHING, and never calls two different broken expressions one duplicate', () => {
    // Two unnamed indexes over two DIFFERENT unrenderable expressions (the
    // R19.8 shape: a plain object inside a SQL template).
    const broken = withExtra('pg', (t) => [
      (pgIndex as any)().on(sql`lower(${{ nope: true }})`),
      (pgIndex as any)().on(sql`upper(${{ other: true }})`),
    ]);
    // What the Set comparison records ON ITS OWN: one failure per broken
    // expression, on the `index` surface.
    renderCtx = { table: T, surface: 'index' };
    renderFailures.length = 0;
    nonUniqueIndexes(pgTableConfig(broken));
    const own = [...renderFailures];
    expect(own).toEqual([
      { table: T, surface: 'index', reason: 'unsupported' },
      { table: T, surface: 'index', reason: 'unsupported' },
    ]);
    // The comparator records exactly the same two: the pre-check ADDED none …
    const drifts = compare(broken, clean('sqlite'));
    expect(renderFailures).toEqual(own);
    // … and removed none. The pair is NOT rejected, so its Set is still
    // compared: ONE drift — the two broken identities collapse on the shared
    // marker, exactly as without the guard.
    expect(drifts).toHaveLength(1);
    expect(drifts[0].key.startsWith(`${T}.index.`)).toBe(true);
    // Positive control in the same test, so a disabled guard fails it: an
    // unnamed pair with a renderable identity is reported.
    compare(
      withExtra('pg', (t) => [
        (pgIndex as any)().on(t.a),
        (pgIndex as any)().on(t.a),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([unnamedDup('index', 'indexes')]);
    renderFailures.length = 0;
  });

  it('R25.9: EVERY source the Sets fold in is a member — column-level `.unique()` (C and I on pg, I on sqlite), composite primary key (C and I on pg, none on sqlite), column-level `references()` (C)', () => {
    // The column-level `.unique()`: one explicit name on two columns → both
    // namespaces on pg. On SQLite drizzle-kit writes that name
    // `CREATE UNIQUE INDEX` — an INDEX name and nothing else — so ONE failure
    // there (Round 26, part 2 / R26.5; until then this line expected the two
    // pg failures).
    const columnUnique = (dialect: Dialect): any =>
      dialect === 'pg'
        ? pgTable(T, {
            a: pgText('a').unique('dup_unique'),
            b: pgText('b').unique('dup_unique'),
          })
        : sqliteTable(T, {
            a: sqliteText('a').unique('dup_unique'),
            b: sqliteText('b').unique('dup_unique'),
          });
    compare(columnUnique('pg'), clean('sqlite'));
    expect(renderFailures).toEqual([cDup('dup_unique'), iDup('dup_unique')]);
    compare(clean('pg'), columnUnique('sqlite'));
    expect(renderFailures).toEqual([iDup('dup_unique')]);
    // A column-level `.unique()` and a plain index named alike: I only.
    compare(
      pgTable(T, { a: pgText('a').unique('same'), b: pgText('b') }, (t) => [
        pgIndex('same').on(t.b),
      ]),
      clean('sqlite')
    );
    expect(renderFailures).toEqual([iDup('same')]);
    // The column-level `references()` FK is folded in under the name
    // drizzle-orm derives for it — the SAME name the FK identity carries, on
    // both dialects.
    const derived = `${T}_a_${T}_tgt_id_fk`;
    const inline = (dialect: Dialect): any =>
      dialect === 'pg'
        ? pgTable(
            T,
            {
              a: pgText('a').references(() => target.pg.id),
              b: pgText('b'),
            },
            (t) => [
              pgForeignKey({
                columns: [t.b],
                foreignColumns: [target.pg.id],
                name: derived,
              }),
            ]
          )
        : sqliteTable(
            T,
            {
              a: sqliteText('a').references(() => target.sqlite.id),
              b: sqliteText('b'),
            },
            (t) => [
              sqliteForeignKey({
                columns: [t.b],
                foreignColumns: [target.sqlite.id],
                name: derived,
              }),
            ]
          );
    for (const dialect of ['pg', 'sqlite'] as const) {
      expect(
        [...foreignKeys(readConfig(dialect, inline(dialect)))].map(
          (id) => unframeParts(id)[0]
        ),
        dialect
      ).toEqual([derived, derived]);
      const drifts = compare(
        dialect === 'pg' ? inline('pg') : clean('pg'),
        dialect === 'sqlite' ? inline('sqlite') : clean('sqlite')
      );
      expect(renderFailures, dialect).toEqual([cDup(derived)]);
      expect(drifts, dialect).toEqual([]);
    }
    // Two inline `references()` on two columns carry two DIFFERENT derived
    // names: not a duplicate.
    const twoInline = pgTable(T, {
      a: pgText('a').references(() => target.pg.id),
      b: pgText('b').references(() => target.pg.id),
    });
    expect(
      [...foreignKeys(pgTableConfig(twoInline))].map(
        (id) => unframeParts(id)[0]
      )
    ).toEqual([`${T}_a_${T}_tgt_id_fk`, `${T}_b_${T}_tgt_id_fk`]);
    renderFailures.length = 0;
  });

  it('R25.9: LIVE — no table of either dialect has a duplicate constraint / index name, and one spliced into the live `themes` pair is fatal through R19.7', () => {
    // Every exported table, both dialects, all three cases: clean.
    const offenders: string[] = [];
    for (const [dialect, brand, read] of [
      ['pg', PgTable, pgTableConfig],
      ['sqlite', SQLiteTable, sqliteTableConfig],
    ] as const) {
      for (const t of collectSchemaTables()) {
        if (!safeIs(t, brand)) continue;
        const dups = duplicateMemberNames((read as any)(t), dialect);
        if (
          dups.constraints.length + dups.indexes.length + dups.unnamed.length >
          0
        ) {
          offenders.push(
            `${dialect}.${getTableName(t as any)}:${JSON.stringify(dups)}`
          );
        }
      }
    }
    expect(offenders).toEqual([]);
    // No `src/**` edit: a second index named like a real one is appended to
    // the live pg table's extra-config builder and removed again in `finally`
    // — the in-place technique of R25.2 / R25.5. `themes` carries the four
    // pinned `themes.indexes` lines, so the REJECTION is visible too.
    const pair = realPairs().get('themes')!;
    const SYMBOL = (PgTable as any).Symbol.ExtraConfigBuilder;
    const original = (pair.pg as any)[SYMBOL];
    expect(
      pgTableConfig(pair.pg).indexes.map((i: any) => i.config.name)
    ).toContain('idx_themes_active');
    // A live extra-config builder answers with an array OR a keyed object
    // (`getTableConfig` accepts both): unwrap either, then append.
    const spliced = (t: any): any[] => {
      const extra = original(t);
      return [
        ...(Array.isArray(extra) ? extra : Object.values(extra)),
        pgIndex('idx_themes_active').on(t.name),
      ];
    };
    const pinned = (lines: string[]): string[] =>
      lines.filter((line) => line.startsWith('[SCHEMA DRIFT] themes.index.'));
    const rest = (lines: string[]): string[] =>
      lines.filter((line) => !line.startsWith('[SCHEMA DRIFT] themes.index.'));
    const before = collectRealDrifts().map((d) => d.line);
    expect(pinned(before)).toHaveLength(4);
    try {
      (pair.pg as any)[SYMBOL] = spliced;
      // (1) NAMED, under the exact string R19.7 fails with.
      renderFailures.length = 0;
      const after = collectRealDrifts().map((d) => d.line);
      expect(renderFailures).toEqual([
        {
          table: 'themes',
          surface: 'indexes',
          reason: 'duplicate-index-name:idx_themes_active',
        },
      ]);
      expect(printed()).toEqual([
        'themes.indexes:duplicate-index-name:idx_themes_active',
      ]);
      // (2) REJECTED: `themes` contributes no identity-Set drift, so its four
      // pinned index lines shrink (the count pin fails too) …
      expect(pinned(after)).toEqual([]);
      // … while every other drift line is byte-identical.
      expect(rest(after)).toEqual(rest(before));
    } finally {
      (pair.pg as any)[SYMBOL] = original;
      renderFailures.length = 0;
    }
    // After the restore the live drift list is byte-identical and nothing fails.
    expect(collectRealDrifts().map((d) => d.line)).toEqual(before);
    expect(renderFailures).toEqual([]);
  });

  it('R25.9: the cross-table index-name census — LIVE is [], and it reports same-dialect same-schema tables only', () => {
    // LIVE — 50 exported `Table` objects: no index name is used by two of ONE
    // dialect.
    expect(collectSchemaTables().size).toBe(50);
    expect(liveDuplicateIndexNameOffenders()).toEqual([]);
    const a = pgTable('r25_census_a', { a: pgText('a') }, (t) => [
      pgIndex('shared_idx').on(t.a),
    ]);
    const b = pgTable('r25_census_b', { a: pgText('a') }, (t) => [
      pgIndex('shared_idx').on(t.a),
    ]);
    // Same dialect, same schema: ONE offender, naming both tables.
    expect(liveDuplicateIndexNameOffenders([a, b])).toEqual([
      'pg.shared_idx -> r25_census_a, r25_census_b',
    ]);
    // The same index name on a pg table and on a sqlite table: the two halves
    // of a pair — NOT duplicates of each other.
    const lite = sqliteTable('r25_census_c', { a: sqliteText('a') }, (t) => [
      sqliteIndex('shared_idx').on(t.a),
    ]);
    expect(liveDuplicateIndexNameOffenders([a, lite])).toEqual([]);
    expect(liveDuplicateIndexNameOffenders([a, b, lite])).toEqual([
      'pg.shared_idx -> r25_census_a, r25_census_b',
    ]);
    // Two sqlite tables (SQLite has no schemas): one offender.
    const lite2 = sqliteTable('r25_census_d', { a: sqliteText('a') }, (t) => [
      sqliteIndex('shared_idx').on(t.a),
    ]);
    expect(liveDuplicateIndexNameOffenders([lite, lite2])).toEqual([
      'sqlite.shared_idx -> r25_census_c, r25_census_d',
    ]);
    // Two pg tables in DIFFERENT schemas with the same index name: none.
    const other = pgSchema('other').table(
      'r25_census_a',
      { a: pgText('a') },
      (t) => [pgIndex('shared_idx').on(t.a)]
    );
    expect(liveDuplicateIndexNameOffenders([a, other])).toEqual([]);
    // The SAME other schema, twice: an offender, printed with its schema.
    const other2 = pgSchema('other').table(
      'r25_census_b',
      { a: pgText('a') },
      (t) => [pgIndex('shared_idx').on(t.a)]
    );
    expect(liveDuplicateIndexNameOffenders([other, other2])).toEqual([
      'pg.other.shared_idx -> r25_census_a, r25_census_b',
    ]);
    // The SAME table object listed twice is ONE table (distinct objects only).
    expect(liveDuplicateIndexNameOffenders([a, a, lite])).toEqual([]);
    // An UNNAMED index contributes nothing: drizzle-kit derives its name from
    // the table.
    const unnamedIndex = (name: string): any =>
      pgTable(name, { a: pgText('a') }, (t) => [(pgIndex as any)().on(t.a)]);
    expect(
      liveDuplicateIndexNameOffenders([
        unnamedIndex('r25_census_u1'),
        unnamedIndex('r25_census_u2'),
      ])
    ).toEqual([]);
    // Every I member counts — across KINDS, and only across tables. On
    // PostgreSQL a unique constraint, a unique index, a composite primary key
    // and a column-level `.unique()` all create an index under their own name.
    const plain = pgTable('r25_kind_plain', { a: pgText('a') }, (t) => [
      pgIndex('one_name').on(t.a),
    ]);
    const kinds: ReadonlyArray<[string, any, string]> = [
      [
        'unique constraint',
        pgTable('r25_kind_uc', { a: pgText('a') }, (t) => [
          pgUnique('one_name').on(t.a),
        ]),
        'pg.one_name -> r25_kind_plain, r25_kind_uc',
      ],
      [
        'unique index',
        pgTable('r25_kind_uidx', { a: pgText('a') }, (t) => [
          pgUniqueIndex('one_name').on(t.a),
        ]),
        'pg.one_name -> r25_kind_plain, r25_kind_uidx',
      ],
      [
        'composite primary key',
        pgTable('r25_kind_pk', { a: pgText('a'), b: pgText('b') }, (t) => [
          pgPrimaryKey({ columns: [t.a, t.b], name: 'one_name' }),
        ]),
        'pg.one_name -> r25_kind_pk, r25_kind_plain',
      ],
      [
        'column-level .unique()',
        pgTable('r25_kind_colu', { a: pgText('a').unique('one_name') }),
        'pg.one_name -> r25_kind_colu, r25_kind_plain',
      ],
    ];
    for (const [label, t, expected] of kinds) {
      expect(liveDuplicateIndexNameOffenders([plain, t]), label).toEqual([
        expected,
      ]);
    }
    // A CHECK is NOT an index: a table whose CHECK shares the index name is no
    // offender.
    const check = pgTable('r25_kind_check', { a: pgText('a') }, (t) => [
      pgCheck('one_name', sql`${t.a} <> ''`),
    ]);
    expect(liveDuplicateIndexNameOffenders([plain, check])).toEqual([]);
    // A table whose config cannot be read is an offender (fail closed).
    const broken = pgTable('r25_census_broken', { a: pgText('a') }, () => {
      throw new Error('boom');
    });
    expect(liveDuplicateIndexNameOffenders([a, broken])).toEqual([
      'pg.r25_census_broken -> <config-extraction-failed>',
    ]);
    // LIVE, in place: the same new index name appended to TWO live pg tables
    // is one offender — the string the live assertion at the top prints.
    const first = realPairs().get('themes')!;
    const second = realPairs().get('auditEntries')!;
    const SYMBOL = (PgTable as any).Symbol.ExtraConfigBuilder;
    const originals = [first.pg, second.pg].map((t) => (t as any)[SYMBOL]);
    // Each live builder answers with an array OR a keyed object: unwrap either,
    // then append the same index name to BOTH tables (over each table's first
    // extra-config column, so no column name is assumed).
    const spliced =
      (original: any) =>
      (c: any): any[] => {
        const extra = original(c);
        return [
          ...(Array.isArray(extra) ? extra : Object.values(extra)),
          pgIndex('r25_live_shared_idx').on(Object.values(c)[0] as any),
        ];
      };
    try {
      for (const [t, original] of [
        [first.pg, originals[0]],
        [second.pg, originals[1]],
      ] as const) {
        (t as any)[SYMBOL] = spliced(original);
      }
      expect(liveDuplicateIndexNameOffenders()).toEqual([
        'pg.r25_live_shared_idx -> audit_entries, themes',
      ]);
    } finally {
      (first.pg as any)[SYMBOL] = originals[0];
      (second.pg as any)[SYMBOL] = originals[1];
    }
    // The live registry is unchanged.
    expect(liveDuplicateIndexNameOffenders()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Round 25 part 4 — case-variant duplicate names on SQLite (R25.10) and the
// behaviour-census hardening (R25.7). The engine rule (run for real) and where
// the fold goes are documented at `sqliteFold`.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-25 case-variant duplicate names on SQLite (#192)', () => {
  type Dialect = 'pg' | 'sqlite';
  const T = 'r25_case';
  /** A `T` table of one dialect whose columns carry the given SQL names. */
  const columns = (dialect: Dialect, names: string[]): any => {
    const def: Record<string, any> = {};
    names.forEach((n, i) => {
      def[`c${i}`] = dialect === 'pg' ? pgText(n) : sqliteText(n);
    });
    return dialect === 'pg' ? pgTable(T, def) : sqliteTable(T, def);
  };
  /** A `T` table with columns `a`, `b` and the given extra-config entries. */
  const withExtra = (
    dialect: Dialect,
    extra: (t: any) => any[],
    defs?: Record<string, any>
  ): any =>
    dialect === 'pg'
      ? pgTable(T, defs ?? { a: pgText('a'), b: pgText('b') }, extra)
      : sqliteTable(
          T,
          defs ?? { a: sqliteText('a'), b: sqliteText('b') },
          extra
        );
  /** `T` with one plain index per name, each on column `a`. */
  const indexed = (dialect: Dialect, names: string[]): any =>
    withExtra(dialect, (t) =>
      dialect === 'pg'
        ? names.map((n) => pgIndex(n).on(t.a))
        : names.map((n) => sqliteIndex(n).on(t.a))
    );
  /** A clean `T` table: columns `a`, `b` and one index named `one_idx`. */
  const clean = (dialect: Dialect): any => indexed(dialect, ['one_idx']);
  /** The comparator with BOTH table objects. */
  const compare = (pg: any, lite: any): Drift[] => {
    renderFailures.length = 0;
    return comparePair(
      T,
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
  };
  /** R19.7's naming — the string the live fail-closed control prints. */
  const printed = (): string[] =>
    renderFailures.map((f) => `${f.table}.${f.surface}:${f.reason}`);
  const col = (name: string) => ({ name });
  const liteTable = (name: string): any =>
    sqliteTable(name, { a: sqliteText('a') });
  const pgTableNamed = (name: string): any => pgTable(name, { a: pgText('a') });
  const liteIndexed = (table: string, name: string): any =>
    sqliteTable(table, { a: sqliteText('a') }, (t) => [
      sqliteIndex(name).on(t.a),
    ]);
  const pgIndexed = (table: string, name: string): any =>
    pgTable(table, { a: pgText('a') }, (t) => [pgIndex(name).on(t.a)]);

  it('R25.10: the fold is ASCII letters ONLY, and a duplicate list names the spellings AS WRITTEN', () => {
    // `A`-`Z` -> `a`-`z`; every other character (digits, `_`, `-`, the
    // non-ASCII letters) is left as written.
    const KELVIN = String.fromCharCode(0x212a);
    expect(sqliteFold(`Foo_BAR9-ÉİſА${KELVIN}`)).toBe(`foo_bar9-ÉİſА${KELVIN}`);
    expect(sqliteFold('foo')).toBe('foo');
    // EXACT duplicates: each repeated name once, on BOTH dialects (R25.4).
    for (const dialect of ['pg', 'sqlite'] as const) {
      expect(
        duplicateColumnNames(
          [
            col('b'),
            col('a'),
            col('b'),
            col('b'),
            col('a'),
            col(7 as any),
            {},
            null,
          ],
          dialect
        ),
        dialect
      ).toEqual(['a', 'b']);
    }
    // A case variant: TWO spellings on sqlite, NOT a duplicate on pg.
    expect(duplicateColumnNames([col('Foo'), col('foo')], 'pg')).toEqual([]);
    expect(duplicateColumnNames([col('Foo'), col('foo')], 'sqlite')).toEqual([
      'Foo',
      'foo',
    ]);
    // Three spellings; two independent pairs; an exact pair inside a fold
    // group — sorted and distinct in every case.
    expect(
      duplicateColumnNames([col('FOO'), col('Foo'), col('foo')], 'sqlite')
    ).toEqual(['FOO', 'Foo', 'foo']);
    expect(
      duplicateColumnNames(
        [col('Bar'), col('Foo'), col('bar'), col('foo')],
        'sqlite'
      )
    ).toEqual(['Bar', 'Foo', 'bar', 'foo']);
    expect(
      duplicateColumnNames([col('Foo'), col('Foo'), col('foo')], 'sqlite')
    ).toEqual(['Foo', 'foo']);
    // NON-ASCII follows SQLite: two names, on both dialects (`É`/`é`, and
    // the Kelvin sign U+212A / `k`, which a JS `toLowerCase()` WOULD fold).
    expect(duplicateColumnNames([col('É'), col('é')], 'sqlite')).toEqual([]);
    expect(duplicateColumnNames([col(KELVIN), col('k')], 'sqlite')).toEqual([]);
    expect(duplicateColumnNames([col('É'), col('é')], 'pg')).toEqual([]);
    // The fold reaches a name only when SQLite uses THAT name as an index
    // name: with `folds: false` (a CHECK or FOREIGN KEY name) sqlite compares
    // exactly too.
    expect(
      repeatedNames(
        [
          { written: 'Foo', folds: false },
          { written: 'foo', folds: false },
        ],
        'sqlite'
      )
    ).toEqual([]);
    expect(
      repeatedNames(
        [
          { written: 'Foo', folds: false },
          { written: 'Foo', folds: false },
        ],
        'sqlite'
      )
    ).toEqual(['Foo']);
  });

  it('R25.10: for each check — a case-variant pair on a SQLITE table is reported AS WRITTEN, the same pair on a PG table is not, a non-ASCII pair is not, a clean pair reports nothing', () => {
    // COLUMN (R25.4, sqlite side): REJECTED — no drift, one NAMED failure.
    expect(compare(clean('pg'), columns('sqlite', ['Foo', 'foo']))).toEqual([]);
    expect(printed()).toEqual([`${T}.columns:duplicate-column-name:Foo,foo`]);
    // The same pair on a PG table: compared exactly, so no duplicate (the two
    // columns are then reported as presence drifts, as before).
    compare(columns('pg', ['Foo', 'foo']), clean('sqlite'));
    expect(renderFailures).toEqual([]);
    // NON-ASCII: SQLite keeps `É` and `é` apart — two columns, no duplicate.
    expect(
      compare(columns('pg', ['É', 'é']), columns('sqlite', ['É', 'é']))
    ).toEqual([]);
    expect(renderFailures).toEqual([]);
    // Clean.
    expect(compare(clean('pg'), clean('sqlite'))).toEqual([]);
    expect(renderFailures).toEqual([]);

    // INDEX in namespace I (R25.9, sqlite side): REJECTED before any Set.
    expect(compare(clean('pg'), indexed('sqlite', ['Foo', 'foo']))).toEqual([]);
    expect(renderFailures).toEqual([
      { table: T, surface: 'indexes', reason: 'duplicate-index-name:Foo,foo' },
    ]);
    expect(printed()).toEqual([`${T}.indexes:duplicate-index-name:Foo,foo`]);
    // The same pair on a PG table: no duplicate.
    compare(indexed('pg', ['Foo', 'foo']), clean('sqlite'));
    expect(renderFailures).toEqual([]);
    // A unique index folds exactly like a plain one, and the two mix.
    for (const names of [
      ['Foo', 'foo'],
      ['FOO', 'Foo', 'foo'],
    ]) {
      expect(
        compare(
          clean('pg'),
          withExtra('sqlite', (t) => [
            sqliteUniqueIndex(names[0]).on(t.a),
            sqliteIndex(names[1]).on(t.a),
            ...(names[2] ? [sqliteIndex(names[2]).on(t.b)] : []),
          ])
        )
      ).toEqual([]);
      expect(printed()).toEqual([
        `${T}.indexes:duplicate-index-name:${names.join(',')}`,
      ]);
    }
    // NON-ASCII: two indexes.
    expect(
      compare(indexed('pg', ['É', 'é']), indexed('sqlite', ['É', 'é']))
    ).toEqual([]);
    expect(renderFailures).toEqual([]);
    // Clean.
    expect(compare(clean('pg'), clean('sqlite'))).toEqual([]);
    expect(renderFailures).toEqual([]);

    // TABLE census: sqlite only, AS WRITTEN.
    expect(
      liveDuplicateTableNameOffenders([liteTable('Files'), liteTable('files')])
    ).toEqual(['sqlite.Files,files']);
    expect(
      liveDuplicateTableNameOffenders([
        pgTableNamed('Files'),
        pgTableNamed('files'),
      ])
    ).toEqual([]);
    expect(
      liveDuplicateTableNameOffenders([liteTable('É'), liteTable('é')])
    ).toEqual([]);
    expect(
      liveDuplicateTableNameOffenders([liteTable('Files'), liteTable('users')])
    ).toEqual([]);
    // The exact duplicate keeps its single-name line (R25.4 step 5).
    expect(
      liveDuplicateTableNameOffenders([liteTable('files'), liteTable('files')])
    ).toEqual(['sqlite.files']);
    // Three spellings and a second, independent group: one line per group.
    expect(
      liveDuplicateTableNameOffenders([
        liteTable('FOO'),
        liteTable('Foo'),
        liteTable('foo'),
        liteTable('Users'),
        liteTable('users'),
      ])
    ).toEqual(['sqlite.FOO,Foo,foo', 'sqlite.Users,users']);

    // INDEX census: sqlite only, AS WRITTEN, naming both tables.
    expect(
      liveDuplicateIndexNameOffenders([
        liteIndexed('r25_case_a', 'Foo'),
        liteIndexed('r25_case_b', 'foo'),
      ])
    ).toEqual(['sqlite.Foo,foo -> r25_case_a, r25_case_b']);
    expect(
      liveDuplicateIndexNameOffenders([
        pgIndexed('r25_case_a', 'Foo'),
        pgIndexed('r25_case_b', 'foo'),
      ])
    ).toEqual([]);
    expect(
      liveDuplicateIndexNameOffenders([
        liteIndexed('r25_case_a', 'É'),
        liteIndexed('r25_case_b', 'é'),
      ])
    ).toEqual([]);
    expect(
      liveDuplicateIndexNameOffenders([
        liteIndexed('r25_case_a', 'Foo'),
        liteIndexed('r25_case_b', 'Bar'),
      ])
    ).toEqual([]);
    expect(
      liveDuplicateIndexNameOffenders([
        liteIndexed('r25_case_a', 'foo'),
        liteIndexed('r25_case_b', 'foo'),
      ])
    ).toEqual(['sqlite.foo -> r25_case_a, r25_case_b']);
    // A pg table and a sqlite table are the two halves of a pair.
    expect(
      liveDuplicateIndexNameOffenders([
        pgIndexed('r25_case_a', 'Foo'),
        liteIndexed('r25_case_b', 'foo'),
      ])
    ).toEqual([]);
    // A UNIQUE index folds exactly like a plain one in the census too.
    expect(
      liveDuplicateIndexNameOffenders([
        liteIndexed('r25_case_a', 'Foo'),
        sqliteTable('r25_case_b', { a: sqliteText('a') }, (t) => [
          sqliteUniqueIndex('foo').on(t.a),
        ]),
      ])
    ).toEqual(['sqlite.Foo,foo -> r25_case_a, r25_case_b']);
    renderFailures.length = 0;
  });

  it('R25.10: CHECK and FOREIGN KEY names are never folded — a case-variant pair on a sqlite table is NOT reported; beside an index, a name folds on SQLite exactly when drizzle-kit writes it there as an index name (Round 26 part 2 / R26.5)', () => {
    const target = {
      pg: pgTable(`${T}_tgt`, { id: pgText('id') }),
      sqlite: sqliteTable(`${T}_tgt`, { id: sqliteText('id') }),
    };
    /** Two CHECKs and two FKs whose names differ only in case. */
    const variant = (dialect: Dialect): any =>
      withExtra(dialect, (t) =>
        dialect === 'pg'
          ? [
              pgCheck('Foo', sql`${t.a} <> ''`),
              pgCheck('foo', sql`${t.b} <> ''`),
              pgForeignKey({
                columns: [t.a],
                foreignColumns: [target.pg.id],
                name: 'Fk',
              }),
              pgForeignKey({
                columns: [t.b],
                foreignColumns: [target.pg.id],
                name: 'fk',
              }),
            ]
          : [
              sqliteCheck('Foo', sql`${t.a} <> ''`),
              sqliteCheck('foo', sql`${t.b} <> ''`),
              sqliteForeignKey({
                columns: [t.a],
                foreignColumns: [target.sqlite.id],
                name: 'Fk',
              }),
              sqliteForeignKey({
                columns: [t.b],
                foreignColumns: [target.sqlite.id],
                name: 'fk',
              }),
            ]
      );
    // Both dialects declare the four entries: no duplicate, no failure.
    expect(compare(variant('pg'), variant('sqlite'))).toEqual([]);
    expect(renderFailures).toEqual([]);
    expect(
      duplicateMemberNames(sqliteTableConfig(variant('sqlite')), 'sqlite')
    ).toEqual({
      constraints: [],
      indexes: [],
      unnamed: [],
    });
    // BESIDE AN INDEX. Which of these three names SQLite folds is decided by
    // the statement drizzle-kit 0.31.11 writes for it on that dialect (Round
    // 26, part 2 / R26.5; the table is at D29 (g)):
    //   - a unique constraint and a column-level `.unique()` are written
    //     `CREATE UNIQUE INDEX `<name>`` on SQLite — an INDEX name, folded
    //     there. `Foo` beside `foo` is REPORTED on the sqlite side (the
    //     generated DDL fails with `index foo already exists`); on PostgreSQL
    //     they are two names — not reported.
    //   - a composite primary key is written `PRIMARY KEY(…)` WITHOUT its
    //     name on SQLite: in no namespace there, so neither its case variant
    //     NOR its exact pair beside an index is reported on the sqlite side.
    //     On PostgreSQL it is `CONSTRAINT "<name>" PRIMARY KEY(…)` and an
    //     index of that name: the exact pair IS reported there, and the case
    //     variant is two names.
    // Until Round 26 part 2 this loop expected "not reported, either dialect"
    // for every case variant and "reported on both dialects" for every exact
    // pair. That was the membership of the RAW `CONSTRAINT Foo UNIQUE (a)`,
    // which the engine accepts and drizzle-kit never writes for SQLite.
    const besideIndex = (
      dialect: Dialect,
      kind: 'unique' | 'primaryKey' | 'columnUnique',
      constraintName: string,
      indexName: string
    ): any =>
      withExtra(
        dialect,
        (t) => {
          const entry =
            kind === 'unique'
              ? (dialect === 'pg'
                  ? pgUnique(constraintName)
                  : sqliteUnique(constraintName)
                ).on(t.a)
              : (dialect === 'pg' ? pgPrimaryKey : sqlitePrimaryKey)({
                  columns: [t.a, t.b],
                  name: constraintName,
                });
          const index = (
            dialect === 'pg' ? pgIndex(indexName) : sqliteIndex(indexName)
          ).on(t.b);
          return kind === 'columnUnique' ? [index] : [entry, index];
        },
        kind === 'columnUnique'
          ? dialect === 'pg'
            ? { a: pgText('a').unique(constraintName), b: pgText('b') }
            : { a: sqliteText('a').unique(constraintName), b: sqliteText('b') }
          : undefined
      );
    for (const dialect of ['pg', 'sqlite'] as const) {
      for (const kind of ['unique', 'primaryKey', 'columnUnique'] as const) {
        const one = (constraint: string, index: string): Drift[] =>
          compare(
            dialect === 'pg'
              ? besideIndex('pg', kind, constraint, index)
              : clean('pg'),
            dialect === 'sqlite'
              ? besideIndex('sqlite', kind, constraint, index)
              : clean('sqlite')
          );
        // Case variant. Two names on pg — never reported. On sqlite folded
        // for a name the dialect writes as an index (`unique`,
        // `columnUnique`), two names for a composite primary key.
        one('Foo', 'foo');
        expect(printed(), `${dialect}.${kind}.case`).toEqual(
          dialect === 'pg' || kind === 'primaryKey'
            ? []
            : [`${T}.indexes:duplicate-index-name:Foo,foo`]
        );
        // The EXACT pair in the same loop, so a disabled guard fails it:
        // reported (namespace I) wherever the name is an index name —
        // everywhere except a sqlite composite primary key.
        one('dup', 'dup');
        expect(printed(), `${dialect}.${kind}.exact`).toEqual(
          dialect === 'sqlite' && kind === 'primaryKey'
            ? []
            : [`${T}.indexes:duplicate-index-name:dup`]
        );
      }
    }
    // Positive control in the same test, so a disabled guard fails it: the
    // EXACT pair is still reported — a constraint name twice (C) …
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [
        sqliteCheck('dup', sql`${t.a} <> ''`),
        sqliteCheck('dup', sql`${t.b} <> ''`),
      ])
    );
    expect(printed()).toEqual([
      `${T}.constraints:duplicate-constraint-name:dup`,
    ]);
    // … and a constraint name equal to an index name (I), on sqlite too.
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [
        sqliteUnique('dup').on(t.a),
        sqliteIndex('dup').on(t.b),
      ])
    );
    expect(printed()).toEqual([`${T}.indexes:duplicate-index-name:dup`]);
    renderFailures.length = 0;
  });

  it('R25.10: the comparator still matches names ACROSS a pair EXACTLY — `Foo` on pg beside `foo` on sqlite is two presence drifts (unchanged)', () => {
    // Column: each name is present on ONE side only.
    const colDrifts = compare(
      pgTable(T, { c: pgText('Foo') }),
      sqliteTable(T, { c: sqliteText('foo') })
    );
    expect(colDrifts.map((d) => d.line)).toEqual([
      `[SCHEMA DRIFT] ${T}.column.Foo.presence: pg=present sqlite=<missing>`,
      `[SCHEMA DRIFT] ${T}.column.foo.presence: pg=<missing> sqlite=present`,
    ]);
    // Index: two identities, each present on one side only.
    const idxDrifts = compare(
      indexed('pg', ['Foo']),
      indexed('sqlite', ['foo'])
    );
    expect(
      idxDrifts
        .map((d) => [
          unframeParts(d.key.slice(`${T}.index.`.length))[0],
          d.line.endsWith(': pg=present sqlite=<missing>')
            ? 'pg=present sqlite=<missing>'
            : d.line.slice(-'pg=<missing> sqlite=present'.length),
        ])
        .sort()
    ).toEqual([
      ['Foo', 'pg=present sqlite=<missing>'],
      ['foo', 'pg=<missing> sqlite=present'],
    ]);
    // Table name: one `.name` drift.
    const nameDrifts = compare(pgTableNamed('Foo'), liteTable('foo'));
    expect(nameDrifts.map((d) => d.line)).toEqual([
      `[SCHEMA DRIFT] ${T}.name: pg=Foo sqlite=foo`,
    ]);
    // No within-dialect duplicate anywhere (no NAMED failure) …
    expect(renderFailures).toEqual([]);
    // … and no allowlist entry accepts one of these lines: each FAILS the gate.
    expect(
      [...colDrifts, ...idxDrifts, ...nameDrifts].filter((d) =>
        KNOWN_DIFFERENCES.some((k) => k.match(d))
      )
    ).toEqual([]);
    renderFailures.length = 0;
  });

  it('R25.10: LIVE — no table of either dialect carries a case-variant duplicate; every live list is still EMPTY and the pins refuse one on the sqlite side', () => {
    const all = collectSchemaTables();
    expect(all.size).toBe(50);
    const offenders: string[] = [];
    for (const [dialect, brand, read] of [
      ['pg', PgTable, pgTableConfig],
      ['sqlite', SQLiteTable, sqliteTableConfig],
    ] as const) {
      for (const t of all) {
        if (!safeIs(t, brand)) continue;
        const cfg = (read as any)(t);
        const cols = duplicateColumnNames(cfg.columns, dialect);
        const dups = duplicateMemberNames(cfg, dialect);
        if (cols.length > 0) {
          offenders.push(
            `${dialect}.${getTableName(t as any)}:columns:${cols.join(',')}`
          );
        }
        if (
          dups.constraints.length + dups.indexes.length + dups.unnamed.length >
          0
        ) {
          offenders.push(
            `${dialect}.${getTableName(t as any)}:${JSON.stringify(dups)}`
          );
        }
      }
    }
    expect(offenders).toEqual([]);
    expect(liveDuplicateTableNameOffenders()).toEqual([]);
    expect(liveDuplicateIndexNameOffenders()).toEqual([]);
    expect(collectRealDrifts().length).toBe(41);
    expect(renderFailures).toEqual([]);
    // The membership pins build on the same guard: a sqlite case variant
    // makes BOTH throw, naming the spellings and the dialect.
    const source = new Map([
      [
        'r25_pin',
        { pg: clean('pg'), sqlite: columns('sqlite', ['Foo', 'foo']) },
      ],
    ]);
    expect(() => observedTypePairMembership(source as any)).toThrow(
      'duplicate-column-name:Foo,foo (sqlite table r25_pin)'
    );
    expect(() => observedDefaultGenerators(source as any)).toThrow(
      'duplicate-column-name:Foo,foo (sqlite table r25_pin)'
    );
  });
});

describe('schema dialect parity round-25 behaviour-census hardening (#192)', () => {
  const approvedNow = (DateLike: any): (() => Date) =>
    Function('Date', `return ${approvedGeneratorSource('now')}`)(DateLike);

  it('R25.7: a table whose config cannot be read is an OFFENDER (`<dialect>.<table> -> <config-extraction-failed>`), never a silent skip', () => {
    const broken = {
      pg: pgTable('r25_broken', { a: pgText('a') }, () => {
        throw new Error('boom');
      }),
      sqlite: sqliteTable('r25_broken', { a: sqliteText('a') }, () => {
        throw new Error('boom');
      }),
    };
    expect(liveAppGeneratorBehaviourOffenders([broken.pg])).toEqual([
      'pg.r25_broken -> <config-extraction-failed>',
    ]);
    expect(liveAppGeneratorBehaviourOffenders([broken.sqlite])).toEqual([
      'sqlite.r25_broken -> <config-extraction-failed>',
    ]);
    // Both dialects before anything is returned: one offender each.
    expect(
      liveAppGeneratorBehaviourOffenders([broken.sqlite, broken.pg])
    ).toEqual([
      'pg.r25_broken -> <config-extraction-failed>',
      'sqlite.r25_broken -> <config-extraction-failed>',
    ]);
  });

  it('R25.7: a contract — or the generator inside it — that THROWS is an offender ending in `threw`; it never escapes the census unnamed', () => {
    const pgGood = pgTable('r25_throws', {
      a: pgText('a').$defaultFn(approvedNow(Date) as any),
    });
    const liteGood = sqliteTable('r25_throws', {
      a: sqliteText('a').$defaultFn(approvedNow(Date) as any),
    });
    // The live contract accepts both before and after.
    expect(liveAppGeneratorBehaviourOffenders([pgGood, liteGood])).toEqual([]);
    // (a) A contract that throws.
    const original = APP_GENERATOR_BEHAVIOUR.now;
    try {
      APP_GENERATOR_BEHAVIOUR.now = () => {
        throw new TypeError('boom');
      };
      let offenders: string[] = [];
      expect(() => {
        offenders = liveAppGeneratorBehaviourOffenders([pgGood, liteGood]);
      }).not.toThrow();
      expect(offenders).toEqual([
        'pg.r25_throws.a.defaultFn threw',
        'sqlite.r25_throws.a.defaultFn threw',
      ]);
    } finally {
      APP_GENERATOR_BEHAVIOUR.now = original;
    }
    // (b) The generator inside the real contract: an approved `now` SOURCE
    // whose captured `Date` throws on construction (so it is not a Date and
    // not an exception class of its own — it is a THROW).
    const throwing = approvedNow(
      class {
        constructor() {
          throw new RangeError('boom');
        }
      }
    );
    expect(Function.prototype.toString.call(throwing)).toBe(
      approvedGeneratorSource('now')
    );
    const pgBad = pgTable('r25_throws', {
      b: pgText('b').$onUpdateFn(throwing as any),
    });
    const liteBad = sqliteTable('r25_throws', {
      b: sqliteText('b').$onUpdateFn(throwing as any),
    });
    let offenders: string[] = [];
    expect(() => {
      offenders = liveAppGeneratorBehaviourOffenders([liteBad, pgBad]);
    }).not.toThrow();
    expect(offenders).toEqual([
      'pg.r25_throws.b.onUpdateFn threw',
      'sqlite.r25_throws.b.onUpdateFn threw',
    ]);
    // A good generator beside the throwing one is still NOT reported.
    expect(
      liveAppGeneratorBehaviourOffenders([
        pgTable('r25_throws', {
          a: pgText('a').$defaultFn(approvedNow(Date) as any),
          b: pgText('b').$onUpdateFn(throwing as any),
        }),
      ])
    ).toEqual(['pg.r25_throws.b.onUpdateFn threw']);
  });

  it('R25.7: each table is read by its OWN reader under its OWN dialect label, and a non-table object is not walked', () => {
    // A failing hook on a pg table is reported under `pg.`, on a sqlite table
    // under `sqlite.` — whatever order the two come in.
    const epochZero = approvedNow(
      class extends Date {
        constructor() {
          super(0);
        }
      }
    );
    const pgBad = pgTable('r25_label', {
      a: pgText('a').$onUpdateFn(epochZero as any),
    });
    const liteBad = sqliteTable('r25_label', {
      a: sqliteText('a').$onUpdateFn(epochZero as any),
    });
    expect(liveAppGeneratorBehaviourOffenders([liteBad, pgBad])).toEqual([
      'pg.r25_label.a.onUpdateFn not-current',
      'sqlite.r25_label.a.onUpdateFn not-current',
    ]);
    expect(liveAppGeneratorBehaviourOffenders([pgBad, liteBad])).toEqual([
      'pg.r25_label.a.onUpdateFn not-current',
      'sqlite.r25_label.a.onUpdateFn not-current',
    ]);
    // A table that carries no generator reports nothing, and an object that is
    // a table of NEITHER dialect is not walked.
    expect(
      liveAppGeneratorBehaviourOffenders([
        {},
        pgTable('r25_plain', { a: pgText('a') }),
        sqliteTable('r25_plain', { a: sqliteText('a') }),
      ] as any)
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Round 25 part 5 — equal DDL texts that mean different things (R25.11). The
// Part 1 comparison (`.defaultDdl`) is TEXTUAL: it can see that two defaults
// are SPELLED differently, not that one spelling means two things. The sweep
// of every literal kind — what is rejected by name, what is loud where, and
// what is left — is deferral D30.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-25 equal DDL texts with different meanings (#192)', () => {
  const T = 'r25_meaning';
  /** The two built columns of one pair: the pg column, the sqlite column. */
  type Columns = [any, any];
  /** A `pgDoublePrecision` / `sqliteReal` pair — an ALLOWED type pair. */
  const floatPair = (v: number): Columns => [
    pgDoublePrecision('a').default(v),
    sqliteReal('a').default(v),
  ];
  /** A `pgInteger` / `sqliteInteger` pair — an ALLOWED type pair. */
  const intPair = (v: number): Columns => [
    pgInteger('a').default(v),
    sqliteInteger('a').default(v),
  ];
  const pairs = [
    ['float', floatPair],
    ['integer', intPair],
  ] as const;
  /** The comparator with BOTH table objects; reads the two built columns. */
  const run = ([pgCol, liteCol]: Columns) => {
    const pg = pgTable(T, { a: pgCol });
    const lite = sqliteTable(T, { a: liteCol });
    renderFailures.length = 0;
    const drifts = comparePair(
      T,
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
    return {
      drifts,
      pg: pgTableConfig(pg).columns[0] as any,
      lite: sqliteTableConfig(lite).columns[0] as any,
    };
  };
  /** R19.7's naming — the string the live fail-closed control prints. */
  const printed = (): string[] =>
    renderFailures.map((f) => `${f.table}.${f.surface}:${f.reason}`);
  /** The `.defaultDdl` drift lines of column `a`. */
  const ddlLines = (drifts: Drift[]): string[] =>
    drifts.filter((d) => d.key === `${T}.a.defaultDdl`).map((d) => d.line);
  /** The gate's own matching logic (`unmatched`), as in R25.2. */
  const unmatched = (drifts: Drift[]): string[] =>
    drifts
      .filter((d) => !KNOWN_DIFFERENCES.some((k) => k.match(d)))
      .map((d) => d.line);

  it('R25.11: a NON-FINITE number default — equal on both sides, EQUAL DDL text — is EXACTLY one NAMED failure plus the `.defaultDdl` drift, unmatched by KNOWN_DIFFERENCES', () => {
    const rows: ReadonlyArray<{ label: string; value: number; text: string }> =
      [
        { label: 'NaN', value: NaN, text: 'NaN' },
        { label: 'Infinity', value: Infinity, text: 'Infinity' },
        { label: '-Infinity', value: -Infinity, text: '-Infinity' },
      ];
    // The detector: every non-finite number, by its JS spelling, sorted and
    // distinct; nothing else (a finite number, a string that spells like one,
    // null, undefined).
    expect(nonFiniteDefaultSpellings([Infinity, NaN, -Infinity, NaN])).toEqual([
      '-Infinity',
      'Infinity',
      'NaN',
    ]);
    expect(
      nonFiniteDefaultSpellings([
        0,
        1.5,
        Number.MAX_SAFE_INTEGER,
        'NaN',
        null,
        undefined,
        10n,
      ])
    ).toEqual([]);
    for (const [pairName, pair] of pairs) {
      for (const row of rows) {
        const label = `${pairName}: ${row.label}`;
        const reason = `non-finite-default:${row.text}`;
        const { drifts, pg, lite } = run(pair(row.value));
        // THE BLIND SPOT — everything the text comparison looks at is EQUAL:
        // same shape, same canonical JS value, and the SAME raw text …
        expect(defaultShape(pg), label).toBe('literal');
        expect(dbDefaultIdentity(pg), label).toBe(dbDefaultIdentity(lite));
        expect(pgKitDefaultDdl(pg), label).toBe(row.text);
        expect(sqliteKitDefaultDdl(lite), label).toBe(row.text);
        // … so there is no shape drift and no JS-value drift: the ONLY drift
        // is `.defaultDdl`, carrying the two equal texts …
        expect(
          drifts.map((d) => d.key),
          label
        ).toEqual([`${T}.a.defaultDdl`]);
        expect(ddlLines(drifts), label).toEqual([
          `[SCHEMA DRIFT] ${T}.a.defaultDdl: pg=${row.text} sqlite=${row.text}`,
        ]);
        // … and EXACTLY one NAMED failure, under the string R19.7 fails with.
        expect(renderFailures, label).toEqual([
          { table: T, surface: 'defaultDdl:a', reason },
        ]);
        expect(printed(), label).toEqual([`${T}.defaultDdl:a:${reason}`]);
        // UNMATCHED — the file's own matching logic: no KNOWN_DIFFERENCES
        // entry accounts for the line, so the gate's `unmatched: 0` pin FAILS.
        expect(
          KNOWN_DIFFERENCES.filter((k) => k.match(drifts[0])).map((k) => k.id),
          label
        ).toEqual([]);
        expect(unmatched(drifts), label).toEqual(ddlLines(drifts));
      }
    }
    // The guard reads the VALUE on either side, whatever the column type: a
    // JSON pair spells the SAME text and would store the same JSON `null`, and
    // is still reported (the loud direction).
    run([
      pgJsonb('a').default(NaN),
      sqliteText('a', { mode: 'json' }).default(NaN),
    ]);
    expect(printed()).toEqual([`${T}.defaultDdl:a:non-finite-default:NaN`]);
    renderFailures.length = 0;
  });

  it('R25.11: a FINITE number gives NEITHER a named failure nor a drift — `0`, `1.5` on the float pair, `Number.MAX_SAFE_INTEGER` (negative control)', () => {
    for (const [pairName, pair] of pairs) {
      // Round 25, part 7 / R25.13 supersedes this control for ONE cell: a
      // finite NON-INTEGER on the INTEGER pair is now named
      // `non-integer-default:1.5` (D30 (c)), so `1.5` survives here only on
      // the float pair. Every other finite value is still untouched.
      const values =
        pairName === 'integer'
          ? [0, Number.MAX_SAFE_INTEGER]
          : [0, 1.5, Number.MAX_SAFE_INTEGER];
      for (const value of values) {
        const label = `${pairName}: ${value}`;
        const { drifts, pg, lite } = run(pair(value));
        // Same raw text on both sides, as before.
        expect(pgKitDefaultDdlComparable(pg), label).toBe(`${value}`);
        expect(sqliteKitDefaultDdl(lite), label).toBe(`${value}`);
        expect(renderFailures, label).toEqual([]);
        expect(drifts, label).toEqual([]);
      }
    }
    renderFailures.length = 0;
  });

  it('R25.11: LIVE — no live column carries a non-finite default (41 drift lines, 0 named failures); one spliced into the live `themes` pair is fatal through R19.7', () => {
    // No `src/**` edit: the two LIVE `center_lat` columns of `themes` (pg
    // `numeric(10,6)`, sqlite `real`) are given a `NaN` default in place and
    // restored in `finally` — the in-place technique of R25.2.
    const pair = realPairs().get('themes')!;
    const pgCol = pgTableConfig(pair.pg).columns.find(
      (c: any) => c.name === 'center_lat'
    ) as any;
    const liteCol = sqliteTableConfig(pair.sqlite).columns.find(
      (c: any) => c.name === 'center_lat'
    ) as any;
    expect(pgCol).toBeDefined();
    expect(liteCol).toBeDefined();
    const saved = [pgCol.default, liteCol.default];
    // The live run: 41 schema drift lines, nothing failed to render.
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(41);
    expect(renderFailures).toEqual([]);
    try {
      pgCol.default = NaN;
      liteCol.default = NaN;
      renderFailures.length = 0;
      const after = collectRealDrifts();
      // (1) NAMED, under the exact string R19.7 fails with.
      expect(renderFailures).toEqual([
        {
          table: 'themes',
          surface: 'defaultDdl:center_lat',
          reason: 'non-finite-default:NaN',
        },
      ]);
      expect(printed()).toEqual([
        'themes.defaultDdl:center_lat:non-finite-default:NaN',
      ]);
      // (2) The ONE new drift line — equal texts — that the `unmatched: 0`
      // pin fails with; every other line is byte-identical.
      const hit = after.filter((d) => d.key === 'themes.center_lat.defaultDdl');
      expect(hit.map((d) => d.line)).toEqual([
        '[SCHEMA DRIFT] themes.center_lat.defaultDdl: pg=NaN sqlite=NaN',
      ]);
      expect(after.map((d) => d.line).filter((l) => l !== hit[0].line)).toEqual(
        before
      );
    } finally {
      pgCol.default = saved[0];
      liteCol.default = saved[1];
      renderFailures.length = 0;
    }
    // After the restore the live drift list is byte-identical (41 lines) and
    // nothing fails.
    expect(collectRealDrifts().map((d) => d.line)).toEqual(before);
    expect(renderFailures).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Round 25 part 6 — a number literal default with more fractional digits than
// the pg column's scale (R25.12). Part 5's sweep left it as the ONE member
// that was silent, type-legal and unguarded: the two DDL texts are equal
// (`DEFAULT 1.23456789`), PostgreSQL rounds the value to the column's
// declared scale and SQLite keeps it. The class is closed on the DDL TEXT: a
// default whose pg text is a number literal with a digit below the declared
// scale is named, whatever wrote that text — a JS number (`defaultDdl`) or a
// SQL template (`defaultExpr`).
//
//   R25.12  `fractionalDigits` counts the digits of the TEXT PostgreSQL
//           parses; `pgDeclaredNumericScale` reads the scale from the pg
//           column's SQL type. REJECTED / UNTOUCHED rows, one test each, on
//           the comparator. LIVE: which pg columns declare a scale, and a
//           default spliced into the live pair. Then the sweep's other
//           buckets.
//
// PostgreSQL was not run: the rounding is the documentation's sentence
// (`datatype-numeric.html` §8.1.2). See D30.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-25 number literal defaults beyond the pg numeric scale (#192)', () => {
  const T = 'r25_scale';
  /** R19.7's naming — the string the live fail-closed control prints. */
  const printed = (): string[] =>
    renderFailures.map((f) => `${f.table}.${f.surface}:${f.reason}`);
  /** A pg `numeric(…)` column in NUMBER mode: `.default()` takes a number. */
  const number = (config: { precision?: number; scale?: number }) =>
    pgNumeric('a', { ...config, mode: 'number' });
  /** A custom pg column whose SQL type is spelled `decimal(p, s)`. */
  const customDecimal = () =>
    pgCustomType<{ data: number }>({ dataType: () => 'decimal(10, 6)' })('a');
  /** A builder is not a column: build a real table to read a built column. */
  const built = (builder: any) =>
    pgTableConfig(pgTable('r25_scale_types', { a: builder })).columns[0] as any;
  /** The `.typeSig` value of a pg `numeric(10, 6)` / sqlite `real` pair. */
  const LIVE_TYPESIG = 'pg=PgNumericNumber:numeric(10,6) sqlite=SQLiteReal';

  /** The comparator with BOTH table objects, as R25.11 runs it. */
  const compare = (pgBuild: () => any, liteBuild: () => any) => {
    const pg = pgTable(T, { a: pgBuild() });
    const lite = sqliteTable(T, { a: liteBuild() });
    renderFailures.length = 0;
    const drifts = comparePair(
      T,
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
    return {
      drifts,
      lines: drifts.map((d) => d.line),
      pg: pgTableConfig(pg).columns[0] as any,
      lite: sqliteTableConfig(lite).columns[0] as any,
    };
  };

  /**
   * One pair whose two sides carry the SAME default. The pg side — the side
   * that rounds — is type-checked: no cast.
   */
  interface Row {
    label: string;
    pg: () => any;
    lite: () => any;
    /** The text after `DEFAULT` on both sides. */
    text: string;
    /** `defaultDdl` for a literal default, `defaultExpr` for a SQL template. */
    key: 'defaultDdl' | 'defaultExpr';
    /**
     * The pair's own `.typeSig` value (`pg=… sqlite=…`), or `null` for an
     * allowed pair. NO numeric pair is allowed outside the six `themes`
     * columns, so a numeric pair built here reports its type on its own — a
     * second, INDEPENDENT drift that is not R25.12's.
     */
    typeSig: string | null;
  }

  /**
   * The pair with its default: everything the gate says about it. `reason` is
   * the ONE named failure expected (`null` for none).
   */
  const verify = (row: Row, reason: string | null): void => {
    const label = row.label;
    const { drifts, lines, pg, lite } = compare(row.pg, row.lite);
    // THE BLIND SPOT — everything the comparison looks at is EQUAL: the
    // shape and the canonical JS value …
    const shape = row.key === 'defaultDdl' ? 'literal' : 'sqlExpr';
    expect(defaultShape(pg), label).toBe(shape);
    expect(defaultShape(lite), label).toBe(shape);
    expect(dbDefaultIdentity(pg), label).toBe(dbDefaultIdentity(lite));
    if (shape === 'literal') {
      // … and the SAME text: the pg text the comparator reads is the mirror's
      // raw `${value}` spelling (no cast is ever stripped off a scaled column).
      expect(pgKitDefaultDdl(pg), label).toBe(row.text);
      expect(pgKitDefaultDdlComparable(pg), label).toBe(row.text);
      expect(sqliteKitDefaultDdl(lite), label).toBe(row.text);
    } else {
      // … and the same SQL text: what drizzle-kit writes for the template.
      expect(pgKitSqlDefaultDdl(pg).trim(), label).toBe(row.text);
    }
    // Everything the pair reports besides the default is its OWN `.typeSig`
    // line, and the default adds AT MOST the one rejection line.
    const own =
      row.typeSig === null
        ? []
        : [`[SCHEMA DRIFT] ${T}.a.typeSig: ${row.typeSig}`];
    const rejection =
      reason === null
        ? null
        : row.key === 'defaultDdl'
          ? `[SCHEMA DRIFT] ${T}.a.defaultDdl: pg=${row.text} sqlite=${row.text}`
          : `[SCHEMA DRIFT] ${T}.a.defaultExpr: pg=db=${dbDefaultIdentity(pg)};app=none sqlite=db=${dbDefaultIdentity(lite)};app=none`;
    expect([...lines].sort(), label).toEqual(
      rejection === null ? own : [...own, rejection].sort()
    );
    // EXACTLY the named failure, under the string R19.7 fails with.
    expect(renderFailures, label).toEqual(
      reason === null ? [] : [{ table: T, surface: `${row.key}:a`, reason }]
    );
    expect(printed(), label).toEqual(
      reason === null ? [] : [`${T}.${row.key}:a:${reason}`]
    );
    // UNMATCHED — the file's own matching logic: no KNOWN_DIFFERENCES entry
    // accounts for ANY line of the pair, the `.typeSig` line included (no
    // numeric pair is accepted for a column outside `themes`), so the gate's
    // `unmatched: 0` pin FAILS.
    expect(
      drifts.flatMap((d) =>
        KNOWN_DIFFERENCES.filter((k) => k.match(d)).map((k) => k.id)
      ),
      label
    ).toEqual([]);
    renderFailures.length = 0;
  };

  it('R25.12: `fractionalDigits` counts the FRACTIONAL DIGITS OF THE TEXT PostgreSQL parses — never of a reformatted number', () => {
    // The four spellings.
    expect(fractionalDigits('1.23456789')).toBe(8);
    expect(fractionalDigits('1e-7')).toBe(7);
    expect(fractionalDigits('1.5e-7')).toBe(8);
    expect(fractionalDigits('5')).toBe(0);
    // Binary noise is NOT cleaned up: the text has 17 fractional digits.
    expect(String(0.1 + 0.2)).toBe('0.30000000000000004');
    expect(fractionalDigits(String(0.1 + 0.2))).toBe(17);
    // Every other spelling a JS number prints.
    const spellings: ReadonlyArray<
      [value: number, text: string, digits: number]
    > = [
      [-1.23456789, '-1.23456789', 8],
      [1.5, '1.5', 1],
      [0.000001, '0.000001', 6],
      [0.0000015, '0.0000015', 7],
      [1e21, '1e+21', 0],
      [1.5e21, '1.5e+21', 0],
      [100, '100', 0],
      [-0, '0', 0],
      [12345.6, '12345.6', 1],
      [1.2345678901234567, '1.2345678901234567', 16],
    ];
    for (const [value, text, digits] of spellings) {
      expect(String(value), `String(${value})`).toBe(text);
      expect(fractionalDigits(text), text).toBe(digits);
    }
    // The literal forms of `sql-syntax-lexical.html` §4.1.2.6 (a SQL template
    // can spell them; a leading sign is a unary operator).
    const forms: ReadonlyArray<[text: string, digits: number]> = [
      ['42', 0],
      ['3.5', 1],
      ['4.', 0],
      ['.001', 3],
      ['.5', 1],
      ['5e2', 0],
      ['1.925e-3', 6],
      ['+1.5', 1],
      ['-1.5e-7', 8],
    ];
    for (const [text, digits] of forms) {
      expect(fractionalDigits(text), text).toBe(digits);
    }
    // Not ONE number literal.
    for (const text of [
      '',
      ' ',
      'NaN',
      'Infinity',
      '-Infinity',
      "'1.5'",
      '(1.5)',
      '1.5::numeric',
      '1 5',
      '1_000',
      '0x10',
      '.',
      '+',
      '1.5e',
      'true',
      'null',
      '<render-failed:error>',
    ]) {
      expect(fractionalDigits(text), JSON.stringify(text)).toBeUndefined();
    }
  });

  it('R25.12: `defaultExceedsScaleReason` names a number literal with a NON-ZERO digit below the scale — for a non-negative scale exactly "more fractional digits than the scale"', () => {
    const cases: ReadonlyArray<
      [text: string, scale: number, reason: string | undefined]
    > = [
      ['1.23456789', 6, 'default-exceeds-scale:1.23456789'],
      ['1.234567', 6, undefined],
      ['1e-7', 6, 'default-exceeds-scale:1e-7'],
      ['1.5e-7', 6, 'default-exceeds-scale:1.5e-7'],
      ['5', 6, undefined],
      ['0.30000000000000004', 6, 'default-exceeds-scale:0.30000000000000004'],
      ['-1.23456789', 6, 'default-exceeds-scale:-1.23456789'],
      // `numeric(p)` selects a scale of 0.
      ['1.5', 0, 'default-exceeds-scale:1.5'],
      ['2', 0, undefined],
      // A negative scale rounds left of the decimal point.
      ['1500', -3, 'default-exceeds-scale:1500'],
      ['1.5e+3', -3, 'default-exceeds-scale:1.5e+3'],
      ['0.5', -3, 'default-exceeds-scale:0.5'],
      ['2000', -3, undefined],
      ['2e+3', -3, undefined],
      ['0', -3, undefined],
      // Rounded to itself.
      ['1.5000000', 6, undefined],
      ['1e+21', 6, undefined],
      // Not a number literal.
      ["'1.5'", 6, undefined],
      ['NaN', 6, undefined],
      ['(1.5)', 0, undefined],
    ];
    for (const [text, scale, reason] of cases) {
      expect(
        defaultExceedsScaleReason(text, scale),
        `${text} on scale ${scale}`
      ).toBe(reason);
    }
    // The equivalence the comparator relies on: for a NON-NEGATIVE scale and
    // the text of a JS number (it never prints a trailing fractional zero),
    // "a non-zero digit below the scale" IS "more fractional digits than the
    // scale".
    const values = [
      0, 5, 100, 1.5, 1.234567, 1.23456789, 1e-7, 1.5e-7, 1e21, 0.000001,
      0.0000015, 0.30000000000000004, 1.2345678901234567, -1.23456789, 1.925e-3,
    ];
    for (const value of values) {
      const text = String(value);
      const digits = fractionalDigits(text)!;
      for (let scale = 0; scale <= 18; scale += 1) {
        expect(
          defaultExceedsScaleReason(text, scale) !== undefined,
          `${text} on scale ${scale}`
        ).toBe(digits > scale);
      }
    }
  });

  it('R25.12: drizzle-orm 0.45.4 exposes precision and scale on the column and prints them in `getSQLType()`; `pgDeclaredNumericScale` reads the SQL TYPE', () => {
    // The three numeric columns, all three modes: the FIELDS are public and
    // the DDL typmod is printed from them (`pg-core/columns/numeric.js`).
    const modes = [
      ['string', 'PgNumeric'],
      ['number', 'PgNumericNumber'],
      ['bigint', 'PgNumericBigInt'],
    ] as const;
    for (const [mode, columnType] of modes) {
      const col = built(pgNumeric('a', { precision: 10, scale: 6, mode }));
      expect(
        [col.columnType, col.precision, col.scale, col.getSQLType()],
        columnType
      ).toEqual([columnType, 10, 6, 'numeric(10, 6)']);
      expect(pgDeclaredNumericScale(col), columnType).toBe(6);
    }
    // `decimal` is `numeric` (`numeric.js:119`).
    const viaDecimal = built(
      pgDecimal('a', { precision: 10, scale: 6, mode: 'number' })
    );
    expect([viaDecimal.columnType, viaDecimal.getSQLType()]).toEqual([
      'PgNumericNumber',
      'numeric(10, 6)',
    ]);
    expect(pgDeclaredNumericScale(viaDecimal)).toBe(6);
    // `numeric(p)` — "NUMERIC(precision) selects a scale of 0."
    const precisionOnly = built(number({ precision: 10 }));
    expect([
      precisionOnly.precision,
      precisionOnly.scale,
      precisionOnly.getSQLType(),
    ]).toEqual([10, undefined, 'numeric(10)']);
    expect(pgDeclaredNumericScale(precisionOnly)).toBe(0);
    // A scale with NO precision: the FIELD says 6, the DDL says none — and
    // the DDL is what PostgreSQL parses (`numeric.js:71-72`).
    const scaleOnly = built(number({ scale: 6 }));
    expect([
      scaleOnly.precision,
      scaleOnly.scale,
      scaleOnly.getSQLType(),
    ]).toEqual([undefined, 6, 'numeric']);
    expect(pgDeclaredNumericScale(scaleOnly)).toBeUndefined();
    // Neither: an unconstrained `numeric`.
    const bare = built(number({}));
    expect(bare.getSQLType()).toBe('numeric');
    expect(pgDeclaredNumericScale(bare)).toBeUndefined();
    // A negative scale is printed as configured.
    const negative = built(number({ precision: 2, scale: -3 }));
    expect(negative.getSQLType()).toBe('numeric(2, -3)');
    expect(pgDeclaredNumericScale(negative)).toBe(-3);
    // A custom column has no precision / scale FIELDS — only its SQL type.
    const custom = built(customDecimal());
    expect([
      custom.columnType,
      custom.precision,
      custom.scale,
      custom.getSQLType(),
    ]).toEqual(['PgCustomColumn', undefined, undefined, 'decimal(10, 6)']);
    expect(pgDeclaredNumericScale(custom)).toBe(6);
    // No declared scale: nothing to read, on every other number-carrying type.
    for (const builder of [
      pgDoublePrecision('a'),
      pgReal('a'),
      pgInteger('a'),
      pgBigint('a', { mode: 'number' }),
      pgText('a'),
      pgBoolean('a'),
      pgJsonb('a'),
      pgDate('a'),
      pgTimestamp('a', { precision: 3 }),
    ]) {
      const col = built(builder);
      expect(col.getSQLType(), col.getSQLType()).not.toBe('');
      expect(pgDeclaredNumericScale(col), col.getSQLType()).toBeUndefined();
    }
  });

  // REJECTED — a number literal with a digit below the declared scale. Each
  // row is EXACTLY one named failure plus the drift that carries it.
  const exceeds: Row[] = [
    {
      label: '`1.23456789` on pg numeric(9, 6) — 8 fractional digits',
      pg: () => number({ precision: 9, scale: 6 }).default(1.23456789),
      lite: () => sqliteReal('a').default(1.23456789),
      text: '1.23456789',
      key: 'defaultDdl',
      typeSig: 'pg=PgNumericNumber:numeric(9,6) sqlite=SQLiteReal',
    },
    {
      label: '`1.23456789` on pg numeric(10, 6) — the live `themes` typmod',
      pg: () => number({ precision: 10, scale: 6 }).default(1.23456789),
      lite: () => sqliteReal('a').default(1.23456789),
      text: '1.23456789',
      key: 'defaultDdl',
      typeSig: LIVE_TYPESIG,
    },
    {
      label: '`1e-7` on pg numeric(10, 6) — 7 fractional digits, exponent form',
      pg: () => number({ precision: 10, scale: 6 }).default(1e-7),
      lite: () => sqliteReal('a').default(1e-7),
      text: '1e-7',
      key: 'defaultDdl',
      typeSig: LIVE_TYPESIG,
    },
    {
      label: '`1.5e-7` on pg numeric(10, 6) — 8 fractional digits',
      pg: () => number({ precision: 10, scale: 6 }).default(1.5e-7),
      lite: () => sqliteReal('a').default(1.5e-7),
      text: '1.5e-7',
      key: 'defaultDdl',
      typeSig: LIVE_TYPESIG,
    },
    {
      label:
        '`0.30000000000000004` on pg numeric(10, 6) — 17 fractional digits of binary noise, not cleaned up',
      pg: () =>
        number({ precision: 10, scale: 6 }).default(0.30000000000000004),
      lite: () => sqliteReal('a').default(0.30000000000000004),
      text: '0.30000000000000004',
      key: 'defaultDdl',
      typeSig: LIVE_TYPESIG,
    },
    {
      label: '`-1.23456789` on pg numeric(10, 6) — a leading sign',
      pg: () => number({ precision: 10, scale: 6 }).default(-1.23456789),
      lite: () => sqliteReal('a').default(-1.23456789),
      text: '-1.23456789',
      key: 'defaultDdl',
      typeSig: LIVE_TYPESIG,
    },
    {
      label:
        '`0.0000015` on pg numeric(10, 6) — 7 fractional digits, no exponent',
      pg: () => number({ precision: 10, scale: 6 }).default(0.0000015),
      lite: () => sqliteReal('a').default(0.0000015),
      text: '0.0000015',
      key: 'defaultDdl',
      typeSig: LIVE_TYPESIG,
    },
    {
      label:
        '`1.5` on pg numeric(10) — "NUMERIC(precision) selects a scale of 0."',
      pg: () => number({ precision: 10 }).default(1.5),
      lite: () => sqliteReal('a').default(1.5),
      text: '1.5',
      key: 'defaultDdl',
      typeSig: 'pg=PgNumericNumber:numeric(10,undefined) sqlite=SQLiteReal',
    },
    {
      label:
        '`1500` on pg numeric(2, -3) — a negative scale rounds to the nearest thousand',
      pg: () => number({ precision: 2, scale: -3 }).default(1500),
      lite: () => sqliteReal('a').default(1500),
      text: '1500',
      key: 'defaultDdl',
      typeSig: 'pg=PgNumericNumber:numeric(2,-3) sqlite=SQLiteReal',
    },
    {
      label:
        '`2n` on pg numeric(5, -3) in bigint mode — no FRACTIONAL digit, but a negative scale rounds an integer too',
      pg: () =>
        pgNumeric('a', { precision: 5, scale: -3, mode: 'bigint' }).default(2n),
      // No sqlite column takes a bigint default TYPE (drizzle-orm 0.45.4), so
      // the sqlite side alone is cast: it carries the same value at runtime.
      lite: () => sqliteInteger('a').default(2n as any),
      text: '2',
      key: 'defaultDdl',
      typeSig: 'pg=PgNumericBigInt:numeric(5,-3) sqlite=SQLiteInteger',
    },
    {
      label:
        '`1.23456789` on a custom pg column spelled `decimal(10, 6)` — the scale is read from the SQL type',
      pg: () => customDecimal().default(1.23456789),
      lite: () => sqliteReal('a').default(1.23456789),
      text: '1.23456789',
      key: 'defaultDdl',
      typeSig: 'pg=PgCustomColumn sqlite=SQLiteReal',
    },
  ];
  for (const row of exceeds) {
    it(`R25.12: REJECTED — ${row.label}`, () => {
      verify(row, `default-exceeds-scale:${row.text}`);
    });
  }

  // UNTOUCHED — at most the declared scale, or no declared scale at all.
  const untouched: Row[] = [
    {
      label: '`1.234567` on pg numeric(9, 6) — exactly the scale',
      pg: () => number({ precision: 9, scale: 6 }).default(1.234567),
      lite: () => sqliteReal('a').default(1.234567),
      text: '1.234567',
      key: 'defaultDdl',
      typeSig: 'pg=PgNumericNumber:numeric(9,6) sqlite=SQLiteReal',
    },
    {
      label: '`5` on pg numeric(9, 6) — no fractional digit',
      pg: () => number({ precision: 9, scale: 6 }).default(5),
      lite: () => sqliteReal('a').default(5),
      text: '5',
      key: 'defaultDdl',
      typeSig: 'pg=PgNumericNumber:numeric(9,6) sqlite=SQLiteReal',
    },
    {
      label:
        '`2n` on pg numeric(9, 6) in bigint mode — a bigint has no fractional digit',
      pg: () =>
        pgNumeric('a', { precision: 9, scale: 6, mode: 'bigint' }).default(2n),
      lite: () => sqliteInteger('a').default(2n as any),
      text: '2',
      key: 'defaultDdl',
      typeSig: 'pg=PgNumericBigInt:numeric(9,6) sqlite=SQLiteInteger',
    },
    {
      label:
        '`1.23456789` on a pg `numeric` with neither precision nor scale — unconstrained',
      pg: () => number({}).default(1.23456789),
      lite: () => sqliteReal('a').default(1.23456789),
      text: '1.23456789',
      key: 'defaultDdl',
      typeSig:
        'pg=PgNumericNumber:numeric(undefined,undefined) sqlite=SQLiteReal',
    },
    {
      label:
        '`1.5` on a pg numeric configured with a scale and NO precision — drizzle prints a bare `numeric`',
      pg: () => number({ scale: 6 }).default(1.5),
      lite: () => sqliteReal('a').default(1.5),
      text: '1.5',
      key: 'defaultDdl',
      typeSig: 'pg=PgNumericNumber:numeric(undefined,6) sqlite=SQLiteReal',
    },
    {
      label:
        '`1e+21` on pg numeric(10, 6) — a positive exponent leaves no fractional digit',
      pg: () => number({ precision: 10, scale: 6 }).default(1e21),
      lite: () => sqliteReal('a').default(1e21),
      text: '1e+21',
      key: 'defaultDdl',
      typeSig: LIVE_TYPESIG,
    },
    {
      label:
        '`2000` on pg numeric(2, -3) — rounded to the nearest thousand, it is unchanged',
      pg: () => number({ precision: 2, scale: -3 }).default(2000),
      lite: () => sqliteReal('a').default(2000),
      text: '2000',
      key: 'defaultDdl',
      typeSig: 'pg=PgNumericNumber:numeric(2,-3) sqlite=SQLiteReal',
    },
    {
      label: '`0.30000000000000004` on pg double precision — no declared scale',
      pg: () => pgDoublePrecision('a').default(0.30000000000000004),
      lite: () => sqliteReal('a').default(0.30000000000000004),
      text: '0.30000000000000004',
      key: 'defaultDdl',
      typeSig: null,
    },
    // Round 25, part 7 / R25.13 supersedes the row that stood here
    // (`1.5` on pg integer, untouched for want of a scale): it is now
    // REJECTED as `non-integer-default:1.5` — see the R25.13 describe at
    // the end of this file, which carries this exact pair.
  ];
  for (const row of untouched) {
    it(`R25.12: UNTOUCHED — ${row.label}`, () => {
      verify(row, null);
    });
  }

  // The SAME number literal written as a SQL template: no mirror runs, the
  // two STRUCTURAL identities are equal, and the DDL still says the literal.
  const sqlExceeds: Row[] = [
    {
      label:
        '`.default(sql`1.23456789`)` on pg numeric(10, 6) — the same literal written as a SQL template',
      pg: () => number({ precision: 10, scale: 6 }).default(sql`1.23456789`),
      lite: () => sqliteReal('a').default(sql`1.23456789`),
      text: '1.23456789',
      key: 'defaultExpr',
      typeSig: LIVE_TYPESIG,
    },
    {
      label:
        '`.default(sql` 1e-7 `)` — the lexer ignores the whitespace around a token',
      pg: () => number({ precision: 10, scale: 6 }).default(sql` 1e-7 `),
      lite: () => sqliteReal('a').default(sql` 1e-7 `),
      text: '1e-7',
      key: 'defaultExpr',
      typeSig: LIVE_TYPESIG,
    },
    {
      label: '`.default(sql`+1.5e-7`)` — a leading plus is a unary operator',
      pg: () => number({ precision: 10, scale: 6 }).default(sql`+1.5e-7`),
      lite: () => sqliteReal('a').default(sql`+1.5e-7`),
      text: '+1.5e-7',
      key: 'defaultExpr',
      typeSig: LIVE_TYPESIG,
    },
  ];
  for (const row of sqlExceeds) {
    it(`R25.12: REJECTED — ${row.label}`, () => {
      verify(row, `default-exceeds-scale:${row.text}`);
    });
  }
  const sqlUntouched: Row[] = [
    {
      label: '`.default(sql`1.5`)` on pg numeric(10, 6) — one fractional digit',
      pg: () => number({ precision: 10, scale: 6 }).default(sql`1.5`),
      lite: () => sqliteReal('a').default(sql`1.5`),
      text: '1.5',
      key: 'defaultExpr',
      typeSig: LIVE_TYPESIG,
    },
    {
      label:
        '`.default(sql`1.5000000`)` — the trailing zeros round to the same value',
      pg: () => number({ precision: 10, scale: 6 }).default(sql`1.5000000`),
      lite: () => sqliteReal('a').default(sql`1.5000000`),
      text: '1.5000000',
      key: 'defaultExpr',
      typeSig: LIVE_TYPESIG,
    },
  ];
  for (const row of sqlUntouched) {
    it(`R25.12: UNTOUCHED — ${row.label}`, () => {
      verify(row, null);
    });
  }

  it('R25.12: a SQL default with a BOUND PARAMETER on a scaled pg column has no text to read — drizzle-kit refuses it, and the gate NAMES the refusal', () => {
    // drizzle-kit's `sqlToStr` call (`bin.cjs:15930-15943`), reproduced with
    // RECORDING refusals: a parameter reaches `escapeParam`, which the tool
    // replaces by a throw — on BOTH dialects; a template of text only reaches
    // none of the three callbacks.
    const called: string[] = [];
    const refuse = (which: string) => (): string => {
      called.push(which);
      throw new Error(`refused: ${which}`);
    };
    const config = {
      escapeName: refuse('name'),
      escapeParam: refuse('param'),
      escapeString: refuse('string'),
      casing: new CasingCache(undefined),
    };
    expect(() => sql`${1.5}`.toQuery(config)).toThrow('refused: param');
    expect(called).toEqual(['param']);
    called.length = 0;
    expect(sql`1.5`.toQuery(config).sql).toBe('1.5');
    expect(called).toEqual([]);
    // So the gate does not guess a text: the refusal is a NAMED failure and
    // the `.defaultExpr` drift carries the two equal identities.
    const { lines } = compare(
      () => number({ precision: 10, scale: 6 }).default(sql`${1.5}`),
      () => sqliteReal('a').default(sql`${1.5}`)
    );
    expect(renderFailures).toEqual([
      { table: T, surface: 'defaultExpr:a', reason: 'unsupported' },
    ]);
    expect(printed()).toEqual([`${T}.defaultExpr:a:unsupported`]);
    const identity = 'db=sqlExpr:q:n:3:1.5;app=none';
    expect([...lines].sort()).toEqual(
      [
        `[SCHEMA DRIFT] ${T}.a.typeSig: ${LIVE_TYPESIG}`,
        `[SCHEMA DRIFT] ${T}.a.defaultExpr: pg=${identity} sqlite=${identity}`,
      ].sort()
    );
    renderFailures.length = 0;
  });

  it('R25.12: composes with R25.11 — a NON-FINITE number on a scaled column keeps ITS reason and is never reported twice', () => {
    for (const value of [NaN, Infinity, -Infinity]) {
      const { lines, pg } = compare(
        () => number({ precision: 10, scale: 6 }).default(value),
        () => sqliteReal('a').default(value)
      );
      const spelling = String(value);
      // The raw text is the non-finite spelling, which is NOT a number
      // literal: R25.12 reads nothing in it.
      expect(pgKitDefaultDdl(pg)).toBe(spelling);
      expect(printed(), spelling).toEqual([
        `${T}.defaultDdl:a:non-finite-default:${spelling}`,
      ]);
      expect([...lines].sort(), spelling).toEqual(
        [
          `[SCHEMA DRIFT] ${T}.a.typeSig: ${LIVE_TYPESIG}`,
          `[SCHEMA DRIFT] ${T}.a.defaultDdl: pg=${spelling} sqlite=${spelling}`,
        ].sort()
      );
    }
    renderFailures.length = 0;
  });

  it('R25.12 sweep — the neighbours that are NOT this guard’s: ALREADY DRIFTED on another key (D30 (k), (m), (r))', () => {
    // (k) ALREADY DRIFTED (`.typeSig`) — a numeric STRING default on a
    // numeric column. Type-legal on both (string columns by default — this
    // compiles) and written QUOTED by both mirrors, so R25.12 reads no
    // number literal in it; the pair is nonetheless an UNMATCHED drift,
    // because the gate accepts no `PgNumeric` pair anywhere.
    const string = compare(
      () => pgNumeric('a', { precision: 10, scale: 6 }).default('1.23456789'),
      () => sqliteNumeric('a').default('1.23456789')
    );
    expect(pgKitDefaultDdl(string.pg)).toBe(`'1.23456789'`);
    expect(sqliteKitDefaultDdl(string.lite)).toBe(`'1.23456789'`);
    expect(string.lines).toEqual([
      `[SCHEMA DRIFT] ${T}.a.typeSig: pg=PgNumeric:numeric(10,6) sqlite=SQLiteNumeric`,
    ]);
    expect(
      KNOWN_DIFFERENCES.filter((k) =>
        string.drifts.some((d) => k.match(d))
      ).map((k) => k.id)
    ).toEqual([]);
    expect(
      ALLOWED_TYPE_SIGNATURE_PAIRS.has(
        'PgNumeric:numeric(10,6) <=> SQLiteNumeric'
      )
    ).toBe(false);
    // (m) ALREADY DRIFTED (`.typeSig`) — pg `real` <=> sqlite `real`.
    const single = compare(
      () => pgReal('a').default(0.1),
      () => sqliteReal('a').default(0.1)
    );
    expect(single.lines).toEqual([
      `[SCHEMA DRIFT] ${T}.a.typeSig: pg=PgReal sqlite=SQLiteReal`,
    ]);
    expect(
      KNOWN_DIFFERENCES.filter((k) =>
        single.drifts.some((d) => k.match(d))
      ).map((k) => k.id)
    ).toEqual([]);
    expect(ALLOWED_TYPE_SIGNATURE_PAIRS.has('PgReal <=> SQLiteReal')).toBe(
      false
    );
    // (r) ALREADY DRIFTED (`.defaultDdl`, Part 1) — a number inside a pg
    // ARRAY default: the two texts are not even equal.
    const array = compare(
      () => number({ precision: 10, scale: 6 }).array().default([1.23456789]),
      () => sqliteText('a', { mode: 'json' }).default([1.23456789])
    );
    expect(array.lines).toEqual([
      `[SCHEMA DRIFT] ${T}.a.typeSig: pg=PgArray sqlite=SQLiteTextJson`,
      `[SCHEMA DRIFT] ${T}.a.defaultDdl: pg='{1.23456789}' sqlite='[1.23456789]'`,
    ]);
    // (j), (o) — no declared scale, so nothing is read BY THE SCALE GUARD:
    // the integer part overflowing the precision is not a SCALE member, and
    // the integer types carry no scale. (D30 (b) stays LOUD; D30 (c) is
    // guarded since Round 25 part 7 / R25.13, by a different reason.)
    expect(defaultExceedsScaleReason('1000', 6)).toBeUndefined();
    for (const builder of [
      pgInteger('a'),
      pgBigint('a', { mode: 'number' }),
      pgDoublePrecision('a'),
    ]) {
      expect(pgDeclaredNumericScale(built(builder))).toBeUndefined();
    }
    renderFailures.length = 0;
  });

  it('R25.12: LIVE — exactly the six `themes` coordinate columns declare a scale (numeric(10, 6)); 41 drift lines, 0 named failures; `1.23456789` spliced into the live pair is fatal through R19.7', () => {
    // (1) WHICH live pg columns declare a scale: the six columns of the
    // `themes.coordinates.typeSig` entry, and no other.
    const scaled: string[] = [];
    const defaults: unknown[] = [];
    for (const [base, { pg }] of realPairs()) {
      for (const c of pgTableConfig(pg).columns as any[]) {
        const scale = pgDeclaredNumericScale(c);
        if (scale === undefined) continue;
        scaled.push(`${base}.${c.name} ${c.getSQLType()} scale=${scale}`);
        defaults.push(c.default);
      }
    }
    expect(scaled.sort()).toEqual(
      [...THEMES_COORDINATE_COLUMNS]
        .map(
          (key) => `${key.slice(0, -'.typeSig'.length)} numeric(10, 6) scale=6`
        )
        .sort()
    );
    // None of them carries a default today.
    expect(defaults).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    // (2) The live run: 41 schema drift lines, nothing failed to render.
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(41);
    expect(renderFailures).toEqual([]);
    // (3) No `src/**` edit: the two LIVE `center_lat` columns of `themes` (pg
    // `numeric(10,6)`, sqlite `real`) are given a `1.23456789` default in
    // place and restored in `finally` — the in-place technique of R25.2.
    const pair = realPairs().get('themes')!;
    const pgCol = pgTableConfig(pair.pg).columns.find(
      (c: any) => c.name === 'center_lat'
    ) as any;
    const liteCol = sqliteTableConfig(pair.sqlite).columns.find(
      (c: any) => c.name === 'center_lat'
    ) as any;
    const saved = [pgCol.default, liteCol.default];
    try {
      pgCol.default = 1.23456789;
      liteCol.default = 1.23456789;
      renderFailures.length = 0;
      const after = collectRealDrifts();
      // NAMED, under the exact string R19.7 fails with.
      expect(renderFailures).toEqual([
        {
          table: 'themes',
          surface: 'defaultDdl:center_lat',
          reason: 'default-exceeds-scale:1.23456789',
        },
      ]);
      expect(printed()).toEqual([
        'themes.defaultDdl:center_lat:default-exceeds-scale:1.23456789',
      ]);
      // The ONE new drift line — EQUAL texts — that the `unmatched: 0` pin
      // fails with; every other line is byte-identical (the column's own
      // `.typeSig` line still matches its KNOWN_DIFFERENCES entry).
      const hit = after.filter((d) => d.key === 'themes.center_lat.defaultDdl');
      expect(hit.map((d) => d.line)).toEqual([
        '[SCHEMA DRIFT] themes.center_lat.defaultDdl: pg=1.23456789 sqlite=1.23456789',
      ]);
      expect(
        KNOWN_DIFFERENCES.filter((k) => k.match(hit[0])).map((k) => k.id)
      ).toEqual([]);
      expect(after.map((d) => d.line).filter((l) => l !== hit[0].line)).toEqual(
        before
      );
    } finally {
      pgCol.default = saved[0];
      liteCol.default = saved[1];
      renderFailures.length = 0;
    }
    // After the restore the live drift list is byte-identical (41 lines) and
    // nothing fails.
    expect(collectRealDrifts().map((d) => d.line)).toEqual(before);
    expect(renderFailures).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Round 25 part 7 — a non-integer number literal default on a pg integer
// column (R25.13), and the closure matrix (D30). Part 5 named the
// non-finite numbers and Part 6 the numbers beyond a declared scale; both
// took EQUAL DDL texts to mean the same stored value. Part 6 left ONE row
// it could not place — a finite non-integer on an integer column, silent
// on SQLite (run: stored as REAL) and unverifiable on PostgreSQL (not
// run; the documentation chain is at the helper block). This part guards
// it on the PostgreSQL side and places every other member of the class
// in the matrix at D30.
//
//   R25.13  `pgNonIntegerDefaultReason` / `pgNonIntegerTextReason` name a
//           finite non-integer number on a pg integer SQL type
//           (`smallint` / `integer` / `bigint` / `smallserial` / `serial`
//           / `bigserial`, read from `getSQLType()`), on the literal
//           (`defaultDdl`) and bare-SQL-template (`defaultExpr`) surfaces.
//           Composition (corrected in Round 26, part 4 / R26.4): non-finite
//           (R25.11) is named FIRST and a value is never named twice; between
//           scale (R25.12) and non-integer (here) NO order is claimed — the
//           two column sets are disjoint.
//
// PostgreSQL was not run: every PostgreSQL statement below is the
// documentation read at the helper block, cited as read. Every SQLite
// statement was run (better-sqlite3 13.2.0, SQLite 3.54.1) in a temporary
// probe, removed before this commit.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-25 non-integer number literal defaults on pg integer columns (#192)', () => {
  const T = 'r25_int';
  /** R19.7's naming — the string the live fail-closed control prints. */
  const printed = (): string[] =>
    renderFailures.map((f) => `${f.table}.${f.surface}:${f.reason}`);
  /** A builder is not a column: build a real table to read a built column. */
  const builtPg = (builder: any) =>
    pgTableConfig(pgTable('r25_int_types', { a: builder })).columns[0] as any;
  /** The `.typeSig` value of a pg `numeric(10, 6)` / sqlite `real` pair. */
  const LIVE_TYPESIG = 'pg=PgNumericNumber:numeric(10,6) sqlite=SQLiteReal';
  /** The comparator with BOTH table objects, as R25.12 runs it. */
  const compare = (pgBuild: () => any, liteBuild: () => any) => {
    const pg = pgTable(T, { a: pgBuild() });
    const lite = sqliteTable(T, { a: liteBuild() });
    renderFailures.length = 0;
    const drifts = comparePair(
      T,
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
    return {
      drifts,
      lines: drifts.map((d) => d.line),
      pg: pgTableConfig(pg).columns[0] as any,
      lite: sqliteTableConfig(lite).columns[0] as any,
    };
  };

  it('R25.13: the installed drizzle-orm 0.45.4 integer SQL types are exactly the six the guard reads from `getSQLType()`', () => {
    // `getSQLType()` returns (`node_modules/drizzle-orm/pg-core/columns/`):
    // PgSmallInt "smallint" (smallint.js:16-18), PgInteger "integer"
    // (integer.js:16-18), PgBigInt53/PgBigInt64 "bigint" (bigint.js:17-19,
    // :42-44), PgSerial "serial" (serial.js:17-19), PgSmallSerial
    // "smallserial" (smallserial.js:20-22), PgBigSerial53/64 "bigserial"
    // (bigserial.js:21-23, :47-49). The serial spellings are integer
    // columns by the PostgreSQL documentation itself (§8.1.4).
    const rows: ReadonlyArray<
      [builder: any, sqlType: string, integer: boolean]
    > = [
      [pgSmallint('a'), 'smallint', true],
      [pgInteger('a'), 'integer', true],
      [pgBigint('a', { mode: 'number' }), 'bigint', true],
      [pgBigint('a', { mode: 'bigint' }), 'bigint', true],
      [pgSerial('a'), 'serial', true],
      [pgSmallSerial('a'), 'smallserial', true],
      [pgBigSerial('a', { mode: 'number' }), 'bigserial', true],
      [pgBigSerial('a', { mode: 'bigint' }), 'bigserial', true],
      [pgDoublePrecision('a'), 'double precision', false],
      [pgReal('a'), 'real', false],
      [pgNumeric('a', { mode: 'number' }), 'numeric', false],
      [
        pgNumeric('a', { precision: 10, scale: 6, mode: 'number' }),
        'numeric(10, 6)',
        false,
      ],
      [pgText('a'), 'text', false],
      [pgBoolean('a'), 'boolean', false],
    ];
    for (const [builder, sqlType, integer] of rows) {
      const col = builtPg(builder);
      expect(col.getSQLType(), sqlType).toBe(sqlType);
      expect(pgIsIntegerColumn(col), sqlType).toBe(integer);
      // The guard itself: a non-integer number is named exactly on the
      // integer SQL types, and nowhere else.
      expect(pgNonIntegerDefaultReason(col, 1.5), sqlType).toBe(
        integer ? 'non-integer-default:1.5' : undefined
      );
    }
    // On an integer column ONLY a finite non-integer NUMBER is named:
    // integer-valued numbers, non-finite numbers (R25.11's reason, first
    // in the composition order) and every non-number literal are untouched.
    const intCol = builtPg(pgInteger('a'));
    for (const value of [
      5,
      2.0,
      2e3,
      0,
      -3,
      NaN,
      Infinity,
      -Infinity,
      '1.5',
      15n,
      null,
      undefined,
      true,
    ]) {
      expect(pgNonIntegerDefaultReason(intCol, value), String(value)).toBe(
        undefined
      );
    }
    expect(pgNonIntegerDefaultReason(intCol, -1.5)).toBe(
      'non-integer-default:-1.5'
    );
    expect(pgNonIntegerDefaultReason(intCol, 0.5)).toBe(
      'non-integer-default:0.5'
    );
    // The TEXT form (a bare SQL-template literal): the reason carries the
    // text as written; a non-bare or non-finite text is not this guard.
    expect(pgNonIntegerTextReason(intCol, '1.5')).toBe(
      'non-integer-default:1.5'
    );
    expect(pgNonIntegerTextReason(intCol, '+1.5')).toBe(
      'non-integer-default:+1.5'
    );
    expect(pgNonIntegerTextReason(intCol, '.5')).toBe('non-integer-default:.5');
    for (const text of [
      '2.0',
      '2e3',
      '5',
      '1e999',
      'NaN',
      '(1.5)',
      '1.5::integer',
      "'1.5'",
      '',
    ]) {
      expect(pgNonIntegerTextReason(intCol, text), text).toBeUndefined();
    }
    const scaledCol = builtPg(
      pgNumeric('a', { precision: 10, scale: 6, mode: 'number' })
    );
    expect(pgNonIntegerTextReason(scaledCol, '1.5')).toBeUndefined();
  });

  // REJECTED — a finite non-integer number on a pg integer column, EQUAL
  // texts on both sides. Each row is EXACTLY one named failure plus the
  // `.defaultDdl` drift (plus the pair's own `.typeSig` / serial drifts,
  // which are not R25.13's).
  interface IntRow {
    label: string;
    pg: () => any;
    lite: () => any;
    text: string;
    /** The pair's own drift lines apart from the `.defaultDdl` rejection. */
    own: string[];
  }
  const rejected: IntRow[] = [
    {
      label: '`1.5` on pg `integer` against sqlite `integer`',
      pg: () => pgInteger('a').default(1.5),
      lite: () => sqliteInteger('a').default(1.5),
      text: '1.5',
      own: [],
    },
    {
      label: '`2.5` on pg `integer` (the value the Part 5 probe ran)',
      pg: () => pgInteger('a').default(2.5),
      lite: () => sqliteInteger('a').default(2.5),
      text: '2.5',
      own: [],
    },
    {
      label: '`1.5` on pg `bigint` (number mode, PgBigInt53)',
      pg: () => pgBigint('a', { mode: 'number' }).default(1.5),
      lite: () => sqliteInteger('a').default(1.5),
      text: '1.5',
      own: [],
    },
    {
      label: '`1.5` on pg `smallint` — already drifted `.typeSig`, still named',
      pg: () => pgSmallint('a').default(1.5),
      lite: () => sqliteInteger('a').default(1.5),
      text: '1.5',
      own: [
        `[SCHEMA DRIFT] ${T}.a.typeSig: pg=PgSmallInt sqlite=SQLiteInteger`,
      ],
    },
    {
      label: '`1.5` on pg `serial` — an integer column with a sequence default',
      pg: () => pgSerial('a').default(1.5),
      lite: () => sqliteInteger('a').default(1.5),
      text: '1.5',
      own: [
        `[SCHEMA DRIFT] ${T}.a.notNull: pg=true sqlite=false`,
        `[SCHEMA DRIFT] ${T}.a.autoIncrement: pg=true sqlite=false`,
      ],
    },
    {
      label: '`1.5` on pg `bigserial` (number mode)',
      pg: () => pgBigSerial('a', { mode: 'number' }).default(1.5),
      lite: () => sqliteInteger('a').default(1.5),
      text: '1.5',
      own: [
        `[SCHEMA DRIFT] ${T}.a.typeSig: pg=PgBigSerial53 sqlite=SQLiteInteger`,
        `[SCHEMA DRIFT] ${T}.a.notNull: pg=true sqlite=false`,
        `[SCHEMA DRIFT] ${T}.a.autoIncrement: pg=true sqlite=false`,
      ],
    },
  ];
  for (const row of rejected) {
    it(`R25.13: REJECTED — ${row.label}`, () => {
      const { drifts, lines, pg, lite } = compare(row.pg, row.lite);
      // THE BLIND SPOT — everything the TEXT comparison looks at is EQUAL:
      // same shape, same canonical JS value, same DDL text on both sides.
      expect(defaultShape(pg), row.label).toBe('literal');
      expect(defaultShape(lite), row.label).toBe('literal');
      expect(dbDefaultIdentity(pg), row.label).toBe(dbDefaultIdentity(lite));
      expect(pgKitDefaultDdlComparable(pg), row.label).toBe(row.text);
      expect(sqliteKitDefaultDdl(lite), row.label).toBe(row.text);
      const reason = `non-integer-default:${row.text}`;
      const ddl = `[SCHEMA DRIFT] ${T}.a.defaultDdl: pg=${row.text} sqlite=${row.text}`;
      expect([...lines].sort(), row.label).toEqual([...row.own, ddl].sort());
      // EXACTLY one NAMED failure, under the string R19.7 fails with, and
      // UNMATCHED by KNOWN_DIFFERENCES (the `.defaultDdl` key has no entry).
      expect(renderFailures, row.label).toEqual([
        { table: T, surface: 'defaultDdl:a', reason },
      ]);
      expect(printed(), row.label).toEqual([`${T}.defaultDdl:a:${reason}`]);
      expect(
        drifts.flatMap((d) =>
          KNOWN_DIFFERENCES.filter((k) => k.match(d)).map((k) => k.id)
        ),
        row.label
      ).toEqual([]);
      renderFailures.length = 0;
    });
  }

  it('R25.13: UNTOUCHED — integer-valued numbers, non-integer numbers on non-integer pg types, and non-number literals give neither a named failure nor a `.defaultDdl` drift', () => {
    // `own` is the pair's own `.typeSig` line where the pair is not an
    // allowed one — present whatever the default, and not R25.13's.
    const rows: ReadonlyArray<{
      label: string;
      pg: () => any;
      lite: () => any;
      own: string[];
    }> = [
      {
        label: '`5` on pg integer',
        pg: () => pgInteger('a').default(5),
        lite: () => sqliteInteger('a').default(5),
        own: [],
      },
      {
        label: '`2.0` on pg integer — the JS value 2, text `2`',
        pg: () => pgInteger('a').default(2.0),
        lite: () => sqliteInteger('a').default(2.0),
        own: [],
      },
      {
        label: '`2e3` on pg integer — the JS value 2000',
        pg: () => pgInteger('a').default(2e3),
        lite: () => sqliteInteger('a').default(2e3),
        own: [],
      },
      {
        label: '`1.5` on pg double precision against sqlite real',
        pg: () => pgDoublePrecision('a').default(1.5),
        lite: () => sqliteReal('a').default(1.5),
        own: [],
      },
      {
        label: '`1.5` on pg real — own `.typeSig` only',
        pg: () => pgReal('a').default(1.5),
        lite: () => sqliteReal('a').default(1.5),
        own: [`[SCHEMA DRIFT] ${T}.a.typeSig: pg=PgReal sqlite=SQLiteReal`],
      },
      {
        label:
          '`1.5` on a pg `numeric` without precision — no scale, not integer',
        pg: () => pgNumeric('a', { mode: 'number' }).default(1.5),
        lite: () => sqliteReal('a').default(1.5),
        own: [
          `[SCHEMA DRIFT] ${T}.a.typeSig: pg=PgNumericNumber:numeric(undefined,undefined) sqlite=SQLiteReal`,
        ],
      },
      {
        label:
          '`1.5` on pg numeric(10, 6) — within scale, and not an integer type',
        pg: () =>
          pgNumeric('a', { precision: 10, scale: 6, mode: 'number' }).default(
            1.5
          ),
        lite: () => sqliteReal('a').default(1.5),
        own: [`[SCHEMA DRIFT] ${T}.a.typeSig: ${LIVE_TYPESIG}`],
      },
      {
        label: "the STRING `'1.5'` on pg integer (cast) — a non-number literal",
        pg: () => pgInteger('a').default('1.5' as any),
        lite: () => sqliteInteger('a').default('1.5' as any),
        own: [],
      },
      {
        label: 'the BIGINT `15n` on pg integer (cast) — a non-number literal',
        pg: () => pgInteger('a').default(15n as any),
        lite: () => sqliteInteger('a').default(15n as any),
        own: [],
      },
    ];
    for (const row of rows) {
      const { lines } = compare(row.pg, row.lite);
      expect(renderFailures, row.label).toEqual([]);
      expect([...lines].sort(), row.label).toEqual([...row.own].sort());
    }
    renderFailures.length = 0;
  });

  it('R25.13: COMPOSITION — non-finite is named FIRST and a value is never named twice; between scale and non-integer NO order is claimed (the column sets are disjoint)', () => {
    // Round 26, part 4 / R26.4 corrected this control. It claimed "the order
    // non-finite, then scale, then non-integer", but no column is both a
    // declared-scale numeric and an integer SQL type, so swapping the last two
    // guards left every assertion below green. What IS provable is stated and
    // tested here, and nothing is claimed about scale versus non-integer.
    // (1) NON-FINITE FIRST: on an integer column a non-finite number is also
    // "not an integer" (`Number.isInteger(NaN)` is false), and it keeps
    // R25.11's reason alone — the guard itself refuses a non-finite value.
    const intBuilder = builtPg(pgInteger('a'));
    for (const value of [NaN, Infinity, -Infinity]) {
      const spelling = String(value);
      expect(Number.isInteger(value), spelling).toBe(false);
      expect(
        pgNonIntegerDefaultReason(intBuilder, value),
        spelling
      ).toBeUndefined();
      const { lines } = compare(
        () => pgInteger('a').default(value),
        () => sqliteInteger('a').default(value)
      );
      expect(printed(), spelling).toEqual([
        `${T}.defaultDdl:a:non-finite-default:${spelling}`,
      ]);
      expect(lines, spelling).toEqual([
        `[SCHEMA DRIFT] ${T}.a.defaultDdl: pg=${spelling} sqlite=${spelling}`,
      ]);
    }
    // (2) The same on a SCALED column: R25.11's reason alone — a non-finite
    // spelling is not a number literal, so the scale guard reads nothing.
    for (const value of [NaN, Infinity, -Infinity]) {
      const spelling = String(value);
      compare(
        () =>
          pgNumeric('a', { precision: 10, scale: 6, mode: 'number' }).default(
            value
          ),
        () => sqliteReal('a').default(value)
      );
      expect(printed(), spelling).toEqual([
        `${T}.defaultDdl:a:non-finite-default:${spelling}`,
      ]);
    }
    // (3) SCALE, on a scaled column: a non-integer beyond the declared scale
    // keeps R25.12's reason alone.
    compare(
      () =>
        pgNumeric('a', { precision: 10, scale: 6, mode: 'number' }).default(
          1.23456789
        ),
      () => sqliteReal('a').default(1.23456789)
    );
    expect(printed()).toEqual([
      `${T}.defaultDdl:a:default-exceeds-scale:1.23456789`,
    ]);
    // (4) Scale 0 (`numeric(10)`): `1.5` is named for the scale, NOT as a
    // non-integer — one failure, the scale's.
    compare(
      () => pgNumeric('a', { precision: 10, mode: 'number' }).default(1.5),
      () => sqliteReal('a').default(1.5)
    );
    expect(printed()).toEqual([`${T}.defaultDdl:a:default-exceeds-scale:1.5`]);
    // (5) NON-INTEGER, on an integer column: its own reason alone.
    compare(
      () => pgInteger('a').default(1.5),
      () => sqliteInteger('a').default(1.5)
    );
    expect(printed()).toEqual([`${T}.defaultDdl:a:non-integer-default:1.5`]);
    // (6) WHY (3)-(5) PROVE NOTHING ABOUT THE ORDER of the last two: THE
    // COLUMN SETS ARE DISJOINT, as `getSQLType()` spells them. No SQL type
    // the scale guard reads is an integer type, and no integer type declares
    // a scale — so no column can ever reach both guards.
    const scaledBuilders: any[] = [
      pgNumeric('a', { precision: 10, scale: 6 }),
      pgNumeric('a', { precision: 10, scale: 6, mode: 'number' }),
      pgNumeric('a', { precision: 10, scale: 6, mode: 'bigint' }),
      pgNumeric('a', { precision: 10 }),
      pgNumeric('a', { precision: 2, scale: -3 }),
      pgDecimal('a', { precision: 10, scale: 6 }),
      pgCustomType<{ data: number }>({ dataType: () => 'decimal(10, 6)' })('a'),
    ];
    for (const builder of scaledBuilders) {
      const col = builtPg(builder);
      expect(pgDeclaredNumericScale(col), col.getSQLType()).toBeDefined();
      expect(pgIsIntegerColumn(col), col.getSQLType()).toBe(false);
    }
    for (const sqlType of PG_INTEGER_SQL_TYPES) {
      expect(/^(?:numeric|decimal)\(/.test(sqlType), sqlType).toBe(false);
    }
    // And every integer SQL type declares no scale.
    for (const [builder, sqlType] of [
      [pgSmallint('a'), 'smallint'],
      [pgInteger('a'), 'integer'],
      [pgBigint('a', { mode: 'number' }), 'bigint'],
      [pgBigint('a', { mode: 'bigint' }), 'bigint'],
      [pgSerial('a'), 'serial'],
      [pgSmallSerial('a'), 'smallserial'],
      [pgBigSerial('a', { mode: 'number' }), 'bigserial'],
      [pgBigSerial('a', { mode: 'bigint' }), 'bigserial'],
    ] as const) {
      const col = builtPg(builder);
      expect(col.getSQLType(), sqlType).toBe(sqlType);
      expect(pgIsIntegerColumn(col), sqlType).toBe(true);
      expect(pgDeclaredNumericScale(col), sqlType).toBeUndefined();
    }
    renderFailures.length = 0;
  });

  it('R25.13: REJECTED — the same bare number literal written as a SQL TEMPLATE on a pg integer column (the `defaultExpr` surface)', () => {
    const rows: ReadonlyArray<{
      label: string;
      pg: () => any;
      lite: () => any;
      text: string;
    }> = [
      {
        label: '`.default(sql`1.5`)` on pg integer',
        pg: () => pgInteger('a').default(sql`1.5`),
        lite: () => sqliteInteger('a').default(sql`1.5`),
        text: '1.5',
      },
      {
        label: '`.default(sql`+1.5`)` — a leading sign is a unary operator',
        pg: () => pgInteger('a').default(sql`+1.5`),
        lite: () => sqliteInteger('a').default(sql`+1.5`),
        text: '+1.5',
      },
    ];
    for (const row of rows) {
      const { lines, pg, lite } = compare(row.pg, row.lite);
      const reason = `non-integer-default:${row.text}`;
      expect(renderFailures, row.label).toEqual([
        { table: T, surface: 'defaultExpr:a', reason },
      ]);
      expect(printed(), row.label).toEqual([`${T}.defaultExpr:a:${reason}`]);
      expect(lines, row.label).toEqual([
        `[SCHEMA DRIFT] ${T}.a.defaultExpr: pg=db=${dbDefaultIdentity(pg)};app=none sqlite=db=${dbDefaultIdentity(lite)};app=none`,
      ]);
    }
    renderFailures.length = 0;
  });

  it('R25.13: UNTOUCHED — a SQL-template integer-valued literal on pg integer, and a non-integer on pg double precision', () => {
    for (const [label, pgBuild, liteBuild] of [
      [
        '`.default(sql`2.0`)` on pg integer',
        () => pgInteger('a').default(sql`2.0`),
        () => sqliteInteger('a').default(sql`2.0`),
      ],
      [
        '`.default(sql`2e3`)` on pg integer',
        () => pgInteger('a').default(sql`2e3`),
        () => sqliteInteger('a').default(sql`2e3`),
      ],
      [
        '`.default(sql`1.5`)` on pg double precision',
        () => pgDoublePrecision('a').default(sql`1.5`),
        () => sqliteReal('a').default(sql`1.5`),
      ],
    ] as const) {
      const { lines } = compare(pgBuild, liteBuild);
      expect(renderFailures, label).toEqual([]);
      expect(lines, label).toEqual([]);
    }
    renderFailures.length = 0;
  });

  it("R25.13 matrix controls — the allowed pairs are the eight listed plus the exact-key `themes.coordinates.typeSig` entry; the jsonb pair's number/boolean/bigint rows are already drifted or named, its null/string rows are the same value", () => {
    // The pairs the closure matrix (D30) ranges over, listed again here so
    // a new allowed pair cannot enter the gate without a matrix row.
    expect([...ALLOWED_TYPE_SIGNATURE_PAIRS].sort()).toEqual([
      'PgBigInt53 <=> SQLiteInteger',
      'PgBoolean <=> SQLiteBoolean',
      'PgDoublePrecision <=> SQLiteReal',
      'PgInteger <=> SQLiteInteger',
      'PgJsonb <=> SQLiteTextJson',
      'PgSerial <=> SQLiteInteger',
      'PgText <=> SQLiteText',
      'ts(ms) <=> ts(ms)',
    ]);
    const themesEntry = KNOWN_DIFFERENCES.find(
      (k) => k.id === 'themes.coordinates.typeSig'
    );
    expect(themesEntry, 'themes.coordinates.typeSig').toBeDefined();
    expect([...(themesEntry!.keys ?? [])].sort()).toEqual(
      [...THEMES_COORDINATE_COLUMNS].sort()
    );
    // PgJsonb <=> SQLiteTextJson, finite NUMBER: the pg mirror writes the
    // JSON text QUOTED (`'1.5'::jsonb`, cast dropped) where sqlite writes
    // it raw (`1.5`) — texts differ, so Part 1 already reports
    // `.defaultDdl` (ALREADY DRIFTED). Same JSON value, gate-loud.
    const jsonNum = compare(
      () => pgJsonb('a').default(1.5),
      () => sqliteText('a', { mode: 'json' }).default(1.5)
    );
    expect(jsonNum.lines).toEqual([
      `[SCHEMA DRIFT] ${T}.a.defaultDdl: pg='1.5' sqlite=1.5`,
    ]);
    expect(renderFailures).toEqual([]);
    // PgJsonb, BOOLEAN: the same shape (`'true'` vs `true`).
    const jsonBool = compare(
      () => pgJsonb('a').default(true),
      () => sqliteText('a', { mode: 'json' }).default(true)
    );
    expect(jsonBool.lines).toEqual([
      `[SCHEMA DRIFT] ${T}.a.defaultDdl: pg='true' sqlite=true`,
    ]);
    expect(renderFailures).toEqual([]);
    // PgJsonb, BIGINT (type-legal: the data type is `unknown`): the pg
    // mirror's `JSON.stringify(15n)` THROWS, so the existing R25.1
    // mechanism names it `error` (GUARDED, `error`).
    const jsonBigint = compare(
      () => pgJsonb('a').default(15n),
      () => sqliteText('a', { mode: 'json' }).default(15n)
    );
    expect(renderFailures).toEqual([
      { table: T, surface: 'defaultDdl:a', reason: 'error' },
    ]);
    expect(jsonBigint.lines).toEqual([
      `[SCHEMA DRIFT] ${T}.a.defaultDdl: pg=<render-failed:error> sqlite=15`,
    ]);
    renderFailures.length = 0;
    // PgJsonb, NULL and STRING: equal texts, same stored JSON value (SAME).
    for (const [label, value] of [
      ['null', null],
      ['a string', 'x'],
    ] as const) {
      const { lines } = compare(
        () => pgJsonb('a').default(value as any),
        () => sqliteText('a', { mode: 'json' }).default(value as any)
      );
      expect(renderFailures, label).toEqual([]);
      expect(lines, label).toEqual([]);
    }
    renderFailures.length = 0;
  });

  it('R25.13: LIVE — 41 drift lines, 0 named failures; `1.5` spliced into the live integer pair (`stories.community_id`) is fatal through R19.7', () => {
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(41);
    expect(renderFailures).toEqual([]);
    // No `src/**` edit: the two LIVE `community_id` columns of `stories`
    // (pg `integer`, sqlite `integer`) are given a `1.5` default in place
    // and restored in `finally`.
    const pair = realPairs().get('stories')!;
    const pgCol = pgTableConfig(pair.pg).columns.find(
      (c: any) => c.name === 'community_id'
    ) as any;
    const liteCol = sqliteTableConfig(pair.sqlite).columns.find(
      (c: any) => c.name === 'community_id'
    ) as any;
    expect(pgCol.getSQLType()).toBe('integer');
    expect(liteCol.getSQLType()).toBe('integer');
    const saved = [pgCol.default, liteCol.default];
    expect(saved).toEqual([undefined, undefined]);
    try {
      pgCol.default = 1.5;
      liteCol.default = 1.5;
      renderFailures.length = 0;
      const after = collectRealDrifts();
      expect(renderFailures).toEqual([
        {
          table: 'stories',
          surface: 'defaultDdl:community_id',
          reason: 'non-integer-default:1.5',
        },
      ]);
      expect(printed()).toEqual([
        'stories.defaultDdl:community_id:non-integer-default:1.5',
      ]);
      const hit = after.filter(
        (d) => d.key === 'stories.community_id.defaultDdl'
      );
      expect(hit.map((d) => d.line)).toEqual([
        '[SCHEMA DRIFT] stories.community_id.defaultDdl: pg=1.5 sqlite=1.5',
      ]);
      expect(
        KNOWN_DIFFERENCES.filter((k) => k.match(hit[0])).map((k) => k.id)
      ).toEqual([]);
      expect(after.map((d) => d.line).filter((l) => l !== hit[0].line)).toEqual(
        before
      );
    } finally {
      pgCol.default = saved[0];
      liteCol.default = saved[1];
      renderFailures.length = 0;
    }
    expect(collectRealDrifts().map((d) => d.line)).toEqual(before);
    expect(renderFailures).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// ROUND 25, PART 8 (R25.14) — re-map the generator fingerprints to the
// transformer on `main` (vite 8 / oxc) and leave no rendering hard-coded
// outside the map. `main` moved from vite 6 (esbuild) to vite 8.4.2 while
// this branch was open; the two map keys were re-pinned to the oxc re-print
// (see the map comment and D19). Every test factory that needs an approved
// source now takes it from the map via `approvedGeneratorSource`, so a
// future transformer change fails LOUD at the map/A.6 and moves every
// consumer with it. A.6 owns "the keys equal the live sources"; this block
// does not duplicate it.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-25 generator re-map to vite 8 (#192)', () => {
  it('R25.14: a generator built from the map (real globals captured) is byte-identical to its key, maps to its name, and satisfies its behaviour contract', () => {
    const rows: ReadonlyArray<{
      name: string;
      build: (source: string) => () => unknown;
    }> = [
      {
        name: 'now',
        build: (source) => Function('Date', `return ${source}`)(Date),
      },
      {
        name: 'uuid-v4-weak',
        build: (source) => Function('Math', `return ${source}`)(Math),
      },
    ];
    // Table-driven over the approved names in the map, in map order.
    expect(rows.map((r) => r.name)).toEqual([
      ...new Set(Object.values(APP_DEFAULT_GENERATOR_NAMES)),
    ]);
    for (const row of rows) {
      const source = approvedGeneratorSource(row.name);
      const fn = row.build(source);
      // Positive controls: byte-identical source, maps to the name, and the
      // behaviour contract accepts the real-globals generator.
      expect(generatorSource(fn), row.name).toBe(source);
      expect(generatorName(fn), row.name).toBe(row.name);
      expect(APP_GENERATOR_BEHAVIOUR[row.name](fn), row.name).toEqual({
        ok: true,
        reason: '',
      });
    }
    // The helper itself fails closed on an unregistered name.
    expect(() => approvedGeneratorSource('no-such-generator')).toThrow();
  });
});

// ---------------------------------------------------------------------------
// ROUND 26 — DEFAULTS (#192 slice 1). Three blockers of the Round 25 review,
// each closed as a CLASS here, plus the composition claim corrected:
//
//   R26.1  A default is SQL only when Drizzle BRANDS it SQL (`is(value, SQL)`),
//          never by "has a `queryChunks` array". sol's counterexample — a
//          `Date` carrying `queryChunks: []` on the LIVE `users.last_login_at`
//          pair — is a LITERAL and is rejected under `.defaultDdl`.
//   R26.2  A REAL default on an SQLite ROWID ALIAS is a NAMED failure: SQLite
//          ignores the DEFAULT clause when the column is omitted.
//   R26.3  A SQL default that is not a BARE number literal — once its
//          redundant outer parentheses are stripped — is a NAMED failure on a
//          pg column that declares a scale or is an integer type.
//   R26.4  The composition claim: non-finite first, never twice, and NO order
//          between scale and non-integer (the R25.13 composition control).
//
// PostgreSQL was not run anywhere in this block. The DDL texts and the stored
// values cited in the helper blocks come from the installed tools
// (drizzle-kit 0.31.11; SQLite 3.54.1 through better-sqlite3 13.2.0), read in
// temporary probes that were removed before this commit.
//
// THE R26.1 SWEEP — every place in this file that decides what a value is by
// a PROPERTY instead of the brand, with its direction and its disposition:
//   SILENT (a wrong answer could HIDE a drift) — FIXED, by the brand:
//     - `defaultShape` and `dbDefaultIdentity`, the two default sites: a
//       literal carrying `queryChunks` was compared as SQL and the literal
//       mirrors never ran (R26.1 below);
//     - `isSubqueryChunk`: it read `_.brand === 'Subquery'`, so a plain object
//       carrying it rendered as a real subquery while Drizzle binds such an
//       object as a parameter (`sql.js:160` against `:187-190`) — now
//       `safeIs(v, Subquery)`;
//     - `indexColumnToken` / `uniqueColumnsToken`: they read `.name`, so a
//       `SQL` carrying a `name` rendered as a COLUMN of that name while
//       Drizzle and drizzle-kit emit an expression (`pg-core/indexes.js:13`,
//       `bin.cjs:17164`, `:18683`) — a branded `SQL` is an expression now,
//       whatever it carries.
//   LOUD only (a false failure, never a hidden drift) — fixed the same way:
//     - `generatedIdentity`: the same duck typing for `generated.as`; it
//       reported a false drift (the sweep control below).
//   LOUD only — LEFT and named, not reworked:
//     - `formatSql`, the readable / reporting renderer ("never used for
//       identity"): it feeds the readable pins only;
//     - `renderSqlOld` and the test-local walkers of the Round 12 / Round 16
//       controls: a deliberately lossy historical baseline, not the comparator;
//     - the RECORDED DEFERRAL: the `instanceof` dispatch of `Name` /
//       `StringChunk` / `SQL.Aliased` in `encodeNode`.
//   NOT duck typing — left as is:
//     - `typeof v.getSQL === 'function'` is Drizzle's OWN `isSQLWrapper`
//       (`sql.js:11-13`), mirrored on purpose;
//     - `canonicalChunks`, `renderSql` and the brand checks of `encodeNode`
//       already use `safeIs`;
//     - reading `.config`, `.columns` or `.name` off an entry `getTableConfig`
//       has already typed (an index builder, a foreign key, a primary key, a
//       column of the raw array) is a data read, not a kind decision;
//     - REPORTED, not changed: `isAutoIncrement` reads the NOMINAL class name
//       (`columnType.includes('Serial')`), the gate's type-signature
//       convention. It is wrong only for a hand-written column class named
//       `*Serial*` that is not a sequence column.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-26 defaults (#192)', () => {
  const T = 'r26_defaults';
  /** R19.7's naming — the string the live fail-closed control prints. */
  const printed = (): string[] =>
    renderFailures.map((f) => `${f.table}.${f.surface}:${f.reason}`);
  /** A builder is not a column: build a real table to read a built column. */
  const builtPg = (builder: any) =>
    pgTableConfig(pgTable('r26_types', { a: builder })).columns[0] as any;
  const builtLite = (builder: any) =>
    sqliteTableConfig(sqliteTable('r26_types', { a: builder }))
      .columns[0] as any;
  /**
   * The comparator with BOTH table objects, as R25.13 runs it. `pgExtra` /
   * `liteExtra` add each table's extra config (indexes, checks, keys).
   */
  const compare = (
    pgBuild: () => any,
    liteBuild: () => any,
    pgExtra: (t: any) => any = () => [],
    liteExtra: (t: any) => any = pgExtra
  ) => {
    const pg = pgTable(T, { a: pgBuild() }, pgExtra);
    const lite = sqliteTable(T, { a: liteBuild() }, liteExtra);
    renderFailures.length = 0;
    const drifts = comparePair(
      T,
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
    return {
      drifts,
      lines: drifts.map((d) => d.line),
      pg: pgTableConfig(pg).columns[0] as any,
      lite: sqliteTableConfig(lite).columns[0] as any,
      liteConfig: sqliteTableConfig(lite),
    };
  };
  /** No `KNOWN_DIFFERENCES` entry accounts for ANY line of the pair. */
  const unmatchedByList = (drifts: Drift[]): string[] =>
    drifts.flatMap((d) =>
      KNOWN_DIFFERENCES.filter((k) => k.match(d)).map((k) => k.id)
    );

  // -------------------------------------------------------------------------
  // R26.1 — the brand.
  // -------------------------------------------------------------------------

  it('R26.1: `is(value, SQL)` — what the brand answers (`drizzle-orm/entity.js:3-25`), and why every site goes through `safeIs`', () => {
    // `:4-6` — anything that is not an object, and `null`: `false`.
    for (const v of [null, undefined, 7, NaN, 'x', true, 10n, Symbol('s')]) {
      expect(is(v, SQL), String(typeof v)).toBe(false);
    }
    // A function is not an object for `is`.
    expect(is((() => 1) as any, SQL)).toBe(false);
    // `:7-9` — `instanceof` first; `:15-24` — then the static `[entityKind]`
    // up the prototype chain.
    for (const v of [sql`1`, sql.empty(), new SQL([new StringChunk('7')])]) {
      expect(is(v, SQL)).toBe(true);
    }
    // Not branded: literals a `.default()` accepts without a cast — the
    // carriers of sol's counterexample among them.
    for (const v of [
      new Date(0),
      Object.assign(new Date(0), { queryChunks: [] }),
      [1],
      Object.assign([1], { queryChunks: [] }),
      { queryChunks: [] },
      { queryChunks: [new StringChunk('1')] },
      new String('x'),
      new Number(7),
      new Boolean(true),
      { queryChunks: [], getSQL: () => sql`1` },
    ]) {
      expect(is(v, SQL)).toBe(false);
    }
    // `:15` — `Object.getPrototypeOf(value).constructor` THROWS on a
    // prototype-less object; `safeIs` answers `false` instead, and `false` for
    // every non-object.
    expect(() => is(Object.create(null), SQL)).toThrow(TypeError);
    expect(safeIs(Object.create(null), SQL)).toBe(false);
    expect(safeIs(null, SQL)).toBe(false);
    expect(safeIs(7, SQL)).toBe(false);
    // The `null` default must stay a literal, and so must a prototype-less one.
    expect(defaultShape({ default: null })).toBe('literal');
    expect(dbDefaultIdentity({ default: null })).toBe('literal:null');
    expect(defaultShape({ default: Object.create(null) })).toBe('literal');
    expect(dbDefaultIdentity({ default: Object.create(null) })).toBe(
      'literal:json:{}'
    );
  });

  it("R26.1: sol's counterexample on the LIVE `users` pair — a `Date` carrying `queryChunks: []` is a LITERAL on both sides and is REJECTED under `users.last_login_at.defaultDdl`", () => {
    // No `src/**` edit: the two LIVE `last_login_at` columns of `users` (pg
    // `timestamp` with precision 3, sqlite `integer` in `timestamp_ms` mode)
    // are given the EXACT default of the counterexample in place and restored
    // in `finally` — the in-place technique of R25.2.
    const pair = realPairs().get('users')!;
    const pgCol = pgTableConfig(pair.pg).columns.find(
      (c: any) => c.name === 'last_login_at'
    ) as any;
    const liteCol = sqliteTableConfig(pair.sqlite).columns.find(
      (c: any) => c.name === 'last_login_at'
    ) as any;
    expect(pgCol).toBeDefined();
    expect(liteCol).toBeDefined();
    const saved = [pgCol.default, liteCol.default];
    expect(saved).toEqual([undefined, undefined]);
    // The live run: 41 schema drift lines, nothing failed to render.
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(41);
    expect(renderFailures).toEqual([]);
    const prefix = 'users.last_login_at';
    const beforeColumn = before.filter((line) => line.includes(` ${prefix}.`));
    const forged = (): Date => Object.assign(new Date(0), { queryChunks: [] });
    try {
      pgCol.default = forged();
      liteCol.default = forged();
      // (1) The property IS there, and the value is still a `Date` …
      expect(Array.isArray(pgCol.default.queryChunks)).toBe(true);
      expect(pgCol.default).toBeInstanceOf(Date);
      expect(Array.isArray(liteCol.default.queryChunks)).toBe(true);
      expect(liteCol.default).toBeInstanceOf(Date);
      // (2) … and it is a LITERAL on both sides: the brand says so.
      expect(safeIs(pgCol.default, SQL)).toBe(false);
      expect(safeIs(liteCol.default, SQL)).toBe(false);
      expect(defaultShape(pgCol)).toBe('literal');
      expect(defaultShape(liteCol)).toBe('literal');
      const identity = 'literal:json:"1970-01-01T00:00:00.000Z"';
      expect(dbDefaultIdentity(pgCol)).toBe(identity);
      expect(dbDefaultIdentity(liteCol)).toBe(identity);
      expect(defaultGenerator(pgCol)).toBe(identity);
      // (3) The two DDL texts, through the mirrors (`pgKitDefaultDdl`,
      //     `sqliteKitDefaultDdl`) — and the SAME two texts the installed
      //     tool writes for this declaration on each dialect: PostgreSQL
      //     `DEFAULT '1970-01-01T00:00:00.000Z'`, SQLite
      //     `DEFAULT '"1970-01-01T00:00:00.000Z"'` (read through `pushSchema`
      //     and `pushSQLiteSchema`, drizzle-kit 0.31.11).
      expect(pgKitDefaultDdl(pgCol)).toBe(`'1970-01-01T00:00:00.000Z'`);
      expect(pgKitDefaultDdlComparable(pgCol)).toBe(
        `'1970-01-01T00:00:00.000Z'`
      );
      expect(sqliteKitDefaultDdl(liteCol)).toBe(`'"1970-01-01T00:00:00.000Z"'`);
      // (4) THE GATE: no shape drift, no JS-value drift, NO named failure —
      //     the literal path is clean. The ONE new drift line is
      //     `.defaultDdl`, carrying the two texts, and it is unmatched by
      //     KNOWN_DIFFERENCES: the gate's `unmatched: 0` pin FAILS.
      renderFailures.length = 0;
      const after = collectRealDrifts();
      expect(renderFailures).toEqual([]);
      const hit = after.filter((d) => d.key === `${prefix}.defaultDdl`);
      expect(hit.map((d) => d.line)).toEqual([
        `[SCHEMA DRIFT] ${prefix}.defaultDdl: pg='1970-01-01T00:00:00.000Z' sqlite='"1970-01-01T00:00:00.000Z"'`,
      ]);
      expect(
        after.map((d) => d.line).filter((line) => line.includes(` ${prefix}.`))
      ).toEqual([...beforeColumn, hit[0].line]);
      expect(
        KNOWN_DIFFERENCES.filter((k) => k.match(hit[0])).map((k) => k.id)
      ).toEqual([]);
      // Every other line is byte-identical.
      expect(after.map((d) => d.line).filter((l) => l !== hit[0].line)).toEqual(
        before
      );
    } finally {
      pgCol.default = saved[0];
      liteCol.default = saved[1];
      renderFailures.length = 0;
    }
    // After the restore the live drift list is byte-identical (41 lines) and
    // nothing fails.
    expect(collectRealDrifts().map((d) => d.line)).toEqual(before);
    expect(renderFailures).toEqual([]);
  });

  it('R26.1: every literal kind that can carry a property is `literal`, with the SAME canonical token with or without `queryChunks: []`; a real `sql` default is still `sqlExpr`; an object Drizzle does not brand is `literal`', () => {
    // Each carrier beside the SAME value without the property.
    const rows: ReadonlyArray<
      [label: string, plain: () => unknown, forged: () => unknown]
    > = [
      [
        'a string wrapper',
        () => new String('x'),
        () => Object.assign(new String('x'), { queryChunks: [] }),
      ],
      [
        'a number wrapper',
        () => new Number(7),
        () => Object.assign(new Number(7), { queryChunks: [] }),
      ],
      [
        'a boolean wrapper',
        () => new Boolean(true),
        () => Object.assign(new Boolean(true), { queryChunks: [] }),
      ],
      [
        'an array',
        () => [1, 2],
        () => Object.assign([1, 2], { queryChunks: [] }),
      ],
      [
        'a Date',
        () => new Date(0),
        () => Object.assign(new Date(0), { queryChunks: [] }),
      ],
    ];
    for (const [label, plain, forged] of rows) {
      const carrier = forged();
      // The property IS an array — the old duck typing said `sqlExpr`.
      expect(Array.isArray((carrier as any).queryChunks), label).toBe(true);
      expect(is(carrier, SQL), label).toBe(false);
      expect(defaultShape({ default: carrier }), label).toBe('literal');
      // The SAME token as the plain value, on both sites and in the facets.
      const token = dbDefaultIdentity({ default: plain() });
      expect(token.startsWith('literal:'), label).toBe(true);
      expect(dbDefaultIdentity({ default: carrier }), label).toBe(token);
      expect(defaultGenerator({ default: carrier }), label).toBe(token);
      expect(defaultFacets({ default: carrier }), label).toEqual({
        db: token,
        app: 'none',
      });
    }
    // A plain object: the property is part of its JSON, so the carrier is its
    // own token — a literal all the same.
    const object = { a: 1, queryChunks: [] };
    expect(defaultShape({ default: object })).toBe('literal');
    expect(dbDefaultIdentity({ default: object })).toBe(
      'literal:json:{"a":1,"queryChunks":[]}'
    );
    // Objects Drizzle does not brand: literals, whatever they carry.
    for (const v of [
      {},
      { queryChunks: [] },
      { queryChunks: [new StringChunk('1')] },
      { queryChunks: [], getSQL: () => sql`length(token_hash)` },
    ]) {
      expect(is(v, SQL)).toBe(false);
      expect(defaultShape({ default: v })).toBe('literal');
      expect(dbDefaultIdentity({ default: v }).startsWith('literal:')).toBe(
        true
      );
    }
    // A real `sql` default: still `sqlExpr`, on both sites.
    for (const v of [sql`now()`, sql`1`, sql.empty(), new SQL([])]) {
      expect(defaultShape({ default: v })).toBe('sqlExpr');
      expect(dbDefaultIdentity({ default: v }).startsWith('sqlExpr:')).toBe(
        true
      );
    }
    expect(dbDefaultIdentity({ default: sql`1` })).toBe('sqlExpr:q:t:1:1');
    // Through the comparator: a carrier on a text pair is a LITERAL on both
    // sides, and the two mirrors then write two texts — the REJECTED path.
    // (The texts are the mirrors' and the tool's, read through `pushSchema`
    // and `pushSQLiteSchema`: pg interpolates the wrapper, `x`; sqlite
    // writes its JSON, `'"x"'`.)
    const carrier = (): any =>
      Object.assign(new String('x'), { queryChunks: [] }) as any;
    const { lines, pg, lite } = compare(
      () => pgText('a').default(carrier()),
      () => sqliteText('a').default(carrier())
    );
    expect(defaultShape(pg)).toBe('literal');
    expect(defaultShape(lite)).toBe('literal');
    expect(pgKitDefaultDdl(pg)).toBe('x');
    expect(sqliteKitDefaultDdl(lite)).toBe(`'"x"'`);
    expect(lines).toEqual([
      `[SCHEMA DRIFT] ${T}.a.defaultDdl: pg=x sqlite='"x"'`,
    ]);
    expect(renderFailures).toEqual([]);
    renderFailures.length = 0;
  });

  it('R26.1 sweep: `generated.as` is SQL by the brand too — a literal carrying `queryChunks` beside the same literal is NO drift (the duck typing reported a false one)', () => {
    // drizzle-kit's own test is the brand, on both dialects (`is(generated.as,
    // SQL)`, `bin.cjs:16981` and `:18607`).
    for (const [label, plain] of [
      ['a Date', () => new Date(0)],
      ['an array', () => [1]],
    ] as const) {
      const { lines, pg, lite } = compare(
        () => pgText('a').generatedAlwaysAs(plain() as any),
        () =>
          sqliteText('a').generatedAlwaysAs(
            Object.assign(plain(), { queryChunks: [] }) as any,
            { mode: 'stored' }
          )
      );
      expect(generatedIdentity(pg), label).toBe(generatedIdentity(lite));
      expect(generatedIdentity(pg), label).toMatch(/^expr:literal:/);
      expect(lines, label).toEqual([]);
      expect(renderFailures, label).toEqual([]);
    }
    // A real `sql` is still a SQL expression.
    const real = compare(
      () => pgText('a').generatedAlwaysAs(sql`'x'`),
      () => sqliteText('a').generatedAlwaysAs(sql`'x'`, { mode: 'stored' })
    );
    expect(generatedIdentity(real.pg)).toBe(
      "expr:sqlExpr:q:t:3:'x';type:always;mode:stored"
    );
    expect(real.lines).toEqual([]);
    expect(renderFailures).toEqual([]);
    renderFailures.length = 0;
  });

  it('R26.1 sweep: a plain object carrying `_.brand: "Subquery"` is NOT a Subquery — it no longer renders like a real one', () => {
    const real = new Subquery(sql`select 1`, {}, 's', false, []);
    const forged = {
      _: {
        brand: 'Subquery',
        sql: sql`select 1`,
        selectedFields: {},
        alias: 's',
        isWith: false,
        usedTables: [],
      },
    };
    expect(is(forged, Subquery)).toBe(false);
    expect(isSubqueryChunk(real)).toBe(true);
    expect(isSubqueryChunk(forged)).toBe(false);
    expect(forged._.brand).toBe('Subquery');
    // A real one still renders as its `u` node …
    expect(renderSql(real).startsWith('q:u:')).toBe(true);
    // … and the forged one FAILS CLOSED: it is neither a `Subquery` nor a
    // wrapper — what Drizzle binds as a parameter (`sql.js:187-190`) — so it
    // can never share the real one's identity.
    expect(() => renderSql(forged)).toThrow(SqlIdentityError);
    // Through the comparator: a CHECK holding the forged object on one side
    // and the real `Subquery` on the other is a NAMED failure plus a drift.
    // The two used to render EQUAL: no drift, no failure.
    const pg = pgTable(T, { a: pgText('a') }, (t) => [
      pgCheck('c', sql`${forged} = 1`),
    ]);
    const lite = sqliteTable(T, { a: sqliteText('a') }, (t) => [
      sqliteCheck('c', sql`${real} = 1`),
    ]);
    const compared = comparePair(
      T,
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
    expect(renderFailures).toEqual([
      { table: T, surface: 'check', reason: 'unsupported' },
    ]);
    expect(printed()).toEqual([`${T}.check:unsupported`]);
    // Two members that no longer compare equal: the pg one carries the
    // non-comparable placeholder, the sqlite one the real `u` identity.
    // (`checkKeys` records the pg failure again while it renders; the
    // failures the comparator recorded were asserted above.)
    renderFailures.length = 0;
    const pgMembers = [...checkKeys(pgTableConfig(pg))];
    const liteMembers = [...checkKeys(sqliteTableConfig(lite))];
    expect([...compared].map((d) => d.line).sort()).toEqual(
      [
        makeDrift(T, 'check', pgMembers[0], 'present', '<missing>'),
        makeDrift(T, 'check', liteMembers[0], '<missing>', 'present'),
      ]
        .map((d) => d.line)
        .sort()
    );
    expect(pgMembers[0]).toContain('<render-failed:unsupported>');
    expect(liteMembers[0]).toContain('q:u:');
    renderFailures.length = 0;
  });

  it('R26.1 sweep: an index member that is a BRANDED `SQL` is an EXPRESSION even when it carries a `name`', () => {
    const lite = sqliteTable(T, { a: sqliteText('a') });
    const named = Object.assign(sql`lower(${lite.a})`, { name: 'a' });
    expect(is(named, SQL)).toBe(true);
    expect(named.name).toBe('a');
    // The token is the expression's, not the column's.
    const expression = frameParts('expr', safeRender(named));
    expect(indexColumnToken(named)).toBe(expression);
    expect(indexColumnToken(named)).not.toBe(indexColumnToken(lite.a));
    expect(uniqueColumnsToken([named])).toBe(expression);
    // A plain column and an expression WITHOUT the property are unchanged.
    expect(indexColumnToken(lite.a)).toBe(
      frameParts('a', 'asc=default', 'nulls=default', 'opclass=default')
    );
    // Through the comparator: an index on the column beside the SAME
    // expression index — equal with or without the carried `name` …
    const indexPair = (pgMember: (t: any) => any) => {
      const pg = pgTable(T, { a: pgText('a') }, (t) => [
        pgIndex('i').on(pgMember(t)),
      ]);
      const sq = sqliteTable(T, { a: sqliteText('a') }, (t) => [
        sqliteIndex('i').on(sql`lower(${t.a})`),
      ]);
      renderFailures.length = 0;
      return comparePair(
        T,
        pgTableConfig(pg),
        sqliteTableConfig(sq),
        undefined,
        pg,
        sq
      );
    };
    expect(indexPair((t) => sql`lower(${t.a})`)).toEqual([]);
    expect(renderFailures).toEqual([]);
    expect(
      indexPair((t) => Object.assign(sql`lower(${t.a})`, { name: 'a' }))
    ).toEqual([]);
    expect(renderFailures).toEqual([]);
    // … and an expression index whose `SQL` carries `name: 'a'` on one side,
    // beside a plain COLUMN index on the other, is a DRIFT under `index`. It
    // used to compare EQUAL: Drizzle and drizzle-kit emit the expression.
    const pg = pgTable(T, { a: pgText('a') }, (t) => [
      pgIndex('i').on(Object.assign(sql`lower(${t.a})`, { name: 'a' }) as any),
    ]);
    const sqLite = sqliteTable(T, { a: sqliteText('a') }, (t) => [
      sqliteIndex('i').on(t.a),
    ]);
    renderFailures.length = 0;
    const drifts = comparePair(
      T,
      pgTableConfig(pg),
      sqliteTableConfig(sqLite),
      undefined,
      pg,
      sqLite
    );
    const pgSet = nonUniqueIndexes(pgTableConfig(pg));
    const liteSet = nonUniqueIndexes(sqliteTableConfig(sqLite));
    expect(pgSet.size).toBe(1);
    expect(liteSet.size).toBe(1);
    expect([...pgSet][0]).not.toBe([...liteSet][0]);
    expect(drifts.map((d) => d.key)).toEqual(
      [
        makeDrift(T, 'index', [...pgSet][0], 'present', '<missing>'),
        makeDrift(T, 'index', [...liteSet][0], '<missing>', 'present'),
      ]
        .sort((x, y) => (x.key < y.key ? -1 : 1))
        .map((d) => d.key)
    );
    // The two members: the same expression on both sides when the `SQL` does
    // not carry the property (above, no drift); here a column on one side and
    // an expression on the other.
    expect([...liteSet][0]).toContain(frameParts('a', 'asc=default'));
    expect(renderFailures).toEqual([]);
    renderFailures.length = 0;
  });

  // -------------------------------------------------------------------------
  // R26.2 — a REAL default on an SQLite rowid alias.
  // -------------------------------------------------------------------------

  it('R26.2: `sqliteIsRowidAlias` — the three conditions, as the DDL spells them', () => {
    /** A sqlite column built in a real table, with that table's config. */
    const build = (builder: any, extra?: (t: any) => any) => {
      const table = sqliteTable(
        'r26_alias',
        { a: builder, b: sqliteText('b') },
        extra
      );
      const config = sqliteTableConfig(table);
      return { col: config.columns[0] as any, config };
    };
    // (1) The declared type is EXACTLY `INTEGER` — the DDL type text
    //     (`getSQLType()`), whatever the column's class or mode.
    for (const builder of [
      sqliteInteger('a'),
      sqliteInteger('a', { mode: 'boolean' }),
      sqliteInteger('a', { mode: 'timestamp_ms' }),
      sqliteCustomType<{ data: number }>({ dataType: () => 'INTEGER' })('a'),
    ]) {
      const key = build(builder.primaryKey());
      expect(key.col.getSQLType().toLowerCase()).toBe('integer');
      expect(sqliteIsRowidAlias(key.col, key.config)).toBe(true);
    }
    //     NOT `int`, `bigint`, `numeric`, `real` or `text`: each is a primary
    //     key below, none is an alias.
    for (const builder of [
      sqliteCustomType<{ data: number }>({ dataType: () => 'int' })('a'),
      sqliteCustomType<{ data: number }>({ dataType: () => 'bigint' })('a'),
      sqliteNumeric('a'),
      sqliteReal('a'),
      sqliteText('a'),
    ]) {
      const key = build(builder.primaryKey());
      expect(key.col.primary).toBe(true);
      expect(
        sqliteIsRowidAlias(key.col, key.config),
        key.col.getSQLType()
      ).toBe(false);
    }
    // (3) A single-column PRIMARY KEY: the column's own flag …
    const flagged = build(sqliteInteger('a').primaryKey());
    expect(flagged.col.primary).toBe(true);
    expect(sqliteIsRowidAlias(flagged.col, flagged.config)).toBe(true);
    //     … with `AUTOINCREMENT` (still an alias) …
    const auto = build(sqliteInteger('a').primaryKey({ autoIncrement: true }));
    expect(auto.col.autoIncrement).toBe(true);
    expect(sqliteIsRowidAlias(auto.col, auto.config)).toBe(true);
    //     … or the ONE table-level key that names it alone — the column's own
    //     flag is false there; drizzle-kit prints both as `PRIMARY KEY`
    //     (`bin.cjs:18749-18765`).
    const tableLevel = build(sqliteInteger('a'), (t) => [
      sqlitePrimaryKey({ columns: [t.a] }),
    ]);
    expect(tableLevel.col.primary).toBe(false);
    expect(tableLevel.config.primaryKeys).toHaveLength(1);
    expect(tableLevel.config.primaryKeys[0].columns[0]).toBe(tableLevel.col);
    expect(sqliteIsRowidAlias(tableLevel.col, tableLevel.config)).toBe(true);
    // NOT an alias: no primary key at all …
    const plain = build(sqliteInteger('a'));
    expect(plain.col.primary).toBe(false);
    expect(sqliteIsRowidAlias(plain.col, plain.config)).toBe(false);
    //     … or a composite key, whatever a column's own flag says.
    const composite = build(sqliteInteger('a').primaryKey(), (t) => [
      sqlitePrimaryKey({ columns: [t.a, t.b] }),
    ]);
    expect(composite.col.primary).toBe(true);
    expect(sqliteIsRowidAlias(composite.col, composite.config)).toBe(false);
    // (4) `WITHOUT ROWID` and `INTEGER PRIMARY KEY DESC` are not declarable by
    //     Drizzle — read, see the helper block: nothing is left to read here.
  });

  /** One pair whose sqlite column is a rowid alias carrying a REAL default. */
  interface AliasRow {
    label: string;
    pg: () => any;
    lite: () => any;
    pgExtra?: (t: any) => any;
    liteExtra?: (t: any) => any;
    /** The ONE named failure expected. */
    reason: string;
  }

  /**
   * Run one row of the table: EXACTLY its named failure plus the `.defaultDdl`
   * drift carrying the two mirror texts — computed, never typed — and nothing
   * else. Every pair below is an allowed type pair, so the default is the
   * pair's only difference.
   */
  const verifyAlias = (row: AliasRow): void => {
    const { drifts, lines, pg, lite, liteConfig } = compare(
      row.pg,
      row.lite,
      row.pgExtra,
      row.liteExtra
    );
    const label = row.label;
    // THE BLIND SPOT — everything the gate looked at is EQUAL: the shape and
    // the canonical JS value …
    expect(defaultShape(pg), label).toBe('literal');
    expect(defaultShape(lite), label).toBe('literal');
    expect(dbDefaultIdentity(pg), label).toBe(dbDefaultIdentity(lite));
    // … on a column that IS a rowid alias and carries a REAL default.
    expect(sqliteIsRowidAlias(lite, liteConfig), label).toBe(true);
    expect(lite.default, label).not.toBeUndefined();
    const ddl = makeDrift(
      T,
      'a.defaultDdl',
      '',
      pgKitDefaultDdlComparable(pg),
      sqliteKitDefaultDdl(lite)
    ).line;
    expect(lines, label).toEqual([ddl]);
    expect(renderFailures, label).toEqual([
      { table: T, surface: 'defaultDdl:a', reason: row.reason },
    ]);
    expect(printed(), label).toEqual([`${T}.defaultDdl:a:${row.reason}`]);
    expect(unmatchedByList(drifts), label).toEqual([]);
    renderFailures.length = 0;
  };

  // REJECTED — a literal default of each kind on a rowid alias.
  const aliasRows: ReadonlyArray<AliasRow> = [
    {
      label: "the number `7` on an integer primary key (sol's counterexample)",
      pg: () => pgInteger('a').primaryKey().default(7),
      lite: () => sqliteInteger('a').primaryKey().default(7),
      reason: 'rowid-alias-default:number:7',
    },
    {
      // The two texts are the mirrors' (`2` and `2`): the tool itself cannot
      // write a bigint default at all — it throws `Do not know how to
      // serialize a BigInt` on both dialects (D28).
      label: 'the bigint `2n` on an integer primary key (cast)',
      pg: () =>
        pgInteger('a')
          .primaryKey()
          .default(2n as any),
      lite: () =>
        sqliteInteger('a')
          .primaryKey()
          .default(2n as any),
      reason: 'rowid-alias-default:bigint:2',
    },
    {
      label: "the string `'7'` on an integer primary key",
      pg: () =>
        pgInteger('a')
          .primaryKey()
          .default('7' as any),
      lite: () =>
        sqliteInteger('a')
          .primaryKey()
          .default('7' as any),
      reason: 'rowid-alias-default:string:7',
    },
    {
      label: '`false` on a boolean-mode key',
      pg: () => pgBoolean('a').primaryKey().default(false),
      lite: () =>
        sqliteInteger('a', { mode: 'boolean' }).primaryKey().default(false),
      reason: 'rowid-alias-default:boolean:false',
    },
    {
      label: 'a `Date` on a millisecond-timestamp key',
      pg: () =>
        pgTimestamp('a', { precision: 3 }).primaryKey().default(new Date(0)),
      lite: () =>
        sqliteInteger('a', { mode: 'timestamp_ms' })
          .primaryKey()
          .default(new Date(0)),
      reason: 'rowid-alias-default:json:"1970-01-01T00:00:00.000Z"',
    },
    {
      label: 'the array `[1]` on an integer primary key (cast)',
      pg: () =>
        pgInteger('a')
          .primaryKey()
          .default([1] as any),
      lite: () =>
        sqliteInteger('a')
          .primaryKey()
          .default([1] as any),
      reason: 'rowid-alias-default:json:[1]',
    },
    {
      label: 'the plain object `{ a: 1 }` on an integer primary key (cast)',
      pg: () =>
        pgInteger('a')
          .primaryKey()
          .default({ a: 1 } as any),
      lite: () =>
        sqliteInteger('a')
          .primaryKey()
          .default({ a: 1 } as any),
      reason: 'rowid-alias-default:json:{"a":1}',
    },
    {
      label: 'an explicit `null` on an integer primary key (cast)',
      pg: () =>
        pgInteger('a')
          .primaryKey()
          .default(null as any),
      lite: () =>
        sqliteInteger('a')
          .primaryKey()
          .default(null as any),
      reason: 'rowid-alias-default:null',
    },
    {
      label: '`7` on an `AUTOINCREMENT` key beside a pg `serial`',
      pg: () => pgSerial('a').primaryKey().default(7),
      lite: () =>
        sqliteInteger('a').primaryKey({ autoIncrement: true }).default(7),
      reason: 'rowid-alias-default:number:7',
    },
    {
      label: '`7` under a table-level single-column primary key',
      pg: () => pgInteger('a').default(7),
      lite: () => sqliteInteger('a').default(7),
      pgExtra: (t) => [pgPrimaryKey({ columns: [t.a] })],
      liteExtra: (t) => [sqlitePrimaryKey({ columns: [t.a] })],
      reason: 'rowid-alias-default:number:7',
    },
  ];
  for (const row of aliasRows) {
    it(`R26.2: REJECTED — ${row.label}`, () => {
      verifyAlias(row);
    });
  }

  it("R26.2: the tool's own DDL for the first row — `integer PRIMARY KEY DEFAULT 7 NOT NULL` on both dialects is what the two mirrors write", () => {
    // Read through the installed tool (see the helper block): SQLite
    // `` `community_id` integer PRIMARY KEY DEFAULT 7 NOT NULL ``, PostgreSQL
    // `` "community_id" integer PRIMARY KEY DEFAULT 7 NOT NULL `` — the text
    // after `DEFAULT` is `7` on both.
    const { pg, lite } = compare(
      () => pgInteger('community_id').primaryKey().default(7),
      () => sqliteInteger('community_id').primaryKey().default(7)
    );
    expect([pg.getSQLType(), pg.primary, pg.notNull]).toEqual([
      'integer',
      true,
      true,
    ]);
    expect([lite.getSQLType(), lite.primary, lite.notNull]).toEqual([
      'integer',
      true,
      true,
    ]);
    expect(pgKitDefaultDdl(pg)).toBe('7');
    expect(sqliteKitDefaultDdl(lite)).toBe('7');
  });

  it('R26.2: NOT REJECTED — a rowid alias with NO real default (the D3 artifact), and keys that are not rowid aliases', () => {
    const negatives: ReadonlyArray<{
      label: string;
      pg: () => any;
      lite: () => any;
      alias: boolean;
    }> = [
      {
        label: 'an integer primary key with NO real default',
        pg: () => pgInteger('a').primaryKey(),
        lite: () => sqliteInteger('a').primaryKey(),
        alias: true,
      },
      {
        label: 'the same key with `AUTOINCREMENT`',
        pg: () => pgSerial('a').primaryKey(),
        lite: () => sqliteInteger('a').primaryKey({ autoIncrement: true }),
        alias: true,
      },
      {
        label: 'a key declared `int` (not `INTEGER`) with `.default(7)`',
        pg: () => pgInteger('a').primaryKey().default(7),
        lite: () =>
          sqliteCustomType<{ data: number }>({ dataType: () => 'int' })('a')
            .primaryKey()
            .default(7),
        alias: false,
      },
      {
        label: "a `text` primary key with `.default('7')`",
        pg: () => pgText('a').primaryKey().default('7'),
        lite: () => sqliteText('a').primaryKey().default('7'),
        alias: false,
      },
      {
        label: 'a json-mode `text` primary key with `.default([1])`',
        pg: () => pgJsonb('a').primaryKey().default([1]),
        lite: () => sqliteText('a', { mode: 'json' }).primaryKey().default([1]),
        alias: false,
      },
      {
        label: 'a `real` primary key with `.default(1.5)`',
        pg: () => pgDoublePrecision('a').primaryKey().default(1.5),
        lite: () => sqliteReal('a').primaryKey().default(1.5),
        alias: false,
      },
      {
        label: 'a NON-primary `integer` column with `.default(7)`',
        pg: () => pgInteger('a').default(7),
        lite: () => sqliteInteger('a').default(7),
        alias: false,
      },
    ];
    for (const row of negatives) {
      const { drifts, lines, lite, liteConfig } = compare(row.pg, row.lite);
      expect(sqliteIsRowidAlias(lite, liteConfig), row.label).toBe(row.alias);
      expect(renderFailures, row.label).toEqual([]);
      // Nothing on any default surface. What is left is the pair's own type
      // line (the `int` key is not an allowed pair), and it is unmatched.
      expect(
        lines.filter((line) => line.includes('.default')),
        row.label
      ).toEqual([]);
      expect(
        lines.filter((line) => !line.includes('.typeSig')),
        row.label
      ).toEqual([]);
      expect(unmatchedByList(drifts), row.label).toEqual([]);
      renderFailures.length = 0;
    }
    // A column of a COMPOSITE key is no rowid alias, whatever its own flag
    // says: the pair reports nothing at all.
    const pg = pgTable(
      T,
      { a: pgInteger('a').default(7), b: pgText('b') },
      (t) => [pgPrimaryKey({ columns: [t.a, t.b] })]
    );
    const lite = sqliteTable(
      T,
      { a: sqliteInteger('a').default(7), b: sqliteText('b') },
      (t) => [sqlitePrimaryKey({ columns: [t.a, t.b] })]
    );
    const liteConfig = sqliteTableConfig(lite);
    const liteCol = liteConfig.columns[0] as any;
    expect(sqliteIsRowidAlias(liteCol, liteConfig)).toBe(false);
    renderFailures.length = 0;
    expect(
      comparePair(T, pgTableConfig(pg), liteConfig, undefined, pg, lite)
    ).toEqual([]);
    expect(renderFailures).toEqual([]);
    // THE D3 ARTIFACT ITSELF: `hasDefault === true` with `default ===
    // undefined` is `none`, and gives nothing.
    const artifact = compare(
      () => pgInteger('a').primaryKey(),
      () => sqliteInteger('a').primaryKey()
    );
    expect(artifact.lite.hasDefault).toBe(true);
    expect(artifact.lite.default).toBeUndefined();
    expect(defaultShape(artifact.lite)).toBe('none');
    expect(artifact.lines).toEqual([]);
    expect(renderFailures).toEqual([]);
    renderFailures.length = 0;
  });

  it('R26.2: COMPOSITION — on a rowid alias a value an earlier guard names keeps THAT reason; a value is never named twice', () => {
    const rows: ReadonlyArray<[value: number, reason: string]> = [
      [7, 'rowid-alias-default:number:7'],
      [1.5, 'non-integer-default:1.5'],
      [-1.5, 'non-integer-default:-1.5'],
      [NaN, 'non-finite-default:NaN'],
      [Infinity, 'non-finite-default:Infinity'],
      [-Infinity, 'non-finite-default:-Infinity'],
    ];
    for (const [value, reason] of rows) {
      const { lines } = compare(
        () => pgInteger('a').primaryKey().default(value),
        () => sqliteInteger('a').primaryKey().default(value)
      );
      // ONE named failure: non-finite first, then non-integer, and only then
      // the rowid alias.
      expect(renderFailures, String(value)).toEqual([
        { table: T, surface: 'defaultDdl:a', reason },
      ]);
      expect(lines, String(value)).toEqual([
        `[SCHEMA DRIFT] ${T}.a.defaultDdl: pg=${value} sqlite=${value}`,
      ]);
    }
    renderFailures.length = 0;
  });

  it('R26.2: the SQL-template twin — a SQL default on a rowid alias is `rowid-alias-default:<bare text>` under `defaultExpr`, named after the pg guards (never twice)', () => {
    // The clause is ignored just the same (run; see the helper block).
    const intKey = () => pgInteger('a').primaryKey();
    const liteKey = () => sqliteInteger('a').primaryKey();
    const exprLine = (pg: any, lite: any): string =>
      `[SCHEMA DRIFT] ${T}.a.defaultExpr: pg=db=${dbDefaultIdentity(pg)};app=none sqlite=db=${dbDefaultIdentity(lite)};app=none`;
    const rows: ReadonlyArray<[label: string, text: string, reason: string]> = [
      ['`.default(sql`7`)`', '7', 'rowid-alias-default:7'],
      [
        '`.default(sql`(7)`)` — the same constant in parentheses',
        '(7)',
        'rowid-alias-default:7',
      ],
      ['`.default(sql` 7 `)`', ' 7 ', 'rowid-alias-default:7'],
      ['`.default(sql`-2`)`', '-2', 'rowid-alias-default:-2'],
      // NEVER TWICE — a text the pg guards name keeps THEIR reason.
      [
        '`.default(sql`(1.5)`)` — non-integer, not rowid-alias',
        '(1.5)',
        'non-integer-default:1.5',
      ],
      [
        '`.default(sql`Infinity`)` — non-finite, not rowid-alias',
        'Infinity',
        'non-finite-default:Infinity',
      ],
      [
        '`.default(sql`(NaN)`)` — non-finite, in parentheses',
        '(NaN)',
        'non-finite-default:NaN',
      ],
      [
        '`.default(sql`CAST(1.5 AS integer)`)` — non-bare, not rowid-alias',
        'CAST(1.5 AS integer)',
        'non-bare-sql-default:CAST(1.5 AS integer)',
      ],
    ];
    for (const [label, text, reason] of rows) {
      const { lines, pg, lite } = compare(
        () => intKey().default(sql.raw(text)),
        () => liteKey().default(sql.raw(text))
      );
      expect(defaultShape(pg), label).toBe('sqlExpr');
      expect(defaultShape(lite), label).toBe('sqlExpr');
      expect(renderFailures, label).toEqual([
        { table: T, surface: 'defaultExpr:a', reason },
      ]);
      expect(lines, label).toEqual([exprLine(pg, lite)]);
    }
    // The pg column need not be one the pg guards protect: on a
    // millisecond-timestamp key `.defaultNow()` on both sides, only the
    // alias is named — with the SQLITE text, its parentheses stripped.
    const now = compare(
      () => pgTimestamp('a', { precision: 3 }).primaryKey().defaultNow(),
      () =>
        sqliteInteger('a', { mode: 'timestamp_ms' }).primaryKey().defaultNow()
    );
    expect(renderFailures).toEqual([
      {
        table: T,
        surface: 'defaultExpr:a',
        reason:
          "rowid-alias-default:cast((julianday('now') - 2440587.5)*86400000 as integer)",
      },
    ]);
    expect(now.lines).toEqual([exprLine(now.pg, now.lite)]);
    renderFailures.length = 0;
  });

  it("R26.2: LIVE — the 19 sqlite rowid aliases carry no real default (41 drift lines, 0 named failures); sol's `.default(7)` on the live `community_map_configs` pair is fatal through R19.7", () => {
    // (1) WHICH live sqlite columns are rowid aliases: the four keys of D3
    // (no autoIncrement) and the fifteen `id` keys of D5 — and no other.
    const plain: string[] = [];
    const autoIncrement: string[] = [];
    const withDefault: string[] = [];
    for (const [base, { sqlite }] of realPairs()) {
      const config = sqliteTableConfig(sqlite);
      for (const c of config.columns as any[]) {
        if (!sqliteIsRowidAlias(c, config)) continue;
        (c.autoIncrement === true ? autoIncrement : plain).push(
          `${base}.${c.name}`
        );
        if (c.default !== undefined) withDefault.push(`${base}.${c.name}`);
      }
    }
    expect(plain.sort()).toEqual([
      'communityArchiveCustody.community_id',
      'communityMapConfigs.community_id',
      'communityStewards.community_id',
      'installationBootstrap.id',
    ]);
    expect(autoIncrement.sort()).toEqual([
      'attachments.id',
      'auditEntries.id',
      'claimTokens.id',
      'communities.id',
      'exportTokens.id',
      'externalMediaLinks.id',
      'importManifests.id',
      'loginCodes.id',
      'places.id',
      'speakers.id',
      'stories.id',
      'storyPlaces.id',
      'storySpeakers.id',
      'themes.id',
      'users.id',
    ]);
    expect(withDefault).toEqual([]);
    // (2) The live run: 41 schema drift lines, nothing failed to render.
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(41);
    expect(renderFailures).toEqual([]);
    // (3) No `src/**` edit: the two LIVE `community_id` declarations of
    // `community_map_configs` (pg `integer` primary key, sqlite `integer`
    // primary key) are given `.default(7)` in place and restored in `finally`.
    const pair = realPairs().get('communityMapConfigs')!;
    const pgCol = pgTableConfig(pair.pg).columns.find(
      (c: any) => c.name === 'community_id'
    ) as any;
    const liteCol = sqliteTableConfig(pair.sqlite).columns.find(
      (c: any) => c.name === 'community_id'
    ) as any;
    expect(pgCol).toBeDefined();
    expect(liteCol).toBeDefined();
    expect([pgCol.getSQLType(), liteCol.getSQLType()]).toEqual([
      'integer',
      'integer',
    ]);
    expect(sqliteIsRowidAlias(liteCol, sqliteTableConfig(pair.sqlite))).toBe(
      true
    );
    const saved = [pgCol.default, liteCol.default];
    expect(saved).toEqual([undefined, undefined]);
    // The artifact of D3: the key already reports `hasDefault === true`.
    expect(liteCol.hasDefault).toBe(true);
    const key = 'communityMapConfigs.community_id.defaultDdl';
    try {
      pgCol.default = 7;
      liteCol.default = 7;
      renderFailures.length = 0;
      const after = collectRealDrifts();
      // NAMED, under the exact string R19.7 fails with.
      expect(renderFailures).toEqual([
        {
          table: 'communityMapConfigs',
          surface: 'defaultDdl:community_id',
          reason: 'rowid-alias-default:number:7',
        },
      ]);
      expect(printed()).toEqual([
        'communityMapConfigs.defaultDdl:community_id:rowid-alias-default:number:7',
      ]);
      // The ONE new drift line — EQUAL texts — that the `unmatched: 0` pin
      // fails with; every other line is byte-identical.
      const hit = after.filter((d) => d.key === key);
      expect(hit.map((d) => d.line)).toEqual([
        '[SCHEMA DRIFT] communityMapConfigs.community_id.defaultDdl: pg=7 sqlite=7',
      ]);
      expect(
        KNOWN_DIFFERENCES.filter((k) => k.match(hit[0])).map((k) => k.id)
      ).toEqual([]);
      expect(after.map((d) => d.line).filter((l) => l !== hit[0].line)).toEqual(
        before
      );
    } finally {
      pgCol.default = saved[0];
      liteCol.default = saved[1];
      renderFailures.length = 0;
    }
    // After the restore the live drift list is byte-identical (41 lines) and
    // nothing fails.
    expect(collectRealDrifts().map((d) => d.line)).toEqual(before);
    expect(renderFailures).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // R26.3 — a SQL default that is not a bare number literal.
  // -------------------------------------------------------------------------

  it('R26.3: `stripOuterParens` removes REDUNDANT OUTER parentheses — balanced, repeated — and nothing else; the two reasons read the stripped text', () => {
    const rows: ReadonlyArray<[text: string, bare: string]> = [
      // Redundant outer parentheses, once …
      ['(1.5)', '1.5'],
      ['(Infinity)', 'Infinity'],
      ['( CAST(1.5 AS integer) )', 'CAST(1.5 AS integer)'],
      // … repeatedly …
      ['((1.5))', '1.5'],
      ['(((7)))', '7'],
      // … with the whitespace the lexer ignores.
      ['( 1.5 )', '1.5'],
      [' (1.5) ', '1.5'],
      ['( ( 1.5 ) )', '1.5'],
      ['1.5', '1.5'],
      [' 1.5 ', '1.5'],
      // NOT redundant: the first `(` does not close at the very end.
      ['(1.5) + (2.5)', '(1.5) + (2.5)'],
      ['(1) * (2)', '(1) * (2)'],
      ['(1.5))', '(1.5))'],
      ['((1.5)', '((1.5)'],
      ['(()', '(()'],
      // Degenerate and quoted: left alone, or stripped to what is still not a literal.
      ['(', '('],
      [')', ')'],
      ['()', ''],
      ["('(1.5)')", "'(1.5)'"],
    ];
    for (const [text, bare] of rows) {
      expect(stripOuterParens(text), JSON.stringify(text)).toBe(bare);
    }
    // The non-finite reason: the three spellings `String(value)` gives, and
    // nothing else.
    const spellings: ReadonlyArray<[text: string, reason: string | undefined]> =
      [
        ['NaN', 'non-finite-default:NaN'],
        ['Infinity', 'non-finite-default:Infinity'],
        ['-Infinity', 'non-finite-default:-Infinity'],
        ['+Infinity', undefined],
        ['nan', undefined],
        ['inf', undefined],
        ['1e999', undefined],
        ['1.5', undefined],
        ['', undefined],
      ];
    for (const [text, reason] of spellings) {
      expect(nonFiniteDefaultTextReason(text), text).toBe(reason);
    }
    // The non-bare reason: exactly what the ONE matcher does not accept as a
    // bare number literal, carrying the text AS RENDERED.
    const bare: ReadonlyArray<
      [bare: string, text: string, reason: string | undefined]
    > = [
      ['1.5', '1.5', undefined],
      ['2e3', '( 2e3 )', undefined],
      ['+1.5', '(+1.5)', undefined],
      [
        'CAST(1.5 AS integer)',
        '(CAST(1.5 AS integer))',
        'non-bare-sql-default:(CAST(1.5 AS integer))',
      ],
      ["'1.5'", "'1.5'", "non-bare-sql-default:'1.5'"],
      ['', '()', 'non-bare-sql-default:()'],
      ['1_000', '1_000', 'non-bare-sql-default:1_000'],
      ['null', 'null', 'non-bare-sql-default:null'],
    ];
    for (const [bareText, text, reason] of bare) {
      expect(nonBareSqlDefaultReason(bareText, text), text).toBe(reason);
    }
  });

  /** One pair carrying the SAME SQL-template default on both sides. */
  interface SqlRow {
    label: string;
    /** The template's text (a template of text only — `sql.raw(text)`). */
    text: string;
    pg: () => any;
    lite: () => any;
    /** The ONE named failure expected (`null` for none). */
    reason: string | null;
    /** The pair's own drift lines apart from the `.defaultExpr` one. */
    own: string[];
  }

  /** Run one row: EXACTLY its named failure, plus the `.defaultExpr` drift that carries it. */
  const verifySql = (row: SqlRow): void => {
    const { drifts, lines, pg, lite } = compare(
      () => row.pg().default(sql.raw(row.text)),
      () => row.lite().default(sql.raw(row.text))
    );
    const label = `${row.label} [${row.text}]`;
    // THE BLIND SPOT — the two STRUCTURED identities …
    expect(defaultShape(pg), label).toBe('sqlExpr');
    expect(defaultShape(lite), label).toBe('sqlExpr');
    expect(dbDefaultIdentity(pg), label).toBe(dbDefaultIdentity(lite));
    // … and the text drizzle-kit writes for each side are EQUAL.
    expect(pgKitSqlDefaultDdl(pg).trim(), label).toBe(row.text.trim());
    expect(sqliteKitSqlDefaultDdl(lite).trim(), label).toBe(row.text.trim());
    const expr = `[SCHEMA DRIFT] ${T}.a.defaultExpr: pg=db=${dbDefaultIdentity(pg)};app=none sqlite=db=${dbDefaultIdentity(lite)};app=none`;
    expect([...lines].sort(), label).toEqual(
      [...row.own, ...(row.reason === null ? [] : [expr])].sort()
    );
    expect(renderFailures, label).toEqual(
      row.reason === null
        ? []
        : [{ table: T, surface: 'defaultExpr:a', reason: row.reason }]
    );
    expect(printed(), label).toEqual(
      row.reason === null ? [] : [`${T}.defaultExpr:a:${row.reason}`]
    );
    expect(unmatchedByList(drifts), label).toEqual([]);
    renderFailures.length = 0;
  };

  const pgInt = () => pgInteger('a');
  const liteInt = () => sqliteInteger('a');
  const pgScaled = () =>
    pgNumeric('a', { precision: 10, scale: 6, mode: 'number' });
  const liteReal = () => sqliteReal('a');
  /** The pair's own `.typeSig` line: no numeric pair is allowed outside `themes`. */
  const SCALED_OWN = [
    `[SCHEMA DRIFT] ${T}.a.typeSig: pg=PgNumericNumber:numeric(10,6) sqlite=SQLiteReal`,
  ];
  const NB = 'non-bare-sql-default:';

  // REJECTED — a SQL-template default on a pg INTEGER column (left) or a
  // scaled `numeric(10, 6)` (right).
  const sqlRejected: SqlRow[] = [
    // sol's counterexample and its spellings.
    {
      label: '`.default(sql`(1.5)`)` on pg integer',
      text: '(1.5)',
      pg: pgInt,
      lite: liteInt,
      reason: 'non-integer-default:1.5',
      own: [],
    },
    {
      label: '`.default(sql`((1.5))`)` — twice',
      text: '((1.5))',
      pg: pgInt,
      lite: liteInt,
      reason: 'non-integer-default:1.5',
      own: [],
    },
    {
      label: '`.default(sql`( 1.5 )`)` — the whitespace the lexer ignores',
      text: '( 1.5 )',
      pg: pgInt,
      lite: liteInt,
      reason: 'non-integer-default:1.5',
      own: [],
    },
    {
      label: '`.default(sql`(+1.5)`)` — a leading sign is a unary operator',
      text: '(+1.5)',
      pg: pgInt,
      lite: liteInt,
      reason: 'non-integer-default:+1.5',
      own: [],
    },
    {
      label: '`.default(sql`(1.5) `)` — trailing whitespace',
      text: '(1.5) ',
      pg: pgInt,
      lite: liteInt,
      reason: 'non-integer-default:1.5',
      own: [],
    },
    {
      label: '`.default(sql`(1.23456789)`)` on pg numeric(10, 6)',
      text: '(1.23456789)',
      pg: pgScaled,
      lite: liteReal,
      reason: 'default-exceeds-scale:1.23456789',
      own: SCALED_OWN,
    },
    {
      label: '`.default(sql`((1.23456789))`)` on pg numeric(10, 6)',
      text: '((1.23456789))',
      pg: pgScaled,
      lite: liteReal,
      reason: 'default-exceeds-scale:1.23456789',
      own: SCALED_OWN,
    },
    {
      label: '`.default(sql`(1e-7)`)` on pg numeric(10, 6)',
      text: '(1e-7)',
      pg: pgScaled,
      lite: liteReal,
      reason: 'default-exceeds-scale:1e-7',
      own: SCALED_OWN,
    },
    // A NON-FINITE spelling — bare or parenthesized — keeps R25.11's reason.
    {
      label: '`.default(sql`Infinity`)` on pg integer',
      text: 'Infinity',
      pg: pgInt,
      lite: liteInt,
      reason: 'non-finite-default:Infinity',
      own: [],
    },
    {
      label: '`.default(sql`(Infinity)`)` on pg integer',
      text: '(Infinity)',
      pg: pgInt,
      lite: liteInt,
      reason: 'non-finite-default:Infinity',
      own: [],
    },
    {
      label: '`.default(sql`((NaN))`)` on pg integer',
      text: '((NaN))',
      pg: pgInt,
      lite: liteInt,
      reason: 'non-finite-default:NaN',
      own: [],
    },
    {
      label: '`.default(sql`(-Infinity)`)` on pg integer',
      text: '(-Infinity)',
      pg: pgInt,
      lite: liteInt,
      reason: 'non-finite-default:-Infinity',
      own: [],
    },
    {
      label: '`.default(sql`(Infinity)`)` on pg numeric(10, 6)',
      text: '(Infinity)',
      pg: pgScaled,
      lite: liteReal,
      reason: 'non-finite-default:Infinity',
      own: SCALED_OWN,
    },
  ];
  // NOT A BARE NUMBER LITERAL — a cast, a function call, arithmetic, a quoted
  // string, `null`, a digit-group underscore, a parenthesized expression that
  // is not one literal.
  const nonBareTexts: ReadonlyArray<string> = [
    'CAST(1.5 AS integer)',
    '(CAST(1.5 AS integer))',
    '1.5::integer',
    '1 + 0.5',
    '(1 + 0.5)',
    'round(1.5)',
    '(round(1.5))',
    "'1.5'",
    'null',
    '(1.5) + (2.5)',
    '1_000',
    'nan',
    '+Infinity',
    '1.5e',
  ];
  for (const text of nonBareTexts) {
    for (const [side, pg, lite, own] of [
      ['pg integer', pgInt, liteInt, []],
      ['pg numeric(10, 6)', pgScaled, liteReal, SCALED_OWN],
    ] as const) {
      sqlRejected.push({
        label: `a NON-BARE SQL default on ${side}`,
        text,
        pg,
        lite,
        reason: `${NB}${text}`,
        own: [...own],
      });
    }
  }
  for (const row of sqlRejected) {
    it(`R26.3: REJECTED — ${row.label}`, () => {
      verifySql(row);
    });
  }

  // UNTOUCHED — a bare number literal that the guards have no reason to name.
  const sqlUntouched: ReadonlyArray<SqlRow> = [
    ['(2)', '(2.0)', '((2e3))', '( 2 )', '(+2)', '(-2)'].map((text) => ({
      label: 'a parenthesized INTEGER-VALUED literal on pg integer',
      text,
      pg: pgInt,
      lite: liteInt,
      reason: null,
      own: [],
    })),
    ['(1.5)', '(1.234567)', '(1.5000000)'].map((text) => ({
      label: 'a parenthesized literal WITHIN the scale on pg numeric(10, 6)',
      text,
      pg: pgScaled,
      lite: liteReal,
      reason: null,
      own: SCALED_OWN,
    })),
  ].flat();
  for (const row of sqlUntouched) {
    it(`R26.3: UNTOUCHED — ${row.label}`, () => {
      verifySql(row);
    });
  }

  it('R26.3: a BOUND PARAMETER on a pg integer column has no text to read — drizzle-kit refuses it, and the gate NAMES the refusal `unsupported` (as it already did on a scaled column, R25.12)', () => {
    // There is NO rendered text to carry, so this is not `non-bare-sql-default`
    // (D30 (i)).
    const { lines, pg, lite } = compare(
      () => pgInteger('a').default(sql`${1.5}`),
      () => sqliteInteger('a').default(sql`${1.5}`)
    );
    expect(renderFailures).toEqual([
      { table: T, surface: 'defaultExpr:a', reason: 'unsupported' },
    ]);
    expect(lines).toEqual([
      `[SCHEMA DRIFT] ${T}.a.defaultExpr: pg=db=${dbDefaultIdentity(pg)};app=none sqlite=db=${dbDefaultIdentity(lite)};app=none`,
    ]);
    expect(dbDefaultIdentity(pg)).toBe('sqlExpr:q:n:3:1.5');
    renderFailures.length = 0;
  });

  it('R26.3: the SAME expressions on a TEXT column (and on `double precision`) give nothing from this guard — there is no number literal to protect', () => {
    const texts = [
      '(1.5)',
      '((1.5))',
      'Infinity',
      '(Infinity)',
      'CAST(1.5 AS integer)',
      '1 + 0.5',
      '(round(1.5))',
      "'1.5'",
      'null',
    ];
    for (const [label, pg, lite] of [
      ['pg text', () => pgText('a'), () => sqliteText('a')],
      [
        'pg double precision',
        () => pgDoublePrecision('a'),
        () => sqliteReal('a'),
      ],
    ] as const) {
      for (const text of texts) {
        const { lines } = compare(
          () => pg().default(sql.raw(text)),
          () => lite().default(sql.raw(text))
        );
        expect(renderFailures, `${label} [${text}]`).toEqual([]);
        expect(lines, `${label} [${text}]`).toEqual([]);
      }
    }
    // A bound parameter on a text column is not examined either: the SQL
    // default stays compared by the structural renderer alone (unchanged).
    const bound = compare(
      () => pgText('a').default(sql`${'x'}`),
      () => sqliteText('a').default(sql`${'x'}`)
    );
    expect(renderFailures).toEqual([]);
    expect(bound.lines).toEqual([]);
    renderFailures.length = 0;
  });

  it("R26.3: LIVE — no live pg integer-type or scaled column has a SQL default (41 drift lines, 0 named failures); sol's `.default(sql`(1.5)`)` on the live `stories.community_id` pair is fatal through R19.7", () => {
    // (1) WHICH live pg columns the SQL-template guards protect, and that
    // none of them carries a SQL default.
    const guarded: string[] = [];
    const withSqlDefault: string[] = [];
    for (const [base, { pg }] of realPairs()) {
      for (const c of pgTableConfig(pg).columns as any[]) {
        if (!pgIsIntegerColumn(c) && pgDeclaredNumericScale(c) === undefined)
          continue;
        guarded.push(`${base}.${c.name}`);
        if (safeIs(c.default, SQL)) withSqlDefault.push(`${base}.${c.name}`);
      }
    }
    expect(withSqlDefault).toEqual([]);
    // The six scaled columns of R25.12 are among them.
    expect(
      guarded.filter((key) => THEMES_COORDINATE_COLUMNS.has(`${key}.typeSig`))
    ).toHaveLength(THEMES_COORDINATE_COLUMNS.size);
    // (2) The live run: 41 schema drift lines, nothing failed to render.
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(41);
    expect(renderFailures).toEqual([]);
    // (3) No `src/**` edit: the two LIVE `community_id` columns of `stories`
    // (pg `integer`, sqlite `integer`, neither a primary key) are given
    // sol's EXACT default in place and restored in `finally`.
    const pair = realPairs().get('stories')!;
    const pgCol = pgTableConfig(pair.pg).columns.find(
      (c: any) => c.name === 'community_id'
    ) as any;
    const liteCol = sqliteTableConfig(pair.sqlite).columns.find(
      (c: any) => c.name === 'community_id'
    ) as any;
    expect([pgCol.getSQLType(), liteCol.getSQLType()]).toEqual([
      'integer',
      'integer',
    ]);
    expect(sqliteIsRowidAlias(liteCol, sqliteTableConfig(pair.sqlite))).toBe(
      false
    );
    const saved = [pgCol.default, liteCol.default];
    expect(saved).toEqual([undefined, undefined]);
    const key = 'stories.community_id.defaultExpr';
    try {
      pgCol.default = sql`(1.5)`;
      liteCol.default = sql`(1.5)`;
      renderFailures.length = 0;
      const after = collectRealDrifts();
      // EXACTLY one named failure — the bare-literal reason, as if the
      // parentheses were not there — under the string R19.7 fails with.
      expect(renderFailures).toEqual([
        {
          table: 'stories',
          surface: 'defaultExpr:community_id',
          reason: 'non-integer-default:1.5',
        },
      ]);
      expect(printed()).toEqual([
        'stories.defaultExpr:community_id:non-integer-default:1.5',
      ]);
      // … plus the `.defaultExpr` drift carrying the two EQUAL identities;
      // every other line is byte-identical.
      const hit = after.filter((d) => d.key === key);
      expect(hit.map((d) => d.line)).toEqual([
        `[SCHEMA DRIFT] ${key}: pg=db=${dbDefaultIdentity(pgCol)};app=none sqlite=db=${dbDefaultIdentity(liteCol)};app=none`,
      ]);
      expect(
        KNOWN_DIFFERENCES.filter((k) => k.match(hit[0])).map((k) => k.id)
      ).toEqual([]);
      expect(after.map((d) => d.line).filter((l) => l !== hit[0].line)).toEqual(
        before
      );
    } finally {
      pgCol.default = saved[0];
      liteCol.default = saved[1];
      renderFailures.length = 0;
    }
    expect(collectRealDrifts().map((d) => d.line)).toEqual(before);
    expect(renderFailures).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Round 26, part 2 — WHICH NAMES ARE SQLITE INDEX NAMES, as drizzle-kit 0.31.11
// emits them (R26.5); an index named with the EMPTY string (R26.6); a live
// control that must not inherit an earlier failure (R26.7). The membership
// table — one row per (kind, dialect), each with its file:line — is at D29
// (g); `MEMBER_NAMESPACE` is that table in code.
//
// WHAT WAS RUN (a temporary probe, removed): one table of each dialect
// carrying all seven member kinds was pushed through the installed tool
// (`drizzle-kit/api` — `pushSQLiteSchema`, and `pushSchema` on an empty
// introspection), and every SQLite statement was executed in an in-memory
// database (better-sqlite3 13.2.0, SQLite 3.54.1). Abbreviated; the names
// are `pk`, `col_uq` (a column `.unique()`), `tbl_uq` (a table-level
// `unique().on()`), `fk`, `ck`, `ix`, `uix`:
//
//   SQLite — six statements, ALL ACCEPTED:
//     CREATE TABLE `t` (
//       `a` text, `b` text, `c` text,
//       PRIMARY KEY(`a`, `b`),                          no name   :23274
//       FOREIGN KEY (`c`) REFERENCES `tgt`(`id`) ON UPDATE no action
//                 ON DELETE no action                  no name   :23292
//       CONSTRAINT "ck" CHECK(`t`.`b` <> '')                       :23305
//     );
//     CREATE UNIQUE INDEX `col_uq` ON `t` (`a`);                    :25086
//     CREATE INDEX `ix` ON `t` (`a`);                              :25086
//     CREATE UNIQUE INDEX `uix` ON `t` (`b`);                       :25086
//     CREATE UNIQUE INDEX `tbl_uq` ON `t` (`b`);                    :25086
//   PostgreSQL — READ, not executed (no server here):
//     CREATE TABLE "t" (
//       "a" text, "b" text, "c" text,
//       CONSTRAINT "pk" PRIMARY KEY("a","b"),                       :23107
//       CONSTRAINT "col_uq" UNIQUE("a"),                            :23113
//       CONSTRAINT "tbl_uq" UNIQUE("b"),                            :23113
//       CONSTRAINT "ck" CHECK ("t"."b" <> '')                       :23120
//     );
//     ALTER TABLE "t" ADD CONSTRAINT "fk" FOREIGN KEY ("c")
//       REFERENCES "public"."tgt"("id") ON DELETE no action
//       ON UPDATE no action;                                        :24922
//     CREATE INDEX "ix" ON "t" USING btree ("a");                   :25037
//     CREATE UNIQUE INDEX "uix" ON "t" USING btree ("b");           :25037
//
// THE REVIEWERS' COUNTEREXAMPLES, each generated by the tool and — on
// SQLite — executed:
//   `.unique('Foo')` on a + `index('foo')` on b
//     -> CREATE UNIQUE INDEX `Foo` ON `t` (`a`);
//        CREATE INDEX `foo` ON `t` (`b`);  the second FAILS:
//        `index foo already exists`                                 (R26.5)
//   `unique('Users_email_uq').on(a)` + `index('users_email_uq').on(b)`
//     -> CREATE INDEX `users_email_uq` ON `t` (`b`);
//        CREATE UNIQUE INDEX `Users_email_uq` ON `t` (`a`);  FAILS:
//        `index Users_email_uq already exists`                      (R26.5)
//   composite primary key `same` + `index('same')`
//     -> PRIMARY KEY(`a`, `b`) inside the table;
//        CREATE INDEX `same` ON `t` (`a`);  BOTH ACCEPTED           (R26.5)
//   two `index('')`, on a and on b of ONE table
//     -> ONE statement: CREATE INDEX `` ON `t` (`b`);  the index on
//        `a` is silently gone; ACCEPTED                             (R26.6)
//   two `index('')`, one per table
//     -> CREATE INDEX `` ON `t1` (`a`); CREATE INDEX `` ON `t2` (`a`);
//        the second FAILS: `index  already exists`                  (R26.6)
//   PostgreSQL, two unnamed indexes on a and b — and the same two
//   declared `index('')`
//     -> CREATE INDEX "t_a_index" ON "t" USING btree ("a");
//        CREATE INDEX "t_b_index" ON "t" USING btree ("b");  (two)
// ---------------------------------------------------------------------------
describe('schema dialect parity round-26 SQLite index names as drizzle-kit emits them (#192)', () => {
  type Dialect = 'pg' | 'sqlite';
  const T = 'r26_names';
  /** A `T` table of one dialect: columns `a`, `b` and the entries of `extra`. */
  const withExtra = (
    dialect: Dialect,
    extra: (t: any) => any[],
    defs?: Record<string, any>
  ): any =>
    dialect === 'pg'
      ? pgTable(T, defs ?? { a: pgText('a'), b: pgText('b') }, extra)
      : sqliteTable(
          T,
          defs ?? { a: sqliteText('a'), b: sqliteText('b') },
          extra
        );
  /** A clean `T` table of one dialect. */
  const clean = (dialect: Dialect): any => withExtra(dialect, () => []);
  const readConfig = (dialect: Dialect, table: any): any =>
    dialect === 'pg' ? pgTableConfig(table) : sqliteTableConfig(table);
  const liteIndexed = (table: string, name: string): any =>
    sqliteTable(table, { a: sqliteText('a') }, (t) => [
      sqliteIndex(name).on(t.a),
    ]);
  /**
   * The comparator with BOTH table objects. Each call starts from an empty
   * array, so what is read after it is that call's own.
   */
  const compare = (pg: any, lite: any): Drift[] => {
    renderFailures.length = 0;
    return comparePair(
      T,
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
  };
  /** R19.7's naming — the string the live fail-closed control prints. */
  const printed = (): string[] =>
    renderFailures.map((f) => `${f.table}.${f.surface}:${f.reason}`);
  const iDup = (names: string): string =>
    `${T}.indexes:duplicate-index-name:${names}`;
  /** `kind:name:namespace` for every member of one table, in order. */
  const members = (dialect: Dialect, table: any): string[] =>
    tableMembers(readConfig(dialect, table), dialect).map(
      (m) =>
        `${m.kind}:${m.name === undefined ? '<none>' : m.name}:${m.namespace}`
    );

  it('R26.5: the membership is PER DIALECT — `MEMBER_NAMESPACE` is the table of D29 (g); read off one table carrying all seven kinds, SQLite files a unique constraint and a column `.unique()` under the INDEX names and a composite primary key under NO namespace; PostgreSQL is unchanged', () => {
    expect(MEMBER_NAMESPACE).toEqual({
      uniqueConstraint: { pg: 'C+I', sqlite: 'I' },
      primaryKey: { pg: 'C+I', sqlite: 'none' },
      foreignKey: { pg: 'C', sqlite: 'C' },
      check: { pg: 'C', sqlite: 'C' },
      columnUnique: { pg: 'C+I', sqlite: 'I' },
      index: { pg: 'I', sqlite: 'I' },
      uniqueIndex: { pg: 'I', sqlite: 'I' },
    });
    const target = {
      pg: pgTable(`${T}_tgt`, { id: pgText('id') }),
      sqlite: sqliteTable(`${T}_tgt`, { id: sqliteText('id') }),
    };
    /** A `T` table of one dialect carrying one member of EVERY kind. */
    const all = (dialect: Dialect): any =>
      withExtra(
        dialect,
        (t) =>
          dialect === 'pg'
            ? [
                pgUnique('n_uq').on(t.b),
                pgPrimaryKey({ columns: [t.a, t.b], name: 'n_pk' }),
                pgForeignKey({
                  columns: [t.c],
                  foreignColumns: [target.pg.id],
                  name: 'n_fk',
                }),
                pgCheck('n_ck', sql`${t.b} <> ''`),
                pgIndex('n_ix').on(t.a),
                pgUniqueIndex('n_uix').on(t.b),
              ]
            : [
                sqliteUnique('n_uq').on(t.b),
                sqlitePrimaryKey({ columns: [t.a, t.b], name: 'n_pk' }),
                sqliteForeignKey({
                  columns: [t.c],
                  foreignColumns: [target.sqlite.id],
                  name: 'n_fk',
                }),
                sqliteCheck('n_ck', sql`${t.b} <> ''`),
                sqliteIndex('n_ix').on(t.a),
                sqliteUniqueIndex('n_uix').on(t.b),
              ],
        dialect === 'pg'
          ? { a: pgText('a').unique('n_coluq'), b: pgText('b'), c: pgText('c') }
          : {
              a: sqliteText('a').unique('n_coluq'),
              b: sqliteText('b'),
              c: sqliteText('c'),
            }
      );
    expect(members('pg', all('pg'))).toEqual([
      'uniqueConstraint:n_uq:C+I',
      'primaryKey:n_pk:C+I',
      'foreignKey:n_fk:C',
      'check:n_ck:C',
      'columnUnique:n_coluq:C+I',
      'index:n_ix:I',
      'uniqueIndex:n_uix:I',
    ]);
    expect(members('sqlite', all('sqlite'))).toEqual([
      'uniqueConstraint:n_uq:I',
      'primaryKey:n_pk:none',
      'foreignKey:n_fk:C',
      'check:n_ck:C',
      'columnUnique:n_coluq:I',
      'index:n_ix:I',
      'uniqueIndex:n_uix:I',
    ]);
    // The fold flag follows the SAME table: true on SQLite for exactly the
    // four kinds written `CREATE [UNIQUE] INDEX`, false everywhere else.
    const folds = (dialect: Dialect): MemberKind[] =>
      tableMembers(readConfig(dialect, all(dialect)), dialect)
        .filter((m) => m.foldsInSqlite)
        .map((m) => m.kind);
    expect(folds('pg')).toEqual([]);
    expect(folds('sqlite')).toEqual([
      'uniqueConstraint',
      'columnUnique',
      'index',
      'uniqueIndex',
    ]);
    // `none` is in NEITHER namespace: the duplicate check and the census skip
    // such a name through this one predicate.
    const ns = (namespace: MemberNamespace, in_: 'C' | 'I'): boolean =>
      inNamespace({ namespace }, in_);
    expect([ns('none', 'C'), ns('none', 'I')]).toEqual([false, false]);
    expect([ns('C', 'C'), ns('C', 'I')]).toEqual([true, false]);
    expect([ns('I', 'C'), ns('I', 'I')]).toEqual([false, true]);
    expect([ns('C+I', 'C'), ns('C+I', 'I')]).toEqual([true, true]);
  });

  it('R26.5: THE BLIND SPOT — on SQLite a column `.unique(Foo)` or a table-level `unique(Foo).on(…)` beside `index(foo)` is REPORTED (as written) and REJECTED; on PostgreSQL the case variant is two names and is not', () => {
    /**
     * A `T` table of one dialect: a unique on `a` — a column-level `.unique()`
     * or a table-level `unique().on()` — beside an index on `b`.
     */
    const besideIndex = (
      dialect: Dialect,
      kind: 'columnUnique' | 'uniqueConstraint',
      uniqueName: string,
      indexName: string,
      uniqueIndex = false
    ): any => {
      const onB = uniqueIndex
        ? dialect === 'pg'
          ? pgUniqueIndex(indexName)
          : sqliteUniqueIndex(indexName)
        : dialect === 'pg'
          ? pgIndex(indexName)
          : sqliteIndex(indexName);
      return kind === 'columnUnique'
        ? withExtra(
            dialect,
            (t) => [onB.on(t.b)],
            dialect === 'pg'
              ? { a: pgText('a').unique(uniqueName), b: pgText('b') }
              : { a: sqliteText('a').unique(uniqueName), b: sqliteText('b') }
          )
        : withExtra(dialect, (t) => [
            (dialect === 'pg'
              ? pgUnique(uniqueName)
              : sqliteUnique(uniqueName)
            ).on(t.a),
            onB.on(t.b),
          ]);
    };
    // label | dialect | unique kind | unique name | index name | the names
    // the failure lists ([] = no failure).
    const rows: ReadonlyArray<
      [
        string,
        Dialect,
        'columnUnique' | 'uniqueConstraint',
        string,
        string,
        string[],
      ]
    > = [
      // sol's counterexample.
      [
        'sol: .unique(Foo) beside index(foo)',
        'sqlite',
        'columnUnique',
        'Foo',
        'foo',
        ['Foo,foo'],
      ],
      // opus's counterexample.
      [
        'opus: unique(Users_email_uq) beside index(users_email_uq)',
        'sqlite',
        'uniqueConstraint',
        'Users_email_uq',
        'users_email_uq',
        ['Users_email_uq,users_email_uq'],
      ],
      ['exact, column-level', 'sqlite', 'columnUnique', 'dup', 'dup', ['dup']],
      [
        'exact, table-level',
        'sqlite',
        'uniqueConstraint',
        'dup',
        'dup',
        ['dup'],
      ],
      [
        'the case variant, spelled the other way',
        'sqlite',
        'uniqueConstraint',
        'foo',
        'Foo',
        ['Foo,foo'],
      ],
      // The same declarations on PostgreSQL: a case variant is two names …
      ['sol, on pg', 'pg', 'columnUnique', 'Foo', 'foo', []],
      [
        'opus, on pg',
        'pg',
        'uniqueConstraint',
        'Users_email_uq',
        'users_email_uq',
        [],
      ],
      ['the case variant, on pg', 'pg', 'uniqueConstraint', 'foo', 'Foo', []],
      // … and an exact pair is still one index name there.
      [
        'exact, column-level, on pg',
        'pg',
        'columnUnique',
        'dup',
        'dup',
        ['dup'],
      ],
      [
        'exact, table-level, on pg',
        'pg',
        'uniqueConstraint',
        'dup',
        'dup',
        ['dup'],
      ],
    ];
    for (const [label, dialect, kind, uniqueName, indexName, names] of rows) {
      const table = besideIndex(dialect, kind, uniqueName, indexName);
      const drifts = compare(
        dialect === 'pg' ? table : clean('pg'),
        dialect === 'sqlite' ? table : clean('sqlite')
      );
      expect(printed(), label).toEqual(names.map(iDup));
      // REPORTED means REJECTED: the offending side contributes no identity
      // Set. A side that is not reported is compared as before (its index is
      // an ordinary presence drift).
      if (names.length > 0) expect(drifts, label).toEqual([]);
    }
    // Two uniques and no plain index: a column `.unique(Foo)` on `a` and a
    // table-level `unique(foo).on(b)` are two spellings of ONE SQLite index
    // name.
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [sqliteUnique('foo').on(t.b)], {
        a: sqliteText('a').unique('Foo'),
        b: sqliteText('b'),
      })
    );
    expect(printed()).toEqual([iDup('Foo,foo')]);
    // A column `.unique(Foo)` beside a UNIQUE index `foo`.
    compare(
      clean('pg'),
      besideIndex('sqlite', 'columnUnique', 'Foo', 'foo', true)
    );
    expect(printed()).toEqual([iDup('Foo,foo')]);
    // NON-ASCII: SQLite keeps `É` and `é` apart (R25.10) — not reported.
    compare(clean('pg'), besideIndex('sqlite', 'columnUnique', 'É', 'é'));
    expect(printed()).toEqual([]);
    // Different names: nothing.
    compare(
      clean('pg'),
      besideIndex('sqlite', 'uniqueConstraint', 'uq_a', 'ix_b')
    );
    expect(printed()).toEqual([]);
    // A CHECK is NOT an index name on SQLite (`CONSTRAINT "same" CHECK(…)`):
    // an index named alike leaves both namespaces single.
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [
        sqliteCheck('same', sql`${t.a} <> ''`),
        sqliteIndex('same').on(t.b),
      ])
    );
    expect(printed()).toEqual([]);
    // Positive control in the same test, so a broken half fails it: the
    // CHECK above against ANOTHER CHECK of that name is reported (C).
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [
        sqliteCheck('same', sql`${t.a} <> ''`),
        sqliteCheck('same', sql`${t.b} <> ''`),
      ])
    );
    expect(printed()).toEqual([
      `${T}.constraints:duplicate-constraint-name:same`,
    ]);
    renderFailures.length = 0;
  });

  it('R26.5: NOT A FALSE FAILURE — a SQLite composite primary key named `same` beside an index named `same` (sol’s counterexample, the PostgreSQL table with PK `pk_t`) is NOT reported; the same pair on PostgreSQL still is', () => {
    const target = {
      pg: pgTable(`${T}_tgt`, { id: pgText('id') }),
      sqlite: sqliteTable(`${T}_tgt`, { id: sqliteText('id') }),
    };
    /** A `T` table: a composite primary key over `a`, `b` named `pkName`, and an index `same` on `b`. */
    const pkAndIndex = (dialect: Dialect, pkName: string): any =>
      withExtra(dialect, (t) => [
        (dialect === 'pg' ? pgPrimaryKey : sqlitePrimaryKey)({
          columns: [t.a, t.b],
          name: pkName,
        }),
        (dialect === 'pg' ? pgIndex('same') : sqliteIndex('same')).on(t.b),
      ]);
    // sol's pair, EXACTLY: the same columns in the primary key and the same
    // index — only the primary key's NAME differs, and that name is the one
    // thing the primary-key identity does not compare. One logical schema,
    // legal on both engines: no failure, no drift.
    expect(
      compare(pkAndIndex('pg', 'pk_t'), pkAndIndex('sqlite', 'same'))
    ).toEqual([]);
    expect(printed()).toEqual([]);
    // The sqlite half alone, against a clean pg table: no failure.
    compare(clean('pg'), pkAndIndex('sqlite', 'same'));
    expect(printed()).toEqual([]);
    expect(
      duplicateMemberNames(
        sqliteTableConfig(pkAndIndex('sqlite', 'same')),
        'sqlite'
      )
    ).toEqual({ constraints: [], indexes: [], unnamed: [] });
    // The composite primary key's name joins NOTHING on SQLite: beside a
    // CHECK or a FOREIGN KEY of that name — the DDL writes `PRIMARY KEY(…)`
    // without it — nothing is reported. (On PostgreSQL each of those is a
    // duplicate CONSTRAINT name, in namespace C.)
    const sameName = [
      (t: any) => sqliteCheck('dup', sql`${t.b} <> ''`),
      (t: any) =>
        sqliteForeignKey({
          columns: [t.b],
          foreignColumns: [target.sqlite.id],
          name: 'dup',
        }),
    ];
    for (const extra of sameName) {
      compare(
        clean('pg'),
        withExtra('sqlite', (t) => [
          sqlitePrimaryKey({ columns: [t.a, t.b], name: 'dup' }),
          extra(t),
        ])
      );
      expect(printed()).toEqual([]);
    }
    // Positive controls in the same test, so a broken half fails it. The same
    // pair on PostgreSQL — `CONSTRAINT "same" PRIMARY KEY(…)` and an index
    // `same` — is an exact duplicate in namespace I …
    compare(pkAndIndex('pg', 'same'), clean('sqlite'));
    expect(printed()).toEqual([iDup('same')]);
    // … and on SQLite the INDEX half is still guarded: `index(same)` twice.
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [
        sqliteIndex('same').on(t.a),
        sqliteIndex('same').on(t.b),
      ])
    );
    expect(printed()).toEqual([iDup('same')]);
    renderFailures.length = 0;
  });

  it('R26.5: the cross-table index-name census sees unique-constraint and column-`.unique()` names on SQLite — `Users_email_uq` on one table beside `users_email_uq` on another is an offender; on PostgreSQL it is not — and a composite primary key still counts for nothing there', () => {
    const withTable = (
      table: string,
      dialect: Dialect,
      extra: (t: any) => any[]
    ): any =>
      dialect === 'pg'
        ? pgTable(table, { a: pgText('a'), b: pgText('b') }, extra)
        : sqliteTable(table, { a: sqliteText('a'), b: sqliteText('b') }, extra);
    /** A table of one dialect carrying ONE member of `kind`, named `name`. */
    const one = (
      table: string,
      dialect: Dialect,
      kind: 'uniqueConstraint' | 'columnUnique' | 'primaryKey' | 'index',
      name: string
    ): any => {
      const pg = dialect === 'pg';
      switch (kind) {
        case 'columnUnique':
          return pg
            ? pgTable(table, { a: pgText('a').unique(name) })
            : sqliteTable(table, { a: sqliteText('a').unique(name) });
        case 'uniqueConstraint':
          return withTable(table, dialect, (t) => [
            (pg ? pgUnique(name) : sqliteUnique(name)).on(t.a),
          ]);
        case 'primaryKey':
          return withTable(table, dialect, (t) => [
            (pg ? pgPrimaryKey : sqlitePrimaryKey)({
              columns: [t.a, t.b],
              name,
            }),
          ]);
        case 'index':
          return withTable(table, dialect, (t) => [
            (pg ? pgIndex(name) : sqliteIndex(name)).on(t.a),
          ]);
      }
    };
    const census = liveDuplicateIndexNameOffenders;
    // label | left table | right table | the one offender ('' = none)
    const rows: ReadonlyArray<[string, any, any, string]> = [
      [
        'sqlite: unique constraint Users_email_uq beside index users_email_uq',
        one('r26_c1', 'sqlite', 'uniqueConstraint', 'Users_email_uq'),
        one('r26_c2', 'sqlite', 'index', 'users_email_uq'),
        'sqlite.Users_email_uq,users_email_uq -> r26_c1, r26_c2',
      ],
      [
        'pg: the same two are two exact names',
        one('r26_c1', 'pg', 'uniqueConstraint', 'Users_email_uq'),
        one('r26_c2', 'pg', 'index', 'users_email_uq'),
        '',
      ],
      [
        'sqlite: column .unique(Foo) beside index foo',
        one('r26_c3', 'sqlite', 'columnUnique', 'Foo'),
        one('r26_c4', 'sqlite', 'index', 'foo'),
        'sqlite.Foo,foo -> r26_c3, r26_c4',
      ],
      [
        'sqlite: exact — a unique constraint beside an index',
        one('r26_c5', 'sqlite', 'uniqueConstraint', 'dup'),
        one('r26_c6', 'sqlite', 'index', 'dup'),
        'sqlite.dup -> r26_c5, r26_c6',
      ],
      [
        'sqlite: two column .unique() names differing in case',
        one('r26_c7', 'sqlite', 'columnUnique', 'dup'),
        one('r26_c8', 'sqlite', 'columnUnique', 'DUP'),
        'sqlite.DUP,dup -> r26_c7, r26_c8',
      ],
      [
        'sqlite: a composite primary key `same` beside an index `same`',
        one('r26_c9', 'sqlite', 'primaryKey', 'same'),
        one('r26_c10', 'sqlite', 'index', 'same'),
        '',
      ],
      [
        'pg: a composite primary key `same` beside an index `same`',
        one('r26_c9', 'pg', 'primaryKey', 'same'),
        one('r26_c10', 'pg', 'index', 'same'),
        'pg.same -> r26_c10, r26_c9',
      ],
    ];
    for (const [label, left, right, expected] of rows) {
      expect(census([left, right]), label).toEqual(
        expected === '' ? [] : [expected]
      );
    }
    // LIVE is unchanged.
    expect(census()).toEqual([]);
  });

  it('R26.5: LIVE — under the per-dialect membership no table of either dialect has a duplicate member name, every live census list is still clean, the census walks the live SQLite unique names, and the reviewers’ counterexample spliced in place — a unique renamed to its uppercase spelling beside the lowercase index — is fatal through R19.7 within one table and a census offender across two', () => {
    const all = collectSchemaTables();
    expect(all.size).toBe(50);
    const offenders: string[] = [];
    // How many names the census walks, per dialect and kind (namespace I).
    const walked: Record<Dialect, Partial<Record<MemberKind, number>>> = {
      pg: {},
      sqlite: {},
    };
    for (const [dialect, brand, read] of [
      ['pg', PgTable, pgTableConfig],
      ['sqlite', SQLiteTable, sqliteTableConfig],
    ] as const) {
      for (const t of all) {
        if (!safeIs(t, brand)) continue;
        const cfg = (read as any)(t);
        const dups = duplicateMemberNames(cfg, dialect);
        if (
          dups.constraints.length + dups.indexes.length + dups.unnamed.length >
          0
        ) {
          offenders.push(
            `${dialect}.${getTableName(t as any)}:${JSON.stringify(dups)}`
          );
        }
        for (const m of tableMembers(cfg, dialect)) {
          if (m.name !== undefined && inNamespace(m, 'I')) {
            walked[dialect][m.kind] = (walked[dialect][m.kind] ?? 0) + 1;
          }
        }
      }
    }
    expect(offenders).toEqual([]);
    // The three live SQLite names the census now FOLDS — `users_email_
    // community_unique`, `communities_slug_unique`, `sessions_token_hash_
    // unique` — are the one unique constraint and the two column `.unique()`
    // there; none has a case variant among the other 69.
    expect(walked).toEqual({
      pg: { index: 59, columnUnique: 2, uniqueIndex: 10, uniqueConstraint: 5 },
      sqlite: {
        index: 55,
        columnUnique: 2,
        uniqueIndex: 14,
        uniqueConstraint: 1,
      },
    });
    expect(liveDuplicateTableNameOffenders()).toEqual([]);
    expect(liveDuplicateIndexNameOffenders()).toEqual([]);
    expect(liveForeignTargetOffenders()).toEqual([]);
    expect(liveAppGeneratorBehaviourOffenders()).toEqual([]);
    expect(liveNullsOrderingOffenders()).toHaveLength(32);
    expect(collectRealDrifts()).toHaveLength(41);
    expect(renderFailures).toEqual([]);
    // IN PLACE (no `src/**` edit; everything restored in `finally`; the
    // technique of R25.9): the two reviewers' counterexamples, on LIVE
    // tables. Each of the two SQLite unique names R26.5 moved into the index
    // namespace is renamed IN PLACE to its uppercase spelling — the
    // table-level constraint `users_email_community_unique` (`CREATE UNIQUE
    // INDEX`, `0000_glamorous_guardsmen.sql:174`) and the column `.unique()`
    // `communities_slug_unique` (:25) — and an index with the lowercase
    // spelling is appended, first to the SAME table (opus's shape, for the
    // table guard) and then to ANOTHER live table (for the census).
    const users = realPairs().get('users')!;
    const communities = realPairs().get('communities')!;
    const themes = realPairs().get('themes')!;
    const SYMBOL = (SQLiteTable as any).Symbol.ExtraConfigBuilder;
    /** Every table whose builder this control replaces, with its ORIGINAL. */
    const pristine = new Map<unknown, any>();
    /**
     * Wraps a live table's extra-config builder. The builder answers with an
     * array OR a keyed object (`getTableConfig` takes both), and a table may
     * have NO builder at all (`communities`).
     */
    const wrap = (
      t: any,
      wrapEntries: (entries: any[], columns: any) => any[]
    ): void => {
      if (!pristine.has(t)) pristine.set(t, t[SYMBOL]);
      const inner: ((c: any) => any) | undefined = t[SYMBOL];
      t[SYMBOL] = (c: any): any[] => {
        const built = inner?.(c);
        const entries = Array.isArray(built)
          ? built
          : built
            ? Object.values(built)
            : [];
        return wrapEntries(entries, c);
      };
    };
    /** Appends an index named `name`, on the table's first column. */
    const appendIndex = (t: any, name: string): void =>
      wrap(t, (entries, c) => [
        ...entries,
        sqliteIndex(name).on(Object.values(c)[0] as any),
      ]);
    /** Renames the table-level unique constraint `from` to `to`. */
    const renameUnique = (t: any, from: string, to: string): void =>
      wrap(t, (entries) =>
        entries.map((e: any) => {
          if (e?.name !== from) return e;
          const columns = e.columns as any[];
          return sqliteUnique(to).on(columns[0], ...columns.slice(1));
        })
      );
    const usersConfig = sqliteTableConfig(users.sqlite);
    expect(usersConfig.uniqueConstraints.map((u: any) => u.name)).toEqual([
      'users_email_community_unique',
    ]);
    const slug = sqliteTableConfig(communities.sqlite).columns.find(
      (c: any) => c.name === 'slug'
    ) as any;
    const slugUniqueName = slug.uniqueName;
    expect([slug.isUnique, slugUniqueName]).toEqual([
      true,
      'communities_slug_unique',
    ]);
    /** Undoes every replacement above. */
    const restore = (): void => {
      for (const [t, builder] of pristine) (t as any)[SYMBOL] = builder;
      slug.uniqueName = slugUniqueName;
    };
    const before = collectRealDrifts().map((d) => d.line);
    const usersIndexLines = (lines: string[]): string[] =>
      lines.filter((line) => line.startsWith('[SCHEMA DRIFT] users.index.'));
    /** The lines of ONE table in a drift list. */
    const linesOf = (table: string, lines: string[]): string[] =>
      lines.filter((line) => line.startsWith(`[SCHEMA DRIFT] ${table}.`));
    // CONTROL — what an appended index does when its name duplicates nothing:
    // the pair is compared, and the new index is ONE presence drift line of
    // `users`; no failure.
    try {
      appendIndex(users.sqlite, 'r26_live_probe_idx');
      const control = collectRealDrifts().map((d) => d.line);
      expect(renderFailures).toEqual([]);
      expect(usersIndexLines(control)).toHaveLength(1);
      expect(usersIndexLines(control)[0]).toContain('r26_live_probe_idx');
      expect(
        linesOf('users', control).filter(
          (l) => l !== usersIndexLines(control)[0]
        )
      ).toEqual(linesOf('users', before));
      expect(linesOf('users', control)).toHaveLength(
        linesOf('users', before).length + 1
      );
    } finally {
      restore();
    }
    renderFailures.length = 0;
    // kind | the table carrying the unique | that table | its UPPERCASE
    // spelling | the in-place rename
    const targets: ReadonlyArray<[string, string, any, string, () => void]> = [
      [
        'uniqueConstraint',
        'users',
        users.sqlite,
        'USERS_EMAIL_COMMUNITY_UNIQUE',
        () =>
          renameUnique(
            users.sqlite,
            'users_email_community_unique',
            'USERS_EMAIL_COMMUNITY_UNIQUE'
          ),
      ],
      [
        'columnUnique',
        'communities',
        communities.sqlite,
        'COMMUNITIES_SLUG_UNIQUE',
        () => {
          slug.uniqueName = 'COMMUNITIES_SLUG_UNIQUE';
        },
      ],
    ];
    for (const [kind, ownerName, owner, upper, rename] of targets) {
      const lower = upper.toLowerCase();
      // (1) THE SAME TABLE — opus's shape: the unique in its uppercase
      // spelling beside an index with the lowercase one. The table guard
      // names BOTH spellings …
      renderFailures.length = 0;
      try {
        rename();
        appendIndex(owner, lower);
        expect(
          duplicateMemberNames(sqliteTableConfig(owner), 'sqlite'),
          kind
        ).toEqual({
          constraints: [],
          indexes: [upper, lower],
          unnamed: [],
        });
        const after = collectRealDrifts().map((d) => d.line);
        expect(renderFailures, kind).toEqual([
          {
            table: ownerName,
            surface: 'indexes',
            reason: `duplicate-index-name:${upper},${lower}`,
          },
        ]);
        expect(printed(), kind).toEqual([
          `${ownerName}.indexes:duplicate-index-name:${upper},${lower}`,
        ]);
        // … and REJECTS the pair, under the exact string R19.7 fails with.
        // Unlike the control's plain index, neither the renamed unique nor
        // the appended one is an identity-Set drift: the table contributes
        // exactly the lines it contributed before. One table object, so the
        // census is silent.
        expect(linesOf(ownerName, after), kind).toEqual(
          linesOf(ownerName, before)
        );
        expect(liveDuplicateIndexNameOffenders(), kind).toEqual([]);
      } finally {
        restore();
      }
      renderFailures.length = 0;
      expect(collectRealDrifts().map((d) => d.line)).toEqual(before);
      // (2) ANOTHER TABLE — the census shape of the brief: the unique in its
      // uppercase spelling on its own table, the lowercase index appended to
      // `themes`. Each table alone is clean, so R19.7 sees nothing; only the
      // census catches it, naming both spellings and both tables.
      renderFailures.length = 0;
      try {
        rename();
        appendIndex(themes.sqlite, lower);
        for (const t of [owner, themes.sqlite]) {
          expect(
            duplicateMemberNames(sqliteTableConfig(t), 'sqlite'),
            kind
          ).toEqual({ constraints: [], indexes: [], unnamed: [] });
        }
        collectRealDrifts();
        expect(renderFailures, kind).toEqual([]);
        expect(liveDuplicateIndexNameOffenders(), kind).toEqual([
          `sqlite.${upper},${lower} -> ${[ownerName, 'themes'].sort().join(', ')}`,
        ]);
      } finally {
        restore();
      }
      renderFailures.length = 0;
    }
    // After every restore: byte-identical, nothing fails, no offender, and
    // exactly the three builders this control touched were replaced.
    expect(pristine.size).toBe(3);
    expect(collectRealDrifts().map((d) => d.line)).toEqual(before);
    expect(renderFailures).toEqual([]);
    expect(liveDuplicateIndexNameOffenders()).toEqual([]);
  });

  it('R26.6: an index named with the EMPTY STRING — sol’s counterexample (two `index()` with an empty name, on different columns) is a NAMED failure on the SQLite side and nothing on PostgreSQL, where the tool derives two names', () => {
    const EMPTY = '';
    /** `index(name)` / `uniqueIndex(name)` with a name the type does not allow. */
    const bare = (build: any, name: unknown): any => build(name);
    // sol's exact counterexample: two `index('')` on different columns of ONE
    // sqlite table; two unnamed indexes on the corresponding pg columns.
    const litePair = withExtra('sqlite', (t) => [
      bare(sqliteIndex, EMPTY).on(t.a),
      bare(sqliteIndex, EMPTY).on(t.b),
    ]);
    const pgPair = withExtra('pg', (t) => [
      bare(pgIndex, undefined).on(t.a),
      bare(pgIndex, undefined).on(t.b),
    ]);
    // What the gate reads off each side is what the tool reads
    // (`bin.cjs:18713` against `:17160`): two NAMES on sqlite, none on pg.
    expect(members('sqlite', litePair)).toEqual(['index::I', 'index::I']);
    expect(members('pg', pgPair)).toEqual(['index:<none>:I', 'index:<none>:I']);
    // SQLite: two entries under ONE index name — an EXACT duplicate in
    // namespace I. REJECTED and NAMED; the empty name prints `<empty>`.
    const drifts = comparePair(
      T,
      pgTableConfig(clean('pg')),
      sqliteTableConfig(litePair),
      undefined,
      clean('pg'),
      litePair
    );
    expect(renderFailures).toEqual([
      { table: T, surface: 'indexes', reason: 'duplicate-index-name:<empty>' },
    ]);
    expect(printed()).toEqual([iDup('<empty>')]);
    expect(drifts).toEqual([]);
    // PostgreSQL: the same two declarations are `r26_names_a_index` and
    // `r26_names_b_index` to the tool — two names over two columns, nothing.
    compare(pgPair, clean('sqlite'));
    expect(printed()).toEqual([]);
    // ONE `index('')` alone: nothing, on either dialect.
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [bare(sqliteIndex, EMPTY).on(t.a)])
    );
    expect(printed()).toEqual([]);
    compare(
      withExtra('pg', (t) => [bare(pgIndex, EMPTY).on(t.a)]),
      clean('sqlite')
    );
    expect(printed()).toEqual([]);
    // An `index('')` beside a genuinely UNNAMED index: nothing. On sqlite the
    // unnamed one joins no namespace; on pg both are "no name", over two
    // different columns.
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [
        bare(sqliteIndex, EMPTY).on(t.a),
        bare(sqliteIndex, undefined).on(t.b),
      ])
    );
    expect(printed()).toEqual([]);
    compare(
      withExtra('pg', (t) => [
        bare(pgIndex, EMPTY).on(t.a),
        bare(pgIndex, undefined).on(t.b),
      ]),
      clean('sqlite')
    );
    expect(printed()).toEqual([]);
    // Positive control in the same test, so that a removed rule fails it: on
    // pg an `index('')` IS an unnamed index. Beside an unnamed index over the
    // SAME column it is still caught — by the unnamed rule, because the tool
    // derives one name twice and exits 1 (`bin.cjs:17183-17194`).
    compare(
      withExtra('pg', (t) => [
        bare(pgIndex, EMPTY).on(t.a),
        bare(pgIndex, undefined).on(t.a),
      ]),
      clean('sqlite')
    );
    expect(printed()).toEqual([
      `${T}.indexes:duplicate-unnamed-constraint:index`,
    ]);
    // On SQLite the empty name is an INDEX name for both index kinds …
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [
        bare(sqliteUniqueIndex, EMPTY).on(t.a),
        bare(sqliteIndex, EMPTY).on(t.b),
      ])
    );
    expect(printed()).toEqual([iDup('<empty>')]);
    // … and it mixes with no other name: one empty and one named are two.
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [
        bare(sqliteIndex, EMPTY).on(t.a),
        sqliteIndex('named').on(t.b),
      ])
    );
    expect(printed()).toEqual([]);
    // A table-level `unique('')` is an index name on SQLite too — the one
    // constraint drizzle-orm leaves empty (`name ?? derived`,
    // `sqlite-core/unique-constraint.js:37`).
    compare(
      clean('pg'),
      withExtra('sqlite', (t) => [
        sqliteUnique(EMPTY).on(t.a),
        bare(sqliteIndex, EMPTY).on(t.b),
      ])
    );
    expect(printed()).toEqual([iDup('<empty>')]);
    // A column-level `.unique('')` is NEVER empty: drizzle-orm names it at
    // build time by a truth test, on both dialects.
    for (const dialect of ['pg', 'sqlite'] as const) {
      const table =
        dialect === 'pg'
          ? pgTable(T, { a: pgText('a').unique(EMPTY) })
          : sqliteTable(T, { a: sqliteText('a').unique(EMPTY) });
      expect(members(dialect, table), dialect).toEqual([
        dialect === 'pg'
          ? 'columnUnique:r26_names_a_unique:C+I'
          : 'columnUnique:r26_names_a_unique:I',
      ]);
    }
    renderFailures.length = 0;
  });

  it('R26.6: the census — two SQLite tables with one `index()` of an empty name each are ONE offender (an index name is global in SQLite); on PostgreSQL they are two derived names', () => {
    const bare = (build: any, name: unknown): any => build(name);
    const lite = (table: string): any =>
      sqliteTable(table, { a: sqliteText('a') }, (t) => [
        bare(sqliteIndex, '').on(t.a),
      ]);
    const pg = (table: string): any =>
      pgTable(table, { a: pgText('a') }, (t) => [bare(pgIndex, '').on(t.a)]);
    // The offender names both tables; the empty name prints `<empty>`.
    expect(
      liveDuplicateIndexNameOffenders([lite('r26_e_a'), lite('r26_e_b')])
    ).toEqual(['sqlite.<empty> -> r26_e_a, r26_e_b']);
    // On PostgreSQL the two are `r26_e_a_a_index` and `r26_e_b_a_index`.
    expect(
      liveDuplicateIndexNameOffenders([pg('r26_e_a'), pg('r26_e_b')])
    ).toEqual([]);
    // ONE such table is no offender — the SAME object listed twice is one
    // table — and an empty name beside a named one is none either.
    const single = lite('r26_e_a');
    expect(liveDuplicateIndexNameOffenders([single, single])).toEqual([]);
    expect(
      liveDuplicateIndexNameOffenders([single, liteIndexed('r26_e_c', 'named')])
    ).toEqual([]);
    // A UNIQUE index of an empty name counts exactly like a plain one.
    expect(
      liveDuplicateIndexNameOffenders([
        single,
        sqliteTable('r26_e_d', { a: sqliteText('a') }, (t) => [
          bare(sqliteUniqueIndex, '').on(t.a),
        ]),
      ])
    ).toEqual(['sqlite.<empty> -> r26_e_a, r26_e_d']);
    // Positive control in the same test, so a broken census fails it: a NAMED
    // pair is still an offender.
    expect(
      liveDuplicateIndexNameOffenders([
        liteIndexed('r26_e_x', 'dup'),
        liteIndexed('r26_e_y', 'dup'),
      ])
    ).toEqual(['sqlite.dup -> r26_e_x, r26_e_y']);
    // LIVE is unchanged.
    expect(liveDuplicateIndexNameOffenders()).toEqual([]);
  });

  // THE MECHANISM (R26.7) is the file-wide `beforeEach` at `renderFailures`:
  // the shared array is emptied before EVERY control. It touches no control
  // that records failures ON PURPOSE: every negative control does so inside
  // its own body — after the hook — and reads them there. The two controls
  // below are a pair and must stay adjacent: the second proves that the
  // first's leak is not inherited.
  it('R26.7 (the seed): this control records TWO failures on purpose and does NOT clear the shared array', () => {
    // Two failures of the R19.8 kind — an unsupported chunk — attributed to a
    // table of their own. The context is restored; the array is NOT.
    const outer = renderCtx;
    renderCtx = { table: 'r26_leak', surface: 'index' };
    try {
      expect(safeRender({ nope: true })).toBe('<render-failed:unsupported>');
      expect(safeRender({ other: true })).toBe('<render-failed:unsupported>');
    } finally {
      renderCtx = outer;
    }
    expect(renderFailures).toEqual([
      { table: 'r26_leak', surface: 'index', reason: 'unsupported' },
      { table: 'r26_leak', surface: 'index', reason: 'unsupported' },
    ]);
  });

  it('R26.7: the control above left two failures in the shared array — this LIVE control still starts from an EMPTY one: 41 drift lines, 0 named failures, every live census list clean', () => {
    // (1) On entry the array is EMPTY — the `beforeEach` emptied it. Without
    // that hook these are the two failures of the previous control, on an
    // unchanged schema (sol, Round 25).
    expect(renderFailures).toEqual([]);
    // (2) The live assertions. There is NO clear of the array anywhere below:
    // nothing in this control repairs what the hook failed to do.
    expect(collectRealDrifts()).toHaveLength(41);
    expect(renderFailures).toEqual([]);
    expect(printed()).toEqual([]);
    expect(liveDuplicateTableNameOffenders()).toEqual([]);
    expect(liveDuplicateIndexNameOffenders()).toEqual([]);
    expect(liveForeignTargetOffenders()).toEqual([]);
    expect(liveAppGeneratorBehaviourOffenders()).toEqual([]);
    expect(liveNullsOrderingOffenders()).toHaveLength(32);
  });
});

// ---------------------------------------------------------------------------
// Round 26, part 3 — a name is what PostgreSQL stores (R26.8: at most 63
// bytes) and an index name must not be a table name (R26.9). The unit rule is
// `pgIdentifier` above; every compared name on the PostgreSQL side is filed
// under it through `duplicateKey` (namespaces C and I, the index-name census,
// the SQL column names, the table-name census). SQLite keeps comparing full
// names, with its ASCII fold where Part 2's membership table says so.
// ---------------------------------------------------------------------------
describe('schema dialect parity round-26 PostgreSQL identifier limit (#192)', () => {
  type Dialect = 'pg' | 'sqlite';
  const T = 'r26_pglen';
  const A63 = 'a'.repeat(63);
  /** sol's exact counterexample pair: the same first 63 bytes, then x / y. */
  const X = `${A63}x`;
  const Y = `${A63}y`;
  /** 62 ASCII bytes + `é` (2 bytes) + x / y: both cut to the 62 ASCII bytes. */
  const MBX = `${'a'.repeat(62)}éx`;
  const MBY = `${'a'.repeat(62)}éy`;
  /** Differ at byte 63 — inside the stored name, so they stay two names. */
  const DIFF1 = `${'a'.repeat(62)}x${'z'.repeat(10)}`;
  const DIFF2 = `${'a'.repeat(62)}y${'z'.repeat(10)}`;
  const readConfig = (dialect: Dialect, table: any): any =>
    dialect === 'pg' ? pgTableConfig(table) : sqliteTableConfig(table);
  const clean = (dialect: Dialect): any =>
    dialect === 'pg'
      ? pgTable(T, { a: pgText('a'), b: pgText('b') })
      : sqliteTable(T, { a: sqliteText('a'), b: sqliteText('b') });
  /** A `T` table of one dialect with two indexes named `n1` / `n2`. */
  const withIndexes = (dialect: Dialect, n1: string, n2: string): any =>
    dialect === 'pg'
      ? pgTable(T, { a: pgText('a'), b: pgText('b') }, (t) => [
          pgIndex(n1).on(t.a),
          pgIndex(n2).on(t.b),
        ])
      : sqliteTable(T, { a: sqliteText('a'), b: sqliteText('b') }, (t) => [
          sqliteIndex(n1).on(t.a),
          sqliteIndex(n2).on(t.b),
        ]);
  const compare = (pg: any, lite: any): Drift[] => {
    renderFailures.length = 0;
    return comparePair(
      T,
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
  };
  const printed = (): string[] =>
    renderFailures.map((f) => `${f.table}.${f.surface}:${f.reason}`);

  it('R26.8: `pgIdentifier` — the first 63 UTF-8 BYTES, never splitting a multi-byte character (hand-computed)', () => {
    const rows: ReadonlyArray<[string, string, string]> = [
      ['empty', '', ''],
      ['short name unchanged', 'abc', 'abc'],
      ['63 ASCII bytes unchanged', 'a'.repeat(63), 'a'.repeat(63)],
      ['64 ASCII bytes cut to 63', 'a'.repeat(64), 'a'.repeat(63)],
      [
        '62 ASCII + é(2 bytes) + x: the cut is before é',
        `${'a'.repeat(62)}éx`,
        'a'.repeat(62),
      ],
      [
        'the same with y: the two COLLIDE',
        `${'a'.repeat(62)}éy`,
        'a'.repeat(62),
      ],
      [
        '31 é (62 bytes) + a + 20 more bytes cut to 63 bytes',
        `${'é'.repeat(31)}a${'b'.repeat(20)}`,
        `${'é'.repeat(31)}a`,
      ],
      [
        '21 € (3 bytes each = 63 bytes) unchanged',
        '€'.repeat(21),
        '€'.repeat(21),
      ],
      ['22 € cut to 21', '€'.repeat(22), '€'.repeat(21)],
    ];
    for (const [label, input, expected] of rows) {
      expect(pgIdentifier(input), label).toBe(expected);
    }
    // The byte counts behind the rows above, stated plainly.
    const bytes = (s: string): number => new TextEncoder().encode(s).length;
    expect(bytes('é')).toBe(2);
    expect(bytes('€')).toBe(3);
    expect(bytes(pgIdentifier(`${'é'.repeat(31)}a${'b'.repeat(20)}`))).toBe(63);
    expect(pgIdentifier(MBX)).toBe(pgIdentifier(MBY));
    // Differing INSIDE the first 63 bytes stays two names.
    expect(pgIdentifier(DIFF1)).not.toBe(pgIdentifier(DIFF2));
  });

  it('R26.8: two index names with the same first 63 bytes on ONE table are a duplicate on PostgreSQL (both full spellings NAMED) and nothing on SQLite — sol’s counterexample, a multi-byte case, and the differ-inside negative', () => {
    // label | n1 | n2 | pg indexes | sqlite indexes
    const rows: ReadonlyArray<[string, string, string, string[], string[]]> = [
      ["sol: 'a'×63 + x / y", X, Y, [X, Y], []],
      ['multi-byte: 62 ASCII + é + x / y', MBX, MBY, [MBX, MBY], []],
      ['differ inside the first 63 bytes', DIFF1, DIFF2, [], []],
    ];
    for (const [label, n1, n2, pgExpected, liteExpected] of rows) {
      for (const dialect of ['pg', 'sqlite'] as const) {
        const expected = dialect === 'pg' ? pgExpected : liteExpected;
        expect(
          duplicateMemberNames(
            readConfig(dialect, withIndexes(dialect, n1, n2)),
            dialect
          ).indexes,
          `${label} (${dialect})`
        ).toEqual(expected);
      }
    }
    // NAMED through the comparator, and REJECTED: sol's pair on the pg side
    // alone (clean sqlite counterpart) is one NAMED failure and no drift;
    // the same declarations on SQLite alone give nothing from this rule.
    const drifts = compare(withIndexes('pg', X, Y), clean('sqlite'));
    expect(printed()).toEqual([`${T}.indexes:duplicate-index-name:${X},${Y}`]);
    expect(drifts).toEqual([]);
    compare(clean('pg'), withIndexes('sqlite', X, Y));
    expect(printed()).toEqual([]);
  });

  it('R26.8: a CHECK and a foreign key with the same first 63 bytes are one constraint name on PostgreSQL and two on SQLite', () => {
    const rows: ReadonlyArray<[string, string, string, string[], string[]]> = [
      ['CHECK + FK, same first 63 bytes', X, Y, [X, Y], []],
      ['CHECK + FK, differ inside', DIFF1, DIFF2, [], []],
    ];
    const target = {
      pg: pgTable('r26_pglen_tgt', { id: pgText('id') }),
      sqlite: sqliteTable('r26_pglen_tgt', { id: sqliteText('id') }),
    };
    const withCheckFk = (dialect: Dialect, ck: string, fk: string): any =>
      dialect === 'pg'
        ? pgTable(T, { a: pgText('a'), tid: pgText('t_id') }, (t) => [
            pgCheck(ck, sql`${t.a} <> ''`),
            pgForeignKey({
              columns: [t.tid],
              foreignColumns: [target.pg.id],
              name: fk,
            }),
          ])
        : sqliteTable(
            T,
            { a: sqliteText('a'), tid: sqliteText('t_id') },
            (t) => [
              sqliteCheck(ck, sql`${t.a} <> ''`),
              sqliteForeignKey({
                columns: [t.tid],
                foreignColumns: [target.sqlite.id],
                name: fk,
              }),
            ]
          );
    for (const [label, ck, fk, pgExpected, liteExpected] of rows) {
      for (const dialect of ['pg', 'sqlite'] as const) {
        const expected = dialect === 'pg' ? pgExpected : liteExpected;
        const dups = duplicateMemberNames(
          readConfig(dialect, withCheckFk(dialect, ck, fk)),
          dialect
        );
        expect(dups.constraints, `${label} (${dialect})`).toEqual(expected);
        expect(dups.indexes, `${label} (${dialect})`).toEqual([]);
      }
    }
    // NAMED through the comparator on the pg side only.
    compare(withCheckFk('pg', X, Y), withCheckFk('sqlite', X, Y));
    expect(printed()).toEqual([
      `${T}.constraints:duplicate-constraint-name:${X},${Y}`,
    ]);
  });

  it('R26.8: two SQL column names with the same first 63 bytes are a duplicate on PostgreSQL and nothing on SQLite', () => {
    // label | c1 | c2 | pg | sqlite
    const rows: ReadonlyArray<[string, string, string, string[], string[]]> = [
      ['same first 63 bytes', X, Y, [X, Y], []],
      ['multi-byte collision', MBX, MBY, [MBX, MBY], []],
      ['differ inside the first 63 bytes', DIFF1, DIFF2, [], []],
    ];
    const withColumns = (dialect: Dialect, c1: string, c2: string): any =>
      dialect === 'pg'
        ? pgTable(T, { c1: pgText(c1), c2: pgText(c2) })
        : sqliteTable(T, { c1: sqliteText(c1), c2: sqliteText(c2) });
    for (const [label, c1, c2, pgExpected, liteExpected] of rows) {
      for (const dialect of ['pg', 'sqlite'] as const) {
        const expected = dialect === 'pg' ? pgExpected : liteExpected;
        expect(
          duplicateColumnNames(
            readConfig(dialect, withColumns(dialect, c1, c2)).columns,
            dialect
          ),
          `${label} (${dialect})`
        ).toEqual(expected);
      }
    }
    // NAMED through the comparator, and REJECTED (no column map is built).
    const drifts = compare(withColumns('pg', X, Y), clean('sqlite'));
    expect(printed()).toEqual([`${T}.columns:duplicate-column-name:${X},${Y}`]);
    expect(drifts).toEqual([]);
    compare(clean('pg'), withColumns('sqlite', X, Y));
    expect(printed()).toEqual([]);
  });

  it('R26.8: the CENSUSES file names under `pgIdentifier` — the same two index names on TWO tables, and two TABLES sharing their first 63 bytes, are offenders on PostgreSQL and nothing on SQLite', () => {
    // label | n1 | n2 | pg offenders | sqlite offenders
    const idxRows: ReadonlyArray<[string, string, string, string[]]> = [
      ['index names, two tables', X, Y, [`pg.${X},${Y} -> ${T}_a, ${T}_b`]],
      [
        'multi-byte index names, two tables',
        MBX,
        MBY,
        [`pg.${MBX},${MBY} -> ${T}_a, ${T}_b`],
      ],
    ];
    const oneIndex = (dialect: Dialect, table: string, name: string): any =>
      dialect === 'pg'
        ? pgTable(table, { a: pgText('a') }, (t) => [pgIndex(name).on(t.a)])
        : sqliteTable(table, { a: sqliteText('a') }, (t) => [
            sqliteIndex(name).on(t.a),
          ]);
    for (const [label, n1, n2, pgExpected] of idxRows) {
      expect(
        liveDuplicateIndexNameOffenders([
          oneIndex('pg', `${T}_a`, n1),
          oneIndex('pg', `${T}_b`, n2),
        ]),
        `${label} (pg)`
      ).toEqual(pgExpected);
      expect(
        liveDuplicateIndexNameOffenders([
          oneIndex('sqlite', `${T}_a`, n1),
          oneIndex('sqlite', `${T}_b`, n2),
        ]),
        `${label} (sqlite)`
      ).toEqual([]);
    }
    // Differ inside the first 63 bytes: nothing, on either dialect.
    expect(
      liveDuplicateIndexNameOffenders([
        oneIndex('pg', `${T}_a`, DIFF1),
        oneIndex('pg', `${T}_b`, DIFF2),
      ])
    ).toEqual([]);
    // Two TABLES whose names share their first 63 bytes (table-name census).
    const named = (dialect: Dialect, name: string): any =>
      dialect === 'pg'
        ? pgTable(name, { a: pgText('a') })
        : sqliteTable(name, { a: sqliteText('a') });
    expect(
      liveDuplicateTableNameOffenders([named('pg', X), named('pg', Y)])
    ).toEqual([`pg.${X},${Y}`]);
    expect(
      liveDuplicateTableNameOffenders([named('sqlite', X), named('sqlite', Y)])
    ).toEqual([]);
    expect(
      liveDuplicateTableNameOffenders([
        named('pg', `${'a'.repeat(62)}éx`),
        named('pg', `${'a'.repeat(62)}éy`),
      ])
    ).toEqual([`pg.${MBX},${MBY}`]);
    expect(
      liveDuplicateTableNameOffenders([named('pg', DIFF1), named('pg', DIFF2)])
    ).toEqual([]);
  });

  it('R26.8: LIVE — no live name is longer than 63 bytes and none collides after truncation; 41 drift lines, 0 named failures, every census list empty', () => {
    const bytes = (s: string): number => new TextEncoder().encode(s).length;
    const longNames: string[] = [];
    const memberOffenders: string[] = [];
    const columnOffenders: string[] = [];
    for (const t of collectSchemaTables()) {
      const dialect = safeIs(t, PgTable)
        ? 'pg'
        : safeIs(t, SQLiteTable)
          ? 'sqlite'
          : null;
      if (dialect === null) continue;
      const cfg: any =
        dialect === 'pg'
          ? pgTableConfig(t as any)
          : sqliteTableConfig(t as any);
      const tableName = getTableName(t as any);
      const names: Array<[string, string]> = [['table', tableName]];
      for (const c of cfg.columns ?? []) names.push(['column', c.name]);
      for (const m of tableMembers(cfg, dialect)) {
        if (m.name !== undefined) names.push([m.kind, m.name]);
      }
      for (const [kind, n] of names) {
        if (typeof n === 'string' && bytes(n) > 63) {
          longNames.push(`${dialect}.${tableName}.${kind}:${n}`);
        }
      }
      const dups = duplicateMemberNames(cfg, dialect);
      if (
        dups.constraints.length + dups.indexes.length + dups.unnamed.length >
        0
      ) {
        memberOffenders.push(`${dialect}.${tableName}:${JSON.stringify(dups)}`);
      }
      const colDups = duplicateColumnNames(cfg.columns, dialect);
      if (colDups.length > 0) {
        columnOffenders.push(`${dialect}.${tableName}:${colDups.join(',')}`);
      }
    }
    // No live name exceeds 63 bytes on either dialect, so none can collide
    // after truncation; the censuses below prove the same from the guards.
    expect(longNames).toEqual([]);
    expect(memberOffenders).toEqual([]);
    expect(columnOffenders).toEqual([]);
    expect(liveDuplicateTableNameOffenders()).toEqual([]);
    expect(liveDuplicateIndexNameOffenders()).toEqual([]);
    expect(collectRealDrifts()).toHaveLength(41);
    expect(renderFailures).toEqual([]);
  });
});

describe('schema dialect parity round-26 index names equal to table names (#192)', () => {
  type Dialect = 'pg' | 'sqlite';
  const printed = (): string[] =>
    renderFailures.map((f) => `${f.table}.${f.surface}:${f.reason}`);
  const compare = (table: string, pg: any, lite: any): Drift[] => {
    renderFailures.length = 0;
    return comparePair(
      table,
      pgTableConfig(pg),
      sqliteTableConfig(lite),
      undefined,
      pg,
      lite
    );
  };

  it('R26.9: sol’s exact counterexample — an index named `files` on an existing column, added to BOTH `files` declarations: the index identities compare EQUAL (no drift, no NAMED failure) and the census reports it on BOTH dialects, naming the table', () => {
    const pgFiles = pgTable('files', { a: pgText('a') }, (t) => [
      pgIndex('files').on(t.a),
    ]);
    const liteFiles = sqliteTable('files', { a: sqliteText('a') }, (t) => [
      sqliteIndex('files').on(t.a),
    ]);
    // The identities are the same on both sides, and the per-table guard
    // does not fire: an index named as its own table is a CENSUS offender,
    // not a per-table duplicate.
    expect(compare('files', pgFiles, liteFiles)).toEqual([]);
    expect(printed()).toEqual([]);
    expect(liveDuplicateIndexNameOffenders([pgFiles])).toEqual([
      'pg.files -> files',
    ]);
    expect(liveDuplicateIndexNameOffenders([liteFiles])).toEqual([
      'sqlite.files -> files',
    ]);
    expect(liveDuplicateIndexNameOffenders([pgFiles, liteFiles])).toEqual([
      'pg.files -> files',
      'sqlite.files -> files',
    ]);
  });

  it('R26.9: table-driven — SQLite folds the table name (index `Files`, a table-level `unique(Files)`, a column `.unique(Files)` beside table `files` are all reported; the same on PostgreSQL are not), an exact index named `files` on ANOTHER table is reported on both, a truncated index name hitting a table name is reported on PostgreSQL only, and an index named like no table gives nothing', () => {
    const A63 = 'a'.repeat(63);
    const X = `${A63}x`;
    const Y = `${A63}y`;
    const files = (dialect: Dialect): any =>
      dialect === 'pg'
        ? pgTable('files', { a: pgText('a') })
        : sqliteTable('files', { a: sqliteText('a') });
    const other = (dialect: Dialect, extra: (t: any) => any[]): any =>
      dialect === 'pg'
        ? pgTable('r26_other', { a: pgText('a') }, extra)
        : sqliteTable('r26_other', { a: sqliteText('a') }, extra);
    // label | build(dialect) -> the tables | pg | sqlite
    const rows: ReadonlyArray<
      [string, (dialect: Dialect) => any[], string[], string[]]
    > = [
      [
        'index(Files) on another table beside table files',
        (d) => [
          files(d),
          other(d, (t) =>
            d === 'pg'
              ? [pgIndex('Files').on(t.a)]
              : [sqliteIndex('Files').on(t.a)]
          ),
        ],
        [],
        ['sqlite.Files,files -> files, r26_other'],
      ],
      [
        "table-level unique('Files') on another table beside table files",
        (d) => [
          files(d),
          other(d, (t) =>
            d === 'pg'
              ? [pgUnique('Files').on(t.a)]
              : [sqliteUnique('Files').on(t.a)]
          ),
        ],
        [],
        ['sqlite.Files,files -> files, r26_other'],
      ],
      [
        "column .unique('Files') on another table beside table files",
        (d) => [
          files(d),
          d === 'pg'
            ? pgTable('r26_other', { a: pgText('a').unique('Files') })
            : sqliteTable('r26_other', { a: sqliteText('a').unique('Files') }),
        ],
        [],
        ['sqlite.Files,files -> files, r26_other'],
      ],
      [
        'index(files) exact, on ANOTHER table',
        (d) => [
          files(d),
          other(d, (t) =>
            d === 'pg'
              ? [pgIndex('files').on(t.a)]
              : [sqliteIndex('files').on(t.a)]
          ),
        ],
        ['pg.files -> files, r26_other'],
        ['sqlite.files -> files, r26_other'],
      ],
      [
        'index(files_idx) on the files table itself (no table name hit)',
        (d) => [
          d === 'pg'
            ? pgTable('files', { a: pgText('a') }, (t) => [
                pgIndex('files_idx').on(t.a),
              ])
            : sqliteTable('files', { a: sqliteText('a') }, (t) => [
                sqliteIndex('files_idx').on(t.a),
              ]),
        ],
        [],
        [],
      ],
      [
        'a 64-byte index name whose first 63 bytes are a TABLE name (truncation)',
        (d) => [
          d === 'pg'
            ? pgTable(Y, { a: pgText('a') })
            : sqliteTable(Y, { a: sqliteText('a') }),
          other(d, (t) =>
            d === 'pg' ? [pgIndex(X).on(t.a)] : [sqliteIndex(X).on(t.a)]
          ),
        ],
        [`pg.${X},${Y} -> ${Y}, r26_other`],
        [],
      ],
    ];
    for (const [label, build, pgExpected, liteExpected] of rows) {
      expect(
        liveDuplicateIndexNameOffenders(build('pg')),
        `${label} (pg)`
      ).toEqual(pgExpected);
      expect(
        liveDuplicateIndexNameOffenders(build('sqlite')),
        `${label} (sqlite)`
      ).toEqual(liteExpected);
    }
  });

  it('R26.9: LIVE — no live index (plain, unique, unique-constraint or column `.unique()`) is named as a table on either dialect', () => {
    expect(liveDuplicateIndexNameOffenders()).toEqual([]);
    // The positive control in the same test, so a broken census fails it:
    // a duplicated index name across two tables is still an offender.
    const liteIndexed = (table: string, name: string): any =>
      sqliteTable(table, { a: sqliteText('a') }, (t) => [
        sqliteIndex(name).on(t.a),
      ]);
    expect(
      liveDuplicateIndexNameOffenders([
        liteIndexed('r26_idx_a', 'dup'),
        liteIndexed('r26_idx_b', 'dup'),
      ])
    ).toEqual(['sqlite.dup -> r26_idx_a, r26_idx_b']);
  });
});

// ---------------------------------------------------------------------------
// S23 (#365) — parity-gate tidy-up: the app-generator fingerprint ignores
// comments and formatting whitespace outside literals, so reformatting a
// `$defaultFn` body (indentation, line breaks, comment text) cannot break
// the gate, while a changed token (behaviour) still fails closed. Functions
// are built with `Function` from explicit source strings so the fingerprint
// input is exactly the variant under test, independent of how this file
// itself is transformed.
// ---------------------------------------------------------------------------
describe('schema dialect parity S23 generator fingerprint normalisation (#365)', () => {
  it('S23.1: a reformatted/commented `now` body keeps the `now` fingerprint and name', () => {
    // Same tokens as `() => new Date()`, different comments/whitespace only.
    // (Adding a block/`return` would be a token change, not reformatting.)
    const reformatted = Function(
      'Date',
      'return () => /* created_at */ new Date( /* now */ )'
    )(Date);
    // Comment text, indentation and line breaks are not part of the fingerprint.
    expect(generatorSource(reformatted)).toBe(
      generatorSource(() => new Date())
    );
    expect(generatorSource(reformatted)).toBe(approvedGeneratorSource('now'));
    expect(generatorName(reformatted)).toBe('now');
  });

  it('S23.2: a reformatted/commented uuid body still maps to `uuid-v4-weak`', () => {
    const reformatted = Function(
      'Math',
      'return () => { /* uuid for files.id */ return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(\n' +
        '  /[xy]/g,\n' +
        '  function (c) {\n' +
        '    const r = Math.random() * 16 | 0;\n' +
        '    const v = c === "x" ? r : r & 3 | 8;\n' +
        '    return v.toString(16);\n' +
        '  }\n' +
        '); }'
    )(Math);
    expect(generatorSource(reformatted)).toBe(
      approvedGeneratorSource('uuid-v4-weak')
    );
    expect(generatorName(reformatted)).toBe('uuid-v4-weak');
  });

  it('S23.3: changing a generator token changes the fingerprint and fails closed', () => {
    // A different behaviour token (`new Date(0)` instead of `new Date()`).
    const epoch = Function('Date', 'return () => new Date(0)')(Date);
    expect(generatorSource(epoch)).not.toBe(approvedGeneratorSource('now'));
    expect(() => generatorName(epoch)).toThrow(SqlIdentityError);
    // Adding block/`return` tokens is a token change, not reformatting.
    const blockNow = Function('return () => { return new Date(); }')();
    expect(generatorSource(blockNow)).not.toBe(approvedGeneratorSource('now'));
    // A different token inside the uuid body (`toString(10)` for `toString(16)`).
    const otherUuid = Function(
      'Math',
      'return () => { return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function(c) { const r = Math.random() * 16 | 0; const v = c === "x" ? r : r & 3 | 8; return v.toString(10); }); }'
    )(Math);
    expect(generatorSource(otherUuid)).not.toBe(
      approvedGeneratorSource('uuid-v4-weak')
    );
    expect(() => generatorName(otherUuid)).toThrow(SqlIdentityError);
    // Whitespace INSIDE a string literal is data, not formatting.
    expect(generatorSource(() => 'a  b')).not.toBe(
      generatorSource(() => 'a b')
    );
    // Whitespace INSIDE a regex literal is data, not formatting.
    expect(generatorSource(() => /a  b/.source)).not.toBe(
      generatorSource(() => /a b/.source)
    );
    // Whitespace in template-literal TEXT is data; formatting inside `${}`
    // is code whitespace and is normalised away.
    expect(generatorSource(() => `a  b`)).not.toBe(
      generatorSource(() => `a b`)
    );
    expect(
      generatorSource(Function('return () => `${ 1 }`')() as () => string)
    ).toBe(generatorSource(() => `${1}`));
  });
});
