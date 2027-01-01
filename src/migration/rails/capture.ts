import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  chmod,
  mkdir,
  readdir,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { Pool, type PoolClient } from 'pg';
import { fsyncDirectoryTree, fsyncPath } from './fsync.js';
import {
  RAILS_SOURCE_PROFILE,
  selectRailsSourceContract,
  validateRailsSourceSchema,
  type RailsContractProfile,
  type RailsSourceContract,
} from './contract.js';
import {
  type ManifestBlob,
  mapWithConcurrency,
  verifyAndCopyActiveStorageBlob,
} from './active-storage.js';
import {
  resolveS3CredentialsFromEnv,
  type S3BlobSourceConfig,
  type S3Credentials,
  validateS3Config,
  verifyAndDownloadS3Blob,
} from './s3-client.js';
import { buildCaptureValidationSummary } from './validation-summary.js';

const PAGE_SIZE = 500;
const JSON_BUILD_OBJECT_COLUMN_CHUNK = 40;
const ARCHIVE_FILENAME = 'legacy.sqlite';
const DEFAULT_BLOB_CONCURRENCY = 4;

export interface SourceColumn {
  columnName: string;
  dataType: string;
  udtName: string;
  formattedType: string;
  nullable: boolean;
  ordinal: number;
  columnDefault: string | null;
  characterMaximumLength: number | null;
  numericPrecision: number | null;
  numericScale: number | null;
  datetimePrecision: number | null;
  collationName: string | null;
  isIdentity: boolean;
  identityGeneration: string | null;
  isGenerated: boolean;
  generationExpression: string | null;
}

export interface SourceConstraint {
  name: string;
  type: string;
  definition: string;
}

export interface SourceIndex {
  name: string;
  definition: string;
}

export interface SourceTable {
  tableName: string;
  columns: SourceColumn[];
  primaryKey: string[];
  constraints: SourceConstraint[];
  indexes: SourceIndex[];
  rowSecurityEnabled: boolean;
  rowSecurityForced: boolean;
}

export interface BlobSelectionMetadata {
  mode: 'all' | 'community_allowlist';
  selectors: string[];
  communities: Array<{ id: string; slug: string | null }>;
}

export type RailsCaptureStorage =
  | { kind: 'disk' }
  | { kind: 's3'; bucket: string; region: string; prefix: string | null };

export interface RailsCaptureManifest {
  formatVersion: 1;
  source: {
    profile: typeof RAILS_SOURCE_PROFILE;
    contractProfile: RailsContractProfile;
    legacyCommit: RailsSourceContract['legacyCommit'];
    pinnedRailsSchemaVersion: RailsSourceContract['railsSchemaVersion'];
    observedSchemaVersion: RailsSourceContract['migrationVersion'];
    schemaSha256: string;
  };
  storage: RailsCaptureStorage;
  blobSelection: BlobSelectionMetadata;
  /**
   * true only for a full source capture (blobSelection.mode === 'all').
   * false means a partial community_allowlist capture for staging/rehearsal:
   * every row of every table, but only the blob bytes of those communities.
   */
  complete: boolean;
  archive: {
    filename: typeof ARCHIVE_FILENAME;
    byteSize: string;
    sha256: string;
  };
  tables: Record<
    string,
    {
      rowCount: number;
      rowSha256: string;
      primaryKey: string[];
      columns: SourceColumn[];
      constraints: SourceConstraint[];
      indexes: SourceIndex[];
      rowSecurityEnabled: boolean;
      rowSecurityForced: boolean;
    }
  >;
  blobs: ManifestBlob[];
  totals: {
    tables: number;
    rows: number;
    blobs: number;
    blobsSelected: number;
    blobsNotSelected: number;
  };
}

export type RailsBlobSource =
  { kind: 'disk'; blobRoot?: string } | ({ kind: 's3' } & S3BlobSourceConfig);

export interface CaptureRailsOptions {
  sourceUrl: string;
  outputDir: string;
  blobRoot?: string;
  blobSource?: RailsBlobSource;
  communities?: string[];
  blobConcurrency?: number;
  /** Test seam: replaces the post-rename parent-directory fsync. */
  syncParentDirectory?: (directory: string) => Promise<void>;
}

type ResolvedBlobSource =
  | {
      kind: 'disk';
      blobRoot?: string;
      storageManifest: { kind: 'disk' };
    }
  | {
      kind: 's3';
      s3: S3BlobSourceConfig;
      credentials: S3Credentials;
      storageManifest: {
        kind: 's3';
        bucket: string;
        region: string;
        prefix: string | null;
      };
    };

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function sha256File(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

function quoteIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function resolveBlobSourceOption(
  options: CaptureRailsOptions
): ResolvedBlobSource {
  if (options.blobSource?.kind === 's3') {
    const normalized = validateS3Config(options.blobSource);
    const credentials = resolveS3CredentialsFromEnv(options.blobSource.env);
    return {
      kind: 's3',
      s3: options.blobSource,
      credentials,
      storageManifest: {
        kind: 's3',
        bucket: normalized.bucket,
        region: normalized.region,
        prefix: normalized.prefix,
      },
    };
  }

  return {
    kind: 'disk',
    blobRoot:
      options.blobSource?.kind === 'disk'
        ? (options.blobSource.blobRoot ?? options.blobRoot)
        : options.blobRoot,
    storageManifest: { kind: 'disk' },
  };
}

async function pathIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function assertPathDoesNotExist(path: string): Promise<void> {
  try {
    await stat(path);
    throw new Error(`Migration destination already exists: ${path}`);
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return;
    }
    throw error;
  }
}

async function assertNoUnhandledApplicationSchemas(
  client: PoolClient
): Promise<void> {
  const result = await client.query<{
    table_schema: string;
    table_name: string;
  }>(`
    SELECT ns.nspname AS table_schema, rel.relname AS table_name
    FROM pg_catalog.pg_class rel
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE rel.relkind IN ('r', 'p')
      AND ns.nspname NOT IN ('public', 'pg_catalog', 'information_schema')
      AND ns.nspname NOT LIKE 'pg_toast%'
      AND ns.nspname NOT LIKE 'pg_temp_%'
    ORDER BY ns.nspname, rel.relname
  `);

  if (result.rows.length === 0) return;

  const examples = result.rows
    .slice(0, 5)
    .map((row) => `${row.table_schema}.${row.table_name}`)
    .join(', ');
  const suffix = result.rows.length > 5 ? ', …' : '';
  throw new Error(
    `Unsupported source schema: found non-public application table(s) ${examples}${suffix}. ` +
      'Stage-1 capture refuses to ignore them; extend/review the migration contract before continuing.'
  );
}

async function assertEverySourceObjectReadable(
  client: PoolClient
): Promise<void> {
  const unreadable = await client.query<{
    table_name: string;
    column_name: string | null;
  }>(`
    SELECT rel.relname AS table_name, NULL::text AS column_name
    FROM pg_catalog.pg_class rel
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public'
      AND rel.relkind IN ('r', 'p')
      AND NOT pg_catalog.has_table_privilege(rel.oid, 'SELECT')
    UNION ALL
    SELECT rel.relname, attr.attname
    FROM pg_catalog.pg_class rel
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    JOIN pg_catalog.pg_attribute attr ON attr.attrelid = rel.oid
    WHERE ns.nspname = 'public'
      AND rel.relkind IN ('r', 'p')
      AND attr.attnum > 0
      AND NOT attr.attisdropped
      AND NOT pg_catalog.has_column_privilege(rel.oid, attr.attnum, 'SELECT')
    ORDER BY 1, 2 NULLS FIRST
  `);
  if (unreadable.rows.length === 0) return;

  const names = unreadable.rows
    .map((row) =>
      row.column_name === null
        ? row.table_name
        : `${row.table_name}.${row.column_name}`
    )
    .join(', ');
  throw new Error(
    `Source account lacks SELECT privilege on: ${names}. ` +
      'Capture refuses to continue with an incomplete inventory; grant SELECT on every public table and column.'
  );
}

async function discoverTables(client: PoolClient): Promise<SourceTable[]> {
  // Inventory comes from pg_catalog, not information_schema: the latter hides
  // objects the capture role cannot access, which would silently drop data.
  const tableResult = await client.query<{ table_name: string }>(`
    SELECT rel.relname AS table_name
    FROM pg_catalog.pg_class rel
    JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
    WHERE ns.nspname = 'public'
      AND rel.relkind IN ('r', 'p')
    ORDER BY rel.relname
  `);
  await assertEverySourceObjectReadable(client);

  const tables: SourceTable[] = [];
  for (const { table_name: tableName } of tableResult.rows) {
    const [
      columnResult,
      primaryKeyResult,
      constraintResult,
      indexResult,
      rlsResult,
    ] = await Promise.all([
      client.query<{
        column_name: string;
        data_type: string;
        udt_name: string;
        formatted_type: string;
        is_nullable: 'YES' | 'NO';
        ordinal_position: number;
        column_default: string | null;
        character_maximum_length: number | null;
        numeric_precision: number | null;
        numeric_scale: number | null;
        datetime_precision: number | null;
        collation_name: string | null;
        is_identity: 'YES' | 'NO';
        identity_generation: string | null;
        is_generated: 'ALWAYS' | 'NEVER';
        generation_expression: string | null;
      }>(
        `
          SELECT
            cols.column_name,
            cols.data_type,
            cols.udt_name,
            pg_catalog.format_type(attr.atttypid, attr.atttypmod) AS formatted_type,
            cols.is_nullable,
            cols.ordinal_position,
            cols.column_default,
            cols.character_maximum_length,
            cols.numeric_precision,
            cols.numeric_scale,
            cols.datetime_precision,
            cols.collation_name,
            cols.is_identity,
            cols.identity_generation,
            cols.is_generated,
            cols.generation_expression
          FROM information_schema.columns cols
          JOIN pg_catalog.pg_namespace ns
            ON ns.nspname = cols.table_schema
          JOIN pg_catalog.pg_class rel
            ON rel.relnamespace = ns.oid
           AND rel.relname = cols.table_name
          JOIN pg_catalog.pg_attribute attr
            ON attr.attrelid = rel.oid
           AND attr.attname = cols.column_name
           AND attr.attnum > 0
           AND NOT attr.attisdropped
          WHERE cols.table_schema = 'public'
            AND cols.table_name = $1
          ORDER BY cols.ordinal_position
        `,
        [tableName]
      ),
      client.query<{ column_name: string }>(
        `
          SELECT kcu.column_name
          FROM information_schema.table_constraints tc
          JOIN information_schema.key_column_usage kcu
            ON tc.constraint_name = kcu.constraint_name
           AND tc.table_schema = kcu.table_schema
           AND tc.table_name = kcu.table_name
          WHERE tc.table_schema = 'public'
            AND tc.table_name = $1
            AND tc.constraint_type = 'PRIMARY KEY'
          ORDER BY kcu.ordinal_position
        `,
        [tableName]
      ),
      client.query<{
        constraint_name: string;
        constraint_type: string;
        definition: string;
      }>(
        `
          SELECT
            con.conname AS constraint_name,
            CASE con.contype
              WHEN 'c' THEN 'CHECK'
              WHEN 'f' THEN 'FOREIGN KEY'
              WHEN 'p' THEN 'PRIMARY KEY'
              WHEN 'u' THEN 'UNIQUE'
              WHEN 'x' THEN 'EXCLUDE'
              ELSE con.contype::text
            END AS constraint_type,
            pg_catalog.pg_get_constraintdef(con.oid, true) AS definition
          FROM pg_catalog.pg_constraint con
          JOIN pg_catalog.pg_class rel ON rel.oid = con.conrelid
          JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
          WHERE ns.nspname = 'public'
            AND rel.relname = $1
          ORDER BY con.conname
        `,
        [tableName]
      ),
      client.query<{ indexname: string; indexdef: string }>(
        `
          SELECT indexname, indexdef
          FROM pg_catalog.pg_indexes
          WHERE schemaname = 'public' AND tablename = $1
          ORDER BY indexname
        `,
        [tableName]
      ),
      client.query<{
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `
          SELECT rel.relrowsecurity, rel.relforcerowsecurity
          FROM pg_catalog.pg_class rel
          JOIN pg_catalog.pg_namespace ns ON ns.oid = rel.relnamespace
          WHERE ns.nspname = 'public' AND rel.relname = $1
        `,
        [tableName]
      ),
    ]);

    tables.push({
      tableName,
      columns: columnResult.rows.map((column) => ({
        columnName: column.column_name,
        dataType: column.data_type,
        udtName: column.udt_name,
        formattedType: column.formatted_type,
        nullable: column.is_nullable === 'YES',
        ordinal: column.ordinal_position,
        columnDefault: column.column_default,
        characterMaximumLength: column.character_maximum_length,
        numericPrecision: column.numeric_precision,
        numericScale: column.numeric_scale,
        datetimePrecision: column.datetime_precision,
        collationName: column.collation_name,
        isIdentity: column.is_identity === 'YES',
        identityGeneration: column.identity_generation,
        isGenerated: column.is_generated === 'ALWAYS',
        generationExpression: column.generation_expression,
      })),
      primaryKey: primaryKeyResult.rows.map((row) => row.column_name),
      constraints: constraintResult.rows.map((constraint) => ({
        name: constraint.constraint_name,
        type: constraint.constraint_type,
        definition: constraint.definition,
      })),
      indexes: indexResult.rows.map((index) => ({
        name: index.indexname,
        definition: index.indexdef,
      })),
      rowSecurityEnabled: rlsResult.rows[0]?.relrowsecurity ?? false,
      rowSecurityForced: rlsResult.rows[0]?.relforcerowsecurity ?? false,
    });
  }

  return tables;
}

async function readObservedSchemaVersion(
  client: PoolClient,
  tableNames: Set<string>
): Promise<string | null> {
  if (!tableNames.has('schema_migrations')) return null;
  const result = await client.query<{ version: string | null }>(
    `SELECT max(version)::text AS version FROM schema_migrations`
  );
  return result.rows[0]?.version ?? null;
}

async function resolveCommunityAllowlist(
  client: PoolClient,
  selectors: readonly string[] | undefined
): Promise<BlobSelectionMetadata> {
  if (!selectors || selectors.length === 0) {
    return { mode: 'all', selectors: [], communities: [] };
  }

  const trimmedSelectors = selectors.map((selector) => selector.trim());
  for (const selector of trimmedSelectors) {
    if (selector === '') {
      throw new Error('Community selector cannot be empty');
    }
  }

  const resolvedById = new Map<string, { id: string; slug: string | null }>();
  for (const selector of trimmedSelectors) {
    let matches: Array<{ id: string; slug: string | null }> = [];
    if (/^\d+$/.test(selector)) {
      const byId = await client.query<{ id: string; slug: string | null }>(
        `SELECT id::text AS id, slug FROM communities WHERE id::text = $1`,
        [selector]
      );
      matches = byId.rows;
    }
    if (matches.length === 0) {
      const bySlug = await client.query<{ id: string; slug: string | null }>(
        `SELECT id::text AS id, slug FROM communities WHERE slug = $1 ORDER BY id`,
        [selector]
      );
      matches = bySlug.rows;
    }

    if (matches.length === 0) {
      throw new Error(`Community selector not found: ${selector}`);
    }
    if (matches.length > 1) {
      throw new Error(
        `Community selector is ambiguous (${matches.length} matches): ${selector}; specify numeric community id instead`
      );
    }
    const matched = matches[0]!;
    resolvedById.set(matched.id, matched);
  }

  const communities = [...resolvedById.values()].sort((left, right) => {
    const a = BigInt(left.id);
    const b = BigInt(right.id);
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  });

  return {
    mode: 'community_allowlist',
    selectors: trimmedSelectors,
    communities,
  };
}

const KNOWN_ATTACHMENT_RECORD_TYPES = [
  'Community',
  'Place',
  'Speaker',
  'Theme',
  'User',
  'Media',
  'ActiveStorage::Blob',
  'ActiveStorage::VariantRecord',
] as const;

// Allowlist selection only understands the known record types. An attachment of
// any other type could belong to a selected community, so fail closed instead
// of silently recording its blob as not_selected. Reports names and counts only.
async function assertKnownAttachmentRecordTypes(
  client: PoolClient
): Promise<void> {
  const unknown = await client.query<{ record_type: string; count: string }>(
    `
      SELECT record_type, count(*)::text AS count
      FROM active_storage_attachments
      WHERE record_type IS NULL OR record_type <> ALL($1::text[])
      GROUP BY record_type
      ORDER BY record_type COLLATE "C" NULLS FIRST
    `,
    [KNOWN_ATTACHMENT_RECORD_TYPES]
  );
  if (unknown.rows.length > 0) {
    const listing = unknown.rows
      .map((row) => `${row.record_type ?? '<null>'} (${row.count})`)
      .join(', ');
    throw new Error(
      `Community allowlist capture cannot classify ActiveStorage attachments with unknown record_type: ${listing}. Capture without --community or extend the allowlist resolver.`
    );
  }
}

async function resolveReachableBlobIds(
  client: PoolClient,
  communityIds: readonly string[],
  tableNames: Set<string>
): Promise<Set<string>> {
  const selectedBlobIds = new Set<string>();
  if (
    communityIds.length === 0 ||
    !tableNames.has('active_storage_attachments')
  ) {
    return selectedBlobIds;
  }

  await assertKnownAttachmentRecordTypes(client);

  const directResult = await client.query<{ blob_id: string }>(
    `
      SELECT DISTINCT a.blob_id::text AS blob_id
      FROM active_storage_attachments a
      WHERE (a.record_type = 'Community' AND a.record_id::text = ANY($1::text[]))
         OR (
           a.record_type = 'Place'
           AND EXISTS (
             SELECT 1 FROM places p
             WHERE p.id = a.record_id AND p.community_id::text = ANY($1::text[])
           )
         )
         OR (
           a.record_type = 'Speaker'
           AND EXISTS (
             SELECT 1 FROM speakers s
             WHERE s.id = a.record_id AND s.community_id::text = ANY($1::text[])
           )
         )
         OR (
           a.record_type = 'Theme'
           AND EXISTS (
             SELECT 1 FROM themes t
             WHERE t.id = a.record_id AND t.community_id::text = ANY($1::text[])
           )
         )
         OR (
           a.record_type = 'User'
           AND EXISTS (
             SELECT 1 FROM users u
             WHERE u.id = a.record_id AND u.community_id::text = ANY($1::text[])
           )
         )
         OR (
           a.record_type = 'Media'
           AND EXISTS (
             SELECT 1
             FROM media m
             JOIN stories st ON st.id = m.story_id
             WHERE m.id = a.record_id AND st.community_id::text = ANY($1::text[])
           )
         )
    `,
    [communityIds]
  );
  for (const row of directResult.rows) {
    selectedBlobIds.add(row.blob_id);
  }

  const derivedEdges: Array<[string, string]> = [];
  const previewResult = await client.query<{
    parent_blob_id: string;
    child_blob_id: string;
  }>(`
    SELECT a.record_id::text AS parent_blob_id, a.blob_id::text AS child_blob_id
    FROM active_storage_attachments a
    WHERE a.record_type = 'ActiveStorage::Blob'
      AND a.name = 'preview_image'
  `);
  for (const row of previewResult.rows) {
    derivedEdges.push([row.parent_blob_id, row.child_blob_id]);
  }

  if (tableNames.has('active_storage_variant_records')) {
    const variantResult = await client.query<{
      parent_blob_id: string;
      child_blob_id: string;
    }>(`
      SELECT vr.blob_id::text AS parent_blob_id, a.blob_id::text AS child_blob_id
      FROM active_storage_variant_records vr
      JOIN active_storage_attachments a
        ON a.record_type = 'ActiveStorage::VariantRecord'
       AND a.record_id = vr.id
    `);
    for (const row of variantResult.rows) {
      derivedEdges.push([row.parent_blob_id, row.child_blob_id]);
    }
  }

  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const [parentBlobId, childBlobId] of derivedEdges) {
      if (
        selectedBlobIds.has(parentBlobId) &&
        !selectedBlobIds.has(childBlobId)
      ) {
        selectedBlobIds.add(childBlobId);
        expanded = true;
      }
    }
  }

  return selectedBlobIds;
}

function initializeArchive(path: string): Database.Database {
  const archive = new Database(path);
  archive.pragma('journal_mode = DELETE');
  archive.pragma('synchronous = FULL');
  archive.exec(`
    CREATE TABLE source_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE source_tables (
      table_name TEXT PRIMARY KEY,
      columns_json TEXT NOT NULL,
      primary_key_json TEXT NOT NULL,
      constraints_json TEXT NOT NULL,
      indexes_json TEXT NOT NULL,
      row_security_enabled INTEGER NOT NULL,
      row_security_forced INTEGER NOT NULL,
      row_count INTEGER NOT NULL,
      row_sha256 TEXT NOT NULL
    );

    CREATE TABLE source_rows (
      table_name TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      row_json TEXT NOT NULL,
      row_sha256 TEXT NOT NULL,
      PRIMARY KEY (table_name, ordinal),
      FOREIGN KEY (table_name) REFERENCES source_tables(table_name)
    );
  `);
  archive.pragma('foreign_keys = ON');
  return archive;
}

function buildRowJsonExpression(columns: SourceColumn[]): string {
  if (columns.length === 0) return `'{}'::jsonb`;

  const chunks: string[] = [];
  for (
    let offset = 0;
    offset < columns.length;
    offset += JSON_BUILD_OBJECT_COLUMN_CHUNK
  ) {
    const argumentsForChunk = columns
      .slice(offset, offset + JSON_BUILD_OBJECT_COLUMN_CHUNK)
      .flatMap((column) => [
        quoteLiteral(column.columnName),
        `${quoteIdentifier(column.columnName)}::text`,
      ])
      .join(', ');
    chunks.push(`jsonb_build_object(${argumentsForChunk})`);
  }

  return chunks.join(' || ');
}

function buildRowQuery(table: SourceTable): string {
  const rowJsonExpression = buildRowJsonExpression(table.columns);
  const orderColumns =
    table.primaryKey.length > 0
      ? table.primaryKey
      : table.columns.map((column) => column.columnName);
  const orderBy =
    orderColumns.length > 0
      ? ` ORDER BY ${orderColumns
          .map(
            (column) =>
              `${quoteIdentifier(column)}::text COLLATE "C" NULLS FIRST`
          )
          .join(', ')}`
      : '';

  return `SELECT (${rowJsonExpression})::text AS row_json FROM ${quoteIdentifier(
    table.tableName
  )}${orderBy}`;
}

async function captureTable(
  client: PoolClient,
  archive: Database.Database,
  table: SourceTable
): Promise<{ rowCount: number; rowSha256: string }> {
  const countResult = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM ${quoteIdentifier(table.tableName)}`
  );
  const expectedCount = Number(countResult.rows[0]?.count ?? '0');
  if (!Number.isSafeInteger(expectedCount)) {
    throw new Error(`Unsafe row count for table ${table.tableName}`);
  }

  archive
    .prepare(
      `INSERT INTO source_tables(
         table_name,
         columns_json,
         primary_key_json,
         constraints_json,
         indexes_json,
         row_security_enabled,
         row_security_forced,
         row_count,
         row_sha256
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '')`
    )
    .run(
      table.tableName,
      JSON.stringify(table.columns),
      JSON.stringify(table.primaryKey),
      JSON.stringify(table.constraints),
      JSON.stringify(table.indexes),
      table.rowSecurityEnabled ? 1 : 0,
      table.rowSecurityForced ? 1 : 0,
      expectedCount
    );

  const insertRow = archive.prepare(
    `INSERT INTO source_rows(table_name, ordinal, row_json, row_sha256)
     VALUES (?, ?, ?, ?)`
  );
  const insertPage = archive.transaction(
    (rows: Array<{ ordinal: number; rowJson: string; digest: string }>) => {
      for (const row of rows) {
        insertRow.run(table.tableName, row.ordinal, row.rowJson, row.digest);
      }
    }
  );

  const tableHash = createHash('sha256');
  const query = buildRowQuery(table);
  let capturedCount = 0;

  // One ordered query read through a server-side cursor (inside the open
  // REPEATABLE READ transaction): the sort runs once instead of once per page,
  // and row order/digests are identical to a single ORDER BY scan.
  const cursorName = 'capture_rows_cursor';
  await client.query(`DECLARE ${cursorName} NO SCROLL CURSOR FOR ${query}`);
  try {
    for (;;) {
      const page = await client.query<{ row_json: string }>(
        `FETCH FORWARD ${PAGE_SIZE} FROM ${cursorName}`
      );
      if (page.rows.length === 0) break;
      const base = capturedCount;
      const rows = page.rows.map((row, index) => {
        const digest = sha256(row.row_json);
        tableHash.update(digest);
        return {
          ordinal: base + index,
          rowJson: row.row_json,
          digest,
        };
      });
      insertPage(rows);
      capturedCount += rows.length;
    }
  } finally {
    await client.query(`CLOSE ${cursorName}`);
  }

  if (capturedCount !== expectedCount) {
    throw new Error(
      `Row count changed while capturing ${table.tableName}: expected ${expectedCount}, captured ${capturedCount}`
    );
  }

  const rowSha256 = tableHash.digest('hex');
  archive
    .prepare(`UPDATE source_tables SET row_sha256 = ? WHERE table_name = ?`)
    .run(rowSha256, table.tableName);

  return { rowCount: capturedCount, rowSha256 };
}

async function captureBlobs(
  client: PoolClient,
  blobSource: ResolvedBlobSource,
  destinationRoot: string,
  tableNames: Set<string>,
  selectedBlobIds: Set<string> | null,
  concurrency: number
): Promise<ManifestBlob[]> {
  if (!tableNames.has('active_storage_blobs')) return [];

  const result = await client.query<{
    id: string;
    key: string;
    filename: string;
    content_type: string | null;
    byte_size: string;
    checksum: string | null;
    service_name: string;
  }>(`
    SELECT
      id::text,
      key,
      filename,
      content_type,
      byte_size::text,
      checksum,
      service_name
    FROM active_storage_blobs
    ORDER BY id
  `);

  const selectedRows = result.rows.filter(
    (blob) => selectedBlobIds === null || selectedBlobIds.has(blob.id)
  );
  if (
    selectedRows.length > 0 &&
    blobSource.kind === 'disk' &&
    !blobSource.blobRoot
  ) {
    throw new Error(
      'ActiveStorage blobs exist but no blobRoot was supplied. Export/provide all blob bytes before migration.'
    );
  }

  if (selectedRows.length > 0) {
    await mkdir(destinationRoot, { recursive: true, mode: 0o700 });
  }

  return mapWithConcurrency(result.rows, concurrency, async (blob, signal) => {
    const isSelected = selectedBlobIds === null || selectedBlobIds.has(blob.id);
    if (!isSelected) {
      return {
        disposition: 'not_selected',
        id: blob.id,
        key: blob.key,
        filename: blob.filename,
        contentType: blob.content_type,
        byteSize: blob.byte_size,
        railsChecksum: blob.checksum,
        sha256: null,
        serviceName: blob.service_name,
      };
    }

    if (blobSource.kind === 's3') {
      return verifyAndDownloadS3Blob({
        s3: blobSource.s3,
        credentials: blobSource.credentials,
        destinationRoot,
        id: blob.id,
        key: blob.key,
        filename: blob.filename,
        contentType: blob.content_type,
        byteSize: blob.byte_size,
        checksum: blob.checksum,
        serviceName: blob.service_name,
        signal,
      });
    }

    return verifyAndCopyActiveStorageBlob({
      blobRoot: blobSource.blobRoot!,
      destinationRoot,
      id: blob.id,
      key: blob.key,
      filename: blob.filename,
      contentType: blob.content_type,
      byteSize: blob.byte_size,
      checksum: blob.checksum,
      serviceName: blob.service_name,
    });
  });
}

async function configureDeterministicSourceSession(
  client: PoolClient
): Promise<void> {
  await client.query(`SET LOCAL TIME ZONE 'UTC'`);
  await client.query(`SET LOCAL DateStyle = 'ISO, YMD'`);
  await client.query(`SET LOCAL IntervalStyle = 'iso_8601'`);
  await client.query(`SET LOCAL bytea_output = 'hex'`);
  await client.query(`SET LOCAL extra_float_digits = 3`);
  // If RLS would hide rows for this connection, PostgreSQL errors instead of
  // silently returning an incomplete migration snapshot.
  await client.query(`SET LOCAL row_security = off`);
}

export async function verifyCapturedArchive(
  archivePath: string,
  manifest: RailsCaptureManifest
): Promise<void> {
  const archiveStat = await stat(archivePath);
  if (String(archiveStat.size) !== manifest.archive.byteSize) {
    throw new Error(
      `Rails archive size mismatch: expected ${manifest.archive.byteSize}, got ${archiveStat.size}`
    );
  }

  const archiveDigest = await sha256File(archivePath);
  if (archiveDigest !== manifest.archive.sha256) {
    throw new Error('Rails archive SHA-256 digest mismatch');
  }

  const archive = new Database(archivePath, { readonly: true });
  try {
    const integrity = archive.pragma('integrity_check') as Array<{
      integrity_check: string;
    }>;
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
      throw new Error('Rails archive SQLite integrity check failed');
    }

    const foreignKeyFailures = archive.pragma('foreign_key_check') as unknown[];
    if (foreignKeyFailures.length > 0) {
      throw new Error('Rails archive foreign-key integrity check failed');
    }

    const metadataRows = archive
      .prepare(`SELECT key, value FROM source_metadata ORDER BY key`)
      .all() as Array<{ key: string; value: string }>;
    const metadata = new Map(metadataRows.map((row) => [row.key, row.value]));
    const expectedMetadata = new Map<string, string>([
      ['source_profile', manifest.source.profile],
      ['contract_profile', manifest.source.contractProfile],
      ['legacy_commit', manifest.source.legacyCommit],
      ['pinned_rails_schema_version', manifest.source.pinnedRailsSchemaVersion],
      ['observed_schema_version', manifest.source.observedSchemaVersion],
      ['source_schema_sha256', manifest.source.schemaSha256],
    ]);
    if (
      metadata.size !== expectedMetadata.size ||
      [...expectedMetadata].some(([key, value]) => metadata.get(key) !== value)
    ) {
      throw new Error('Rails archive source metadata does not match manifest');
    }

    const archivedTables = archive
      .prepare(
        `SELECT
           table_name AS tableName,
           columns_json AS columnsJson,
           primary_key_json AS primaryKeyJson,
           constraints_json AS constraintsJson,
           indexes_json AS indexesJson,
           row_security_enabled AS rowSecurityEnabled,
           row_security_forced AS rowSecurityForced,
           row_count AS rowCount,
           row_sha256 AS rowSha256
         FROM source_tables
         ORDER BY table_name`
      )
      .all() as Array<{
      tableName: string;
      columnsJson: string;
      primaryKeyJson: string;
      constraintsJson: string;
      indexesJson: string;
      rowSecurityEnabled: number;
      rowSecurityForced: number;
      rowCount: number;
      rowSha256: string;
    }>;

    const expectedTableNames = Object.keys(manifest.tables).sort();
    if (
      archivedTables.length !== manifest.totals.tables ||
      archivedTables.length !== expectedTableNames.length ||
      archivedTables.some(
        (table, index) => table.tableName !== expectedTableNames[index]
      )
    ) {
      throw new Error('Rails archive table inventory does not match manifest');
    }

    const selectRows = archive.prepare(
      `SELECT ordinal, row_json AS rowJson, row_sha256 AS rowSha256
       FROM source_rows
       WHERE table_name = ?
       ORDER BY ordinal`
    );
    let verifiedRows = 0;

    for (const archivedTable of archivedTables) {
      const expected = manifest.tables[archivedTable.tableName];
      if (!expected) {
        throw new Error(
          `Rails archive contains unexpected table ${archivedTable.tableName}`
        );
      }

      if (
        archivedTable.rowCount !== expected.rowCount ||
        archivedTable.rowSha256 !== expected.rowSha256 ||
        archivedTable.columnsJson !== JSON.stringify(expected.columns) ||
        archivedTable.primaryKeyJson !== JSON.stringify(expected.primaryKey) ||
        archivedTable.constraintsJson !==
          JSON.stringify(expected.constraints) ||
        archivedTable.indexesJson !== JSON.stringify(expected.indexes) ||
        Boolean(archivedTable.rowSecurityEnabled) !==
          expected.rowSecurityEnabled ||
        Boolean(archivedTable.rowSecurityForced) !== expected.rowSecurityForced
      ) {
        throw new Error(
          `Rails archive schema metadata mismatch for ${archivedTable.tableName}`
        );
      }

      const tableHash = createHash('sha256');
      let rowCount = 0;
      for (const row of selectRows.iterate(
        archivedTable.tableName
      ) as Iterable<{
        ordinal: number;
        rowJson: string;
        rowSha256: string;
      }>) {
        if (row.ordinal !== rowCount) {
          throw new Error(
            `Rails archive row ordinal mismatch for ${archivedTable.tableName}`
          );
        }
        const digest = sha256(row.rowJson);
        if (digest !== row.rowSha256) {
          throw new Error(
            `Rails archive row digest mismatch for ${archivedTable.tableName} ordinal ${row.ordinal}`
          );
        }
        tableHash.update(digest);
        rowCount += 1;
      }

      if (rowCount !== expected.rowCount) {
        throw new Error(
          `Rails archive row count mismatch for ${archivedTable.tableName}`
        );
      }
      if (tableHash.digest('hex') !== expected.rowSha256) {
        throw new Error(
          `Rails archive table digest mismatch for ${archivedTable.tableName}`
        );
      }
      verifiedRows += rowCount;
    }

    if (verifiedRows !== manifest.totals.rows) {
      throw new Error(
        `Rails archive total row count mismatch: expected ${manifest.totals.rows}, got ${verifiedRows}`
      );
    }
  } finally {
    archive.close();
  }
}

async function quarantinePublishedBundle(
  publishedDir: string,
  cause: unknown
): Promise<never> {
  const reason = cause instanceof Error ? cause.message : String(cause);
  const failedDir = `${publishedDir}.failed-${Date.now()}`;
  try {
    await rename(publishedDir, failedDir);
  } catch {
    // Could not move it: make the final directory unmistakably incomplete.
    await rm(join(publishedDir, 'manifest.json'), { force: true });
    await writeFile(
      join(publishedDir, 'CAPTURE_FAILED'),
      `Capture failed after publish: ${reason}\n`,
      { encoding: 'utf8', mode: 0o600 }
    );
    throw new Error(
      `Capture failed syncing the parent directory after publish (${reason}); ` +
        `marked ${publishedDir} with CAPTURE_FAILED and removed its manifest. Do not use it.`
    );
  }
  throw new Error(
    `Capture failed syncing the parent directory after publish (${reason}); ` +
      `quarantined the bundle as ${failedDir}. Do not use it.`
  );
}

export async function captureRailsToBundle(
  options: CaptureRailsOptions
): Promise<RailsCaptureManifest> {
  const blobConcurrency = options.blobConcurrency ?? DEFAULT_BLOB_CONCURRENCY;
  if (
    !Number.isInteger(blobConcurrency) ||
    blobConcurrency < 1 ||
    blobConcurrency > 32
  ) {
    throw new Error(
      `Invalid blobConcurrency: ${blobConcurrency}. Must be an integer between 1 and 32.`
    );
  }

  const blobSource = resolveBlobSourceOption(options);
  const resolvedOutputDir = resolve(options.outputDir);
  await assertPathDoesNotExist(resolvedOutputDir);
  await mkdir(dirname(resolvedOutputDir), { recursive: true });

  const temporaryDir = `${resolvedOutputDir}.tmp-${randomUUID()}`;
  await mkdir(temporaryDir, { recursive: false, mode: 0o700 });

  // Atomically claim the destination as an empty directory. A concurrent
  // capture (or any other creator) fails here instead of racing the final rename.
  try {
    await mkdir(resolvedOutputDir, { recursive: false, mode: 0o700 });
  } catch (error) {
    await rmdir(temporaryDir).catch(() => undefined);
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `Migration destination already exists: ${resolvedOutputDir}`
      );
    }
    throw error;
  }
  let destinationClaimed = true;

  const archivePath = join(temporaryDir, ARCHIVE_FILENAME);
  const pool = new Pool({ connectionString: options.sourceUrl, max: 1 });
  // An idle client dropped by the server (e.g. admin shutdown) must not become
  // an unhandled 'error' event; active queries still reject on their own.
  pool.on('error', () => undefined);
  let client: PoolClient | null = null;
  let archive: Database.Database | null = null;
  let transactionOpen = false;

  try {
    client = await pool.connect();
    await client.query(
      'BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'
    );
    transactionOpen = true;
    await configureDeterministicSourceSession(client);
    await assertNoUnhandledApplicationSchemas(client);

    const tables = await discoverTables(client);
    const tableNames = new Set(tables.map((table) => table.tableName));
    const observedSchemaVersion = await readObservedSchemaVersion(
      client,
      tableNames
    );
    const contract = selectRailsSourceContract(observedSchemaVersion);
    validateRailsSourceSchema(tables, contract);
    const schemaSha256 = sha256(JSON.stringify(tables));

    const blobSelection = await resolveCommunityAllowlist(
      client,
      options.communities
    );
    const selectedBlobIds =
      blobSelection.mode === 'all'
        ? null
        : await resolveReachableBlobIds(
            client,
            blobSelection.communities.map((community) => community.id),
            tableNames
          );

    archive = initializeArchive(archivePath);
    const insertMetadata = archive.prepare(
      `INSERT INTO source_metadata(key, value) VALUES (?, ?)`
    );
    insertMetadata.run('source_profile', RAILS_SOURCE_PROFILE);
    insertMetadata.run('contract_profile', contract.profile);
    insertMetadata.run('legacy_commit', contract.legacyCommit);
    insertMetadata.run(
      'pinned_rails_schema_version',
      contract.railsSchemaVersion
    );
    insertMetadata.run('observed_schema_version', contract.migrationVersion);
    insertMetadata.run('source_schema_sha256', schemaSha256);

    const manifestTables = Object.create(
      null
    ) as RailsCaptureManifest['tables'];
    let totalRows = 0;
    for (const table of tables) {
      const captured = await captureTable(client, archive, table);
      manifestTables[table.tableName] = {
        rowCount: captured.rowCount,
        rowSha256: captured.rowSha256,
        primaryKey: table.primaryKey,
        columns: table.columns,
        constraints: table.constraints,
        indexes: table.indexes,
        rowSecurityEnabled: table.rowSecurityEnabled,
        rowSecurityForced: table.rowSecurityForced,
      };
      totalRows += captured.rowCount;
    }

    const blobs = await captureBlobs(
      client,
      blobSource,
      join(temporaryDir, 'blobs'),
      tableNames,
      selectedBlobIds,
      blobConcurrency
    );
    const blobsSelected = blobs.filter(
      (blob) => blob.disposition === 'captured'
    ).length;
    const blobsNotSelected = blobs.length - blobsSelected;

    archive.close();
    archive = null;
    await chmod(archivePath, 0o600);
    const archiveStat = await stat(archivePath);
    const archiveSha256 = await sha256File(archivePath);

    const manifest: RailsCaptureManifest = {
      formatVersion: 1,
      source: {
        profile: RAILS_SOURCE_PROFILE,
        contractProfile: contract.profile,
        legacyCommit: contract.legacyCommit,
        pinnedRailsSchemaVersion: contract.railsSchemaVersion,
        observedSchemaVersion: contract.migrationVersion,
        schemaSha256,
      },
      storage: blobSource.storageManifest,
      blobSelection,
      complete: blobSelection.mode === 'all',
      archive: {
        filename: ARCHIVE_FILENAME,
        byteSize: String(archiveStat.size),
        sha256: archiveSha256,
      },
      tables: manifestTables,
      blobs,
      totals: {
        tables: tables.length,
        rows: totalRows,
        blobs: blobs.length,
        blobsSelected,
        blobsNotSelected,
      },
    };

    await verifyCapturedArchive(archivePath, manifest);
    await writeFile(
      join(temporaryDir, 'manifest.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
      { encoding: 'utf8', mode: 0o600 }
    );
    await writeFile(
      join(temporaryDir, 'validation-summary.txt'),
      buildCaptureValidationSummary(manifest),
      { encoding: 'utf8', mode: 0o600 }
    );

    await fsyncPath(archivePath);
    await fsyncPath(join(temporaryDir, 'manifest.json'));
    await fsyncPath(join(temporaryDir, 'validation-summary.txt'));
    if (await pathIsDirectory(join(temporaryDir, 'blobs'))) {
      await fsyncDirectoryTree(join(temporaryDir, 'blobs'));
    }
    await fsyncPath(temporaryDir);

    await client.query('COMMIT');
    transactionOpen = false;

    // Re-check right before the rename: the claimed destination must still be
    // our own empty directory, otherwise fail closed rather than replace it.
    if ((await readdir(resolvedOutputDir)).length > 0) {
      throw new Error(
        `Migration destination changed during capture: ${resolvedOutputDir}`
      );
    }
    await rename(temporaryDir, resolvedOutputDir);
    destinationClaimed = false;
    try {
      await (options.syncParentDirectory ?? fsyncPath)(
        dirname(resolvedOutputDir)
      );
    } catch (syncError) {
      // The bundle is already at its final path but its directory entry is not
      // known durable. Never leave something that looks like a complete bundle.
      await quarantinePublishedBundle(resolvedOutputDir, syncError);
    }
    return manifest;
  } catch (error) {
    archive?.close();
    if (transactionOpen && client) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Preserve the original migration failure.
      }
    }
    await rm(temporaryDir, { recursive: true, force: true });
    if (destinationClaimed) {
      // Remove only our own still-empty claim; never a populated directory.
      await rmdir(resolvedOutputDir).catch(() => undefined);
    }
    throw error;
  } finally {
    client?.release();
    await pool.end();
  }
}
