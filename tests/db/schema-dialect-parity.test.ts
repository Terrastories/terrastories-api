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
} from 'drizzle-orm/pg-core';
import {
  getTableConfig as sqliteTableConfig,
  sqliteTable,
  text as sqliteText,
  integer as sqliteInteger,
} from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';
import * as schema from '../../src/db/schema/index.js';
import { tablesFor } from '../../src/db/dialect.js';
import {
  communitiesPg,
  communitiesSqlite,
} from '../../src/db/schema/communities.js';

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
// Table config -> comparable surfaces
// ---------------------------------------------------------------------------

function columnNames(config: any): string[] {
  return config.columns.map((c: any) => c.name).sort();
}

function uniqueKeys(config: any): Set<string> {
  // PostgreSQL `unique()` lands in `uniqueConstraints`; SQLite `uniqueIndex()`
  // lands in `indexes` with `config.unique === true`. Merge BOTH buckets.
  const set = new Set<string>();
  for (const u of config.uniqueConstraints ?? []) {
    set.add(`${u.name}|${u.columns.map((c: any) => c.name).join(',')}`);
  }
  for (const i of config.indexes ?? []) {
    if (i.config.unique === true) {
      set.add(
        `${i.config.name}|${i.config.columns.map((c: any) => c.name).join(',')}`
      );
    }
  }
  return set;
}

function nonUniqueIndexes(config: any): Set<string> {
  const set = new Set<string>();
  for (const i of config.indexes ?? []) {
    if (i.config.unique !== true) {
      set.add(
        `${i.config.name}|${i.config.columns.map((c: any) => c.name).join(',')}`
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
    const toTable = ref.foreignTable?.name ?? ref.tableName;
    const onDelete = normalizeAction(fk.onDelete ?? ref.onDelete);
    const onUpdate = normalizeAction(fk.onUpdate ?? ref.onUpdate);
    let name: string;
    try {
      name = fk.getName();
    } catch {
      name = ref.name;
    }
    set.add(
      `${name}|${fromCols.join(',')}|${toTable}|${toCols.join(',')}|${onDelete}|${onUpdate}`
    );
  }
  return set;
}

function checkNames(config: any): Set<string> {
  // Compare by constraint NAME parity only: the CHECK expression is built from
  // different column objects per dialect and is not comparable as a string.
  return new Set((config.checks ?? []).map((c: any) => c.name));
}

// ---------------------------------------------------------------------------
// The comparator
// ---------------------------------------------------------------------------

function comparePair(table: string, pgConfig: any, sqliteConfig: any): Drift[] {
  const drifts: Drift[] = [];

  if (pgConfig.name !== sqliteConfig.name) {
    drifts.push(makeDrift(table, 'name', '', pgConfig.name, sqliteConfig.name));
  }

  const pgCols = new Map<string, any>(
    pgConfig.columns.map((c: any) => [c.name, c])
  );
  const sqliteCols = new Map<string, any>(
    sqliteConfig.columns.map((c: any) => [c.name, c])
  );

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
    if (pg.dataType !== lite.dataType) {
      drifts.push(
        makeDrift(
          table,
          `${name}.dataType`,
          '',
          String(pg.dataType),
          String(lite.dataType)
        )
      );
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
    checkNames(pgConfig),
    checkNames(sqliteConfig),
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

function collectRealDrifts(): Drift[] {
  const pairs = realPairs();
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
      ...comparePair(base, pgTableConfig(pg), sqliteTableConfig(sqlite))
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
  /** True when this entry accounts for the given drift. */
  match: (drift: Drift) => boolean;
}

const timestampDefaultRule = (drift: Drift): boolean => {
  // pg `.defaultNow()` (SQL now()) vs sqlite `$defaultFn(() => new Date())` on a
  // timestamp column: both produce "now" via the dialect-appropriate mechanism.
  // The key regex is intentionally table-agnostic (`.*` prefix) so the rule
  // covers every table's created_at/updated_at; the `\.default$` anchor means a
  // literal-VALUE drift (now keyed `.defaultValue`) can never match it, and the
  // line regex pins the shape pair (sqlExpr vs app) as a second guard.
  const m = /^(.*)\.(created_at|updated_at)\.default$/.exec(drift.key);
  if (!m) return false;
  return /pg=sqlExpr sqlite=app$/.test(drift.line);
};

// Exactly the four themes indexes the `themes.indexes` reason names. A fifth
// pg-only themes index must FAIL the gate, not be silently accepted.
const THEMES_INDEX_KEYS = new Set<string>([
  'themes.index.idx_themes_community_id|community_id',
  'themes.index.idx_themes_active|active',
  'themes.index.idx_themes_name|name',
  'themes.index.idx_themes_community_active|community_id,active',
]);

const KNOWN_DIFFERENCES: KnownDifference[] = [
  {
    id: 'files.metadata.dataType',
    reason:
      'pg jsonb (app receives an object) vs sqlite text (app receives a JSON string). V1 file.service writes JSON strings and file.repository reads them back as strings; text({mode:"json"}) would double-encode V1 writes and historical rows. Keep raw text + a shared repository codec.',
    issue: '#192',
    match: (d) =>
      d.key === 'files.metadata.dataType' &&
      /pg=json sqlite=string$/.test(d.line),
  },
  {
    id: 'files.cultural_restrictions.dataType',
    reason:
      'Same shape and reason as files.metadata: pg jsonb object vs sqlite text JSON string; a shared repository codec is required to avoid double-encoding V1 writes and historical rows.',
    issue: '#192',
    match: (d) =>
      d.key === 'files.cultural_restrictions.dataType' &&
      /pg=json sqlite=string$/.test(d.line),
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
    id: 'themes.indexes',
    reason:
      'themesSqlite declares no indexes; themesPg has idx_themes_community_id, idx_themes_active, idx_themes_name, idx_themes_community_active. Performance/semantics gap, not a correctness bug; needs an additive SQLite migration (later slice).',
    issue: '#192',
    // Match EXACTLY the four index keys the reason names — never a `themes.index.*`
    // prefix, which would silently accept a fifth, un-justified pg-only index.
    match: (d) => THEMES_INDEX_KEYS.has(d.key),
  },
  {
    id: 'timestamp.default.sql-vs-app',
    reason:
      'Dialect-appropriate default mechanism: pg .defaultNow() (SQL now()) vs sqlite $defaultFn(() => new Date()); both produce "now". Accepted for now. Rule fires only while a real drift of this shape exists (one-directional, shrink-only).',
    issue: '#192',
    match: timestampDefaultRule,
  },
  {
    id: 'registry.communityMedia',
    reason:
      'communityMedia (communityMediaPg/communityMediaSqlite) is not registered in the sqliteTables/postgresTables maps in src/db/dialect.ts; six repositories select it by hand. Registering it and removing the hand-rolled selections is a later slice.',
    issue: '#192',
    match: (d) => d.key === 'registry.communityMedia.registered',
  },
];

// ---------------------------------------------------------------------------
// Registry completeness
// ---------------------------------------------------------------------------

const entityKind = Symbol.for('drizzle:entityKind');

/** Minimal object that `dialectOf` (via drizzle `is`) accepts as a PgDatabase. */
class FakePgDatabase {}
(FakePgDatabase as any)[entityKind] = 'PgDatabase';

function registryDrifts(): Drift[] {
  const sqliteMap = tablesFor({}) as Record<string, unknown>;
  const pgMap = tablesFor(new FakePgDatabase()) as Record<string, unknown>;
  const drifts: Drift[] = [];
  for (const base of [...realPairs().keys()].sort()) {
    const inSqlite = base in sqliteMap;
    const inPg = base in pgMap;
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
  }
  return drifts;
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

  it('reports no drift outside the pinned known-differences list, and no stale list entry', () => {
    const drifts = collectRealDrifts();
    const registry = registryDrifts();
    const all = [...drifts, ...registry];

    const unmatched = all.filter(
      (d) => !KNOWN_DIFFERENCES.some((k) => k.match(d))
    );
    const stale = KNOWN_DIFFERENCES.filter(
      (k) => !all.some((d) => k.match(d))
    ).map((k) => k.id);

    const report = [
      `Compared ${realPairs().size} table pairs; ${drifts.length} schema drift line(s), ${registry.length} registry drift line(s).`,
      unmatched.length
        ? `NEW DRIFT (not allowlisted):\n${unmatched.map((d) => d.line).join('\n')}`
        : '',
      stale.length
        ? `STALE KNOWN-DIFFERENCE ENTRIES (fix must remove them):\n${stale.join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');

    expect({ unmatched: unmatched.map((d) => d.line), stale }).toEqual({
      unmatched: [],
      stale: [],
    });
    // Fail with the full deterministic report.
    if (unmatched.length || stale.length) throw new Error(report);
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

  it('detects a dataType difference', () => {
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
          d.key === 'neg.a.dataType' && /pg=string sqlite=number/.test(d.line)
      )
    ).toBe(true);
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
          d.key === 'neg.index.neg_idx_a|a' &&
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
          d.key === 'neg.check.neg_ck_a_check' &&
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
    // Both sides are `sql` kind, so a kind-only comparison would MISS this.
    // The literal-value comparison must surface it with both values shown.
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
      key: 'themes.index.idx_themes_created_at|created_at',
      line: '[SCHEMA DRIFT] themes.index.idx_themes_created_at|created_at: pg=present sqlite=<missing>',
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
      (d) => d.key === 'themes.index.idx_themes_created_at|created_at'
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
    // The table-agnostic timestamp rule must not match a literal-VALUE drift
    // (now keyed `.defaultValue`) and must still match the sqlExpr-vs-app shape
    // drift for any table's created_at/updated_at.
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
});
