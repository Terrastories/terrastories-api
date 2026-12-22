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
 * exporter's output is exercised by tests/drills/d1-restore.test.ts.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import Sqlite from 'better-sqlite3';
import {
  D1ExportRefusal,
  reorderD1Export,
  splitSqlStatements,
} from '../../scripts/ops/d1-export-reorder.js';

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
        'ANALYZE',
        ['ANALYZE sqlite_schema;', row],
        /statement 1 is an ANALYZE statement/,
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

const sha256 = (file: string) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

/** Run the command line; the exit status and what it printed. */
function cli(args: string[]) {
  const r = spawnSync('npx', ['tsx', CLI, ...args], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

/** A private directory holding the export under test (the hard export and one more row). */
function exportDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'tsapi-d1-reorder-'));
  const input = path.join(dir, 'export.sql');
  writeFileSync(input, file([...EXPORT, secretRow(3)]));
  return { dir, input };
}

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
  });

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

    const dangling = path.join(dir, 'dangling.sql');
    symlinkSync(path.join(dir, 'missing.sql'), dangling);
    const d = cli([input, dangling]);
    expect(d.status).toBe(2);
    expect(d.err).toMatch(
      /the output file could not be written; nothing was changed\./
    );
    expect(existsSync(path.join(dir, 'missing.sql'))).toBe(false);
    expect(lstatSync(dangling).isSymbolicLink()).toBe(true);
    expect(sha256(input)).toBe(before);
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
