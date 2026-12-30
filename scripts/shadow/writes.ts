/**
 * Compares what the same writes left behind in V1 and V2 (#433).
 *
 *   tsx scripts/shadow/writes.ts DIR [V2_AFTER]
 *
 * DIR holds v1-before, v2-before, v1-after and v2-after, each with v2.sqlite,
 * uploads/ and, for V1, manifest.json of the transform: V1 goes through capture
 * and transform, so both sides have one schema. plan.json says what was done.
 * "sandbox.sh writes" makes them.
 *
 * Output holds tables, ids, the aliases of the plan and column names. Never
 * print a value.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';

export type Row = Record<string, string | number | null>;
export interface Snapshot {
  tables: Record<string, Row[]>;
  /** "table id code" of the rows that the transform left out. */
  leftOut: string[];
}

export type Outcome = 'done' | 'invalid' | 'refused' | 'failed';
export interface Action {
  name: string;
  v1: Outcome;
  v2: Outcome;
  /** Why it failed: a status or an error code, never a text of the server. */
  note?: string;
  /** Tried by a role that neither side may let do it. */
  mustRefuse?: true;
  /**
   * Rows the action is about: "stories 31" or "stories new:alias". The effect is
   * on the first; the others are rows and links that it adds.
   */
  rows: string[];
  effect: 'added' | 'removed' | 'changed';
  /** A later action edits or deletes these rows, so the end cannot show them. */
  later?: true;
  /** Rows that may come with it, on one side or both. */
  also?: string[];
  /** What the database of each side showed right after the action. */
  seen: { v1: Seen; v2: Seen };
}

/** Rows that changed between two moments. */
export interface Seen {
  added: string[];
  removed: string[];
  changed: string[];
  /** Names of password columns that changed in any user. */
  passwords: string[];
  /** Columns of the first row that do not hold what the action sent. */
  notAsSent?: string[];
}
export interface Plan {
  /** Milliseconds: every timestamp from here on was made by a write. */
  start: number;
  actions: Action[];
}

export interface WriteRecord {
  kind:
    | 'outcome' // an action was not done on both sides, or not refused by both
    | 'no-effect' // a side said "done", its database does not show it
    | 'not-as-sent' // done, but a field does not hold what the action sent
    | 'changed-anyway' // a side did not say "done", its database changed
    | 'bytes' // the stored file is missing or is not the one of its row
    | 'only-v1'
    | 'only-v2'
    | 'only-one-side' // one of the two above, where the side must not be named
    | 'value'
    | 'unplanned'; // a row changed that no action is about, or did not name
  key: string;
  column?: string;
  side?: 'v1' | 'v2';
  v1?: string;
  v2?: string;
}

/** New rows are named by this and an alias; see aliasOf. */
export const NAME_PREFIX = 'Writes check ';

const REFS: Record<string, string> = {
  community_id: 'communities',
  interview_location_id: 'places',
  birthplace_id: 'places',
  place_id: 'places',
  interviewer_id: 'speakers',
  speaker_id: 'speakers',
  story_id: 'stories',
  created_by: 'users',
  uploaded_by: 'users',
  file_id: 'files',
};
const OWNERS: Record<string, string> = {
  story: 'stories',
  place: 'places',
  speaker: 'speakers',
  user: 'users',
  community: 'communities',
};
const NAMES: Record<string, string> = {
  stories: 'title',
  places: 'name',
  speakers: 'name',
};
/** Rows without a name of their own: they are what they connect. */
const LINKS: Record<string, string[]> = {
  story_places: ['story_id', 'place_id'],
  story_speakers: ['story_id', 'speaker_id'],
  attachments: ['owner_id', 'role', 'file_id'],
  external_media_links: ['story_id'],
};
const PLAIN = [
  'users',
  'files',
  'communities',
  'community_map_configs',
  'community_media',
  'themes',
];
/** V2's own records of sessions, audits and jobs; V1 has nothing like them. */
const BOOKKEEPING = new Set([
  'audit_entries',
  'auth_throttle',
  'claim_tokens',
  'community_archive_custody',
  'community_sovereignty_requests',
  'community_stewards',
  'export_jobs',
  'export_tokens',
  'import_manifests',
  'installation_bootstrap',
  'login_codes',
  'sessions',
]);
/**
 * The tables that the end comparison covers, apart from the bookkeeping ones:
 * the named rows, the links, and the plain rows.
 */
export const COMPARED_TABLES = [
  ...Object.keys(NAMES),
  ...Object.keys(LINKS),
  ...PLAIN,
];
/** Every sign-in moves these. */
const SIGN_IN = new Set([
  'last_login_at',
  'sign_in_count',
  'last_sign_in_at',
  'current_sign_in_at',
  'current_sign_in_ip',
  'last_sign_in_ip',
]);
/** V2 replaces a Rails verifier at the first sign-in, so the sides differ. */
const isVerifier = (column: string) => column.startsWith('password_');
/** A new file has a random address on each side; its bytes are compared. */
const FILE_ADDRESS = new Set(['path', 'storage_key', 'url', 'filename']);

export function readSnapshot(dir: string): Snapshot {
  const db = new Database(join(dir, 'v2.sqlite'), {
    readonly: true,
    fileMustExist: true,
  });
  const tables: Record<string, Row[]> = {};
  try {
    const names = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_\\_%' ESCAPE '\\'"
      )
      .pluck()
      .all() as string[];
    for (const name of names)
      tables[name] = db.prepare(`SELECT * FROM "${name}"`).all() as Row[];
  } finally {
    db.close();
  }
  const root = resolve(dir, 'uploads');
  for (const file of tables.files ?? []) {
    const path = resolve(root, String(file.storage_key ?? file.path));
    file.stored =
      path.startsWith(root + sep) && existsSync(path)
        ? createHash('sha256').update(readFileSync(path)).digest('hex')
        : null;
  }
  const manifest = join(dir, 'manifest.json');
  const manual: { table: string; id: unknown; code: string }[] = existsSync(
    manifest
  )
    ? JSON.parse(readFileSync(manifest, 'utf8')).manual
    : [];
  return {
    tables,
    leftOut: manual.map((m) => [m.table, m.id, m.code].join(' ')).sort(),
  };
}

/** community_media is known by its file, community_map_configs by its community. */
const idOf = (row: Row) => row.id ?? row.file_id ?? row.community_id ?? null;

export const labelOf = (
  table: string,
  row: Row,
  tables: Snapshot['tables'],
  aliases: Record<string, string> = {}
): string => {
  const parts = LINKS[table];
  if (!parts) {
    // A file is named by the alias of its bytes, as keyed() names it.
    const file = table === 'files' ? aliases[String(row.checksum)] : undefined;
    if (file) return 'files new:' + file;
    const name = String(row[NAMES[table] ?? ''] ?? '');
    return (
      table +
      (name.startsWith(NAME_PREFIX)
        ? ' new:' + name.slice(NAME_PREFIX.length)
        : ' ' + idOf(row))
    );
  }
  const ends = parts.map((part) => {
    if (part === 'role') return row.role;
    if (part === 'file_id') {
      const alias = aliases[String(row.checksum)];
      return 'files ' + (alias ? 'new:' + alias : row.file_id);
    }
    const to =
      part === 'owner_id' ? OWNERS[String(row.owner_type)]! : REFS[part]!;
    const end = tables[to]?.find((r) => r.id === row[part]);
    return end ? labelOf(to, end, tables) : to + ' ' + row[part];
  });
  return table + ' (' + ends.join(', ') + ')';
};

/**
 * Compares one side with itself, by id, right before and after an action. An
 * attachment holds the checksum of its file, which gives the alias of an upload.
 */
export function seenChanges(
  before: Snapshot['tables'],
  after: Snapshot['tables'],
  aliases: Record<string, string> = {}
): Seen {
  const seen: Seen = { added: [], removed: [], changed: [], passwords: [] };
  const label = (table: string, row: Row, tables: Snapshot['tables']) =>
    labelOf(table, row, tables, aliases);
  for (const table of new Set([
    ...Object.keys(before),
    ...Object.keys(after),
  ])) {
    const was = new Map((before[table] ?? []).map((row) => [idOf(row), row]));
    for (const row of after[table] ?? []) {
      const old = was.get(idOf(row));
      was.delete(idOf(row));
      if (!old) {
        seen.added.push(label(table, row, after));
        continue;
      }
      const columns = changedColumns(
        old,
        row,
        (c) => c === 'updated_at' || SIGN_IN.has(c)
      );
      if (columns.length > 0) seen.changed.push(label(table, row, after));
      for (const column of columns)
        if (isVerifier(column) && !seen.passwords.includes(column))
          seen.passwords.push(column);
    }
    for (const row of was.values())
      seen.removed.push(label(table, row, before));
  }
  return seen;
}

/** The ids of the places or speakers of a story, as one value. */
const LINKED: Record<string, [table: string, column: string]> = {
  place_ids: ['story_places', 'place_id'],
  speaker_ids: ['story_speakers', 'speaker_id'],
};

/** The columns of a row that do not hold what was sent; "*" without the row. */
export function notAsSent(
  tables: Snapshot['tables'],
  label: string,
  sent: Row
): string[] {
  const table = label.slice(0, label.indexOf(' '));
  const found = (tables[table] ?? []).filter(
    (row) => labelOf(table, row, tables) === label
  );
  if (found.length === 0) return ['*'];
  const held = (row: Row, column: string) => {
    const [links, end] = LINKED[column] ?? [];
    if (!links || !end) return row[column];
    return idList(
      (tables[links] ?? [])
        .filter((link) => link.story_id === row.id)
        .map((link) => Number(link[end]))
    );
  };
  return Object.keys(sent)
    .filter((column) => found.some((row) => held(row, column) !== sent[column]))
    .sort();
}
export const idList = (ids: number[]) =>
  [...ids].sort((a, b) => a - b).join(',');

/** An attempt that both sides must refuse. */
export const attemptOn = (
  row: string
): Pick<Action, 'effect' | 'rows' | 'mustRefuse'> => ({
  effect: row.includes(' new:') ? 'added' : 'changed',
  rows: [row],
  mustRefuse: true,
});

type Keyed = Map<string, Row>;

/**
 * Every compared row under a name that is the same on both sides: the id of a
 * row that was there before, the alias of a new one, and the two ends of a link.
 */
export function keyed(
  after: Snapshot,
  before: Snapshot,
  start: number,
  aliases: Record<string, string> = {}
): Keyed {
  const known = new Set([
    ...Object.keys(NAMES),
    ...Object.keys(LINKS),
    ...PLAIN,
  ]);
  for (const table of Object.keys(after.tables))
    if (!known.has(table) && !BOOKKEEPING.has(table))
      throw new Error('a table is neither compared nor listed as bookkeeping');

  const result: Keyed = new Map();
  const add = (key: string, row: Row) => {
    let free = key;
    for (let n = 2; result.has(free); n++) free = key + ' #' + n;
    result.set(free, row);
    return free;
  };
  const own = new Map<string, string>();
  const list = (table: string) => after.tables[table] ?? [];
  for (const table of [...Object.keys(NAMES), ...PLAIN]) {
    const old = new Set((before.tables[table] ?? []).map(idOf));
    for (const row of list(table)) {
      let key = table + ' ' + idOf(row);
      if (!old.has(idOf(row))) {
        const name = String(row[NAMES[table] ?? ''] ?? '');
        const alias =
          table === 'files'
            ? aliases[String(row.checksum)]
            : name.startsWith(NAME_PREFIX)
              ? name.slice(NAME_PREFIX.length)
              : undefined;
        key = table + ' new:' + (alias ?? '?');
      }
      own.set(table + ' ' + idOf(row), add(key, row));
    }
  }
  const refTo = (table: string | undefined, id: string | number | null) =>
    id === null
      ? null
      : (own.get(table + ' ' + id) ?? table + ' ' + id + ' (gone)');
  for (const [table, parts] of Object.entries(LINKS))
    for (const row of list(table)) {
      const ends = parts.map((part) =>
        part === 'role'
          ? row.role
          : refTo(
              part === 'owner_id' ? OWNERS[String(row.owner_type)] : REFS[part],
              row[part] ?? null
            )
      );
      add(table + ' (' + ends.join(', ') + ')', row);
    }

  for (const [key, row] of result) {
    const isNew = key.includes(' new:');
    const plain: Row = {};
    for (const [column, value] of Object.entries(row)) {
      if (column === 'id') continue;
      if (isNew && key.startsWith('files ') && FILE_ADDRESS.has(column))
        continue;
      if (column === 'owner_id')
        plain[column] = refTo(OWNERS[String(row.owner_type)], value);
      else if (REFS[column]) plain[column] = refTo(REFS[column], value);
      else if (
        ['created_at', 'updated_at'].includes(column) &&
        typeof value === 'number' &&
        value >= start
      )
        plain[column] = 'made by a write';
      // Each side ends the address of a new story in its own random or id part.
      else if (column === 'slug' && isNew)
        plain[column] = String(value).replace(/-[^-]*$/, '');
      else plain[column] = value;
    }
    result.set(key, plain);
  }
  return result;
}

const shape = (value: string | number | null | undefined) =>
  value === undefined
    ? 'absent'
    : value === null
      ? 'null'
      : typeof value === 'string'
        ? 'text of ' + value.length
        : 'number';

const changedColumns = (a: Row, b: Row, skip: (column: string) => boolean) =>
  [...new Set([...Object.keys(a), ...Object.keys(b)])]
    .filter((c) => !skip(c) && a[c] !== b[c])
    .sort();

/** Rows that differ between two databases. */
export function differences(v1: Keyed, v2: Keyed): WriteRecord[] {
  const records: WriteRecord[] = [];
  for (const key of [...new Set([...v1.keys(), ...v2.keys()])].sort()) {
    const a = v1.get(key);
    const b = v2.get(key);
    if (!a || !b) {
      records.push({ kind: a ? 'only-v1' : 'only-v2', key });
      continue;
    }
    for (const column of changedColumns(
      a,
      b,
      (c) =>
        (key.startsWith('users ') && (SIGN_IN.has(c) || isVerifier(c))) ||
        // Each side is checked against its own checksum; those are compared.
        c === 'stored'
    ))
      records.push({
        kind: 'value',
        key,
        column,
        v1: shape(a[column]),
        v2: shape(b[column]),
      });
  }
  return records;
}

export interface Input {
  plan: Plan & { files?: Record<string, string> };
  v1: { before: Snapshot; after: Snapshot };
  v2: { before: Snapshot; after: Snapshot };
}

export interface WritesReport {
  records: WriteRecord[];
  /** Faults before any write: the comparison means nothing with one. */
  before: WriteRecord[];
  compared: { rows: number; changed: { v1: number; v2: number } };
}

/** Files whose bytes are not there, or are not the ones the row names. */
const wrongBytes = (rows: Keyed, side: 'v1' | 'v2'): WriteRecord[] =>
  [...rows]
    .filter(
      ([key, row]) =>
        key.startsWith('files ') &&
        (typeof row.stored !== 'string' || row.stored !== row.checksum)
    )
    .map(([key]) => ({ kind: 'bytes', key, side }));

const hasChanges = ({ added, removed, changed }: Seen) =>
  added.length + removed.length + changed.length > 0;

/**
 * The labels that one action's own records explain on one side. The effect
 * must be the one that the action names: an edit whose row was removed is not
 * planned. A link, attachment or file of a planned row belongs to it.
 */
function aboutAction(action: Action, side: 'v1' | 'v2'): Set<string> {
  const seen = action.seen[side];
  const [row, ...adds] = action.rows;
  const named = new Set(action.rows);
  const own = new Set([...named, ...(action.also ?? [])]);
  const about = new Set<string>([
    ...(row !== undefined && seen[action.effect].includes(row) ? [row] : []),
    ...adds,
    ...(action.also ?? []),
  ]);
  const removed = new Set(seen.removed);
  for (const label of [...seen.added, ...seen.removed, ...seen.changed]) {
    const table = label.slice(0, label.indexOf(' '));
    if (!LINKS[table]) continue;
    const parts = label.slice(label.indexOf('(') + 1, -1).split(', ');
    let planned: boolean;
    if (table === 'attachments')
      // A new one only when the action names it. One that goes or changes
      // follows its owner row: an edit replaces its own.
      planned = seen.added.includes(label)
        ? own.has(label)
        : own.has(parts[0]!) || removed.has(parts[0]!);
    else if (seen.added.includes(label))
      // A new link: named by the action, or between two of its rows.
      planned = named.has(label) || parts.every((part) => own.has(part));
    else
      // A removed or changed link: only when the action removes one of its
      // ends, or when it is about the link's story (its first row, or the
      // "also" name of that row): a story edit replaces its own links.
      planned = parts.some((part) => removed.has(part)) || own.has(parts[0]!);
    if (!planned) continue;
    about.add(label);
    for (const part of parts) if (part.startsWith('files ')) about.add(part);
  }
  return about;
}

export function compareWrites({ plan, v1, v2 }: Input): WritesReport {
  const key = (side: { before: Snapshot }, snapshot: Snapshot) =>
    keyed(snapshot, side.before, plan.start, plan.files);
  const start = { v1: key(v1, v1.before), v2: key(v2, v2.before) };
  const end = { v1: key(v1, v1.after), v2: key(v2, v2.after) };
  const records: WriteRecord[] = [];
  const changed = { v1: 0, v2: 0 };

  // Rows that only a bad attempt made: they are part of its record. Other rows
  // that it changed can also differ for another reason, so they stay, without a side.
  const made = new Set<string>();
  const sideless = new Set<string>();
  for (const {
    name,
    v1: a,
    v2: b,
    mustRefuse,
    rows,
    also,
    seen,
  } of plan.actions)
    if (mustRefuse) {
      // Says only that something is wrong, not which side did what: look at
      // plan.json.
      const about = [...rows, ...(also ?? [])];
      const refused = a === 'refused' && b === 'refused';
      if (
        refused &&
        !hasChanges(seen.v1) &&
        !hasChanges(seen.v2) &&
        !about.some(
          (row) => row.includes(' new:') && (end.v1.has(row) || end.v2.has(row))
        )
      )
        continue;
      records.push({ kind: refused ? 'changed-anyway' : 'outcome', key: name });
      for (const column of new Set([
        ...seen.v1.passwords,
        ...seen.v2.passwords,
      ]))
        records.push({ kind: 'unplanned', key: name, column });
      const touched = [seen.v1, seen.v2].flatMap((s) => [
        ...s.added,
        ...s.removed,
        ...s.changed,
      ]);
      if (touched.length > 0) touched.push(...about);
      for (const row of about) if (row.includes(' new:')) made.add(row);
      for (const row of touched) if (!made.has(row)) sideless.add(row);
    } else if (a !== 'done' || b !== 'done')
      // Also when both sides refuse: then the action compared nothing.
      records.push({ kind: 'outcome', key: name, v1: a, v2: b });
  // A row, or a link with such a row at one of its ends.
  const isIn = (rows: Set<string>, key: string) =>
    [key, ...key.split(/[(,)] ?/)].some((part) => rows.has(part));
  for (const rows of [start.v1, start.v2, end.v1, end.v2])
    for (const [key, row] of rows)
      if (row.file_id && isIn(sideless, key)) sideless.add(String(row.file_id));
  const report = (record: WriteRecord, rows = [record.key]) => {
    if (rows.some((row) => isIn(made, row))) return;
    if (!rows.some((row) => isIn(sideless, row))) {
      records.push(record);
      return;
    }
    const { kind, key, column } = record;
    const plain: WriteRecord = {
      kind: kind === 'only-v1' || kind === 'only-v2' ? 'only-one-side' : kind,
      key,
      ...(column ? { column } : {}),
    };
    const text = JSON.stringify(plain);
    if (!records.some((r) => JSON.stringify(r) === text)) records.push(plain);
  };

  for (const side of ['v1', 'v2'] as const) {
    const [was, is] = [start[side], end[side]];
    // Only what this side says it did: a refused action must change nothing.
    const planned = new Set(
      plan.actions.flatMap((a) =>
        a[side] === 'done' ? [...a.rows, ...(a.also ?? [])] : []
      )
    );
    // A link belongs to an action when one of its ends does, and a file when
    // the row it is attached to does.
    for (const rows of [was, is])
      for (const [key, row] of rows) {
        const ends = ['story_id', 'place_id', 'speaker_id', 'owner_id'];
        const table = key.slice(0, key.indexOf(' '));
        if (!LINKS[table] || !ends.some((c) => planned.has(String(row[c]))))
          continue;
        planned.add(key);
        if (row.file_id) planned.add(String(row.file_id));
      }
    // What the end of a planned row does to others: a reference to a deleted
    // row goes, and the other places or speakers of the story move up.
    const follows = (key: string, a: Row, b: Row) => (column: string) => {
      if (REFS[column])
        return (
          planned.has(String(a[column])) &&
          (b[column] === null || b[column] === a[column] + ' (gone)')
        );
      const table = key.slice(0, key.indexOf(' '));
      return (
        column === 'sort_order' &&
        [...was].some(
          ([other, row]) =>
            other.startsWith(table + ' ') &&
            row.story_id === a.story_id &&
            planned.has(other) &&
            !is.has(other)
        )
      );
    };
    for (const key of [...new Set([...was.keys(), ...is.keys()])].sort()) {
      const [a, b] = [was.get(key), is.get(key)];
      const columns =
        a && b
          ? changedColumns(
              a,
              b,
              (c) =>
                c === 'stored' || (key.startsWith('users ') && SIGN_IN.has(c))
            )
          : ['*'];
      if (columns.length === 0) continue;
      changed[side]++;
      for (const column of columns)
        if (
          // No action is about a password, not even one about the user.
          (a && b && isVerifier(column)) ||
          (!planned.has(key) && (!a || !b || !follows(key, a, b)(column)))
        )
          report({ kind: 'unplanned', key, column, side });
    }
    for (const record of wrongBytes(is, side)) report(record);

    for (const action of plan.actions) {
      const { name, [side]: outcome, rows, effect, mustRefuse } = action;
      if (mustRefuse) continue;
      const seen = action.seen[side];
      for (const column of seen.passwords)
        records.push({ kind: 'unplanned', key: name, column, side });
      if (outcome !== 'done') {
        if (hasChanges(seen))
          records.push({ kind: 'changed-anyway', key: name, side });
        continue;
      }
      for (const column of seen.notAsSent ?? [])
        records.push({ kind: 'not-as-sent', key: name, column, side });
      const [row, ...adds] = rows;
      const atOnce =
        row !== undefined &&
        seen[effect].includes(row) &&
        adds.every((r) => seen.added.includes(r));
      const atTheEnd =
        action.later ||
        (effect === 'removed' ? !is.has(row!) : rows.every((r) => is.has(r)));
      if (!atOnce || !atTheEnd)
        report({ kind: 'no-effect', key: name, side }, rows);
      // Rows that it changed but did not name: another row, a link of it or a
      // file. A later action may put them back; this one still reports them.
      const about = aboutAction(action, side);
      const touched = [
        ...new Set([...seen.added, ...seen.removed, ...seen.changed]),
      ].sort();
      for (const row of touched) {
        if (about.has(row)) continue;
        if (BOOKKEEPING.has(row.slice(0, row.indexOf(' ')))) continue;
        records.push({ kind: 'unplanned', key: name, column: row, side });
      }
    }
  }

  for (const row of v1.after.leftOut)
    if (!v1.before.leftOut.includes(row))
      records.push({ kind: 'only-v1', key: 'left out: ' + row });
  for (const record of differences(end.v1, end.v2)) report(record);
  return {
    records,
    before: [
      ...differences(start.v1, start.v2),
      ...wrongBytes(start.v1, 'v1'),
      ...wrongBytes(start.v2, 'v2'),
    ],
    compared: {
      rows: new Set([...end.v1.keys(), ...end.v2.keys()]).size,
      changed,
    },
  };
}

/** The comparison itself is worthless: exit 2, not "differences found". */
export const isVoid = ({ plan }: Input, report: WritesReport) =>
  report.before.length > 0 ||
  !plan.actions.some(
    (action) => action.v1 === 'done' && action.v2 === 'done'
  ) ||
  report.compared.changed.v1 === 0 ||
  report.compared.changed.v2 === 0;

export function summarize(plan: Plan, report: WritesReport): string[] {
  const lines = plan.actions.map(
    ({ name, v1, v2, note, mustRefuse }) =>
      `action ${name}: ` +
      (!mustRefuse
        ? `V1 ${v1}, V2 ${v2}` + (note ? ` (${note})` : '')
        : v1 === 'refused' && v2 === 'refused'
          ? 'refused by both'
          : 'not refused by both, see plan.json')
  );
  const { rows, changed } = report.compared;
  lines.push(
    `rows compared: ${rows}; changed by the writes: V1 ${changed.v1}, V2 ${changed.v2}`,
    `differences before the writes: ${report.before.length}`,
    `differences: ${report.records.length}`
  );
  for (const r of [
    ...report.before.map((r) => ({ ...r, kind: 'before: ' + r.kind })),
    ...report.records,
  ])
    lines.push(
      [
        r.kind,
        r.side?.toUpperCase(),
        r.key,
        r.column,
        r.v1 !== undefined ? `(${r.v1} / ${r.v2})` : '',
      ]
        .filter(Boolean)
        .join(' ')
    );
  return lines;
}

export function run(
  argv: string[],
  print: (line: string) => void = console.log
): number {
  const [dir, v2After = 'v2-after'] = argv;
  if (!dir) {
    print('usage: writes.ts DIR [V2_AFTER]');
    return 2;
  }
  try {
    const read = (name: string) => readSnapshot(join(dir, name));
    const input: Input = {
      plan: JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8')),
      v1: { before: read('v1-before'), after: read('v1-after') },
      v2: { before: read('v2-before'), after: read(v2After) },
    };
    const report = compareWrites(input);
    writeFileSync(
      join(dir, v2After + '.jsonl'),
      report.records.map((r) => JSON.stringify(r) + '\n').join('')
    );
    for (const line of summarize(input.plan, report)) print(line);
    if (isVoid(input, report)) {
      print('nothing was proved: see the lines above');
      return 2;
    }
    return report.records.length === 0 ? 0 : 1;
  } catch (error) {
    // The message could hold a value of a row.
    print('comparison did not finish: ' + (error as Error).name);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = run(process.argv.slice(2));
