/**
 * Deterministic D1 commit-plan and budget validator (SPEC-V2 §4, §5, §6.9;
 * `docs/spikes/WORKERS-FREE-2026-11.md` §3).
 *
 * Counts every statement, bound parameter, UTF-8 statement byte size, and
 * estimated D1 row write (table row + index entries) across preview and commit,
 * including `ImportManifest`, staged `File` writes/activations, entity/edge
 * inserts, and `AuditEntry` bookkeeping rows.
 *
 * Pure TypeScript with zero Node-only or DB imports.
 */
import type {
  ImportCommitPlanSummary,
  ImportResultSummary,
  StoredNormalizedImportData,
} from '../schemas/imports.js';

export const D1_MAX_BATCH_STATEMENTS = 1_000;
export const D1_MAX_BOUND_PARAMS_PER_STATEMENT = 100;
/**
 * Safe per-statement bound-parameter cap for Node/PostgreSQL/SQLite
 * multi-row inserts. SQLite allows 32,766 and the PostgreSQL wire protocol
 * 65,534, but a 1,000-parameter statement is comfortably below every driver's
 * limit and keeps statement compilation and plan caching predictable.
 */
export const NODE_MAX_BOUND_PARAMS_PER_STATEMENT = 1_000;
export const D1_MAX_STATEMENT_BYTES = 100 * 1024; // 100 KB
export const D1_MAX_ESTIMATED_ROWS_WRITTEN = 50_000; // Half of Workers Free 100k/day quota
export const D1_MAX_COMMITTED_IMPORTS_PER_UTC_DAY = 1;

export const D1_BUDGET_ALTERNATIVES_MESSAGE =
  'Use the offline field kit or a self-hosted Node.js deployment (SQLite or PostgreSQL).';

/**
 * Exact SQLite/D1 row-write costs per operation (1 table row + every active
 * index entry written on that table, matching `src/db/migrations/*`).
 */
export const D1_ROW_WRITE_COSTS = {
  filesInsert: 10, // 1 table + 1 text PK autoindex + 8 indexes
  filesActivateUpdate: 3, // 1 table + files_active_idx update (old + new)
  importManifestInsert: 6, // 1 table + 5 indexes
  importManifestCommitUpdate: 5, // 1 table + 2 status index updates (4)
  auditEntryInsert: 3, // 1 table + 2 unconditional indexes
  placeInsert: 4, // 1 table + 3 indexes
  speakerInsert: 7, // 1 table + 6 indexes
  storyInsert: 7, // 1 table + 6 indexes
  storyPlaceInsert: 2, // 1 table + 1 index
  storySpeakerInsert: 2, // 1 table + 1 index
  attachmentInsert: 3, // 1 table + 2 indexes
  externalMediaLinkInsert: 2, // 1 table + 1 index
} as const;

export interface PlannedStatementMetric {
  label: string;
  boundParams: number;
  statementBytes: number;
  estimatedRowsWritten: number;
}

export interface D1BudgetViolation {
  limit:
    | 'max_statements'
    | 'max_bound_params'
    | 'max_statement_bytes'
    | 'max_rows_written';
  actual: number;
  max: number;
  message: string;
}

export interface ImportCommitPlanResult {
  summary: ImportCommitPlanSummary;
  previewStatements: PlannedStatementMetric[];
  commitStatements: PlannedStatementMetric[];
  violations: D1BudgetViolation[];
}

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

function serializedParamBytes(value: unknown): number {
  if (value === null || value === undefined) return 4;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value).length;
  }
  if (typeof value === 'string') {
    return utf8ByteLength(value);
  }
  return utf8ByteLength(JSON.stringify(value));
}

function estimateInsertStatementBytes(
  sqlSkeletonBytes: number,
  values: ReadonlyArray<unknown>
): number {
  let total = sqlSkeletonBytes;
  for (const val of values) {
    total += serializedParamBytes(val) + 2;
  }
  return total;
}

// File metadata allowances include the sanitized originalName (180 ASCII
// bytes), repeated storage keys/UUIDs, URL, MIME type and checksum.
// Conservative SQL skeleton byte sizes derived directly from the Drizzle-compiled
// SQL in `src/repositories/imports.repository.ts` (including `guardSql` with
// `dailyLimitWindow`, full column lists, join subqueries, and a safety margin
// so `planImportCommit` never underestimates a real D1 statement).
const FILE_INSERT_SQL_BYTES = 1_400;
const FILE_INSERT_PARAMS_PER_ROW = 21;
const MANIFEST_INSERT_SQL_BYTES = 1_000;
const MANIFEST_COMMIT_SQL_BYTES = 1_000;
const PREVIEW_AUDIT_SQL_BYTES = 650;
const COMMIT_AUDIT_SQL_BYTES = 1_100;
export const PLACE_INSERT_SQL_BYTES = 1_400;
export const SPEAKER_INSERT_SQL_BYTES = 2_030;
const WITHDRAWN_SPEAKER_GUARD_SQL_BYTES = 2_048;
const WITHDRAWN_SPEAKER_GUARD_BOUND_PARAMS = 10;
/** A guard statement without its names, as the plan counts it (16 bytes per parameter). */
export const WITHDRAWN_SPEAKER_GUARD_OVERHEAD_BYTES =
  WITHDRAWN_SPEAKER_GUARD_SQL_BYTES + WITHDRAWN_SPEAKER_GUARD_BOUND_PARAMS * 16;
const STORY_INSERT_SQL_BYTES = 1_450;
const STORY_EXISTING_JOIN_SQL_BYTES = 130;
const STORY_CREATE_JOIN_SQL_BYTES = 200;
const STORY_EDGE_SQL_BYTES = 1_750;
const ATTACHMENT_INSERT_SQL_BYTES = 6_450;
const EXTERNAL_LINK_INSERT_SQL_BYTES = 1_250;
const ACTIVATE_FILES_SQL_BYTES = 1_050;
// Fixed bound scalar values carried by every guarded D1 commit statement
// (`guardSql`: manifestId, communityId, actorId, startMs, endMs, plus `nowMs` timestamps).
const D1_GUARD_PARAM_BYTES = 96;
const D1_SAMPLE_ID = 2_147_483_647;
const D1_SAMPLE_TS_MS = 9_999_999_999_999;

/** Staged file inserts run 1 row per preview batch statement (21 params <= 100). */
export const PREVIEW_FILES_INSERT_CHUNK = 1;
/**
 * #326: every preview file-row statement also carries the guard that each
 * file its rows name by UUID is still an active, unrestricted file of the
 * community when the batch runs. The id list is bound as one JSON value
 * whose size grows with the CSV, so the planner counts it beside the SQL
 * skeleton: the community id, the `is_active` value and the expected count
 * are its other three bound values.
 */
const NAMED_FILE_GUARD_SQL_BYTES = 320;
const NAMED_FILE_GUARD_BOUND_PARAMS = 4;
/** Max file IDs per activation UPDATE statement (80 + 10 = 90 <= 100). */
export const COMMIT_FILE_ACTIVATE_CHUNK = 80;
/** Max places per multi-row INSERT statement (9 * 10 = 90 <= 100). */
export const COMMIT_PLACE_INSERT_CHUNK = 9;
/** Max speakers per multi-row INSERT statement (12 * 8 = 96 <= 100). */
export const COMMIT_SPEAKER_INSERT_CHUNK = 12;
/** Max child edge/link rows per multi-row INSERT statement (<= 96 params). */
export const COMMIT_CHILD_ROW_CHUNK = 15;

export function utcDayWindowMs(now: Date): { startMs: number; endMs: number } {
  const startMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    0,
    0,
    0,
    0
  );
  return { startMs, endMs: startMs + 24 * 60 * 60 * 1000 };
}

/** Every speaker the commit inserts: named by a row, or a row itself. */
export function importedSpeakersToCreate(
  normalizedData: StoredNormalizedImportData
): ReadonlyArray<{ name: string; normalizedName: string }> {
  return normalizedData.kind === 'speakers'
    ? [...normalizedData.relatedSpeakersToCreate, ...normalizedData.rows]
    : normalizedData.relatedSpeakersToCreate;
}

export interface WithdrawnSpeakerGuardRange {
  afterId: number;
  throughId: number;
  /** JSON array of `id:name`, the withdrawn speakers judged in the range. */
  judged: string;
}

/**
 * Split the withdrawn speakers a D1 commit judged (sorted by id) into id
 * ranges, one guard statement each, that together cover every id and keep each
 * statement within `D1_MAX_STATEMENT_BYTES`. One range holds about 90 KB of
 * names, so a community needs well over a thousand withdrawn speakers for a
 * second statement. A preview plan counts one; the commit plans again with the
 * withdrawn speakers it read.
 */
export function withdrawnSpeakerGuardRanges(
  withdrawn: ReadonlyArray<{ id: number; name: string }>
): WithdrawnSpeakerGuardRange[] {
  const chunks = chunkImportItemsByBudget(
    withdrawn,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
    1,
    WITHDRAWN_SPEAKER_GUARD_OVERHEAD_BYTES,
    ({ id, name }) => utf8ByteLength(JSON.stringify(`${id}:${name}`)) + 1
  );
  if (chunks.length === 0) chunks.push([]);
  return chunks.map((chunk, index) => ({
    afterId: index === 0 ? 0 : chunks[index - 1]!.at(-1)!.id,
    throughId:
      index === chunks.length - 1 ? Number.MAX_SAFE_INTEGER : chunk.at(-1)!.id,
    judged: JSON.stringify(chunk.map(({ id, name }) => `${id}:${name}`)),
  }));
}

export function estimateRelatedRecordBytes(item: { name: string }): number {
  // Each UNION ALL SELECT adds ~35 bytes of SQL syntax plus the bound name.
  return serializedParamBytes(item.name) + 80;
}

export function estimatePlaceRowBytes(row: {
  name: string;
  description: string | null;
  descriptionPlain: string | null;
  typeOfPlace: string | null;
  region: string | null;
  latitude: number | null;
  longitude: number | null;
}): number {
  // Each UNION ALL SELECT row adds ~133 bytes of SQL syntax (`? AS name, ...`).
  return estimateInsertStatementBytes(160, [
    row.name,
    row.description,
    row.descriptionPlain,
    row.typeOfPlace,
    row.region,
    row.latitude,
    row.longitude,
  ]);
}

export function estimateSpeakerRowBytes(row: {
  name: string;
  birthDate: string | null;
  affiliation: string | null;
  birthplaceRef:
    | { kind: 'existing'; id: number }
    | { kind: 'create'; name: string; normalizedName: string }
    | null;
}): number {
  // Each UNION ALL SELECT row adds ~121 bytes of SQL syntax + 5 bound values.
  return estimateInsertStatementBytes(150, [
    row.name,
    row.birthDate,
    row.affiliation,
    row.birthplaceRef?.kind === 'existing' ? row.birthplaceRef.id : null,
    row.birthplaceRef?.kind === 'create' ? row.birthplaceRef.name : null,
  ]);
}

export function computeImportResultSummary(
  normalizedData: StoredNormalizedImportData
): ImportResultSummary {
  let createdAttachments = 0;
  for (const row of normalizedData.rows) {
    createdAttachments += row.attachments.length;
  }

  let createdStoryPlaces = 0;
  let createdStorySpeakers = 0;
  let createdExternalLinks = 0;
  if (normalizedData.kind === 'stories') {
    for (const row of normalizedData.rows) {
      createdStoryPlaces += row.placeRefs.length;
      createdStorySpeakers += row.speakerRefs.length;
      createdExternalLinks += row.externalMediaLinks.length;
    }
  }

  return {
    createdPlaces:
      normalizedData.relatedPlacesToCreate.length +
      (normalizedData.kind === 'places' ? normalizedData.rows.length : 0),
    createdSpeakers:
      normalizedData.relatedSpeakersToCreate.length +
      (normalizedData.kind === 'speakers' ? normalizedData.rows.length : 0),
    createdStories:
      normalizedData.kind === 'stories' ? normalizedData.rows.length : 0,
    createdStoryPlaces,
    createdStorySpeakers,
    createdAttachments,
    createdExternalLinks,
    skippedDuplicates: normalizedData.skippedDuplicates,
  };
}

/**
 * Chunk plain insert value rows so a single multi-row `INSERT` never binds
 * more than `maxBoundParams` parameters. The row width is read from the
 * payload itself, so a wide table (stories) yields fewer rows per statement
 * than a narrow one (attachments) without per-call column bookkeeping.
 */
export function chunkRowsByBoundParamBudget<T>(
  rows: ReadonlyArray<T>,
  maxBoundParams: number = NODE_MAX_BOUND_PARAMS_PER_STATEMENT,
  minColumnsPerRow: number = 1
): T[][] {
  if (rows.length === 0) return [];
  const keySet = new Set<string>();
  let hasObjectRow = false;
  for (const row of rows) {
    if (row !== null && typeof row === 'object') {
      hasObjectRow = true;
      for (const key of Object.keys(row as Record<string, unknown>)) {
        keySet.add(key);
      }
    }
  }
  const columns = Math.max(
    1,
    Math.floor(minColumnsPerRow),
    hasObjectRow ? keySet.size : 1
  );
  const safeMaxParams = Math.max(1, Math.floor(maxBoundParams));
  const maxRows = Math.max(1, Math.floor(safeMaxParams / columns));
  const chunks: T[][] = [];
  for (let i = 0; i < rows.length; i += maxRows) {
    chunks.push(rows.slice(i, i + maxRows));
  }
  return chunks;
}

export function chunkImportItemsByBudget<T>(
  items: ReadonlyArray<T>,
  maxRowsPerStmt: number,
  maxParamsPerStmt: number,
  paramsPerRow: number,
  sqlOverheadBytes: number,
  rowBytesFn: (item: T) => number
): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  let current: T[] = [];
  let batchParams = 0;
  let batchBytes = sqlOverheadBytes;

  const flush = () => {
    if (current.length === 0) return;
    chunks.push(current);
    current = [];
    batchParams = 0;
    batchBytes = sqlOverheadBytes;
  };

  for (const item of items) {
    const itemBytes = rowBytesFn(item);
    const exceedsCount = current.length >= maxRowsPerStmt;
    const exceedsParams = batchParams + paramsPerRow > maxParamsPerStmt;
    const exceedsBytes =
      current.length > 0 && batchBytes + itemBytes > D1_MAX_STATEMENT_BYTES;

    if (exceedsCount || exceedsParams || exceedsBytes) {
      flush();
    }
    current.push(item);
    batchParams += paramsPerRow;
    batchBytes += itemBytes;
  }
  flush();
  return chunks;
}

function chunkIntoMultiRowStatements<T>(
  items: ReadonlyArray<T>,
  maxRowsPerStmt: number,
  maxParamsPerStmt: number,
  paramsPerRow: number,
  sqlOverheadBytes: number,
  rowBytesFn: (item: T) => number,
  label: string,
  rowsWrittenPerItem: number,
  boundParamsFn: (chunkLength: number) => number = (chunkLength) =>
    chunkLength * paramsPerRow
): PlannedStatementMetric[] {
  return chunkImportItemsByBudget(
    items,
    maxRowsPerStmt,
    maxParamsPerStmt,
    paramsPerRow,
    sqlOverheadBytes,
    rowBytesFn
  ).map((chunk) => {
    let statementBytes = sqlOverheadBytes;
    for (const item of chunk) {
      statementBytes += rowBytesFn(item);
    }
    return {
      label,
      boundParams: boundParamsFn(chunk.length),
      statementBytes,
      estimatedRowsWritten: chunk.length * rowsWrittenPerItem,
    };
  });
}

/**
 * Compute the deterministic D1 commit plan and validate every statement/batch
 * bound against SPEC-V2 §4 and `docs/spikes/WORKERS-FREE-2026-11.md` §3.
 */
export function planImportCommit(input: {
  normalizedData: StoredNormalizedImportData;
  stagedFileIds: ReadonlyArray<string>;
  sourceFileName: string | null;
  manifestPayloadBytes: number;
  sourceFilePayloadBytes: number;
  /** Known only to a commit: the community's withdrawn speakers, by id. */
  withdrawnSpeakers?: ReadonlyArray<{ id: number; name: string }>;
}): ImportCommitPlanResult {
  const previewStatements: PlannedStatementMetric[] = [];
  const commitStatements: PlannedStatementMetric[] = [];

  // #326: the named-file guard each preview file-row statement carries (see
  // NAMED_FILE_GUARD_SQL_BYTES). Each named file is listed once.
  const namedFileIds = new Set(
    input.normalizedData.rows.flatMap((row) =>
      row.attachments
        .filter((attachment) => !attachment.stagedByManifest)
        .map((attachment) => attachment.fileId)
    )
  );
  const namedFileGuard = {
    boundParams: namedFileIds.size > 0 ? NAMED_FILE_GUARD_BOUND_PARAMS : 0,
    statementBytes:
      namedFileIds.size > 0
        ? NAMED_FILE_GUARD_SQL_BYTES +
          serializedParamBytes(JSON.stringify([...namedFileIds]))
        : 0,
  };

  // 1. Preview writes: source CSV File row, staged media File rows,
  // ImportManifest row, and import.preview AuditEntry row.
  previewStatements.push({
    label: 'preview.source_file',
    boundParams: FILE_INSERT_PARAMS_PER_ROW + 2 + namedFileGuard.boundParams,
    statementBytes:
      FILE_INSERT_SQL_BYTES +
      input.sourceFilePayloadBytes +
      1_024 +
      namedFileGuard.statementBytes,
    estimatedRowsWritten: D1_ROW_WRITE_COSTS.filesInsert,
  });

  for (
    let i = 0;
    i < input.stagedFileIds.length;
    i += PREVIEW_FILES_INSERT_CHUNK
  ) {
    const chunk = input.stagedFileIds.slice(i, i + PREVIEW_FILES_INSERT_CHUNK);
    previewStatements.push({
      label: 'preview.staged_files',
      boundParams:
        chunk.length * FILE_INSERT_PARAMS_PER_ROW +
        2 +
        namedFileGuard.boundParams,
      statementBytes:
        FILE_INSERT_SQL_BYTES +
        chunk.length * 1_536 +
        namedFileGuard.statementBytes,
      estimatedRowsWritten: chunk.length * D1_ROW_WRITE_COSTS.filesInsert,
    });
  }

  previewStatements.push({
    label: 'preview.import_manifest',
    boundParams: 16,
    statementBytes:
      MANIFEST_INSERT_SQL_BYTES +
      input.manifestPayloadBytes +
      serializedParamBytes(input.sourceFileName ?? 'import.csv') +
      2,
    estimatedRowsWritten: D1_ROW_WRITE_COSTS.importManifestInsert,
  });

  previewStatements.push({
    label: 'preview.audit_entry',
    boundParams: 10,
    statementBytes: PREVIEW_AUDIT_SQL_BYTES + 140,
    estimatedRowsWritten: D1_ROW_WRITE_COSTS.auditEntryInsert,
  });

  // 2. Commit writes: related records first, then primary rows & children,
  // staged File activations, ImportManifest result update, and commit audit.
  const { normalizedData } = input;
  const relatedPlaceNameByNorm = new Map(
    normalizedData.relatedPlacesToCreate.map((p) => [p.normalizedName, p.name])
  );
  const relatedSpeakerNameByNorm = new Map(
    normalizedData.relatedSpeakersToCreate.map((s) => [
      s.normalizedName,
      s.name,
    ])
  );

  if (importedSpeakersToCreate(normalizedData).length > 0) {
    // Writes nothing unless it aborts the batch (SPEC-V2 Appendix A.4).
    for (const range of withdrawnSpeakerGuardRanges(
      input.withdrawnSpeakers ?? []
    )) {
      commitStatements.push({
        label: 'commit.withdrawn_speaker_guard',
        boundParams: WITHDRAWN_SPEAKER_GUARD_BOUND_PARAMS,
        statementBytes:
          WITHDRAWN_SPEAKER_GUARD_SQL_BYTES + utf8ByteLength(range.judged) - 2,
        estimatedRowsWritten: 0,
      });
    }
  }

  if (normalizedData.relatedPlacesToCreate.length > 0) {
    commitStatements.push(
      ...chunkIntoMultiRowStatements(
        normalizedData.relatedPlacesToCreate,
        COMMIT_PLACE_INSERT_CHUNK,
        D1_MAX_BOUND_PARAMS_PER_STATEMENT,
        10,
        PLACE_INSERT_SQL_BYTES,
        estimateRelatedRecordBytes,
        'commit.related_places',
        D1_ROW_WRITE_COSTS.placeInsert,
        (chunkLength) => 7 + chunkLength
      )
    );
  }

  if (normalizedData.relatedSpeakersToCreate.length > 0) {
    commitStatements.push(
      ...chunkIntoMultiRowStatements(
        normalizedData.relatedSpeakersToCreate,
        COMMIT_SPEAKER_INSERT_CHUNK,
        D1_MAX_BOUND_PARAMS_PER_STATEMENT,
        8,
        SPEAKER_INSERT_SQL_BYTES,
        estimateRelatedRecordBytes,
        'commit.related_speakers',
        D1_ROW_WRITE_COSTS.speakerInsert,
        (chunkLength) => 7 + chunkLength
      )
    );
  }

  if (normalizedData.kind === 'places') {
    const plainPlaces = normalizedData.rows.filter(
      (r) => r.attachments.length === 0
    );
    const attachedPlaces = normalizedData.rows.filter(
      (r) => r.attachments.length > 0
    );

    commitStatements.push(
      ...chunkIntoMultiRowStatements(
        plainPlaces,
        COMMIT_PLACE_INSERT_CHUNK,
        D1_MAX_BOUND_PARAMS_PER_STATEMENT,
        10,
        PLACE_INSERT_SQL_BYTES,
        estimatePlaceRowBytes,
        'commit.places',
        D1_ROW_WRITE_COSTS.placeInsert,
        (chunkLength) => 7 + chunkLength * 7
      )
    );

    for (const row of attachedPlaces) {
      commitStatements.push({
        label: 'commit.place_with_attachments',
        boundParams: 16,
        statementBytes: estimateInsertStatementBytes(PLACE_INSERT_SQL_BYTES, [
          row.name,
          row.description,
          row.descriptionPlain,
          row.typeOfPlace,
          row.region,
          row.latitude,
          row.longitude,
          D1_SAMPLE_TS_MS,
          D1_SAMPLE_TS_MS,
        ]),
        estimatedRowsWritten: D1_ROW_WRITE_COSTS.placeInsert,
      });
      for (let i = 0; i < row.attachments.length; i += COMMIT_CHILD_ROW_CHUNK) {
        const chunk = row.attachments.slice(i, i + COMMIT_CHILD_ROW_CHUNK);
        commitStatements.push({
          label: 'commit.place_attachments',
          boundParams: 11 + chunk.length * 4,
          statementBytes:
            ATTACHMENT_INSERT_SQL_BYTES +
            D1_GUARD_PARAM_BYTES +
            serializedParamBytes(row.name) +
            2 +
            estimateInsertStatementBytes(
              0,
              chunk.flatMap((att) => [
                att.fileId,
                att.role,
                att.ordinal,
                att.stagedByManifest ? 1 : 0,
              ])
            ) +
            chunk.length * 100,
          estimatedRowsWritten:
            chunk.length * D1_ROW_WRITE_COSTS.attachmentInsert,
        });
      }
    }
  } else if (normalizedData.kind === 'speakers') {
    const plainSpeakers = normalizedData.rows.filter(
      (r) => r.attachments.length === 0
    );
    const attachedSpeakers = normalizedData.rows.filter(
      (r) => r.attachments.length > 0
    );

    commitStatements.push(
      ...chunkIntoMultiRowStatements(
        plainSpeakers,
        COMMIT_SPEAKER_INSERT_CHUNK,
        D1_MAX_BOUND_PARAMS_PER_STATEMENT,
        8,
        SPEAKER_INSERT_SQL_BYTES,
        estimateSpeakerRowBytes,
        'commit.speakers',
        D1_ROW_WRITE_COSTS.speakerInsert,
        (chunkLength) => 9 + chunkLength * 5
      )
    );

    for (const row of attachedSpeakers) {
      const bpParams: unknown[] =
        row.birthplaceRef?.kind === 'existing'
          ? [row.birthplaceRef.id]
          : row.birthplaceRef?.kind === 'create'
            ? [
                D1_SAMPLE_ID,
                relatedPlaceNameByNorm.get(row.birthplaceRef.normalizedName) ??
                  row.birthplaceRef.name,
                relatedPlaceNameByNorm.get(row.birthplaceRef.normalizedName) ??
                  row.birthplaceRef.name,
                D1_SAMPLE_TS_MS,
              ]
            : [];
      commitStatements.push({
        label: 'commit.speaker_with_attachments',
        boundParams: 16,
        statementBytes: estimateInsertStatementBytes(SPEAKER_INSERT_SQL_BYTES, [
          row.name,
          row.birthDate,
          row.affiliation,
          ...bpParams,
          D1_SAMPLE_TS_MS,
          D1_SAMPLE_TS_MS,
        ]),
        estimatedRowsWritten: D1_ROW_WRITE_COSTS.speakerInsert,
      });
      for (let i = 0; i < row.attachments.length; i += COMMIT_CHILD_ROW_CHUNK) {
        const chunk = row.attachments.slice(i, i + COMMIT_CHILD_ROW_CHUNK);
        commitStatements.push({
          label: 'commit.speaker_attachments',
          boundParams: 11 + chunk.length * 4,
          statementBytes:
            ATTACHMENT_INSERT_SQL_BYTES +
            D1_GUARD_PARAM_BYTES +
            serializedParamBytes(row.name) +
            2 +
            estimateInsertStatementBytes(
              0,
              chunk.flatMap((att) => [
                att.fileId,
                att.role,
                att.ordinal,
                att.stagedByManifest ? 1 : 0,
              ])
            ) +
            chunk.length * 100,
          estimatedRowsWritten:
            chunk.length * D1_ROW_WRITE_COSTS.attachmentInsert,
        });
      }
    }
  } else {
    for (const row of normalizedData.rows) {
      const physicalPrivacyLevel =
        row.visibility === 'community' ? 'members_only' : row.visibility;
      const dateInterviewedMs = row.dateInterviewed
        ? new Date(row.dateInterviewed).getTime()
        : null;
      let storySkeletonBytes = STORY_INSERT_SQL_BYTES;
      let storyBoundParams = 17;
      const storyValues: unknown[] = [
        row.title,
        row.description,
        row.descriptionPlain,
        row.slug,
        D1_SAMPLE_ID, // actorId
        physicalPrivacyLevel,
        row.topic,
        row.topicNormalized,
        row.language,
        dateInterviewedMs,
        D1_SAMPLE_TS_MS, // createdAt
        D1_SAMPLE_TS_MS, // updatedAt
        // guardSql (manifestId, communityId, actorId, windowStart, windowEnd)
        D1_SAMPLE_ID,
        D1_SAMPLE_ID,
        D1_SAMPLE_ID,
        D1_SAMPLE_TS_MS,
        D1_SAMPLE_TS_MS,
      ];

      if (row.interviewLocationRef?.kind === 'existing') {
        storySkeletonBytes += STORY_EXISTING_JOIN_SQL_BYTES;
        storyBoundParams += 1;
        storyValues.push(row.interviewLocationRef.id);
      } else if (row.interviewLocationRef?.kind === 'create') {
        storySkeletonBytes += STORY_CREATE_JOIN_SQL_BYTES;
        storyBoundParams += 3;
        storyValues.push(
          D1_SAMPLE_ID,
          relatedPlaceNameByNorm.get(row.interviewLocationRef.normalizedName) ??
            row.interviewLocationRef.name,
          D1_SAMPLE_TS_MS
        );
      }

      if (row.interviewerRef?.kind === 'existing') {
        storySkeletonBytes += STORY_EXISTING_JOIN_SQL_BYTES;
        storyBoundParams += 1;
        storyValues.push(row.interviewerRef.id);
      } else if (row.interviewerRef?.kind === 'create') {
        storySkeletonBytes += STORY_CREATE_JOIN_SQL_BYTES;
        storyBoundParams += 3;
        storyValues.push(
          D1_SAMPLE_ID,
          relatedSpeakerNameByNorm.get(row.interviewerRef.normalizedName) ??
            row.interviewerRef.name,
          D1_SAMPLE_TS_MS
        );
      }

      commitStatements.push({
        label: 'commit.story',
        boundParams: storyBoundParams,
        statementBytes: estimateInsertStatementBytes(
          storySkeletonBytes,
          storyValues
        ),
        estimatedRowsWritten: D1_ROW_WRITE_COSTS.storyInsert,
      });

      const storyOwnerSubqueryParamBytes =
        serializedParamBytes(row.slug) + 2 + 48;

      for (let i = 0; i < row.placeRefs.length; i += COMMIT_CHILD_ROW_CHUNK) {
        const chunk = row.placeRefs.slice(i, i + COMMIT_CHILD_ROW_CHUNK);
        const edgeValues = chunk.flatMap((ref, idx) => [
          i + idx,
          ref.kind === 'existing' ? ref.id : null,
          ref.kind === 'create'
            ? (relatedPlaceNameByNorm.get(ref.normalizedName) ?? ref.name)
            : null,
        ]);
        commitStatements.push({
          label: 'commit.story_places',
          boundParams: 12 + chunk.length * 3,
          statementBytes: estimateInsertStatementBytes(
            STORY_EDGE_SQL_BYTES +
              D1_GUARD_PARAM_BYTES +
              storyOwnerSubqueryParamBytes +
              chunk.length * 120,
            edgeValues
          ),
          estimatedRowsWritten:
            chunk.length * D1_ROW_WRITE_COSTS.storyPlaceInsert,
        });
      }

      for (let i = 0; i < row.speakerRefs.length; i += COMMIT_CHILD_ROW_CHUNK) {
        const chunk = row.speakerRefs.slice(i, i + COMMIT_CHILD_ROW_CHUNK);
        const edgeValues = chunk.flatMap((ref, idx) => [
          i + idx,
          ref.kind === 'existing' ? ref.id : null,
          ref.kind === 'create'
            ? (relatedSpeakerNameByNorm.get(ref.normalizedName) ?? ref.name)
            : null,
        ]);
        commitStatements.push({
          label: 'commit.story_speakers',
          boundParams: 12 + chunk.length * 3,
          statementBytes: estimateInsertStatementBytes(
            STORY_EDGE_SQL_BYTES +
              D1_GUARD_PARAM_BYTES +
              storyOwnerSubqueryParamBytes +
              chunk.length * 120,
            edgeValues
          ),
          estimatedRowsWritten:
            chunk.length * D1_ROW_WRITE_COSTS.storySpeakerInsert,
        });
      }

      for (let i = 0; i < row.attachments.length; i += COMMIT_CHILD_ROW_CHUNK) {
        const chunk = row.attachments.slice(i, i + COMMIT_CHILD_ROW_CHUNK);
        commitStatements.push({
          label: 'commit.story_attachments',
          boundParams: 11 + chunk.length * 4,
          statementBytes:
            ATTACHMENT_INSERT_SQL_BYTES +
            D1_GUARD_PARAM_BYTES +
            storyOwnerSubqueryParamBytes +
            estimateInsertStatementBytes(
              0,
              chunk.flatMap((att) => [
                att.fileId,
                att.role,
                att.ordinal,
                att.stagedByManifest ? 1 : 0,
              ])
            ) +
            chunk.length * 100,
          estimatedRowsWritten:
            chunk.length * D1_ROW_WRITE_COSTS.attachmentInsert,
        });
      }

      for (
        let i = 0;
        i < row.externalMediaLinks.length;
        i += COMMIT_CHILD_ROW_CHUNK
      ) {
        const chunk = row.externalMediaLinks.slice(
          i,
          i + COMMIT_CHILD_ROW_CHUNK
        );
        commitStatements.push({
          label: 'commit.story_external_links',
          boundParams: 9 + chunk.length * 2,
          statementBytes: estimateInsertStatementBytes(
            EXTERNAL_LINK_INSERT_SQL_BYTES +
              D1_GUARD_PARAM_BYTES +
              storyOwnerSubqueryParamBytes +
              chunk.length * 56,
            chunk.flatMap((url, idx) => [url, i + idx])
          ),
          estimatedRowsWritten:
            chunk.length * D1_ROW_WRITE_COSTS.externalMediaLinkInsert,
        });
      }
    }
  }

  for (
    let i = 0;
    i < input.stagedFileIds.length;
    i += COMMIT_FILE_ACTIVATE_CHUNK
  ) {
    const chunk = input.stagedFileIds.slice(i, i + COMMIT_FILE_ACTIVATE_CHUNK);
    commitStatements.push({
      label: 'commit.activate_staged_files',
      boundParams: chunk.length + 10,
      statementBytes: estimateInsertStatementBytes(
        ACTIVATE_FILES_SQL_BYTES + 128,
        chunk
      ),
      estimatedRowsWritten:
        chunk.length * D1_ROW_WRITE_COSTS.filesActivateUpdate,
    });
  }

  commitStatements.push({
    label: 'commit.audit_entry',
    boundParams: 14,
    statementBytes: COMMIT_AUDIT_SQL_BYTES + 150,
    estimatedRowsWritten: D1_ROW_WRITE_COSTS.auditEntryInsert,
  });

  commitStatements.push({
    label: 'commit.import_manifest_status',
    boundParams: 12,
    statementBytes: estimateInsertStatementBytes(MANIFEST_COMMIT_SQL_BYTES, [
      'committed',
      computeImportResultSummary(normalizedData),
    ]),
    estimatedRowsWritten: D1_ROW_WRITE_COSTS.importManifestCommitUpdate,
  });

  // SQL skeleton allowances cover syntax. Reserve bytes independently for
  // every fixed scalar binding (IDs, timestamps, flags, counters and guards),
  // even where a variable-value estimate already included that binding.
  // Sixteen bytes covers safe-integer/timestamp text; skeletons cover framing.
  for (const statement of [...previewStatements, ...commitStatements]) {
    statement.statementBytes += statement.boundParams * 16;
  }
  const allStatements = [...previewStatements, ...commitStatements];
  const statementCount = allStatements.length;
  let maxBoundParams = 0;
  let maxStatementBytes = 0;
  let estimatedRowsWritten = 0;

  for (const stmt of allStatements) {
    if (stmt.boundParams > maxBoundParams) maxBoundParams = stmt.boundParams;
    if (stmt.statementBytes > maxStatementBytes) {
      maxStatementBytes = stmt.statementBytes;
    }
    estimatedRowsWritten += stmt.estimatedRowsWritten;
  }

  const violations: D1BudgetViolation[] = [];
  if (statementCount > D1_MAX_BATCH_STATEMENTS) {
    violations.push({
      limit: 'max_statements',
      actual: statementCount,
      max: D1_MAX_BATCH_STATEMENTS,
      message: `Import commit plan requires ${statementCount} statements, exceeding the D1 batch limit of ${D1_MAX_BATCH_STATEMENTS} statements. ${D1_BUDGET_ALTERNATIVES_MESSAGE}`,
    });
  }
  if (maxBoundParams > D1_MAX_BOUND_PARAMS_PER_STATEMENT) {
    violations.push({
      limit: 'max_bound_params',
      actual: maxBoundParams,
      max: D1_MAX_BOUND_PARAMS_PER_STATEMENT,
      message: `Import commit plan statement uses ${maxBoundParams} bound parameters, exceeding the D1 limit of ${D1_MAX_BOUND_PARAMS_PER_STATEMENT} parameters per statement. ${D1_BUDGET_ALTERNATIVES_MESSAGE}`,
    });
  }
  if (maxStatementBytes > D1_MAX_STATEMENT_BYTES) {
    violations.push({
      limit: 'max_statement_bytes',
      actual: maxStatementBytes,
      max: D1_MAX_STATEMENT_BYTES,
      message: `Import commit plan statement size is ${maxStatementBytes} bytes, exceeding the D1 limit of ${D1_MAX_STATEMENT_BYTES} bytes per statement. ${D1_BUDGET_ALTERNATIVES_MESSAGE}`,
    });
  }
  if (estimatedRowsWritten > D1_MAX_ESTIMATED_ROWS_WRITTEN) {
    violations.push({
      limit: 'max_rows_written',
      actual: estimatedRowsWritten,
      max: D1_MAX_ESTIMATED_ROWS_WRITTEN,
      message: `Import commit plan writes an estimated ${estimatedRowsWritten} D1 rows (including index entries), exceeding the limit of ${D1_MAX_ESTIMATED_ROWS_WRITTEN} rows written. ${D1_BUDGET_ALTERNATIVES_MESSAGE}`,
    });
  }

  return {
    summary: {
      statementCount,
      maxBoundParams,
      maxStatementBytes,
      estimatedRowsWritten,
      withinD1Budget: violations.length === 0,
    },
    previewStatements,
    commitStatements,
    violations,
  };
}
