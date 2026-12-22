/**
 * Stage-3 PostgreSQL target (SPEC-V2 10.4). The verified v2.sqlite is copied
 * into a freshly migrated, empty PostgreSQL database in one transaction, and
 * its media into the local storage root. The connection string comes only from
 * DATABASE_URL. Errors and reports never carry it, or row values.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { Client, DatabaseError } from 'pg';
import { canonicalJsonStringify } from '../../shared/utils/canonical-json.js';
import {
  copyMedia,
  presentObjects,
  type LoadOptions,
  type LoadReport,
  type MediaObject,
} from './load.js';
import { V2_DATABASE_FILENAME } from './transform.js';

const JOURNAL = new URL(
  '../../db/migrations/postgres/meta/_journal.json',
  import.meta.url
);
/** Bound parameters per INSERT (the protocol allows 65535). */
const MAX_PARAMETERS = 10_000;

/** A refusal whose message is safe to show: names and counts only. */
class LoadError extends Error {}

const quote = (name: string): string => '"' + name.replace(/"/g, '""') + '"';

interface SourceTable {
  name: string;
  columns: string[];
  rows: Array<Record<string, unknown>>;
}

interface Source {
  tables: SourceTable[];
  sequences: Map<string, bigint>;
}

function readSource(dir: string): Source {
  const database = new Database(join(dir, V2_DATABASE_FILENAME), {
    readonly: true,
    fileMustExist: true,
  });
  database.defaultSafeIntegers(true);
  try {
    const names = (
      database
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%drizzle%' AND name NOT LIKE 'd1_%' ORDER BY name"
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    const tables = names.map((name) => ({
      name,
      columns: (
        database
          .prepare('PRAGMA table_info(' + quote(name) + ')')
          .all() as Array<{ name: string }>
      ).map((column) => column.name),
      rows: database
        .prepare('SELECT * FROM ' + quote(name) + ' ORDER BY rowid')
        .all() as Array<Record<string, unknown>>,
    }));
    const sequences = new Map(
      (
        database
          .prepare('SELECT name, seq FROM sqlite_sequence')
          .all() as Array<{ name: string; seq: bigint | number }>
      )
        // A sequence raised with a bound JavaScript number is stored as REAL.
        .map((row) => [row.name, BigInt(row.seq)])
    );
    return { tables, sequences };
  } finally {
    database.close();
  }
}

/** information_schema data_type of every column, by table. */
type TargetSchema = Map<string, Map<string, string>>;

async function readTargetSchema(client: Client): Promise<TargetSchema> {
  const result = await client.query<{
    table_name: string;
    column_name: string;
    data_type: string;
  }>(
    `SELECT c.table_name, c.column_name, c.data_type
       FROM information_schema.columns c
       JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.table_schema = current_schema() AND t.table_type = 'BASE TABLE'
      ORDER BY c.table_name, c.ordinal_position`
  );
  const schema: TargetSchema = new Map();
  for (const row of result.rows) {
    const columns = schema.get(row.table_name) ?? new Map<string, string>();
    columns.set(row.column_name, row.data_type);
    schema.set(row.table_name, columns);
  }
  return schema;
}

async function assertMigrated(
  client: Client,
  schema: TargetSchema,
  source: Source
): Promise<void> {
  const journal = JSON.parse(await readFile(JOURNAL, 'utf8')) as {
    entries: unknown[];
  };
  const exists = await client.query<{ found: boolean }>(
    "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS found"
  );
  let applied = 0;
  if (exists.rows[0]?.found) {
    const count = await client.query<{ n: string }>(
      'SELECT count(*) AS n FROM drizzle.__drizzle_migrations'
    );
    applied = Number(count.rows[0]?.n);
  }
  if (applied !== journal.entries.length) {
    throw new LoadError(
      'The target PostgreSQL database is not migrated to this release; run the migrations on an empty database first'
    );
  }
  for (const table of source.tables) {
    const columns = schema.get(table.name);
    if (!columns || table.columns.some((column) => !columns.has(column))) {
      throw new LoadError(
        'The target lacks a table or column of the transform output: ' +
          table.name
      );
    }
  }
}

/** Fail closed: every table of the target must be empty. */
async function assertEmpty(
  client: Client,
  schema: TargetSchema
): Promise<void> {
  for (const table of schema.keys()) {
    const result = await client.query<{ found: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM ' + quote(table) + ') AS found'
    );
    if (result.rows[0]?.found) {
      throw new LoadError(
        'Refusing to load: the target table ' + table + ' is not empty'
      );
    }
  }
}

/** Parents before children, from the target's own foreign keys. */
async function orderTables(
  client: Client,
  tables: SourceTable[]
): Promise<SourceTable[]> {
  const references = await client.query<{ child: string; parent: string }>(
    `SELECT child.relname AS child, parent.relname AS parent
       FROM pg_constraint c
       JOIN pg_class child ON child.oid = c.conrelid
       JOIN pg_class parent ON parent.oid = c.confrelid
      WHERE c.contype = 'f' AND child.relnamespace = current_schema()::regnamespace`
  );
  const byName = new Map(tables.map((table) => [table.name, table]));
  const seen = new Set<string>();
  const ordered: SourceTable[] = [];
  const visit = (name: string): void => {
    if (seen.has(name)) return;
    seen.add(name);
    for (const { child, parent } of references.rows) {
      if (child === name) visit(parent);
    }
    const table = byName.get(name);
    if (table) ordered.push(table);
  };
  for (const table of tables) visit(table.name);
  return ordered;
}

/**
 * One form per value on both sides: the text PostgreSQL receives for a SQLite
 * value, and (through targetExpression) reads back.
 */
function convert(value: unknown, type: string, where: string): string | null {
  if (value === null || value === undefined) return null;
  const invalid = (): never => {
    throw new LoadError('A value cannot be converted for ' + where);
  };
  switch (type) {
    case 'boolean':
      if (value !== 0n && value !== 1n) return invalid();
      return String(value);
    case 'timestamp without time zone':
    case 'timestamp with time zone':
      // SQLite stores epoch milliseconds; PostgreSQL columns hold UTC.
      if (typeof value !== 'bigint') return invalid();
      return new Date(Number(value)).toISOString();
    case 'jsonb':
    case 'json':
      try {
        JSON.parse(value as string);
      } catch {
        return invalid();
      }
      return value as string;
    case 'double precision':
      if (typeof value !== 'number' && typeof value !== 'bigint') {
        return invalid();
      }
      return String(Number(value));
    case 'bytea':
      return invalid();
    default:
      if (typeof value !== 'string' && typeof value !== 'bigint') {
        return invalid();
      }
      return String(value);
  }
}

function targetExpression(column: string, type: string): string {
  const name = quote(column);
  if (type === 'boolean') return name + '::int::text';
  if (type.startsWith('timestamp')) {
    return 'round(extract(epoch FROM ' + name + ') * 1000)::bigint::text';
  }
  return name + '::text';
}

function canonical(value: string | null, type: string): string | null {
  if (value === null) return null;
  if (type === 'jsonb' || type === 'json') {
    return canonicalJsonStringify(JSON.parse(value));
  }
  if (type.startsWith('timestamp')) return String(Date.parse(value));
  if (type === 'double precision') return String(Number(value));
  if (type === 'uuid') return value.toLowerCase();
  return value;
}

/** Order-independent checksum of a table's canonical rows. */
function checksum(rows: Array<Array<string | null>>): string {
  const hash = createHash('sha256');
  for (const line of rows.map((row) => JSON.stringify(row)).sort()) {
    hash.update(line + '\n', 'utf8');
  }
  return hash.digest('hex');
}

async function loadTable(
  client: Client,
  table: SourceTable,
  types: Map<string, string>
): Promise<void> {
  if (table.rows.length === 0) return;
  const columns = table.columns.map((name) => ({
    name,
    type: types.get(name) as string,
  }));
  const values = table.rows.map((row) =>
    columns.map(({ name, type }) =>
      convert(row[name], type, table.name + '.' + name)
    )
  );
  const size = Math.max(1, Math.floor(MAX_PARAMETERS / columns.length));
  const insert =
    'INSERT INTO ' +
    quote(table.name) +
    ' (' +
    columns.map((column) => quote(column.name)).join(', ') +
    ') VALUES ';
  for (let start = 0; start < values.length; start += size) {
    const chunk = values.slice(start, start + size);
    let parameter = 0;
    const tuples = chunk.map(
      () => '(' + columns.map(() => '$' + ++parameter).join(', ') + ')'
    );
    await client.query(insert + tuples.join(', '), chunk.flat());
  }
}

async function verifyTable(
  client: Client,
  table: SourceTable,
  types: Map<string, string>
): Promise<void> {
  const columns = table.columns.map((name) => ({
    name,
    type: types.get(name) as string,
  }));
  const loaded = await client.query<Array<string | null>>({
    text:
      'SELECT ' +
      columns.map((c) => targetExpression(c.name, c.type)).join(', ') +
      ' FROM ' +
      quote(table.name),
    rowMode: 'array',
  });
  if (loaded.rows.length !== table.rows.length) {
    throw new LoadError('Row count mismatch in table ' + table.name);
  }
  const expected = table.rows.map((row) =>
    columns.map(({ name, type }) =>
      canonical(convert(row[name], type, table.name + '.' + name), type)
    )
  );
  const actual = loaded.rows.map((row) =>
    row.map((value, index) => {
      const type = columns[index]?.type as string;
      // Timestamps already come back as epoch milliseconds.
      return type.startsWith('timestamp') ? value : canonical(value, type);
    })
  );
  if (checksum(actual) !== checksum(expected)) {
    throw new LoadError('Checksum mismatch in table ' + table.name);
  }
}

/**
 * New ids must start above every loaded id and above the source's
 * sqlite_sequence floor (ids of deleted rows are never reused). ALTER SEQUENCE
 * RESTART, unlike setval(), rolls back with the transaction.
 */
async function raiseSequences(
  client: Client,
  schema: TargetSchema,
  source: Source
): Promise<void> {
  const serial = await client.query<{
    table_name: string;
    column_name: string;
    sequence: string;
  }>(
    `SELECT table_name, column_name,
            pg_get_serial_sequence(quote_ident(table_name), column_name) AS sequence
       FROM information_schema.columns
      WHERE table_schema = current_schema() AND column_default LIKE 'nextval(%'`
  );
  const covered = new Set(serial.rows.map((row) => row.table_name));
  for (const name of source.sequences.keys()) {
    if (schema.has(name) && !covered.has(name)) {
      throw new LoadError('No PostgreSQL sequence for table ' + name);
    }
  }
  for (const { table_name, column_name, sequence } of serial.rows) {
    const top = await client.query<{ top: string | null }>(
      'SELECT max(' + quote(column_name) + ') AS top FROM ' + quote(table_name)
    );
    const highest = BigInt(top.rows[0]?.top ?? 0);
    const floor = source.sequences.get(table_name) ?? 0n;
    const next = (floor > highest ? floor : highest) + 1n;
    await client.query(
      'ALTER SEQUENCE ' + sequence + ' RESTART WITH ' + String(next)
    );
  }
}

/** PostgreSQL messages can quote row values: keep only codes and names. */
function safeError(error: unknown): Error {
  if (error instanceof DatabaseError) {
    return new Error(
      'PostgreSQL load failed (SQLSTATE ' +
        String(error.code) +
        (error.table ? ', table ' + error.table : '') +
        (error.constraint ? ', constraint ' + error.constraint : '') +
        '); nothing was committed'
    );
  }
  const code = (error as NodeJS.ErrnoException).code;
  if (error instanceof LoadError || !code) return error as Error;
  return new Error('PostgreSQL load failed (' + code + ')');
}

export async function loadPostgres(
  options: LoadOptions,
  objects: MediaObject[]
): Promise<LoadReport> {
  const url = (options.env ?? process.env).DATABASE_URL;
  if (!url || !/^postgres(ql)?:\/\//.test(url)) {
    throw new Error(
      'DATABASE_URL must be set to a postgresql:// URL for the postgres target'
    );
  }
  if (!options.storageRoot) {
    throw new Error('--storage-root is required for postgres');
  }
  const dir = resolve(options.transformDir);
  const storageRoot = resolve(options.storageRoot);
  const source = readSource(dir);
  const loaded = source.tables.filter((table) => table.rows.length > 0);
  const report: LoadReport = {
    target: 'postgres',
    dryRun: options.dryRun === true,
    objects: objects.length,
    bytes: objects.reduce((sum, o) => sum + o.byteSize, 0),
    tables: loaded.length,
    rows: loaded.reduce((sum, table) => sum + table.rows.length, 0),
  };

  let client: Client | undefined;
  try {
    client = new Client({ connectionString: url });
    // A dropped connection surfaces through the pending query.
    client.on('error', () => undefined);
    await client.connect();
    await client.query('BEGIN');
    // Foreign keys are enforced by triggers, which a replica role skips.
    const role = await client.query<{ role: string }>(
      "SELECT current_setting('session_replication_role') AS role"
    );
    if (role.rows[0]?.role !== 'origin') {
      throw new LoadError(
        'session_replication_role must be origin so foreign keys are enforced'
      );
    }
    const schema = await readTargetSchema(client);
    await assertMigrated(client, schema, source);
    if (!options.dryRun) {
      // Block writers until commit, so "empty" stays true.
      await client.query(
        'LOCK TABLE ' +
          [...schema.keys()].map(quote).join(', ') +
          ' IN EXCLUSIVE MODE NOWAIT'
      );
    }
    await assertEmpty(client, schema);
    const present = await presentObjects(storageRoot, objects);
    report.alreadyPresent = present.size;
    if (options.dryRun) return report;

    // Objects first, commit last: no committed row references a missing one.
    await copyMedia(dir, storageRoot, objects, present);
    const ordered = await orderTables(client, source.tables);
    for (const table of ordered) {
      await loadTable(client, table, schema.get(table.name)!);
    }
    for (const table of ordered) {
      await verifyTable(client, table, schema.get(table.name)!);
    }
    await raiseSequences(client, schema, source);
    await client.query('COMMIT');
    return report;
  } catch (error) {
    throw safeError(error);
  } finally {
    // Closing the connection rolls back anything uncommitted.
    await client?.end().catch(() => undefined);
  }
}
