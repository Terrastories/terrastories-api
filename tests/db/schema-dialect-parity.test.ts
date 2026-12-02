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
 * Read-only with respect to the product: this file changes no schema, no
 * migration, no runtime code.
 */
import { describe, it, expect } from 'vitest';
import {
  getTableConfig as pgTableConfig,
  pgTable,
  text as pgText,
  integer as pgInteger,
  bigint as pgBigint,
  boolean as pgBoolean,
  index as pgIndex,
  check as pgCheck,
  unique as pgUnique,
  uniqueIndex as pgUniqueIndex,
  primaryKey as pgPrimaryKey,
  timestamp as pgTimestamp,
  numeric as pgNumeric,
  decimal as pgDecimal,
  uuid as pgUuid,
  foreignKey as pgForeignKey,
  pgPolicy,
  PgPolicy,
} from 'drizzle-orm/pg-core';
import {
  getTableConfig as sqliteTableConfig,
  sqliteTable,
  text as sqliteText,
  integer as sqliteInteger,
  real as sqliteReal,
  index as sqliteIndex,
  uniqueIndex as sqliteUniqueIndex,
  primaryKey as sqlitePrimaryKey,
  check as sqliteCheck,
  unique as sqliteUnique,
  foreignKey as sqliteForeignKey,
} from 'drizzle-orm/sqlite-core';
import { getTableName, is, sql, Table, getTableColumns } from 'drizzle-orm';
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
//   - `none`    when `column.default` is `undefined` / `null` (no default).
//   - `sqlExpr` when `column.default` is a SQL expression object — an object
//               with an array `queryChunks` (`.defaultNow()` /
//               `.defaultRandom()` / `.default(sql\`...\`)`).
//   - `literal` otherwise: a raw boolean / number / string / array / plain
//               object (`.default(true)` / `.default(0)` / `.default('active')`
//               / `.default([])`).
//
// Beware: on SQLite, `integer('x').primaryKey()` ALWAYS reports
// `hasDefault === true` (it is a rowid alias) — `drizzle-orm/sqlite-core/
// columns/integer.js` sets `hasDefault = true` inside `primaryKey()`. That is a
// Drizzle representation artifact, NOT a logical default, so it classifies as
// `none`. Never use `hasDefault` here: the rowid artifact has `default ===
// undefined`, so classifying on `column.default` alone keeps it at `none`.
type DefaultShape = 'none' | 'literal' | 'sqlExpr' | 'app';

function defaultShape(column: any): DefaultShape {
  if (typeof column.defaultFn === 'function') return 'app';
  const def = column.default;
  if (def === undefined || def === null) return 'none';
  if (typeof def === 'object' && Array.isArray((def as any).queryChunks)) {
    return 'sqlExpr';
  }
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

// The canonical literal for a column, or `undefined` when the column has no
// LITERAL default (shape `none`, `app`, or `sqlExpr`). SQL-expression defaults
// (`.defaultNow()`, `.defaultRandom()`) are intentionally NOT compared — their
// SQL text is dialect-specific.
function literalDefault(column: any): string | undefined {
  if (defaultShape(column) !== 'literal') return undefined;
  return canonicalLiteral(column.default);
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
// SQL-expression renderer
// ---------------------------------------------------------------------------
//
// A SQL expression is an object graph of `queryChunks`. The pg and sqlite
// dialects build DIFFERENT column chunk classes (`ExtraConfigColumn` vs
// `SQLiteText`/`SQLiteInteger`) for the same concept, so a chunk is recognised
// as a COLUMN structurally — never by class name — and rendered by SQL NAME.
// `renderSql` is TOTAL: it must never throw on any chunk shape.

function isColumnChunk(v: any): boolean {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof v.name === 'string' &&
    'columnType' in v &&
    'keyAsName' in v
  );
}

function renderSql(v: any): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  // Array chunks are joined with ', ' (not '') so that e.g. `inArray(t.a,
  // ['x','yz'])` and `inArray(t.a, ['xy','z'])` render differently. Both
  // dialects use this renderer, so the real partial-index predicates still
  // compare EQUAL (verified by the "9 real partial indexes" control).
  if (Array.isArray(v)) return v.map(renderSql).join(', ');
  if (isColumnChunk(v)) return `«${v.name}»`;
  if (Array.isArray(v.queryChunks))
    return v.queryChunks.map(renderSql).join('');
  if (v.value !== undefined) return String(v.value);
  return `<${v?.constructor?.name ?? 'unknown'}>`;
}

// ---------------------------------------------------------------------------
// Table config -> comparable surfaces
// ---------------------------------------------------------------------------

function columnNames(config: any): string[] {
  return config.columns.map((c: any) => c.name).sort();
}

// `asc` / `nulls` live in the index column's `indexConfig` (pg:
// `{ order: 'asc', nulls: 'last' }`); sqlite's plain column has no such config.
// pg defaults to `order: 'asc', nulls: 'last'`; sqlite's default ordering is
// the same, so an absent config normalizes to the SAME tokens as pg's default —
// never to a dialect-specific spelling.
function sortToken(value: any): string {
  if (value === undefined || value === null) return 'default';
  return String(value);
}

function indexOrderToken(col: any): string {
  // pg ALWAYS materializes `indexConfig` (default `{ order: 'asc', nulls:
  // 'last' }`); sqlite's plain column has none. pg's default ordering and
  // sqlite's default ordering are the same, so both normalize to `default`.
  const cfg = col?.indexConfig;
  const order =
    cfg && typeof cfg === 'object' && cfg.order !== undefined
      ? cfg.order
      : undefined;
  const nulls =
    cfg && typeof cfg === 'object' && cfg.nulls !== undefined
      ? cfg.nulls
      : undefined;
  const orderTok = order === 'asc' ? 'default' : sortToken(order);
  const nullsTok = nulls === 'last' ? 'default' : sortToken(nulls);
  return `asc=${orderTok}|nulls=${nullsTok}`;
}

/** One index column, comparable across dialects. */
function indexColumnToken(col: any): string {
  if (typeof col?.name === 'string') {
    return `${col.name}|${indexOrderToken(col)}`;
  }
  // An expression column (`sql\`lower(x)\``) has no `name`: render the chunk.
  return `expr(${renderSql(col)})`;
}

function indexColumnsToken(columns: any[]): string {
  return (columns ?? []).map(indexColumnToken).join(',');
}

/**
 * The column list of a UNIQUE rule (constraint or column-level `.unique()`).
 * A unique rule has NO ordering, so the index sort tokens (`asc=…|nulls=…`) are
 * meaningless here and must NOT be appended: doing so made a column-level
 * `.unique()` and an equivalent table-level unique constraint/index over the
 * same column(s) compare unequal on a `asc=default|nulls=default` suffix that
 * neither rule actually has.
 */
function uniqueColumnsToken(columns: any[]): string {
  return (columns ?? [])
    .map((c: any) =>
      typeof c?.name === 'string' ? c.name : `expr(${renderSql(c)})`
    )
    .join(',');
}

function whereToken(where: any): string {
  // A unique CONSTRAINT cannot be partial, so an absent predicate is ''.
  return where === undefined || where === null ? '' : renderSql(where);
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

function uniqueKeys(config: any): Set<string> {
  // Identity: `name|cols|where=<rendered|''>|nnd=<bool>`. The predicate and
  // `nullsNotDistinct` are app-visible (a partial unique index on sqlite vs a
  // full unique constraint on pg accepts different inserts), so they are part
  // of the identity, not decoration.
  const set = new Set<string>();
  for (const u of config.uniqueConstraints ?? []) {
    set.add(
      `${u.name}|${uniqueColumnsToken(u.columns)}|where=|nnd=${
        u.nullsNotDistinct === true
      }`
    );
  }
  for (const i of config.indexes ?? []) {
    if (i.config.unique === true) {
      set.add(
        `${indexName(i.config.name)}|${uniqueColumnsToken(
          i.config.columns
        )}|where=${whereToken(i.config.where)}|nnd=${
          i.config.nullsNotDistinct === true
        }`
      );
    }
  }
  // Drizzle's COLUMN-level `.unique()` produces NEITHER a unique constraint nor
  // a unique index: it sets `isUnique` on the column. Folding it in closes the
  // blind spot where removing `.unique()` from one side left the gate green. It
  // uses the SAME identity shape as the constraint and index branches
  // (`name|cols|where=|nnd=<bool>`) so that a column-level `.unique()` on one
  // side and a semantically equivalent table-level unique constraint / unique
  // index over the same column(s) on the other side compare EQUAL — the gate
  // compares the RULE, not the FORM.
  //   - the leading name is `column.uniqueName`, NOT the column name. Drizzle
  //     derives `<table>_<column>_unique` for a column-level `.unique()` on BOTH
  //     dialects and the repo names the SAME rule identically on both sides
  //     (verified at runtime: `communities.slug` -> `communities_slug_unique`
  //     and `sessions.token_hash` -> `sessions_token_hash_unique`, identical on
  //     pg and sqlite). The column name is NOT the constraint name: a pg
  //     column-level `.unique('communities_slug_unique')` on `slug` versus a
  //     sqlite table-level `sqliteUnique('communities_slug_unique').on(t.slug)`
  //     would otherwise produce `slug|slug|…` vs
  //     `communities_slug_unique|slug|…` — a FALSE POSITIVE on the exact
  //     form-difference this branch exists to absorb.
  //   - `where=` is empty because a column-level `.unique()` can never be partial.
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
      set.add(`${c.uniqueName}|${c.name}|where=|nnd=${nnd}`);
    }
  }
  return set;
}

function nonUniqueIndexes(config: any): Set<string> {
  // Identity: `name|cols|where=<rendered>` — a differing predicate on a plain
  // index is just as invisible without it.
  const set = new Set<string>();
  for (const i of config.indexes ?? []) {
    if (i.config.unique !== true) {
      set.add(
        `${indexName(i.config.name)}|${indexColumnsToken(
          i.config.columns
        )}|where=${whereToken(i.config.where)}`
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
    // The TARGET TABLE must be the real SQL table name. `ref.foreignTable.name`
    // is NOT it: Drizzle assigns the columns onto the table object, so for a
    // table that HAS a column called `name` (communities, places, speakers,
    // themes) `foreignTable.name` is that COLUMN OBJECT (rendering as the
    // literal `[object Object]`), and for every other table it is `undefined`.
    // `ref.tableName` does not exist at all. `getTableName()` is the public API
    // and returns the SQL name for both dialects. Without this, an FK whose
    // constraint name is EXPLICIT (12 of 49 today) carried no target-table
    // information anywhere in the token, so pointing the pg side at the wrong
    // table was invisible to the gate.
    const toTable = ref.foreignTable ? getTableName(ref.foreignTable) : '';
    const onDelete = normalizeAction(fk.onDelete ?? ref.onDelete);
    const onUpdate = normalizeAction(fk.onUpdate ?? ref.onUpdate);
    const name = foreignKeyName(fk, ref);
    set.add(
      `${name}|${fromCols.join(',')}|${toTable}|${toCols.join(',')}|${onDelete}|${onUpdate}`
    );
  }
  return set;
}

function checkKeys(config: any): Set<string> {
  // Identity: `<name>|<rendered expression>`. Comparing the NAME alone would let
  // two different expressions sharing a name pass. The expression is rendered
  // through the dialect-agnostic chunk renderer (column chunks render by SQL
  // NAME), so the same logical predicate compares equal across dialects.
  const set = new Set<string>();
  for (const c of config.checks ?? []) {
    set.add(`${c.name}|${renderSql(c.value)}`);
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

// A composite primary key is an ORDERED sequence of column names.
function primaryKeyKeys(config: any): Set<string> {
  const set = new Set<string>();
  for (const pk of config.primaryKeys ?? []) {
    set.add((pk.columns ?? []).map((c: any) => c.name).join(','));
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
// 1. Index `using` METHOD (btree / hash / gin / gist ...).
//    Performance only: the method changes HOW an index is stored and searched,
//    not WHAT it enforces (uniqueness, column ordering) nor what the app
//    receives. Verified today: 0 indexes in the whole schema set `using`
//    (pg and sqlite configs both report `config.using === undefined`).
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
// 4. Defaults with the SAME SHAPE are not compared by VALUE.
//    Two different SQL-expression defaults (`.defaultNow()` vs `.default(sql`…`)`)
//    both classify `sqlExpr` and are not compared; two different `$defaultFn`
//    bodies both classify `app` and are not compared. `$onUpdateFn` and
//    `generated` are PRESENCE-only (a function body / generated expression is
//    not comparable across dialects).
//
// 5. `renderSql` renders a bound parameter as `String(value)`.
//    `eq(col, 1)` and `eq(col, '1')` therefore render identically (both `1`).
//    A parameter's JS type is not part of the rendered SQL identity.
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
    if (pgShape !== liteShape) {
      // A `literal` vs `sqlExpr` (or any other shape) difference is real
      // app-visible semantic drift (SPEC-V2 §8): a constant default on one
      // side and a timestamp default on the other must be reported.
      drifts.push(makeDrift(table, `${name}.default`, '', pgShape, liteShape));
    } else if (pgShape === 'literal') {
      // Both sides carry a LITERAL default. Their canonical values must match
      // too — a shape-only comparison would miss e.g. pg `.default(true)` vs
      // sqlite `.default(false)` (both `literal`).
      const pgLit = literalDefault(pg);
      const liteLit = literalDefault(lite);
      if (pgLit !== liteLit) {
        // Distinct key from the SHAPE drift above (`.default`): a literal-VALUE
        // drift must live under `.defaultValue` so a key-only allowlist entry
        // scoped to `.default` (which justifies a shape drift) can never mask a
        // future value drift on the same column. See finding 1.
        drifts.push(
          makeDrift(table, `${name}.defaultValue`, '', pgLit!, liteLit!)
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
    // Presence of the other automatic-value / value-constraint mechanisms.
    // Presence-only: function bodies and SQL text are not comparable.
    for (const surface of [
      'onUpdateFn',
      'generated',
      'generatedIdentity',
    ] as const) {
      const pgHas = pg[surface] !== undefined && pg[surface] !== null;
      const liteHas = lite[surface] !== undefined && lite[surface] !== null;
      if (pgHas !== liteHas) {
        drifts.push(
          makeDrift(
            table,
            `${name}.${surface}`,
            '',
            pgHas ? 'present' : '<missing>',
            liteHas ? 'present' : '<missing>'
          )
        );
      }
    }
  }

  compareSet(
    table,
    'unique',
    uniqueKeys(pgConfig),
    uniqueKeys(sqliteConfig),
    drifts
  );
  compareSet(
    table,
    'index',
    nonUniqueIndexes(pgConfig),
    nonUniqueIndexes(sqliteConfig),
    drifts
  );
  compareSet(
    table,
    'fk',
    foreignKeys(pgConfig),
    foreignKeys(sqliteConfig),
    drifts
  );
  compareSet(
    table,
    'check',
    checkKeys(pgConfig),
    checkKeys(sqliteConfig),
    drifts
  );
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
// Keys carry the NEW identity format: `name|cols|where=<rendered>`.
const THEMES_INDEX_KEYS = new Set<string>([
  'themes.index.idx_themes_community_id|community_id|asc=default|nulls=default|where=',
  'themes.index.idx_themes_active|active|asc=default|nulls=default|where=',
  'themes.index.idx_themes_name|name|asc=default|nulls=default|where=',
  'themes.index.idx_themes_community_active|community_id|asc=default|nulls=default,active|asc=default|nulls=default|where=',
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
// total.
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
  'PgJsonb <=> SQLiteTextJson|auditEntries.resource_ids',
  'PgJsonb <=> SQLiteTextJson|importManifests.mappings',
  'PgJsonb <=> SQLiteTextJson|importManifests.normalized_rows',
  'PgJsonb <=> SQLiteTextJson|importManifests.result_summary',
  'PgJsonb <=> SQLiteTextJson|importManifests.row_errors',
  'PgJsonb <=> SQLiteTextJson|importManifests.staged_file_ids',
  'PgJsonb <=> SQLiteTextJson|places.media_urls',
  'PgJsonb <=> SQLiteTextJson|stories.media_urls',
  'PgJsonb <=> SQLiteTextJson|stories.tags',
  'PgJsonb <=> SQLiteText|files.cultural_restrictions',
  'PgJsonb <=> SQLiteText|files.metadata',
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
 */
function observedTypePairMembership(): string[] {
  const out: string[] = [];
  for (const [base, { pg, sqlite }] of realPairs()) {
    if (!pg || !sqlite) continue;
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
  const expMap = new Map<string, string>();
  for (const e of expected) {
    const i = e.indexOf('|');
    expMap.set(e.slice(i + 1), e.slice(0, i));
  }
  const obsMap = new Map<string, string>();
  for (const o of observed) {
    const i = o.indexOf('|');
    obsMap.set(o.slice(i + 1), o.slice(0, i));
  }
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
// Allowed TYPE-SIGNATURE pairs (bidirectional, shrink-only)
// ---------------------------------------------------------------------------
//
// A pair occurring today that is NOT listed -> FAIL. A listed pair that no
// longer occurs -> FAIL (the list can only shrink). Enumerated explicitly:
// never a prefix or pattern. Derived from the runtime inventory (302 columns).
//
// COLUMN-CONDITIONAL pairs are deliberately NOT here. Two pairs are justified
// ONLY for specific columns and live as exact-key KNOWN_DIFFERENCES entries
// instead (so a NEW column adopting them FAILS the gate):
//   - `PgUUID <=> SQLiteText` — only the five UUID columns.
//   - `PgNumericNumber:numeric(10,6) <=> SQLiteReal` — only the six themes
//     coordinate columns (ThemesRepository.roundCoordinate() rounds every write
//     to 6 decimals; PlacesRepository has no such helper).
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
// i.e. the known, deliberately-unlisted drift (the `files.*` jsonb-vs-text
// columns). Derived from the comparator: the pairs of the real drifts whose
// surface is `typeSig` and whose pair is absent from the allowed list.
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
    id: 'files.metadata.typeSig',
    reason:
      'Option B (decided 2026-12-02): make the SQLite column sqliteText({ mode: "json" }), stop the V1 pre-encode in src/services/file.service.ts:199-201, and run a one-off PostgreSQL jsonb normalisation. V1 pre-encodes on BOTH dialects, so PostgreSQL stores a jsonb STRING today; mode:"json" changes NO DDL. Until that lands the drift remains: pg jsonb (app receives an object) vs sqlite text (app receives a JSON string). Pinned to the exact signature pair (pg=PgJsonb sqlite=SQLiteText); the matcher values are unchanged.',
    issue: '#192',
    match: (d) =>
      d.key === 'files.metadata.typeSig' &&
      /pg=PgJsonb sqlite=SQLiteText$/.test(d.line),
  },
  {
    id: 'files.cultural_restrictions.typeSig',
    reason:
      'Same Option B decision and shape as files.metadata: pg jsonb object vs sqlite text JSON string until the SQLite column becomes sqliteText({ mode: "json" }) and the one-off PostgreSQL jsonb normalisation runs. mode:"json" changes no DDL. Pinned to the exact signature pair (pg=PgJsonb sqlite=SQLiteText); the matcher values are unchanged.',
    issue: '#192',
    match: (d) =>
      d.key === 'files.cultural_restrictions.typeSig' &&
      /pg=PgJsonb sqlite=SQLiteText$/.test(d.line),
  },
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
      'Dialect-appropriate default mechanism: pg .defaultNow() (SQL now()) vs sqlite $defaultFn(() => new Date()); both produce "now". Accepted for now. Rule fires only while a real drift of this shape exists (one-directional, shrink-only).',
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
      'PgJsonb <=> SQLiteText',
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
    // the previous 30 + the 5 UUID + 6 themes typeSig drifts now reported and
    // allowlisted by their exact-key entries.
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

  it('every unlisted typeSig pair is FULLY covered by an exact-key entry', () => {
    // A pair that is unlisted AND not fully covered is a FAILURE — that is the
    // whole point of moving the two column-conditional pairs out of the global
    // allowlist. For each unlisted pair, EVERY drift carrying that pair must be
    // matched by a KNOWN_DIFFERENCES entry.
    const drifts = collectRealDrifts().filter((d) =>
      d.key.endsWith('.typeSig')
    );
    const unlisted = observedUnlistedTypeSigPairs();
    const uncovered: string[] = [];
    for (const pair of unlisted) {
      for (const d of drifts) {
        const m = /pg=(.+) sqlite=(.+)$/.exec(d.line);
        if (!m || `${m[1]} <=> ${m[2]}` !== pair) continue;
        if (!KNOWN_DIFFERENCES.some((k) => k.match(d))) {
          uncovered.push(`${pair} :: ${d.key}`);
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
          d.key === 'neg.index.neg_idx_a|a|asc=default|nulls=default|where=' &&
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
          d.key === `neg.check.neg_ck_a_check|«a» in ('x')` &&
          /pg=present sqlite=<missing>/.test(d.line)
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
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.onUpdateFn' &&
          /pg=present sqlite=<missing>/.test(d.line)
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
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.b.generated' &&
          /pg=present sqlite=<missing>/.test(d.line)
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
      key: 'themes.index.idx_themes_created_at|created_at|asc=default|nulls=default|where=',
      line: '[SCHEMA DRIFT] themes.index.idx_themes_created_at|created_at|asc=default|nulls=default|where=: pg=present sqlite=<missing>',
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
        'themes.index.idx_themes_created_at|created_at|asc=default|nulls=default|where='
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
      key: 'themes.index.idx_themes_active|active|asc=default|nulls=default|where=',
      line: '[SCHEMA DRIFT] themes.index.idx_themes_active|active|asc=default|nulls=default|where=: pg=<missing> sqlite=present',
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
        (d) => d.key.includes('|neg_fk_tgt_a_pg|') && /pg=present/.test(d.line)
      )
    ).toBe(true);
    expect(
      hit.some(
        (d) =>
          d.key.includes('|neg_fk_tgt_b_lite|') && /sqlite=present/.test(d.line)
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
    expect(hit.some((d) => d.key.includes('|id|'))).toBe(true);
    expect(hit.some((d) => d.key.includes('|alt|'))).toBe(true);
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
          const toTable = key.split('|')[2];
          expect(toTable).not.toBe('');
          expect(toTable).not.toBe('[object Object]');
          expect(toTable).not.toBe('undefined');
          targets.add(toTable);
        }
      }
    }
    expect(fkCount).toBe(98); // 49 per dialect
    expect([...targets].sort()).toEqual([
      'communities',
      'export_jobs',
      'files',
      'places',
      'speakers',
      'stories',
      'users',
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
    expect(stale).toContain('files.metadata.typeSig');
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
        const key = `${c.uniqueName}|${c.name}|where=|nnd=false`;
        expect(pgU.has(key)).toBe(true);
        expect(liteU.has(key)).toBe(true);
        // The two dialects derive the SAME uniqueName for this column.
        const liteCol = liteColU.find((x) => x.name === c.name);
        expect(liteCol, `${base}.${c.name} missing on sqlite`).toBeDefined();
        expect(liteCol.uniqueName).toBe(c.uniqueName);
        expect(typeof c.uniqueName).toBe('string');
        folded++;
      }
      // DELIBERATE TRIPWIRE (E4): the comparator compares the unique RULE (its
      // `name|cols|where|nnd` identity), NOT the FORM (column-level `.unique()`
      // vs table `unique()`/`uniqueIndex()`). This extra pin catches an
      // accidental ONE-SIDED form divergence early: Drizzle's snapshot
      // representation differs between a column `.unique()` and a table-level
      // unique()/uniqueIndex(), so if one side ever switched form for a rule the
      // other kept, this count would diverge before the rule-identity compare
      // could mask it. Cheap to delete when an equivalent refactor actually
      // happens.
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
    const names = hit.map((d) => d.key.split('.unique.')[1].split('|')[0]);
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
    expect([...uniqueKeys(pc)]).toEqual(['neg_uq_ord|a|where=|nnd=false']);
    expect([...uniqueKeys(lc)]).toEqual(['neg_uq_ord|a|where=|nnd=false']);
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
    // `<table>_<column>_unique` on BOTH dialects, so both tokens are exactly
    // `communities_slug_unique|slug|where=|nnd=false` and nothing drifts.
    //
    // This is the control the PREVIOUS commit failed: with the leading slot set
    // to the COLUMN NAME (`c.name`) the pg token was `slug|slug|where=|nnd=false`
    // while the sqlite token was
    // `communities_slug_unique|slug|where=|nnd=false` — a FALSE POSITIVE, i.e.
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
    const expected = 'communities_slug_unique|slug|where=|nnd=false';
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
    // `x_slug_unique` on both, so both tokens are exactly
    // `x_slug_unique|slug|where=|nnd=false` and nothing drifts.
    const pg = pgTable('x', { slug: pgText('slug').unique() });
    const lite = sqliteTable('x', { slug: sqliteText('slug') }, (t) => [
      sqliteUnique('x_slug_unique').on(t.slug),
    ]);
    const pc = pgTableConfig(pg);
    const lc = sqliteTableConfig(lite);
    const expected = 'x_slug_unique|slug|where=|nnd=false';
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
          d.key.includes('|slug|') &&
          d.key.includes('neg_uq_form_b_slug_unique') &&
          /pg=present/.test(d.line)
      )
    ).toBe(true);
    expect(
      hit.some(
        (d) =>
          d.key.includes('|other|') &&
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
      hit.some(
        (d) => d.key.includes('name_a|slug|') && /pg=present/.test(d.line)
      )
    ).toBe(true);
    expect(
      hit.some(
        (d) => d.key.includes('name_b|slug|') && /sqlite=present/.test(d.line)
      )
    ).toBe(true);
    // Both tokens agree on everything EXCEPT the name: same column, same empty
    // predicate, same `nnd=false`.
    const keys = hit.map((d) => d.key.split('.unique.')[1]).sort();
    expect(keys).toEqual([
      'name_a|slug|where=|nnd=false',
      'name_b|slug|where=|nnd=false',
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
        (d) => d.key.includes('where=|nnd=false') && /pg=present/.test(d.line)
      )
    ).toBe(true);
    expect(
      hit.some(
        (d) =>
          d.key.includes('where=«a» is not null') &&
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
    expect(hit.some((d) => d.key.includes('«a» in'))).toBe(true);
    expect(hit.some((d) => d.key.includes('«b» in'))).toBe(true);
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
    expect([...pgKeys]).toEqual(['a,b']);
    expect([...liteKeys]).toEqual(['b,a']);
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    const hit = drifts.filter((d) => d.key.startsWith('neg.primaryKey.'));
    expect(hit.length).toBe(2);
    expect(
      hit.some(
        (d) => d.key === 'neg.primaryKey.a,b' && /pg=present/.test(d.line)
      )
    ).toBe(true);
    expect(
      hit.some(
        (d) => d.key === 'neg.primaryKey.b,a' && /sqlite=present/.test(d.line)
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
    ).toBe('a|asc=default|nulls=default');
    expect(
      indexColumnToken((pgTableConfig(pg).indexes[0] as any).config.columns[0])
    ).toBe('a|asc=default|nulls=first');
    expect(
      indexColumnToken(
        (sqliteTableConfig(lite).indexes[0] as any).config.columns[0]
      )
    ).toBe('a|asc=default|nulls=default');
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
    expect(hit.some((d) => d.key.includes('lower(«a»)'))).toBe(true);
    expect(hit.some((d) => d.key.includes('upper(«a»)'))).toBe(true);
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

  it('item 10: $onUpdateFn presence is already compared (both directions)', () => {
    const pg = pgTable('neg_onupdate2', {
      a: pgText('a').$onUpdateFn(() => 'x'),
    });
    const lite = sqliteTable('neg_onupdate2', { a: sqliteText('a') });
    const drifts = comparePair(
      'neg',
      pgTableConfig(pg),
      sqliteTableConfig(lite)
    );
    expect(
      drifts.some(
        (d) =>
          d.key === 'neg.a.onUpdateFn' &&
          /pg=present sqlite=<missing>/.test(d.line)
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
          /pg=<missing> sqlite=present/.test(d.line)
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
          const name = key.split('|')[0];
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
