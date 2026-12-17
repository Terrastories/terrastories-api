import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import { randomBytes } from 'node:crypto';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import {
  integer as pgInteger,
  PgDialect,
  pgTable,
  text as pgText,
} from 'drizzle-orm/pg-core';
import {
  integer as sqliteInteger,
  SQLiteSyncDialect,
  sqliteTable,
  text as sqliteText,
} from 'drizzle-orm/sqlite-core';
import { orderText, textOrder } from '../../src/db/dialect.js';
import { createPostgresClient } from '../../src/db/index.js';
import { storiesPg, storiesSqlite } from '../../src/db/schema/stories.js';
import { resolvePostgresQaTarget } from '../../scripts/qa/qa-database.js';

// S2: V2 public-content story ordering goes through textOrder, so PostgreSQL
// must pin byte order with COLLATE "C" while SQLite keeps its BINARY default.
describe('textOrder collation (S2)', () => {
  it('pins byte order on PostgreSQL in both directions', () => {
    const pg = new PgDialect();
    for (const direction of ['asc', 'desc'] as const) {
      const { sql } = pg.sqlToQuery(
        textOrder('postgresql', storiesPg.title, direction)
      );
      expect(sql).toContain('COLLATE "C"');
      expect(sql.endsWith(direction.toUpperCase())).toBe(true);
    }
  });

  it('leaves SQLite on its default BINARY collation', () => {
    const { sql } = new SQLiteSyncDialect().sqlToQuery(
      textOrder('sqlite', storiesSqlite.title, 'asc')
    );
    expect(sql).not.toContain('COLLATE');
    expect(sql.endsWith('ASC')).toBe(true);
  });
});

// S26: orderText is the shared name/title order. The fixture below mixes case,
// accents, duplicates and a NULL so the same expectations can run against both
// backends.
//
// Accent behaviour is documented, not stripped: lower() does not remove
// accents, so letters compare by code point. `cafe` sorts before `café` (the
// shorter prefix first) and `zebra` before `éclair` because 'z' (122) is below
// 'é' (233). Non-ASCII case folding is the same stated limitation as
// containsInsensitive: SQLite folds ASCII only, PostgreSQL follows its locale.
const FIXTURE_ROWS: Array<{ id: number; name: string | null }> = [
  { id: 1, name: 'banana' },
  { id: 2, name: 'Apple' },
  { id: 3, name: null },
  { id: 4, name: 'apple' },
  { id: 5, name: 'café' },
  { id: 6, name: 'cafe' },
  { id: 7, name: 'zebra' },
  { id: 8, name: 'éclair' },
  { id: 9, name: 'apple' },
];

// lower() order first, then the raw value (Apple before apple), then id.
const ORDER_CASES: Array<{
  label: string;
  direction: 'asc' | 'desc';
  nulls: 'first' | 'last';
  expected: number[];
}> = [
  {
    label: 'ascending, NULLs last',
    direction: 'asc',
    nulls: 'last',
    expected: [2, 4, 9, 1, 6, 5, 7, 8, 3],
  },
  {
    label: 'descending, NULLs last',
    direction: 'desc',
    nulls: 'last',
    expected: [8, 7, 5, 6, 1, 9, 4, 2, 3],
  },
  {
    label: 'ascending, NULLs first',
    direction: 'asc',
    nulls: 'first',
    expected: [3, 2, 4, 9, 1, 6, 5, 7, 8],
  },
  {
    label: 'descending, NULLs first',
    direction: 'desc',
    nulls: 'first',
    expected: [3, 8, 7, 5, 6, 1, 9, 4, 2],
  },
];

const sqliteFixture = sqliteTable('dialect_text_order_fixture', {
  id: sqliteInteger('id').primaryKey(),
  name: sqliteText('name'),
});

let sqlite: Sqlite.Database;
let sqliteDb: ReturnType<typeof drizzleSqlite>;

beforeAll(() => {
  sqlite = new Sqlite(':memory:');
  sqlite.exec(
    'CREATE TABLE dialect_text_order_fixture (id INTEGER PRIMARY KEY, name TEXT)'
  );
  const insert = sqlite.prepare(
    'INSERT INTO dialect_text_order_fixture (id, name) VALUES (?, ?)'
  );
  for (const row of FIXTURE_ROWS) insert.run(row.id, row.name);
  sqliteDb = drizzleSqlite(sqlite);
});

afterAll(() => {
  sqlite.close();
});

async function sqliteIds(
  direction: 'asc' | 'desc',
  nulls: 'first' | 'last'
): Promise<number[]> {
  const rows = await sqliteDb
    .select({ id: sqliteFixture.id })
    .from(sqliteFixture)
    .orderBy(
      ...orderText(
        'sqlite',
        sqliteFixture.name,
        sqliteFixture.id,
        direction,
        nulls
      )
    );
  return rows.map((row) => row.id);
}

describe('orderText on SQLite', () => {
  for (const testCase of ORDER_CASES) {
    it(`orders names, NULLs and ties: ${testCase.label}`, async () => {
      expect(await sqliteIds(testCase.direction, testCase.nulls)).toEqual(
        testCase.expected
      );
    });
  }
});

const pgDecision = resolvePostgresQaTarget(
  process.env.QA_POSTGRES_URL,
  process.env.ALLOW_POSTGRES_TEST_RESET
);
const pgUrl = pgDecision.status === 'ready' ? pgDecision.url : null;
const pgTableName = `dialect_text_order_${randomBytes(6).toString('hex')}`;
const pgFixture = pgTable(pgTableName, {
  id: pgInteger('id').primaryKey(),
  name: pgText('name'),
});

describe.skipIf(pgDecision.status !== 'ready')(
  'orderText on PostgreSQL',
  () => {
    let pgClient: ReturnType<typeof createPostgresClient>;
    let pgDb: ReturnType<typeof drizzlePostgres>;

    beforeAll(async () => {
      if (!pgUrl) throw new Error('PostgreSQL target is not ready');
      pgClient = createPostgresClient(pgUrl, {
        max: 1,
        onnotice: () => undefined,
      });
      pgDb = drizzlePostgres(pgClient);
      // A uniquely named scratch table: no shared schema is touched.
      await pgClient.unsafe(
        `CREATE TABLE "${pgTableName}" (id integer primary key, name text)`
      );
      await pgDb.insert(pgFixture).values(FIXTURE_ROWS);
    });

    afterAll(async () => {
      await pgClient?.unsafe(`DROP TABLE IF EXISTS "${pgTableName}"`);
      await pgClient?.end();
    });

    for (const testCase of ORDER_CASES) {
      it(`orders names, NULLs and ties: ${testCase.label}`, async () => {
        const rows = await pgDb
          .select({ id: pgFixture.id })
          .from(pgFixture)
          .orderBy(
            ...orderText(
              'postgresql',
              pgFixture.name,
              pgFixture.id,
              testCase.direction,
              testCase.nulls
            )
          );
        expect(rows.map((row) => row.id)).toEqual(testCase.expected);
      });
    }
  }
);
