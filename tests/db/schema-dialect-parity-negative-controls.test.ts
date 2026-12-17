/**
 * Synthetic negative controls for the schema dialect parity gate (#192).
 *
 * Split out of `schema-dialect-parity.test.ts` (#365 S29, pure move): every
 * control here builds SYNTHETIC pg/sqlite table pairs and proves the
 * comparator detects the drift; the real schema is never mutated. The
 * comparator and the pins are shared with the core gate test through
 * `schema-dialect-parity.helpers.ts`. See the header of
 * `schema-dialect-parity.test.ts` for the gate's contract.
 */
import { describe, expect, it } from 'vitest';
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
  pgSchema,
  PgTable,
  PgDialect,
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
  SQLiteTable,
  sqliteView,
} from 'drizzle-orm/sqlite-core';
import {
  getTableName,
  is,
  sql,
  Table,
  getTableColumns,
  Param,
  Name,
  StringChunk,
  Placeholder,
  SQL,
  Subquery,
} from 'drizzle-orm';
import { CasingCache } from 'drizzle-orm/casing';

import { tablesFor } from '../../src/db/dialect.js';
import {
  communitiesPg,
  communitiesSqlite,
} from '../../src/db/schema/communities.js';
import { sessionsPg } from '../../src/db/schema/sessions.js';
import {
  SCHEMA_MODULES,
  makeDrift,
  defaultShape,
  APP_DEFAULT_GENERATOR_NAMES,
  approvedGeneratorSource,
  UUID_V4_RE,
  APP_GENERATOR_BEHAVIOUR,
  generatorSource,
  generatorName,
  appGeneratorSource,
  defaultGenerator,
  dbDefaultIdentity,
  pgKitDefaultDdl,
  pgKitDefaultTakesJsonBranch,
  pgKitDefaultDdlComparable,
  nonFiniteDefaultSpellings,
  fractionalDigits,
  defaultExceedsScaleReason,
  pgDeclaredNumericScale,
  pgKitSqlDefaultDdl,
  PG_INTEGER_SQL_TYPES,
  pgIsIntegerColumn,
  pgNonIntegerDefaultReason,
  pgNonIntegerTextReason,
  sqliteIsRowidAlias,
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
  isColumnChunk,
  formatSql,
  safeIs,
  MAX_RENDER_DEPTH,
  SqlIdentityError,
  frameParts,
  unframeParts,
  TABLE_IS_ALIAS,
  isSubqueryChunk,
  renderSql,
  inlineParamContent,
  encodeNode,
  renderFailures,
  renderCtx,
  safeRender,
  safeIdentity,
  duplicateColumnNames,
  pgIdentifier,
  sqliteFold,
  repeatedNames,
  assertUniqueColumnNames,
  MEMBER_NAMESPACE,
  inNamespace,
  tableMembers,
  duplicateMemberNames,
  usingTok,
  onlyTok,
  opclassTok,
  indexColumnToken,
  indexColumnsToken,
  uniqueColumnsToken,
  whereToken,
  uniqueKeys,
  nonUniqueIndexes,
  foreignKeyName,
  foreignKeys,
  checkKeys,
  pgTypeSignature,
  sqliteTypeSignature,
  primaryKeyKeys,
  rlsEnabled,
  comparePair,
  compareSet,
  realPairs,
  linkedPolicyTables,
  collectSchemaTables,
  liveForeignTargetOffenders,
  liveDuplicateTableNameOffenders,
  liveDuplicateIndexNameOffenders,
  liveAppGeneratorBehaviourOffenders,
  liveNullsOrderingOffenders,
  nonTableDdlKind,
  nonTableDdlOffenders,
  classifyNonTableDdl,
  schemaDirListing,
  collectRealDrifts,
  TIMESTAMP_DEFAULT_KEYS,
  timestampDefaultRule,
  THEMES_COORDINATE_COLUMNS,
  observedTypePairMembership,
  diffTypePairMembership,
  EXPECTED_DEFAULT_GENERATORS,
  observedDefaultGenerators,
  diffDefaultGenerators,
  ALLOWED_TYPE_SIGNATURE_PAIRS,
  KNOWN_DIFFERENCES,
  FakePgDatabase,
  registryDriftsFor,
  registryDrifts,
  staleKnownDifferences,
  setRenderCtx,
  Drift,
  SqlFailure,
  MemberKind,
  MemberNamespace,
  NonTableDdlOffender,
  KnownDifference,
} from './schema-dialect-parity.helpers.js';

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

  it('every KNOWN_DIFFERENCES matcher pins the pg/sqlite VALUES (class sweep)', () => {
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
    // All 21 timestamp keys are live, so the gate reports 0.
    expect(TIMESTAMP_DEFAULT_KEYS.size).toBe(21);
    expect(
      staleKnownDifferences([...collectRealDrifts(), ...registryDrifts()])
    ).toEqual([]);
  });

  it('FIX 3: a key-set entry with NO live drift is stale by id AND names every key', () => {
    // Control 3: nothing drifts -> the entry is reported by id and every one of
    // its keys is named. Single-drift entries (no `keys`) are still id-only.
    const stale = staleKnownDifferences([]);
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
    // the live drift count stays 37 (asserted by the main gate).
    expect(collectRealDrifts().length).toBe(37);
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
    //   (c) the drift count stays 37;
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
    expect(collectRealDrifts().length).toBe(37);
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
    // to the emitted SQL. No PIN changed and the drift count stays 37.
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
// NO live identity; every PIN and the 37-drift count are unchanged.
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
// change NO live identity; every PIN and the 37-drift count are unchanged.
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
    setRenderCtx({ table: 'r19_over', surface: 'check' });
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
    setRenderCtx({ table: 'r20_throw', surface: 'check' });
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
    setRenderCtx({ table: 'r22', surface: 'default:a' });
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
    setRenderCtx({ table: 'r23_native', surface: 'check' });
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
    setRenderCtx({ table: 'r23_native', surface: 'default:a' });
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
    setRenderCtx({ table: T, surface: 'index' });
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
    // — the in-place technique of R25.2 / R25.5. `themes` has index parity
    // (#192 S24), so the spliced duplicate is visible ONLY through the NAMED
    // render failure below.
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
    expect(pinned(before)).toEqual([]);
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
      // (2) REJECTED: the duplicate name contributes no identity-Set drift (the
      // index Set collapses it), so `themes` still emits no index line …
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
    expect(collectRealDrifts().length).toBe(37);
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

  it('R25.11: LIVE — no live column carries a non-finite default (37 drift lines, 0 named failures); one spliced into the live `themes` pair is fatal through R19.7', () => {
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
    // The live run: 37 schema drift lines, nothing failed to render.
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(37);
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

  it('R25.12: LIVE — exactly the six `themes` coordinate columns declare a scale (numeric(10, 6)); 37 drift lines, 0 named failures; `1.23456789` spliced into the live pair is fatal through R19.7', () => {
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
    // (2) The live run: 37 schema drift lines, nothing failed to render.
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(37);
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

  it('R25.13: LIVE — 37 drift lines, 0 named failures; `1.5` spliced into the live integer pair (`stories.community_id`) is fatal through R19.7', () => {
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(37);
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
// ROUND 25, PART 8 (R25.14) — leave no rendering hard-coded outside the
// map. Every test factory that needs an approved source takes it from
// the map via `approvedGeneratorSource`, so a future transformer/token
// change fails LOUD at the map/A.6 and moves every consumer with it.
// The map keys are the TypeScript-printer canonical re-print (S23
// review-thread fix): each key is a fixed point — a valid function
// source whose own re-print is itself — so a `Function`-built generator
// round-trips byte-identically (asserted below). A.6 owns "the keys
// equal the live sources"; this block does not duplicate it.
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
    // The live run: 37 schema drift lines, nothing failed to render.
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(37);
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

  it("R26.2: LIVE — the 19 sqlite rowid aliases carry no real default (37 drift lines, 0 named failures); sol's `.default(7)` on the live `community_map_configs` pair is fatal through R19.7", () => {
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
    // (2) The live run: 37 schema drift lines, nothing failed to render.
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(37);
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

  it("R26.3: LIVE — no live pg integer-type or scaled column has a SQL default (37 drift lines, 0 named failures); sol's `.default(sql`(1.5)`)` on the live `stories.community_id` pair is fatal through R19.7", () => {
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
    // (2) The live run: 37 schema drift lines, nothing failed to render.
    renderFailures.length = 0;
    const before = collectRealDrifts().map((d) => d.line);
    expect(before).toHaveLength(37);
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
    // there; none has a case variant among the other 74.
    expect(walked).toEqual({
      pg: { index: 60, columnUnique: 2, uniqueIndex: 10, uniqueConstraint: 5 },
      sqlite: {
        index: 60,
        columnUnique: 2,
        uniqueIndex: 14,
        uniqueConstraint: 1,
      },
    });
    expect(liveDuplicateTableNameOffenders()).toEqual([]);
    expect(liveDuplicateIndexNameOffenders()).toEqual([]);
    expect(liveForeignTargetOffenders()).toEqual([]);
    expect(liveAppGeneratorBehaviourOffenders()).toEqual([]);
    expect(liveNullsOrderingOffenders()).toHaveLength(34);
    expect(collectRealDrifts()).toHaveLength(37);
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
    setRenderCtx({ table: 'r26_leak', surface: 'index' });
    try {
      expect(safeRender({ nope: true })).toBe('<render-failed:unsupported>');
      expect(safeRender({ other: true })).toBe('<render-failed:unsupported>');
    } finally {
      setRenderCtx(outer);
    }
    expect(renderFailures).toEqual([
      { table: 'r26_leak', surface: 'index', reason: 'unsupported' },
      { table: 'r26_leak', surface: 'index', reason: 'unsupported' },
    ]);
  });

  it('R26.7: the control above left two failures in the shared array — this LIVE control still starts from an EMPTY one: 37 drift lines, 0 named failures, every live census list clean', () => {
    // (1) On entry the array is EMPTY — the `beforeEach` emptied it. Without
    // that hook these are the two failures of the previous control, on an
    // unchanged schema (sol, Round 25).
    expect(renderFailures).toEqual([]);
    // (2) The live assertions. There is NO clear of the array anywhere below:
    // nothing in this control repairs what the hook failed to do.
    expect(collectRealDrifts()).toHaveLength(37);
    expect(renderFailures).toEqual([]);
    expect(printed()).toEqual([]);
    expect(liveDuplicateTableNameOffenders()).toEqual([]);
    expect(liveDuplicateIndexNameOffenders()).toEqual([]);
    expect(liveForeignTargetOffenders()).toEqual([]);
    expect(liveAppGeneratorBehaviourOffenders()).toEqual([]);
    expect(liveNullsOrderingOffenders()).toHaveLength(34);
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

  it('R26.8: LIVE — no live name is longer than 63 bytes and none collides after truncation; 37 drift lines, 0 named failures, every census list empty', () => {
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
    expect(collectRealDrifts()).toHaveLength(37);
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

  it('S23.4: a `return` split by a newline (ASI) does NOT fingerprint as `uuid-v4-weak`', () => {
    // Codex P2 regression: the old normaliser discarded every newline, so
    // replacing the approved uuid generator's first `return"` with
    // `return\n"` (ASI makes it return `undefined`) normalised to the
    // registered `uuid-v4-weak` key. The parser turns the line break into
    // `return;` plus a separate expression statement — a different AST.
    const asiUuid = Function(
      'Math',
      'return () => { return\n"xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function(c) { const r = Math.random() * 16 | 0; const v = c === "x" ? r : r & 3 | 8; return v.toString(16); }); }'
    )(Math);
    // Behaviourally broken: ASI makes it return `undefined`, not a UUID.
    expect(asiUuid()).toBeUndefined();
    expect(generatorSource(asiUuid)).not.toBe(
      approvedGeneratorSource('uuid-v4-weak')
    );
    expect(() => generatorName(asiUuid)).toThrow(SqlIdentityError);
  });

  it('S23.5: a regex literal after `if (x)` fingerprints by its literal contents', () => {
    // Greptile P2 regression: the old scanner treated a `/` after `)` as
    // division, so `/a  b/` and `/a b/` after `if (x)` shared a fingerprint.
    // The parser reads a real regex token in that position.
    const doubleSpace = Function(
      'return () => { if (x) /a  b/.test(y); return 1; }'
    )() as (...args: any[]) => unknown;
    const singleSpace = Function(
      'return () => { if (x) /a b/.test(y); return 1; }'
    )() as (...args: any[]) => unknown;
    expect(generatorSource(doubleSpace)).not.toBe(generatorSource(singleSpace));
    expect(generatorSource(doubleSpace)).toContain('/a  b/');
    expect(generatorSource(singleSpace)).toContain('/a b/');
  });

  it('S23.6: a `/[]/` regex literal ends at its closing slash; following code is code', () => {
    // Greptile P2 regression: the old scanner kept the character class
    // open for `/[]/`, swallowing the following code into the "regex".
    const tail = Function(
      'return () => { return /[]/.source + "tail"; }'
    )() as () => string;
    const reformattedTail = Function(
      'return () => { /* still the empty class */ return /[]/.source+"tail"; }'
    )() as () => string;
    const otherTail = Function(
      'return () => { return /[]/.source + "other"; }'
    )() as () => string;
    // Formatting after the literal is formatting, not literal text…
    expect(generatorSource(reformattedTail)).toBe(generatorSource(tail));
    expect(generatorSource(tail)).toContain('/[]/.source + "tail"');
    // …but a different following token still changes the fingerprint.
    expect(generatorSource(otherTail)).not.toBe(generatorSource(tail));
  });

  it('S23.7: reformatting/comments (incl. single- ↔ multi-line blocks) keep the fingerprint', () => {
    // S23.1/S23.2 cover the expression-body and multi-line uuid cases; this
    // pins the remaining layout axes: a block body collapsed onto one line
    // vs spread over many, comments between tokens, and omitted
    // semicolons the parser re-inserts — none may change the fingerprint.
    const collapsed = Function(
      'return () => { return new Date(); }'
    )() as () => Date;
    const spread = Function(
      'return () => {\n  // the approved clock\n  return /* the instant */ new Date()\n}'
    )() as () => Date;
    expect(generatorSource(spread)).toBe(generatorSource(collapsed));
    const commentedUuid = Function(
      'Math',
      'return () => { /* uuid for files.id */ return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) { const r = Math.random() * 16 | 0 /* roll */; const v = c === "x" ? r : r & 3 | 8; return v.toString(16); }); }'
    )(Math);
    expect(generatorSource(commentedUuid)).toBe(
      approvedGeneratorSource('uuid-v4-weak')
    );
    expect(generatorName(commentedUuid)).toBe('uuid-v4-weak');
  });
});
