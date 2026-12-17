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
 * App-generator fingerprints are NORMALISED by a real parse + re-print
 * (the TypeScript printer, comments removed): the parser resolves ASI
 * and reads regex literals as tokens, and the re-print is layout-
 * canonical, so reformatting a `$defaultFn` body does not change the
 * fingerprint. Any changed token — including whitespace INSIDE a
 * string/template/regex literal, which the printer preserves — does,
 * and an unmapped generator then fails closed.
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
 * The negative controls that prove the comparator detects each drift class
 * live in `schema-dialect-parity-negative-controls.test.ts`; both files share
 * the comparator and pins in `schema-dialect-parity.helpers.ts` (#365 S29).
 */
import { describe, expect, it } from 'vitest';
import {
  getTableConfig as pgTableConfig,
  pgTable,
  integer as pgInteger,
  bigint as pgBigint,
} from 'drizzle-orm/pg-core';
import {
  getTableConfig as sqliteTableConfig,
  sqliteTable,
  integer as sqliteInteger,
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

import {
  communitiesPg,
  communitiesSqlite,
} from '../../src/db/schema/communities.js';

import {
  defaultShape,
  renderFailures,
  assertUniqueColumnNames,
  pgTypeSignature,
  sqliteTypeSignature,
  realPairs,
  EXPECTED_PAIR_COUNT,
  liveAppGeneratorBehaviourOffenders,
  EXPECTED_NULLS_ORDERING_INDEXES,
  EXPECTED_NULLS_ORDERING_INSTANCE_COUNT,
  liveNullsOrderingOffenders,
  collectRealDrifts,
  UUID_TYPED_COLUMNS,
  THEMES_COORDINATE_COLUMNS,
  EXPECTED_TYPE_PAIR_MEMBERSHIP,
  observedTypePairMembership,
  diffTypePairMembership,
  ALLOWED_TYPE_SIGNATURE_PAIRS,
  observedUnlistedTypeSigPairs,
  KNOWN_DIFFERENCES,
  registryDrifts,
  staleKnownDifferences,
  Drift,
} from './schema-dialect-parity.helpers.js';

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
    // Pin the counts the brief requires (37 schema + 1 registry, 0/0). The 37 =
    // the 41 these lines held before #192 S24 added the four themes SQLite
    // indexes (retiring the four `themes.index.*` drifts). The 41 was the 39
    // these lines held after #192 slice 2 retired the two `files.*`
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
      schemaLines: 37,
      registryLines: 1,
      allowedTypeSigLines: 0,
      allowlistedLines: 37,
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
