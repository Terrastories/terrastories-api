/**
 * Reorder a `wrangler d1 export` file into one an empty database imports (#136).
 *
 * The exporter writes each table followed by its rows, and every index only
 * after the last row (dumpSql, in miniflare's d1/database.worker.js, which
 * `wrangler d1 export --local` runs). A child table whose foreign key names a
 * parent key held by a separate UNIQUE index cannot take a row until that
 * index exists: the composite tenant foreign keys of #186, e.g.
 * `speakers (community_id, birthplace_id)` -> `places (community_id, id)`.
 * SQLite reports `foreign key mismatch` when it prepares the INSERT, and the
 * export's `PRAGMA defer_foreign_keys` does not defer that. So the export as
 * written stops an import into an empty database at the first such table
 * (`foreign key mismatch - "speakers" referencing "places"`).
 *
 * This reads an export and writes a second file in the order an empty database
 * takes: the header pragma, the tables, the indexes, the rows, then the
 * triggers and the views. No statement is changed: each keeps its text and
 * its place among the statements of its own kind, so the rows arrive in the
 * order the exporter chose and a trigger never fires on a restored row. The
 * input is never modified and no existing file is overwritten.
 *
 * Statements are split by SQLite's rules (string literals, quoted names,
 * comments, and the `BEGIN ... END` body of a trigger), never by counting
 * semicolons. Anything this cannot place is refused and nothing is written:
 * transaction control (BEGIN/COMMIT), another PRAGMA, a DELETE of another
 * table than sqlite_sequence, an ANALYZE other than `ANALYZE sqlite_schema;`,
 * a CREATE that is not a table, index, trigger or view, an INSERT into a
 * table the export does not create, and text it cannot read (a quote, a
 * comment or a trigger that never closes). The output must hold every input
 * statement exactly once; that is checked before anything is written.
 *
 * A database that was analyzed (ANALYZE, or PRAGMA optimize) exports with
 * planner statistics. For a statistics table the exporter writes
 * `ANALYZE sqlite_schema;` where another table gets its CREATE TABLE (as
 * SQLite's own dump does), then that table's rows: the ANALYZE creates
 * `sqlite_stat1`. It is a row statement, so it keeps its place before the
 * rows that need the table it creates; and `sqlite_stat1` needs no CREATE
 * TABLE of the export, no more than `sqlite_sequence` does.
 *
 * Checked against the local exporter (Miniflare), not against a remote
 * Cloudflare export (docs/OPERATIONS-GOVERNANCE.md 6.5).
 *
 * CLI (the output must be a new file):
 *   npx tsx scripts/ops/d1-export-reorder.ts <export.sql> <restorable.sql>
 * Prints one JSON line of counts; a refusal prints its message and exits 2.
 * No statement text is ever printed: rows hold community content.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/**
 * A refusal of this tool: fixed words and statement numbers, never a row
 * value, so the command line prints it as it is.
 */
export class D1ExportRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'D1ExportRefusal';
    Object.setPrototypeOf(this, D1ExportRefusal.prototype);
  }
}

export type StatementKind =
  'header' | 'table' | 'index' | 'row' | 'trigger' | 'view';

export interface ReorderedD1Export {
  /** The restorable file. */
  text: string;
  /** Its statements, one per entry, in `text` order. */
  statements: string[];
  /** Statements read from the export. */
  statementsIn: number;
  /** The export held no header pragma and one was written. */
  headerAdded: boolean;
  /** Statements per kind, as read. */
  counts: Record<StatementKind, number>;
}

const HEADER = 'PRAGMA defer_foreign_keys=TRUE;';

// SQLite's own whitespace and name characters: not every Unicode space is
// whitespace to it, and a non-ASCII letter is part of a name.
const SPACE = /[ \t\n\x0C\r]+/y;
const LINE_COMMENT = /--[^\n]*/y;
const BLOCK_COMMENT = /\/\*[\s\S]*?(?:\*\/|$)/y;
// A literal or a quoted name matches only when it closes: a quote that is
// followed by none makes the match fail (it is doubled, so it does not close).
const STRING = /'(?:[^']|'')*'/y;
const QUOTED_NAME = /"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]/y;
const NAME_CHAR = 'A-Za-z0-9_$\\u0080-\\uffff';
const WORD = new RegExp(`[A-Za-z_$\\u0080-\\uffff][${NAME_CHAR}]*`, 'y');
const CREATE_TRIGGER = new RegExp(
  `CREATE\\s+(?:TEMP\\s+|TEMPORARY\\s+)?TRIGGER(?![${NAME_CHAR}])`,
  'iy'
);
/** Whitespace and comments: what may stand between two statements. */
const NOTHING = /(?:[ \t\n\x0C\r]+|--[^\n]*|\/\*[\s\S]*?\*\/)+/g;

/** Refuse `statement` (1-based) for `what`: fixed words, never its text. */
function refuse(statement: number, what: string): never {
  throw new D1ExportRefusal(
    `d1-export-reorder: statement ${statement} ${what}; nothing was written.`
  );
}

/**
 * The statements of an SQL text, in order, each from its first character to
 * its terminating semicolon. A semicolon inside a string literal, a quoted
 * name, a comment or the body of a trigger ends nothing. A statement is
 * refused, by its number, when a quote, a comment or a trigger never closes,
 * or when the text ends before its last semicolon.
 */
export function splitSqlStatements(sql: string): string[] {
  /** Where the match of `re` that starts at `at` ends, or -1 for none. */
  const endOf = (re: RegExp, at: number): number => {
    re.lastIndex = at;
    return re.exec(sql) === null ? -1 : re.lastIndex;
  };
  const statements: string[] = [];
  let start = 0; // first character of the statement being read
  let first = true; // it has no word yet
  let trigger = false; // it is a CREATE TRIGGER: its body holds semicolons
  let open = 0; // BEGIN and CASE of that body not yet closed by END
  let pos = 0;
  while (pos < sql.length) {
    const ch = sql[pos];
    let end = endOf(SPACE, pos);
    if (end !== -1) {
      pos = end;
    } else if (ch === '-' && sql[pos + 1] === '-') {
      pos = endOf(LINE_COMMENT, pos);
    } else if (ch === '/' && sql[pos + 1] === '*') {
      end = endOf(BLOCK_COMMENT, pos);
      if (!sql.endsWith('*/', end))
        refuse(
          statements.length + 1,
          'holds a block comment that never closes'
        );
      pos = end;
    } else if (ch === "'") {
      end = endOf(STRING, pos);
      if (end === -1)
        refuse(
          statements.length + 1,
          'holds a string literal that never closes'
        );
      pos = end;
    } else if (ch === '"' || ch === '`' || ch === '[') {
      end = endOf(QUOTED_NAME, pos);
      if (end === -1)
        refuse(statements.length + 1, 'holds a quoted name that never closes');
      pos = end;
    } else if (ch === ';') {
      pos += 1;
      // Inside a trigger body a semicolon ends one statement of the body.
      if (open !== 0) continue;
      statements.push(sql.slice(start, pos).trim());
      start = pos;
      first = true;
      trigger = false;
    } else {
      const c = sql.charCodeAt(pos);
      end =
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        c === 95 ||
        c === 36 ||
        c >= 0x80
          ? endOf(WORD, pos)
          : -1;
      if (end !== -1) {
        if (first) {
          first = false;
          trigger =
            /^create$/i.test(sql.slice(pos, end)) &&
            endOf(CREATE_TRIGGER, pos) !== -1;
        } else if (trigger) {
          const word = sql.slice(pos, end).toUpperCase();
          if (word === 'BEGIN' || word === 'CASE') open += 1;
          else if (word === 'END') open -= 1;
        }
        pos = end;
      } else {
        first = false;
        pos += 1;
      }
    }
  }
  // After the last semicolon there may be whitespace and comments, no more.
  if (sql.slice(start).replace(NOTHING, '') !== '')
    refuse(
      statements.length + 1,
      'is not terminated: its last semicolon is missing, or a trigger body never reaches its END'
    );
  return statements;
}

/** A table name as SQLite takes it: quoted in any of its three ways, or bare. */
const NAME =
  '(?:"(?:[^"]|"")*"' +
  '|`(?:[^`]|``)*`' +
  '|\\[[^\\]]*\\]' +
  `|[A-Za-z_$\\u0080-\\uffff][${NAME_CHAR}]*)`;
const INSERT_HEAD = new RegExp(
  `^INSERT\\s+(?:OR\\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\\s+)?INTO\\s+(${NAME})`,
  'i'
);
const TABLE_HEAD = new RegExp(
  `^CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?(${NAME})`,
  'i'
);

/** A table name without its quotes. */
const unquote = (name: string): string =>
  name.startsWith('"')
    ? name.slice(1, -1).replace(/""/g, '"')
    : name.startsWith('`')
      ? name.slice(1, -1).replace(/``/g, '`')
      : name.startsWith('[')
        ? name.slice(1, -1)
        : name;

/** What the statement creates or writes, or a refusal naming its number. */
function classify(
  text: string,
  statement: number
): { kind: StatementKind; table?: string } {
  const head = text.replace(
    /^(?:[ \t\n\x0C\r]+|--[^\n]*|\/\*[\s\S]*?\*\/)+/,
    ''
  );
  if (/^pragma\b/i.test(head)) {
    if (/^PRAGMA\s+defer_foreign_keys\s*=\s*(?:true|on|1)\s*;$/i.test(head))
      return { kind: 'header' };
    refuse(
      statement,
      'is a PRAGMA other than the export header (PRAGMA defer_foreign_keys=TRUE;)'
    );
  }
  if (/^insert\b/i.test(head)) {
    const insert = INSERT_HEAD.exec(head);
    if (!insert)
      refuse(statement, 'is an INSERT whose target table cannot be read');
    return { kind: 'row', table: unquote(insert[1]) };
  }
  if (/^delete\b/i.test(head)) {
    if (/^DELETE\s+FROM\s+sqlite_sequence\s*;$/i.test(head))
      return { kind: 'row' };
    refuse(statement, 'is a DELETE of another table than sqlite_sequence');
  }
  if (/^analyze\b/i.test(head)) {
    // What the exporter writes for a statistics table, in place of its CREATE
    // TABLE (dumpSql, as SQLite's own dump does): ANALYZE sqlite_schema
    // creates sqlite_stat1, so it must run before the rows that fill it. A
    // row keeps it right before them.
    if (/^ANALYZE\s+sqlite_schema\s*;$/i.test(head)) return { kind: 'row' };
    refuse(
      statement,
      'is an ANALYZE statement other than ANALYZE sqlite_schema;, which a D1 export does not contain'
    );
  }
  if (/^create\b/i.test(head)) {
    if (/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(head)) return { kind: 'index' };
    if (/^CREATE\s+VIEW\b/i.test(head)) return { kind: 'view' };
    if (/^CREATE\s+TRIGGER\b/i.test(head)) return { kind: 'trigger' };
    const table = TABLE_HEAD.exec(head);
    if (table) return { kind: 'table', table: unquote(table[1]) };
    refuse(
      statement,
      'is a CREATE statement that is not a table, an index, a trigger or a view'
    );
  }
  if (/^(?:begin|commit|end|rollback|savepoint|release)\b/i.test(head))
    refuse(
      statement,
      'is transaction control (BEGIN, COMMIT, END, ROLLBACK, SAVEPOINT or RELEASE), which a D1 export does not contain and D1 rejects'
    );
  const known =
    /^(update|select|drop|alter|attach|detach|replace|vacuum)\b/i.exec(head);
  if (known)
    refuse(
      statement,
      `is ${/^[aeiou]/i.test(known[1]) ? 'an' : 'a'} ${known[1].toUpperCase()} statement, which a D1 export does not contain`
    );
  refuse(
    statement,
    'does not start with a statement this script handles: the header pragma, CREATE TABLE, CREATE INDEX, CREATE TRIGGER, CREATE VIEW, INSERT, DELETE FROM sqlite_sequence or ANALYZE sqlite_schema'
  );
}

/** A table name for a message, when it is a plain name. */
const printable = (name: string): string =>
  /^[A-Za-z0-9_$]{1,64}$/.test(name)
    ? name
    : '(a name this script does not print)';

/**
 * The export in the order an empty database imports it: the header pragma,
 * the tables, the indexes, the rows, then the triggers and the views. Each
 * statement keeps its text and its order among those of its kind. Throws
 * D1ExportRefusal, changing nothing, for a statement it cannot place.
 */
export function reorderD1Export(sql: string): ReorderedD1Export {
  const statements = splitSqlStatements(sql);
  const parsed = statements.map((text, i) => classify(text, i + 1));
  const created = new Set(
    parsed.flatMap((p) => (p.kind === 'table' ? [p.table] : []))
  );
  // sqlite_sequence is created with the first AUTOINCREMENT table, and
  // sqlite_stat1 by the exporter's ANALYZE sqlite_schema: the export holds no
  // CREATE TABLE for either.
  for (const [i, p] of parsed.entries())
    if (
      p.kind === 'row' &&
      p.table !== undefined &&
      p.table !== 'sqlite_sequence' &&
      p.table !== 'sqlite_stat1' &&
      !created.has(p.table)
    )
      throw new D1ExportRefusal(
        `d1-export-reorder: statement ${i + 1} inserts into table ${printable(p.table)}, which no CREATE TABLE in this export creates (a data-only dump is applied to a migrated database and is not reordered); nothing was written.`
      );
  const ofKind = (kind: StatementKind): number[] =>
    parsed.flatMap((p, i) => (p.kind === kind ? [i] : []));
  const header = ofKind('header');
  const order = [
    ...header,
    ...ofKind('table'),
    ...ofKind('index'),
    ...ofKind('row'),
    ...ofKind('trigger'),
    ...ofKind('view'),
  ];
  // Every statement exactly once, before anything is written.
  if (
    order.length !== statements.length ||
    new Set(order).size !== order.length
  )
    throw new D1ExportRefusal(
      'd1-export-reorder: the statements of the export were not all placed exactly once; nothing was written.'
    );
  const headerAdded = header.length === 0;
  const out = [
    ...(headerAdded ? [HEADER] : []),
    ...order.map((i) => statements[i]),
  ];
  const count = (kind: StatementKind) => ofKind(kind).length;
  return {
    text: out.join('\n') + '\n',
    statements: out,
    statementsIn: statements.length,
    headerAdded,
    counts: {
      header: count('header'),
      table: count('table'),
      index: count('index'),
      row: count('row'),
      trigger: count('trigger'),
      view: count('view'),
    },
  };
}

const USAGE =
  'usage: d1-export-reorder.ts <export.sql> <restorable.sql> (the output must be a new file)';

async function main(argv: string[]): Promise<void> {
  const [input, output, ...extra] = argv;
  if (!input || !output || extra.length > 0) throw new D1ExportRefusal(USAGE);
  // The output is a new file, so it is never the export itself (edited in
  // place), a link to it, or any other existing file.
  if (existsSync(output))
    throw new D1ExportRefusal(
      'd1-export-reorder: the output file already exists, or is the export itself: give a new path. The export is never edited in place and no file is overwritten; nothing was written.'
    );
  let bytes: Buffer;
  try {
    bytes = readFileSync(input);
  } catch {
    throw new D1ExportRefusal(
      'd1-export-reorder: the export file cannot be read; nothing was written.'
    );
  }
  const sql = bytes.toString('utf8');
  if (bytes.includes(0) || !Buffer.from(sql, 'utf8').equals(bytes))
    throw new D1ExportRefusal(
      'd1-export-reorder: the export file is not UTF-8 SQL text; nothing was written.'
    );
  const result = reorderD1Export(sql);
  try {
    // Exclusive create, and private: the file holds community content.
    writeFileSync(output, result.text, { flag: 'wx', mode: 0o600 });
  } catch {
    throw new D1ExportRefusal(
      'd1-export-reorder: the output file could not be written; nothing was changed.'
    );
  }
  console.log(
    JSON.stringify({
      statementsIn: result.statementsIn,
      statementsOut: result.statements.length,
      headerAdded: result.headerAdded,
      ...result.counts,
      inputBytes: bytes.length,
      outputBytes: Buffer.byteLength(result.text),
    })
  );
}

if (process.argv[1]?.endsWith('d1-export-reorder.ts')) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    // Only a refusal is fixed words; anything else could quote a statement.
    console.error(
      error instanceof D1ExportRefusal
        ? error.message
        : `d1-export-reorder: failed with an unexpected ${error instanceof Error ? error.name : 'error'}; nothing was written.`
    );
    process.exit(2);
  }
}
