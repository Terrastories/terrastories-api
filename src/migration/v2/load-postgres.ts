/**
 * Stage-3 PostgreSQL target (SPEC-V2 10.4). The verified v2.sqlite is copied
 * into a freshly migrated, empty PostgreSQL database in one transaction, and
 * its media into the local storage root. The connection string comes only from
 * DATABASE_URL, with the server's DATABASE_SSL policy. Errors and reports never
 * carry it, or row values. Rows are streamed, so memory does not grow with the
 * size of a table.
 */
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { Client, DatabaseError, type ClientConfig } from 'pg';
import { postgresSessionSettings, resolvePostgresSsl } from '../../db/index.js';
import { canonicalJsonStringify } from '../../shared/utils/canonical-json.js';
import {
  copyMedia,
  presentObjects,
  type LoadOptions,
  type LoadReport,
  type MediaObject,
} from './load.js';
import { V2_DATABASE_FILENAME, type TransformManifest } from './transform.js';

const MIGRATIONS = fileURLToPath(
  new URL('../../db/migrations/postgres', import.meta.url)
);
const SOURCE_MIGRATIONS = fileURLToPath(
  new URL('../../db/migrations', import.meta.url)
);
/** Target rows fetched per round trip while verifying. */
const FETCH_ROWS = 500;
/** Bound parameters per INSERT (the protocol allows 65535). */
const MAX_PARAMETERS = 10_000;

/** A refusal whose message is safe to show: names and counts only. */
class LoadError extends Error {}

const quote = (name: string): string => '"' + name.replace(/"/g, '""') + '"';

interface SourceTable {
  name: string;
  columns: string[];
  count: number;
  /** Streams the rows; nothing is retained. */
  rows: () => IterableIterator<Record<string, unknown>>;
}

interface Source {
  tables: SourceTable[];
  /** Hashes of the migrations that built v2.sqlite. */
  migrations: string[];
  sequences: Map<string, bigint>;
  close: () => void;
}

/** v2.sqlite must be this release's schema and hold what the manifest counted. */
function assertSource(source: Source, manifest: TransformManifest): void {
  const expected = readMigrationFiles({
    migrationsFolder: SOURCE_MIGRATIONS,
  }).map((migration) => migration.hash);
  if (source.migrations.join() !== expected.join()) {
    throw new LoadError(
      'The transform output was not built by this release; run the transform again'
    );
  }
  // Every source table, so rows the manifest never counted are refused too.
  const counts = new Map(source.tables.map((t) => [t.name, t.count]));
  const manifestCounts = new Map(Object.entries(manifest.canonicalCounts));
  for (const table of new Set([...counts.keys(), ...manifestCounts.keys()])) {
    if ((counts.get(table) ?? 0) !== (manifestCounts.get(table) ?? 0)) {
      throw new LoadError(
        'Row count of v2.sqlite does not match the manifest for table ' + table
      );
    }
  }
}

function openSource(dir: string): Source {
  const database = new Database(join(dir, V2_DATABASE_FILENAME), {
    readonly: true,
    fileMustExist: true,
  });
  database.defaultSafeIntegers(true);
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
        .all() as Array<{
        name: string;
      }>
    ).map((column) => column.name),
    count: Number(
      (
        database.prepare('SELECT count(*) AS n FROM ' + quote(name)).get() as {
          n: bigint;
        }
      ).n
    ),
    rows: () =>
      database
        .prepare('SELECT * FROM ' + quote(name))
        .iterate() as IterableIterator<Record<string, unknown>>,
  }));
  const sequences = new Map(
    (
      database.prepare('SELECT name, seq FROM sqlite_sequence').all() as Array<{
        name: string;
        seq: bigint | number;
      }>
    )
      // A sequence raised with a bound JavaScript number is stored as REAL.
      .map((row) => [row.name, BigInt(row.seq)])
  );
  const migrations = (
    database
      .prepare('SELECT hash FROM __drizzle_migrations ORDER BY created_at')
      .all() as Array<{ hash: string }>
  ).map((row) => row.hash);
  return { tables, migrations, sequences, close: () => database.close() };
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
        -- Tables an extension owns (PostGIS spatial_ref_sys, for one) are not
        -- application data: not required empty, locked or written.
        AND NOT EXISTS (
          SELECT 1 FROM pg_depend d
           WHERE d.classid = 'pg_class'::regclass AND d.deptype = 'e'
             AND d.objid = format('%I.%I', c.table_schema, c.table_name)::regclass
        )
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
  const expected = readMigrationFiles({ migrationsFolder: MIGRATIONS }).map(
    (migration) => migration.hash
  );
  const exists = await client.query<{ found: boolean }>(
    "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS found"
  );
  let applied: string[] = [];
  if (exists.rows[0]?.found) {
    const result = await client.query<{ hash: string }>(
      'SELECT hash FROM drizzle.__drizzle_migrations ORDER BY created_at'
    );
    applied = result.rows.map((row) => row.hash);
  }
  if (applied.join() !== expected.join()) {
    throw new LoadError(
      'The target PostgreSQL database is not migrated to this release; run the migrations on an empty database first'
    );
  }
  for (const table of source.tables) {
    const columns = schema.get(table.name);
    // Both directions: a column only one side has would be lost or defaulted.
    if (
      !columns ||
      columns.size !== table.columns.length ||
      table.columns.some((column) => !columns.has(column))
    ) {
      throw new LoadError(
        'The target and the transform output disagree on the columns of table ' +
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
export function convert(
  value: unknown,
  type: string,
  where: string
): string | null {
  // Neither text nor jsonb can hold these; SQLite and D1 can.
  const storable = (text: string): void => {
    if (/\0|\p{Surrogate}/u.test(text)) {
      throw new LoadError(
        'PostgreSQL cannot store a NUL or unpaired surrogate character in ' +
          where
      );
    }
  };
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
      {
        const date = new Date(Number(value));
        const year = date.getUTCFullYear();
        // Also false for NaN: toISOString() would throw without naming a column.
        if (!(year >= 1 && year <= 9999)) return invalid();
        return date.toISOString();
      }
    case 'jsonb':
    case 'json':
      try {
        JSON.parse(value as string, (key, item: unknown) => {
          storable(key);
          if (typeof item === 'string') storable(item);
          return item;
        });
      } catch (error) {
        if (error instanceof LoadError) throw error;
        return invalid();
      }
      return value as string;
    case 'double precision':
    case 'numeric':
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
      if (typeof value === 'string') storable(value);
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

export function canonical(value: string | null, type: string): string | null {
  if (value === null) return null;
  if (type === 'jsonb' || type === 'json') {
    return canonicalJsonStringify(JSON.parse(value));
  }
  if (type.startsWith('timestamp')) return String(Date.parse(value));
  if (type === 'double precision' || type === 'numeric') {
    return String(Number(value));
  }
  if (type === 'uuid') return value.toLowerCase();
  return value;
}

/**
 * Order-independent digest of a table's canonical rows: the row hashes summed
 * modulo 2^256, so no row is retained.
 */
function addRow(sum: bigint, row: Array<string | null>): bigint {
  const digest = createHash('sha256').update(JSON.stringify(row)).digest('hex');
  return BigInt.asUintN(256, sum + BigInt('0x' + digest));
}

function typedColumns(
  table: SourceTable,
  types: Map<string, string>
): Array<{ name: string; type: string }> {
  return table.columns.map((name) => ({
    name,
    type: types.get(name) as string,
  }));
}

async function loadTable(
  client: Client,
  table: SourceTable,
  types: Map<string, string>
): Promise<void> {
  const columns = typedColumns(table, types);
  const size = Math.max(1, Math.floor(MAX_PARAMETERS / columns.length));
  const insert =
    'INSERT INTO ' +
    quote(table.name) +
    ' (' +
    columns.map((column) => quote(column.name)).join(', ') +
    ') VALUES ';
  let chunk: Array<Array<string | null>> = [];
  const flush = async (): Promise<void> => {
    if (chunk.length === 0) return;
    let parameter = 0;
    const tuples = chunk.map(
      () => '(' + columns.map(() => '$' + ++parameter).join(', ') + ')'
    );
    try {
      await client.query(insert + tuples.join(', '), chunk.flat());
    } catch (error) {
      // Type-input errors name no table.
      if (error instanceof DatabaseError) error.table ??= table.name;
      throw error;
    }
    chunk = [];
  };
  for (const row of table.rows()) {
    chunk.push(
      columns.map(({ name, type }) =>
        convert(row[name], type, table.name + '.' + name)
      )
    );
    if (chunk.length >= size) await flush();
  }
  await flush();
}

async function verifyTable(
  client: Client,
  table: SourceTable,
  types: Map<string, string>
): Promise<void> {
  const columns = typedColumns(table, types);
  let expected = 0n;
  for (const row of table.rows()) {
    expected = addRow(
      expected,
      columns.map(({ name, type }) =>
        canonical(convert(row[name], type, table.name + '.' + name), type)
      )
    );
  }
  await client.query(
    'DECLARE verify_rows NO SCROLL CURSOR FOR SELECT ' +
      columns.map((c) => targetExpression(c.name, c.type)).join(', ') +
      ' FROM ' +
      quote(table.name)
  );
  let actual = 0n;
  let count = 0;
  for (;;) {
    const batch = await client.query<Array<string | null>>({
      text: 'FETCH ' + String(FETCH_ROWS) + ' FROM verify_rows',
      rowMode: 'array',
    });
    if (batch.rows.length === 0) break;
    count += batch.rows.length;
    for (const row of batch.rows) {
      actual = addRow(
        actual,
        row.map((value, index) => {
          const type = columns[index]?.type as string;
          // Timestamps already come back as epoch milliseconds.
          return type.startsWith('timestamp') ? value : canonical(value, type);
        })
      );
    }
  }
  await client.query('CLOSE verify_rows');
  if (count !== table.count) {
    throw new LoadError('Row count mismatch in table ' + table.name);
  }
  if (actual !== expected) {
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
    sequence: string | null;
  }>(
    `SELECT table_name, column_name,
            pg_get_serial_sequence(format('%I.%I', table_schema, table_name), column_name) AS sequence
       FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND (column_default LIKE 'nextval(%' OR is_identity = 'YES')`
  );
  const owned = serial.rows.filter((row) => schema.has(row.table_name));
  const covered = new Set(owned.map((row) => row.table_name));
  for (const name of source.sequences.keys()) {
    if (schema.has(name) && !covered.has(name)) {
      throw new LoadError('No PostgreSQL sequence for table ' + name);
    }
  }
  for (const { table_name, column_name, sequence } of owned) {
    if (!sequence) {
      throw new LoadError('No owned sequence for table ' + table_name);
    }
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

/**
 * Only our own messages, SQLSTATE and error codes, and schema names reach the
 * operator: library messages can quote row values or parts of the URL.
 */
function safeError(error: unknown): Error {
  if (error instanceof LoadError) return error;
  if (error instanceof DatabaseError) {
    return new Error(
      'PostgreSQL load failed (SQLSTATE ' +
        String(error.code) +
        (error.table ? ', table ' + error.table : '') +
        (error.constraint ? ', constraint ' + error.constraint : '') +
        '); nothing was committed'
    );
  }
  const { code, message } = error as NodeJS.ErrnoException;
  const reason =
    code && /^[A-Z][A-Z0-9_]*$/.test(code)
      ? code
      : message === 'The server does not support SSL connections'
        ? message
        : 'connection, protocol or configuration error';
  return new Error('PostgreSQL load failed (' + reason + ')');
}

/**
 * The server's PostgreSQL TLS policy: DATABASE_SSL, and when unset "require"
 * in production (the default NODE_ENV), "disable" otherwise. TLS settings in
 * the URL would silently win over it in node-postgres, so a different sslmode
 * and every other TLS parameter are refused.
 */
export function postgresConnection(
  env: Record<string, string | undefined>
): Pick<ClientConfig, 'connectionString' | 'ssl'> {
  const url = env.DATABASE_URL;
  if (!url || !/^postgres(ql)?:\/\//.test(url)) {
    throw new Error(
      'DATABASE_URL must be set to a postgresql:// URL for the postgres target'
    );
  }
  const raw = env.DATABASE_SSL?.trim().toLowerCase() || undefined;
  if (
    raw !== undefined &&
    raw !== 'disable' &&
    raw !== 'require' &&
    raw !== 'verify-full'
  ) {
    throw new Error('DATABASE_SSL must be disable, require or verify-full');
  }
  const mode = resolvePostgresSsl({
    ssl: (env.NODE_ENV ?? 'production') === 'production',
    sslMode: raw,
  });
  const query = url.indexOf('?');
  const parameters = new URLSearchParams(query < 0 ? '' : url.slice(query + 1));
  for (const name of parameters.keys()) {
    if (name !== 'sslmode' && /^(ssl|uselibpqcompat)/i.test(name)) {
      throw new Error(
        'Remove TLS parameters from DATABASE_URL; DATABASE_SSL sets the policy'
      );
    }
  }
  const effective = mode === false ? 'disable' : mode;
  if (parameters.getAll('sslmode').some((value) => value !== effective)) {
    throw new Error(
      'sslmode in DATABASE_URL conflicts with DATABASE_SSL (' + effective + ')'
    );
  }
  parameters.delete('sslmode');
  const rest = parameters.toString();
  return {
    connectionString:
      query < 0 ? url : url.slice(0, query) + (rest ? '?' + rest : ''),
    // "require" encrypts without verifying the certificate, as the server does.
    ssl:
      mode === false
        ? false
        : mode === 'require'
          ? { rejectUnauthorized: false }
          : true,
  };
}

/** Storage failures are not database failures: say which one it was. */
async function mediaStep<T>(step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    // Without a code the message is one of the copy helpers' own.
    throw new LoadError(
      code
        ? 'Media copy to the storage root failed (' +
            code +
            '); nothing was committed'
        : message
    );
  }
}

/** How long a clean disconnect may take before the socket is dropped. */
const CLOSE_TIMEOUT_MS = 5_000;

/**
 * node-postgres never settles end() for a socket that was not opened, and an
 * unsettled promise lets Node exit 0 with no error: only wait for a connection
 * that was established, and never without a limit.
 */
async function closeClient(client: Client, connected: boolean): Promise<void> {
  if (connected) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      client.end().catch(() => undefined),
      new Promise<void>((done) => {
        timer = setTimeout(done, CLOSE_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
  }
  const { connection } = client as unknown as {
    connection: { stream: { destroy: () => void } };
  };
  connection.stream.destroy();
}

/** One connection, pinned to UTC; closing it rolls back anything uncommitted. */
export async function withClient<T>(
  connection: ClientConfig,
  use: (client: Client) => Promise<T>
): Promise<T> {
  let client: Client | undefined;
  let connected = false;
  try {
    client = new Client(connection);
    // A dropped connection surfaces through the pending query.
    client.on('error', () => undefined);
    await client.connect();
    connected = true;
    await client.query("SELECT set_config('TimeZone', $1, false)", [
      postgresSessionSettings.TimeZone,
    ]);
    return await use(client);
  } catch (error) {
    throw safeError(error);
  } finally {
    if (client) await closeClient(client, connected);
  }
}

/** The target must be migrated by this release and hold no application row. */
async function checkTarget(
  client: Client,
  source: Source
): Promise<TargetSchema> {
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
  await assertEmpty(client, schema);
  return schema;
}

/** Refuse an unconvertible value before any media is copied. */
function assertConvertible(source: Source, schema: TargetSchema): void {
  for (const table of source.tables) {
    const columns = typedColumns(table, schema.get(table.name)!);
    for (const row of table.rows()) {
      for (const { name, type } of columns) {
        convert(row[name], type, table.name + '.' + name);
      }
    }
  }
}

export async function loadPostgres(
  options: LoadOptions,
  objects: MediaObject[],
  manifest: TransformManifest
): Promise<LoadReport> {
  const connection = postgresConnection(options.env ?? process.env);
  if (!options.storageRoot) {
    throw new Error('--storage-root is required for postgres');
  }
  const dir = resolve(options.transformDir);
  const storageRoot = resolve(options.storageRoot);
  const source = openSource(dir);
  try {
    assertSource(source, manifest);
    const loaded = source.tables.filter((table) => table.count > 0);
    const report: LoadReport = {
      target: 'postgres',
      dryRun: options.dryRun === true,
      objects: objects.length,
      bytes: objects.reduce((sum, o) => sum + o.byteSize, 0),
      tables: loaded.length,
      rows: loaded.reduce((sum, table) => sum + table.count, 0),
    };

    await withClient(connection, async (client) => {
      assertConvertible(source, await checkTarget(client, source));
    });
    const present = await mediaStep(() => presentObjects(storageRoot, objects));
    report.alreadyPresent = present.size;
    if (options.dryRun) return report;

    // Objects first, commit last: no committed row references a missing one.
    // No connection is open meanwhile: a long copy inside a transaction would
    // hit idle_in_transaction_session_timeout.
    await mediaStep(() => copyMedia(dir, storageRoot, objects, present));

    await withClient(connection, async (client) => {
      await client.query('BEGIN');
      const tables = [...(await readTargetSchema(client)).keys()];
      // Block writers until commit, so "empty" stays true.
      await client.query(
        'LOCK TABLE ' +
          tables.map(quote).join(', ') +
          ' IN EXCLUSIVE MODE NOWAIT'
      );
      const schema = await checkTarget(client, source);
      const ordered = await orderTables(client, loaded);
      for (const table of ordered) {
        await loadTable(client, table, schema.get(table.name)!);
      }
      for (const table of ordered) {
        await verifyTable(client, table, schema.get(table.name)!);
      }
      await raiseSequences(client, schema, source);
      await client.query('COMMIT');
    });
    return report;
  } finally {
    source.close();
  }
}
