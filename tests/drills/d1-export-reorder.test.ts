/**
 * scripts/ops/d1-export-reorder.ts (#136): the operator step between
 * `wrangler d1 export` and `wrangler d1 execute --file`. The exporter writes
 * every index after the last row, and a child table whose foreign key needs
 * one of those indexes cannot take a row before it exists. The script writes
 * the export again in the order an empty database imports it, splits
 * statements by SQLite's rules (not by counting semicolons), refuses what it
 * cannot place, and never edits its input or prints a row.
 *
 * The export text here is written the way the local exporter writes it, with
 * the hard literals a community's places and stories can hold; the real
 * exporter's output is exercised by tests/drills/d1-restore.test.ts and, for
 * a database with planner statistics, by the real exporter at the end of
 * this file.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import { drizzle as drizzleD1 } from 'drizzle-orm/d1';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import {
  D1ExportRefusal,
  reorderD1Export,
  splitSqlStatements,
  writeNewFile,
  type NewFileSteps,
} from '../../scripts/ops/d1-export-reorder.js';
import { applyD1Migrations } from '../helpers/worker-runtime.js';
import { seedDrillDataset } from './drill-helpers.js';

const CLI = path.join(process.cwd(), 'scripts/ops/d1-export-reorder.ts');
const NL = String.fromCharCode(10);

// The composite tenant foreign key of #186: `places (community_id, id)` is a
// parent key held by an index the exporter writes after the rows.
const PLACES = `CREATE TABLE \`places\` (${NL}\t\`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,${NL}\t\`community_id\` integer NOT NULL,${NL}\t\`name\` text NOT NULL${NL});`;
const SPEAKERS = `CREATE TABLE \`speakers\` (${NL}\t\`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,${NL}\t\`community_id\` integer NOT NULL,${NL}\t\`birthplace_id\` integer,${NL}\t\`name\` text NOT NULL,${NL}\tFOREIGN KEY (\`community_id\`,\`birthplace_id\`) REFERENCES \`places\`(\`community_id\`,\`id\`)${NL});`;
const STORIES = `CREATE TABLE \`stories\` (${NL}\t\`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL,${NL}\t\`place_id\` integer,${NL}\t\`title\` text NOT NULL,${NL}\t\`body\` text NOT NULL${NL});`;

/** A text as a place or story can hold it: every character the splitter must not trust. */
const HARD = {
  place:
    'River; Bend -- "Cedar" [Ridge] /* not a comment */ CREATE INDEX evil ON places; DROP TABLE places;',
  // Ends in an apostrophe: its cell closes with three quotes.
  quoted: "It's O'Brien's; ''quoted''; it''s'",
  newlines: 'Line one\nLine two; CREATE TRIGGER x BEGIN SELECT 1; END',
  crlf: 'Row one\r\nRow two\r; END;',
  lookalike:
    "replace('a','\\n',char(10)); CREATE UNIQUE INDEX places_community_id_id_unique ON places (community_id, id);",
  keywords: '[end]; `begin`; "case"; -- END\n/* BEGIN */',
  speaker: "-- not a comment; '' ; END",
};

/** A cell as the local exporter writes it (outputQuotedEscapedString). */
function cell(value: string): string {
  let lfs = false;
  let crs = false;
  let out = `'${value.replace(
    /'|(\n)|(\r)/g,
    (_m, lf?: string, cr?: string) => {
      if (lf) {
        lfs = true;
        return '\\n';
      }
      if (cr) {
        crs = true;
        return '\\r';
      }
      return "''";
    }
  )}'`;
  if (crs) out = `replace(${out},'\\r',char(13))`;
  if (lfs) out = `replace(${out},'\\n',char(10))`;
  return out;
}

/** One trigger body statement ends in an abort when the title asks for it. */
const TRIGGER = [
  'CREATE TRIGGER `stories_touch`',
  '-- a comment; with a semicolon and END',
  'AFTER UPDATE ON `stories`',
  'WHEN CASE WHEN NEW.title = OLD.title THEN 0 ELSE 1 END = 1 /* block; BEGIN */',
  'BEGIN',
  `  UPDATE stories SET body = body || '; touched '' ; END' WHERE id = NEW.id; -- trailing; comment`,
  "  SELECT CASE WHEN NEW.title LIKE '%CREATE INDEX%' THEN RAISE(ABORT, 'no; -- really') ELSE NEW.title END;",
  'END;',
].join(NL);
const VIEW = [
  'CREATE VIEW `story_titles` AS -- END; comment',
  'SELECT `id`, `title` /* a; comment */ FROM `stories`',
  "WHERE `title` <> ''",
  ';',
].join(NL);

/** Place and story rows with the hard texts. */
const ROWS = {
  placeHard: `INSERT INTO "places" ("id","community_id","name") VALUES(1,1,${cell(HARD.place)});`,
  placeQuoted: `INSERT INTO "places" ("id","community_id","name") VALUES(2,1,${cell(HARD.quoted)});`,
  speaker: `INSERT INTO "speakers" ("id","community_id","birthplace_id","name") VALUES(1,1,1,'Speaker; One');`,
  speakerNull: `INSERT INTO "speakers" ("id","community_id","birthplace_id","name") VALUES(2,1,NULL,${cell(HARD.speaker)});`,
  storyOne: `INSERT INTO "stories" ("id","place_id","title","body") VALUES(1,1,${cell(HARD.newlines)},${cell(HARD.crlf)});`,
  storyTwo: `INSERT INTO "stories" ("id","place_id","title","body") VALUES(2,NULL,${cell(HARD.lookalike)},${cell(HARD.keywords)});`,
};

/** The export as the exporter orders it: each table then its rows, indexes last. */
const EXPORT = [
  'PRAGMA defer_foreign_keys=TRUE;',
  PLACES,
  ROWS.placeHard,
  ROWS.placeQuoted,
  SPEAKERS,
  ROWS.speaker,
  ROWS.speakerNull,
  STORIES,
  ROWS.storyOne,
  ROWS.storyTwo,
  'DELETE FROM sqlite_sequence;',
  // The highest place id was deleted: the mark sits above the live rows.
  `INSERT INTO "sqlite_sequence" ("name","seq") VALUES('places',7);`,
  `INSERT INTO "sqlite_sequence" ("name","seq") VALUES('speakers',2);`,
  `INSERT INTO "sqlite_sequence" ("name","seq") VALUES('stories',2);`,
  'CREATE UNIQUE INDEX `places_community_id_id_unique` ON `places` (`community_id`,`id`);',
  'CREATE INDEX `stories_place_idx` ON `stories` (`place_id`);',
  TRIGGER,
  VIEW,
];
const file = (statements: string[]) => statements.join(NL) + NL;

/** Replay an export text into a fresh SQLite, as `wrangler d1 execute --file` does. */
function importSql(text: string): Sqlite.Database {
  const db = new Sqlite(':memory:');
  try {
    db.pragma('foreign_keys = ON');
    db.exec(`BEGIN;${NL}${text}COMMIT;`);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

describe('d1-export-reorder: the restorable order', () => {
  it('writes the header, the tables, the indexes, the rows, then the triggers and views, changing no statement', () => {
    const result = reorderD1Export(file(EXPORT));
    // Indices of EXPORT: nothing is rewritten, each kind keeps its own order.
    const order = [
      [0], // the header pragma
      [1, 4, 7], // the tables
      [14, 15], // the indexes
      [2, 3, 5, 6, 8, 9, 10, 11, 12, 13], // the rows, the sequence ones included
      [16, 17], // the trigger, then the view
    ].flat();
    expect(result.statements).toEqual(order.map((i) => EXPORT[i]));
    expect(result.statementsIn).toBe(EXPORT.length);
    expect(result.headerAdded).toBe(false);
    expect(result.counts).toEqual({
      header: 1,
      table: 3,
      index: 2,
      row: 10,
      trigger: 1,
      view: 1,
    });
    // No statement lost, repeated or altered.
    expect([...result.statements].sort()).toEqual([...EXPORT].sort());
    expect(result.text).toBe(result.statements.join(NL) + NL);
  });

  it('imports where the export as written fails with the foreign key mismatch', () => {
    // What an operator hits: the first speakers row precedes the places index.
    expect(() => importSql(file(EXPORT))).toThrow(
      'foreign key mismatch - "speakers" referencing "places"'
    );
    const db = importSql(reorderD1Export(file(EXPORT)).text);
    try {
      // The hard texts arrive byte-identical.
      expect(db.prepare('SELECT name FROM places ORDER BY id').all()).toEqual([
        { name: HARD.place },
        { name: HARD.quoted },
      ]);
      expect(
        db
          .prepare('SELECT id, birthplace_id, name FROM speakers ORDER BY id')
          .all()
      ).toEqual([
        { id: 1, birthplace_id: 1, name: 'Speaker; One' },
        { id: 2, birthplace_id: null, name: HARD.speaker },
      ]);
      expect(
        db.prepare('SELECT title, body FROM stories ORDER BY id').all()
      ).toEqual([
        { title: HARD.newlines, body: HARD.crlf },
        { title: HARD.lookalike, body: HARD.keywords },
      ]);
      expect(db.pragma('foreign_key_check')).toEqual([]);
      expect(
        db
          .prepare(
            "SELECT type, count(*) AS n FROM sqlite_master WHERE name IN ('stories_touch', 'story_titles') GROUP BY type ORDER BY type"
          )
          .all()
      ).toEqual([
        { type: 'trigger', n: 1 },
        { type: 'view', n: 1 },
      ]);
      // The trigger and the view work once restored.
      db.prepare("UPDATE stories SET title = title || '!' WHERE id = 1").run();
      expect(db.prepare('SELECT body FROM stories WHERE id = 1').get()).toEqual(
        { body: `${HARD.crlf}; touched ' ; END` }
      );
      expect(() =>
        db
          .prepare("UPDATE stories SET title = 'CREATE INDEX now' WHERE id = 2")
          .run()
      ).toThrow('no; -- really');
      expect(
        db.prepare('SELECT id FROM story_titles ORDER BY id').all()
      ).toEqual([{ id: 1 }, { id: 2 }]);
      // The deleted highest id is never reused.
      expect(
        Number(
          db
            .prepare(
              "INSERT INTO places (community_id, name) VALUES (1, 'next')"
            )
            .run().lastInsertRowid
        )
      ).toBe(8);
    } finally {
      db.close();
    }
  });

  it('writes the header itself when the export carries none, and moves it first when it sits elsewhere', () => {
    const [header, ...rest] = EXPORT;
    const added = reorderD1Export(file(rest));
    expect(added.headerAdded).toBe(true);
    expect(added.statementsIn).toBe(EXPORT.length - 1);
    expect(added.statements[0]).toBe('PRAGMA defer_foreign_keys=TRUE;');
    expect(added.statements.slice(1)).toEqual(
      reorderD1Export(file(EXPORT)).statements.slice(1)
    );
    expect(added.counts.header).toBe(0);

    const late = [...rest, header, header];
    const moved = reorderD1Export(file(late));
    expect(moved.headerAdded).toBe(false);
    expect(moved.statements.slice(0, 2)).toEqual([header, header]);
    // The two headers were taken out, nothing else moved among the rest.
    expect(moved.statements.slice(2)).toEqual(
      reorderD1Export(file(EXPORT)).statements.slice(1)
    );
    expect(moved.statementsIn).toBe(late.length);
    expect(moved.statements).toHaveLength(late.length);
  });

  it('reads statements that share lines, span lines, and carry comments between them', () => {
    const text = [
      '-- export; comment',
      '/* block ; comment */',
      'INSERT INTO "places" ("id","community_id","name") VALUES(1,1,\'a;b\'); INSERT INTO "places" ("id","community_id","name") VALUES(2,1,\'\'\'\');',
      `INSERT INTO "places" ("id","community_id","name") VALUES(`,
      `3, /* ; */ 1, 'c'); -- trailing ; comment`,
      '',
      '; -- only a semicolon on the next line is a statement',
      '',
    ].join(NL);
    expect(splitSqlStatements(text)).toEqual([
      `-- export; comment${NL}/* block ; comment */${NL}INSERT INTO "places" ("id","community_id","name") VALUES(1,1,'a;b');`,
      `INSERT INTO "places" ("id","community_id","name") VALUES(2,1,'''');`,
      `INSERT INTO "places" ("id","community_id","name") VALUES(${NL}3, /* ; */ 1, 'c');`,
      // A statement runs to its semicolon: the comment after it is not part of it.
      `-- trailing ; comment${NL}${NL};`,
    ]);
    // An SQL text made only of whitespace and comments holds no statement.
    expect(splitSqlStatements(`${NL}-- x${NL}/* y */${NL}`)).toEqual([]);
  });
});

/** A row value no message may carry, as a cell of the export (its quotes doubled). */
const SECRET = 'community-content-sentinel; \' " END --';
const secretCell = SECRET.replaceAll("'", "''");
const secretRow = (id: number) =>
  `INSERT INTO "places" ("id","community_id","name") VALUES(${id},1,'${secretCell}');`;

/** The refusal of `reorder`: its message, checked to be a refusal that prints no row. */
function refusalOf(statements: string[]): string {
  let message = '';
  try {
    reorderD1Export(file(statements));
  } catch (error) {
    expect(error).toBeInstanceOf(D1ExportRefusal);
    message = (error as Error).message;
  }
  expect(message).toMatch(/^d1-export-reorder: .*; nothing was written\.$/);
  expect(message).not.toContain('community-content-sentinel');
  return message;
}

describe('d1-export-reorder: fail closed', () => {
  it('refuses, naming the statement, what it cannot place', () => {
    const row = secretRow(1);
    const cases: Array<[string, string[], RegExp]> = [
      [
        'transaction control',
        ['BEGIN TRANSACTION;', EXPORT[1]!, row],
        /statement 1 is transaction control .* which a D1 export does not contain and D1 rejects/,
      ],
      [
        'a commit',
        [EXPORT[1]!, row, 'COMMIT;'],
        /statement 3 is transaction control/,
      ],
      [
        'a foreign PRAGMA',
        ['PRAGMA foreign_keys=ON;', row],
        /statement 1 is a PRAGMA other than the export header/,
      ],
      [
        'the header with another value',
        ['PRAGMA defer_foreign_keys=RESET;', row],
        /statement 1 is a PRAGMA other than the export header/,
      ],
      [
        'an ANALYZE other than the one the exporter writes',
        ['ANALYZE;', row],
        /statement 1 is an ANALYZE statement other than ANALYZE sqlite_schema;/,
      ],
      [
        'a virtual table',
        ['CREATE VIRTUAL TABLE x USING fts5(a);', row],
        /statement 1 is a CREATE statement that is not a table, an index, a trigger or a view/,
      ],
      [
        'a temporary table',
        ['CREATE TEMP TABLE x (a);', row],
        /statement 1 is a CREATE statement that is not a table/,
      ],
      [
        'an UPDATE',
        [EXPORT[1]!, "UPDATE places SET name = 'a;b' WHERE name <> 'c';", row],
        /statement 2 is an UPDATE statement/,
      ],
      [
        'a DELETE of another table',
        [EXPORT[1]!, row, 'DELETE FROM places;'],
        /statement 3 is a DELETE of another table than sqlite_sequence/,
      ],
      [
        'an INSERT into a table the export never creates',
        [row],
        /statement 1 inserts into table places, which no CREATE TABLE in this export creates/,
      ],
      [
        'text that is no statement',
        [EXPORT[0]!, 'hello; -- there', row],
        /statement 2 does not start with a statement this script handles/,
      ],
      [
        'an empty statement',
        [EXPORT[0]!, ';', row],
        /statement 2 does not start with a statement this script handles/,
      ],
      [
        'a statement without its last semicolon',
        [
          EXPORT[1]!,
          `INSERT INTO "places" ("id","community_id","name") VALUES(1,1,'${secretCell}')`,
        ],
        /statement 2 is not terminated/,
      ],
      [
        'a string literal that never closes',
        [
          EXPORT[1]!,
          `INSERT INTO "places" ("id","community_id","name") VALUES(1,1,'community-content-sentinel; END --`,
        ],
        /statement 2 holds a string literal that never closes/,
      ],
      [
        'a block comment that never closes',
        [EXPORT[1]!, `/* ${SECRET}`],
        /statement 2 holds a block comment that never closes/,
      ],
      [
        'a quoted name that never closes',
        [EXPORT[1]!, 'CREATE TABLE [x (a);'],
        /statement 2 holds a quoted name that never closes/,
      ],
      [
        'a string literal that ends in a doubled quote, so it never closes',
        [
          EXPORT[1]!,
          `INSERT INTO "places" ("id","community_id","name") VALUES(1,1,'River''`,
        ],
        /statement 2 holds a string literal that never closes/,
      ],
      [
        'a quoted name that ends in a doubled quote, so it never closes',
        [EXPORT[1]!, 'CREATE TABLE "places"" (a);'],
        /statement 2 holds a quoted name that never closes/,
      ],
      [
        'a trigger body that never reaches END',
        [
          EXPORT[1]!,
          `CREATE TRIGGER t AFTER INSERT ON places BEGIN INSERT INTO places (community_id, name) VALUES (1, '${secretCell}');`,
        ],
        /statement 2 is not terminated/,
      ],
    ];
    for (const [name, statements, message] of cases)
      expect(refusalOf(statements), name).toMatch(message);
  });

  it('refuses a trigger that uses a keyword as an unquoted name, instead of splitting its body', () => {
    // Valid SQLite (a keyword may name a table), but its words defeat the
    // BEGIN/CASE ... END count: the body is not cut at its inner semicolon.
    const trigger =
      'CREATE TRIGGER t AFTER INSERT ON places BEGIN DELETE FROM end WHERE x; END;';
    const valid = new Sqlite(':memory:');
    try {
      valid.exec(
        'CREATE TABLE end (x); CREATE TABLE places (id integer PRIMARY KEY AUTOINCREMENT NOT NULL, community_id integer NOT NULL, name text NOT NULL);'
      );
      valid.exec(trigger);
      valid
        .prepare("INSERT INTO places (community_id, name) VALUES (1, 'a')")
        .run();
      expect(valid.prepare('SELECT count(*) AS n FROM end').get()).toEqual({
        n: 0,
      });
    } finally {
      valid.close();
    }
    expect(() => reorderD1Export(file([trigger]))).toThrow(D1ExportRefusal);
    // The remainder after the inner semicolon is refused: END is no statement.
    expect(refusalOf([trigger])).toMatch(/statement 2 is transaction control/);
  });

  it('refuses, by number, a statement splitSqlStatements cannot read', () => {
    expect(() => splitSqlStatements("SELECT 'unterminated")).toThrow(
      /statement 1 holds a string literal that never closes; nothing was written\./
    );
    expect(() => splitSqlStatements('SELECT 1; /* x')).toThrow(
      /statement 2 holds a block comment that never closes/
    );
    expect(() => splitSqlStatements('SELECT 1; SELECT 2')).toThrow(
      /statement 2 is not terminated/
    );
    // A quote followed by none is doubled: it does not close the literal.
    expect(() => splitSqlStatements("SELECT 'a''")).toThrow(
      /statement 1 holds a string literal that never closes/
    );
    // Three close it, and the statement keeps its text whole.
    expect(splitSqlStatements(`SELECT 'a''' AS x; SELECT "b""" AS y;`)).toEqual(
      [`SELECT 'a''' AS x;`, `SELECT "b""" AS y;`]
    );
  });

  it('never prints a table name it cannot vouch for', () => {
    // The name is read from the statement, but it is no plain identifier.
    const message = refusalOf([
      'INSERT INTO "places; -- community-content-sentinel" VALUES(1);',
    ]);
    expect(message).toMatch(
      /inserts into table \(a name this script does not print\), which no CREATE TABLE/
    );
    expect(message).not.toContain('community-content-sentinel');
    // A plain one is named: it tells the operator which table to look for.
    expect(refusalOf(['INSERT INTO "places" ("id") VALUES(1);'])).toContain(
      'inserts into table places, which no CREATE TABLE'
    );
  });
});

describe('d1-export-reorder: planner statistics', () => {
  /** A row of `sqlite_stat1`, as the exporter writes it. */
  const STAT_ROW = `INSERT INTO "sqlite_stat1" ("tbl","idx","stat") VALUES('places','places_community_id_id_unique','2 1');`;
  /** What carries statistics: the exporter's ANALYZE and a statistics table's rows. */
  const isStatistics = (statement: string) =>
    statement === 'ANALYZE sqlite_schema;' ||
    statement.startsWith('INSERT INTO "sqlite_stat');
  /** The statistics rows of a database, as both runtimes return them. */
  const STAT_ROWS =
    "SELECT tbl, idx, stat FROM sqlite_stat1 WHERE tbl NOT LIKE 'sqlite_%' ORDER BY tbl, idx";

  it('takes ANALYZE sqlite_schema as a row, right before the statistics rows it creates the table for, and no other ANALYZE', () => {
    // A database that was analyzed exports the rows of sqlite_stat1, a table
    // no CREATE TABLE in the export creates: the exporter writes ANALYZE
    // sqlite_schema in its place, as SQLite's own dump does.
    const analyzed = [...EXPORT, 'ANALYZE sqlite_schema;', STAT_ROW];
    const result = reorderD1Export(file(analyzed));
    expect(result.statementsIn).toBe(analyzed.length);
    // Where the exporter puts them: after the last table's rows, which is
    // after the sequence rows here, and so inside the rows of the restorable
    // file: the ANALYZE right before the row that needs its table.
    const at = result.statements.indexOf('ANALYZE sqlite_schema;');
    expect(result.statements.slice(at - 1, at + 3)).toEqual([
      EXPORT[13], // the last sqlite_sequence row
      'ANALYZE sqlite_schema;',
      STAT_ROW,
      TRIGGER,
    ]);
    expect(result.counts.row).toBe(12);
    expect([...result.statements].sort()).toEqual([...analyzed].sort());
    const db = importSql(result.text);
    try {
      // The rows arrive once the ANALYZE has created their table.
      expect(db.prepare(STAT_ROWS).all()).toEqual([
        { tbl: 'places', idx: 'places_community_id_id_unique', stat: '2 1' },
      ]);
    } finally {
      db.close();
    }
    // Every other ANALYZE is refused, naming the one that is taken.
    for (const other of [
      'ANALYZE places;',
      'ANALYZE sqlite_master;',
      'ANALYZE sqlite_schema, places;',
      'ANALYZE main.sqlite_schema;',
      'ANALYZE "sqlite_schema";',
    ])
      expect(refusalOf([other, secretRow(1)]), other).toMatch(
        /statement 1 is an ANALYZE statement other than ANALYZE sqlite_schema;/
      );
  });

  it.each(['PRAGMA optimize', 'ANALYZE'])(
    'takes the export of a database that ran %s: the real local exporter, reordered, imported into SQLite and into an empty D1 database',
    async (run) => {
      const runtime = new Miniflare(
        convertV4MiniflareOptions({
          modules: true,
          script: `export default { fetch() { return new Response('ok'); } };`,
          // Same date as tests/helpers/worker-runtime.ts.
          compatibilityDate: '2026-04-26',
          d1Databases: ['SOURCE', 'EMPTY'],
        })
      );
      try {
        const source = await runtime.getD1Database('SOURCE');
        await applyD1Migrations(source);
        await seedDrillDataset(
          drizzleD1(source as unknown as Parameters<typeof drizzleD1>[0])
        );
        await source.prepare(run).run();
        const statRows = (
          await source
            .prepare(STAT_ROWS)
            .all<{ tbl: string; idx: string; stat: string }>()
        ).results;
        // The database holds planner statistics now.
        expect(statRows.length).toBeGreaterThan(0);
        const exported = (
          await source
            .prepare('PRAGMA miniflare_d1_export(?,?,?);')
            .bind(0, 0)
            .raw<string[]>()
        )[0]!;
        const dump = exported.join(NL) + NL;
        // What the exporter writes for them: ANALYZE sqlite_schema in place
        // of sqlite_stat1's CREATE TABLE, then that table's rows right after
        // it. This runtime has no other statistics table (sqlite_stat4): its
        // rows would be refused, so none may appear.
        const analyzeAt = exported.indexOf('ANALYZE sqlite_schema;');
        const statStatements = exported.filter((statement) =>
          statement.startsWith('INSERT INTO "sqlite_stat')
        );
        expect(analyzeAt).toBeGreaterThan(0);
        expect(statStatements).toHaveLength(statRows.length);
        expect(
          statStatements.every((s) =>
            s.startsWith('INSERT INTO "sqlite_stat1"')
          )
        ).toBe(true);
        expect(
          exported.slice(analyzeAt + 1, analyzeAt + 1 + statStatements.length)
        ).toEqual(statStatements);
        expect(
          exported.filter((statement) => /^analyze\b/i.test(statement))
        ).toEqual(['ANALYZE sqlite_schema;']);

        // As written, the export still stops at its first dependent row.
        expect(() => importSql(dump)).toThrow('foreign key mismatch');
        const restorable = reorderD1Export(dump);
        expect(restorable.statementsIn).toBe(exported.length);
        expect([...restorable.statements].sort()).toEqual([...exported].sort());
        // The ANALYZE kept its place right before the rows that need the
        // table it creates.
        expect(restorable.statements.filter(isStatistics)).toEqual(
          exported.filter(isStatistics)
        );
        const restored = importSql(restorable.text);
        try {
          expect(restored.pragma('foreign_key_check')).toEqual([]);
          expect(restored.prepare(STAT_ROWS).all()).toEqual(statRows);
          // Every table's rows arrived, statistics or not. (The exporter's
          // own filter: no table of the runtime's own.)
          const { results } = await source
            .prepare(
              "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name"
            )
            .all<{ name: string }>();
          for (const { name } of results) {
            const rows = (
              await source
                .prepare(`SELECT count(*) AS n FROM "${name}"`)
                .first<{ n: number }>()
            )?.n;
            expect(
              restored.prepare(`SELECT count(*) AS n FROM "${name}"`).get(),
              name
            ).toEqual({ n: rows });
          }
        } finally {
          restored.close();
        }
        // ...and into an empty database of the D1 runtime, in one batch as
        // the drill replays an export: the ANALYZE is taken there as well.
        const empty = await runtime.getD1Database('EMPTY');
        await empty.batch(
          restorable.statements.map((statement) => empty.prepare(statement))
        );
        expect((await empty.prepare(STAT_ROWS).all()).results).toEqual(
          statRows
        );
      } finally {
        await runtime.dispose();
      }
    },
    120_000
  );
});

const sha256 = (file: string) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

/** Run the command line; the exit status and what it printed. */
function cli(args: string[]) {
  const r = spawnSync('npx', ['tsx', CLI, ...args], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

/**
 * Run the command line with a cap on the size of a file it may write, which
 * is what a full disk makes of a write: the kernel takes the first bytes and
 * refuses the rest. The cap is in 512-byte blocks.
 */
function cliCapped(blocks: number, args: string[]) {
  const r = spawnSync(
    'sh',
    [
      '-c',
      // Past the cap a write raises XFSZ, which would kill the process:
      // ignored, the write fails with EFBIG and the command can clean up.
      'trap "" XFSZ; ulimit -f "$1"; shift; exec "$0" --import tsx "$@"',
      process.execPath,
      String(blocks),
      CLI,
      ...args,
    ],
    // tsx keeps what it compiles on the disk: nothing else may hit the cap.
    { encoding: 'utf8', env: { ...process.env, TSX_DISABLE_CACHE: '1' } }
  );
  return { status: r.status, out: r.stdout, err: r.stderr };
}

/** A private directory holding the export under test (the hard export and one more row). */
function exportDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-d1-reorder-'));
  const input = path.join(dir, 'export.sql');
  writeFileSync(input, file([...EXPORT, secretRow(3)]));
  return { dir, input };
}

/** A file call that fails as node:fs raises it: with its code, and nothing else. */
const failsWith = (code: string) => (): never => {
  throw Object.assign(new Error(code), { code });
};

/** What writing threw: a refusal's message, and '' when it threw nothing. */
function writeRefusal(
  output: string,
  text: string,
  steps: Partial<NewFileSteps>
): string {
  let message = '';
  try {
    writeNewFile(output, text, steps);
  } catch (error) {
    expect(error).toBeInstanceOf(D1ExportRefusal);
    message = (error as Error).message;
  }
  return message;
}

describe('d1-export-reorder: the output file', () => {
  const NOTHING_CHANGED =
    'd1-export-reorder: the output file could not be written; nothing was changed.';
  /** The export with one more row, as the restorable file holds it. */
  const text = file([...EXPORT, secretRow(3)]);
  /** An empty private directory, and the output its test asks for. */
  const outDir = () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-d1-reorder-'));
    return {
      dir,
      output: path.join(dir, 'restorable.sql'),
      /** The names in the directory, sorted. */
      names: () => readdirSync(dir).sort(),
    };
  };

  it("writes a private file under a name no one can guess, and gives it the output's name once it is complete", () => {
    const { dir, output, names } = outDir();
    /** What lies in the directory while the output is being written. */
    let being:
      | { name: string; mode: number; ino: number; dev: number; text: string }
      | undefined;
    writeNewFile(output, text, {
      sync: (fd) => {
        fsyncSync(fd);
        const name = names()[0]!;
        const stat = lstatSync(path.join(dir, name));
        being = {
          name,
          mode: stat.mode & 0o777,
          ino: stat.ino,
          dev: stat.dev,
          text: readFileSync(path.join(dir, name), 'utf8'),
        };
      },
    });
    // One file while it is written: hidden, private, named with a random id.
    expect(being).toMatchObject({ mode: 0o600, text });
    expect(being?.name).toMatch(
      /^\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    // The output is that very file, complete and alone: nothing was copied
    // and no second name of it is left.
    const out = statSync(output);
    expect([out.ino, out.dev, out.nlink, out.mode & 0o777]).toEqual([
      being?.ino,
      being?.dev,
      1,
      0o600,
    ]);
    expect(readFileSync(output, 'utf8')).toBe(text);
    expect(names()).toEqual(['restorable.sql']);
  });

  it('never replaces an output that is named after the check for one, and leaves no temporary file', () => {
    const { output, names } = outDir();
    // main() found the path free. While this run still writes, another run
    // or another process names the output.
    const message = writeRefusal(output, text, {
      close: (fd) => {
        closeSync(fd);
        writeFileSync(output, 'keep me');
      },
    });
    expect(message).toMatch(
      /^d1-export-reorder: the output file already exists.*nothing was written\.$/
    );
    // The refusal an existing output gets: no temporary file left to name.
    expect(message).not.toContain('temporary');
    expect(readFileSync(output, 'utf8')).toBe('keep me');
    expect(names()).toEqual(['restorable.sql']);
  });

  it('removes its temporary file when the write, the sync, the close or the link fails, and changes nothing else', () => {
    const failures: Array<[string, Partial<NewFileSteps>]> = [
      [
        'the write',
        {
          // Part of the text lands; then the disk is full.
          write: (fd, bytes) => {
            writeSync(fd, bytes.subarray(0, 9));
            failsWith('ENOSPC')();
          },
        },
      ],
      ['the sync', { sync: failsWith('EIO') }],
      [
        'the close',
        {
          close: (fd) => {
            closeSync(fd);
            failsWith('EIO')();
          },
        },
      ],
      // The directory has no room left for the output's name.
      ['the link', { link: failsWith('ENOSPC') }],
    ];
    for (const [step, steps] of failures) {
      const { output, names } = outDir();
      expect(writeRefusal(output, text, steps), step).toBe(NOTHING_CHANGED);
      expect(names(), step).toEqual([]);
    }
  });

  it('removes nothing when its own temporary file cannot be created', () => {
    const { output, names } = outDir();
    let removed = 0;
    expect(
      writeRefusal(output, text, {
        create: failsWith('EACCES'),
        remove: () => {
          removed += 1;
        },
      })
    ).toBe(NOTHING_CHANGED);
    expect(removed).toBe(0);
    expect(names()).toEqual([]);
  });

  it.each(['EPERM', 'EOPNOTSUPP', 'ENOTSUP'])(
    'fails closed on a filesystem without hard links (%s), naming that as the cause, and removes its temporary file',
    (code) => {
      const { output, names } = outDir();
      expect(writeRefusal(output, text, { link: failsWith(code) })).toMatch(
        new RegExp(
          `^d1-export-reorder: the output file could not be published: the directory of the output is on a filesystem that does not support hard links \\(${code}\\), which is how the finished file is named without replacing a file that is there \\(a rename replaces it\\)\\. Write to a directory on a filesystem that has them; nothing was changed\\.$`
        )
      );
      expect(names()).toEqual([]);
    }
  );

  it('names a temporary file it could not remove by its path alone, when the output was not written', () => {
    const { dir, output, names } = outDir();
    const message = writeRefusal(output, text, {
      write: failsWith('ENOSPC'),
      remove: failsWith('EPERM'),
    });
    // No output: only the temporary file, which the message names.
    const left = names()[0]!;
    expect(names()).toHaveLength(1);
    expect(left).toMatch(/^\.tmp-/);
    expect(message).toBe(
      `${NOTHING_CHANGED} Its temporary file ${path.join(dir, left)} could not be removed and may hold all or part of the restorable export: remove it yourself.`
    );
    expect(message).not.toContain('community-content-sentinel');
    expect(existsSync(output)).toBe(false);
  });

  it('says the output was written when a temporary file it could not remove outlives it', () => {
    const { dir, output, names } = outDir();
    const message = writeRefusal(output, text, {
      remove: failsWith('EPERM'),
    });
    // The complete output, and the same file under its temporary name.
    const [left, ...rest] = names();
    expect(left).toMatch(/^\.tmp-/);
    expect(rest).toEqual(['restorable.sql']);
    expect(readFileSync(output, 'utf8')).toBe(text);
    expect(statSync(output).nlink).toBe(2);
    expect(message).toBe(
      `d1-export-reorder: the output file was written, but its temporary file ${path.join(dir, left!)} could not be removed: it is that same file under a second name, so remove it yourself.`
    );
  });
});

describe('d1-export-reorder: the command line', () => {
  it('writes a new private file that imports, and leaves the export untouched', () => {
    const { dir, input } = exportDir();
    const before = sha256(input);
    const output = path.join(dir, 'restorable.sql');
    const r = cli([input, output]);
    expect(r.status, r.err).toBe(0);
    expect(r.err).toBe('');
    // Counts only: no statement text on either stream.
    const report = JSON.parse(r.out);
    expect(report).toEqual({
      statementsIn: EXPORT.length + 1,
      statementsOut: EXPORT.length + 1,
      headerAdded: false,
      header: 1,
      table: 3,
      index: 2,
      row: 11,
      trigger: 1,
      view: 1,
      inputBytes: statSync(input).size,
      outputBytes: statSync(output).size,
    });
    expect(`${r.out}${r.err}`).not.toContain('community-content-sentinel');
    expect(`${r.out}${r.err}`).not.toContain('River; Bend');
    // The export is never edited in place...
    expect(sha256(input)).toBe(before);
    expect(readFileSync(input, 'utf8')).toContain('community-content-sentinel');
    // ...and the new file is content-bearing, so it is private.
    expect(statSync(output).mode & 0o777).toBe(0o600);
    expect(readFileSync(output, 'utf8')).toBe(
      reorderD1Export(readFileSync(input, 'utf8')).text
    );
    expect(() => importSql(readFileSync(input, 'utf8'))).toThrow(
      'foreign key mismatch'
    );
    const db = importSql(readFileSync(output, 'utf8'));
    try {
      expect(db.prepare('SELECT count(*) AS n FROM places').get()).toEqual({
        n: 3,
      });
      expect(db.prepare('SELECT name FROM places WHERE id = 3').get()).toEqual({
        name: SECRET,
      });
    } finally {
      db.close();
    }
  });

  it('refuses an output that already exists, overwriting nothing', () => {
    const { dir, input } = exportDir();
    const before = sha256(input);
    const output = path.join(dir, 'taken.sql');
    writeFileSync(output, 'keep me');
    const r = cli([input, output]);
    expect(r.status).toBe(2);
    expect(r.err).toMatch(
      /the output file already exists.*nothing was written\./
    );
    expect(readFileSync(output, 'utf8')).toBe('keep me');
    expect(sha256(input)).toBe(before);
    // It stopped before it made any file of its own.
    expect(readdirSync(dir).sort()).toEqual(['export.sql', 'taken.sql']);
  });

  it.skipIf(process.platform === 'win32')(
    'leaves no file behind when the write fails part-way, as on a full disk, and the same path then works',
    () => {
      const { dir, input } = exportDir();
      const before = sha256(input);
      const output = path.join(dir, 'restorable.sql');
      const text = reorderD1Export(readFileSync(input, 'utf8')).text;
      // Capped at half a kilobyte, the write takes a first part and is
      // refused the rest: the output is cut short, not refused outright.
      expect(Buffer.byteLength(text)).toBeGreaterThan(1024);
      const r = cliCapped(1, [input, output]);
      expect(r.status).toBe(2);
      expect(r.err).toMatch(
        /^d1-export-reorder: the output file could not be written; nothing was changed\.$/m
      );
      expect(r.out).toBe('');
      // No partial output and no temporary file: only what was there before.
      expect(readdirSync(dir).sort()).toEqual(['export.sql']);
      expect(sha256(input)).toBe(before);
      // With room again, the same command takes the same path.
      const again = cli([input, output]);
      expect(again.status, again.err).toBe(0);
      expect(readFileSync(output, 'utf8')).toBe(text);
      expect(statSync(output).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir).sort()).toEqual(['export.sql', 'restorable.sql']);
    }
  );

  it('refuses its own input as the output: the export is never edited in place', () => {
    const { input } = exportDir();
    const before = sha256(input);
    const r = cli([input, input]);
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/export is never edited in place/);
    expect(sha256(input)).toBe(before);
  });

  it('refuses a link to the export, and a dangling link, writing nothing through either', () => {
    const { dir, input } = exportDir();
    const before = sha256(input);
    const link = path.join(dir, 'link.sql');
    symlinkSync(input, link);
    const r = cli([input, link]);
    expect(r.status).toBe(2);
    expect(r.err).toMatch(/nothing was written\./);
    expect(sha256(input)).toBe(before);
    expect(readdirSync(dir).sort()).toEqual(['export.sql', 'link.sql']);

    const dangling = path.join(dir, 'dangling.sql');
    symlinkSync(path.join(dir, 'missing.sql'), dangling);
    const d = cli([input, dangling]);
    expect(d.status).toBe(2);
    // A dangling link is a name that is taken, and is refused as one: the
    // check in main cannot see where it points, the link that publishes the
    // output refuses any name that is there.
    expect(d.err).toMatch(
      /^d1-export-reorder: the output file already exists.*nothing was written\.$/m
    );
    expect(existsSync(path.join(dir, 'missing.sql'))).toBe(false);
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(sha256(input)).toBe(before);
    expect(readdirSync(dir).sort()).toEqual([
      'dangling.sql',
      'export.sql',
      'link.sql',
    ]);
  });

  it('refuses input it cannot read as SQL text, writing no file and printing no row', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-d1-reorder-'));
    const garbage = path.join(dir, 'garbage.sql');
    writeFileSync(garbage, `hello; -- ${SECRET}${NL}`);
    const output = path.join(dir, 'never-written.sql');
    const r = cli([garbage, output]);
    expect(r.status).toBe(2);
    expect(r.err).toMatch(
      /statement 1 does not start with a statement this script handles.*nothing was written\./
    );
    expect(`${r.out}${r.err}`).not.toContain('community-content-sentinel');
    expect(existsSync(output)).toBe(false);

    const binary = path.join(dir, 'binary.sql');
    writeFileSync(binary, Buffer.from([0x50, 0x52, 0x00, 0x41, 0xc3, 0x28]));
    const b = cli([binary, path.join(dir, 'never-written-either.sql')]);
    expect(b.status).toBe(2);
    expect(b.err).toMatch(
      /the export file is not UTF-8 SQL text; nothing was written\./
    );
    expect(existsSync(path.join(dir, 'never-written-either.sql'))).toBe(false);

    const missing = cli([
      path.join(dir, 'absent.sql'),
      path.join(dir, 'x.sql'),
    ]);
    expect(missing.status).toBe(2);
    expect(missing.err).toMatch(
      /the export file cannot be read; nothing was written\./
    );
    expect(existsSync(path.join(dir, 'x.sql'))).toBe(false);
  });

  it('prints its usage for any other number of arguments', () => {
    for (const args of [[], ['one.sql'], ['a.sql', 'b.sql', 'c.sql']]) {
      const r = cli(args);
      expect(r.status).toBe(2);
      expect(r.err).toMatch(
        /^usage: d1-export-reorder\.ts <export\.sql> <restorable\.sql>/
      );
    }
  });
});
