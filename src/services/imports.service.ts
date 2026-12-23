/**
 * Canonical V2 service layer for Slice 12 bounded CSV imports (`ImportManifest`,
 * SPEC-V2 §4, §5, §6.9, §7; #123, #197).
 *
 * Security & sovereignty invariants:
 * - Tenant scope comes strictly from the verified active community `actor`.
 * - Unknown audience values NEVER coerce to `'public'`.
 * - Cross-community, restricted, or unauthorized media/place/speaker IDs
 *   resolve uniformly as missing references (no existence oracle).
 * - Staged media and source CSV rows remain `is_active = false` until commit.
 * - CSV row content, descriptions, titles, filenames, and storage keys are
 *   never logged or leaked in error envelopes or audit entries.
 * - Media for a preview is staged ahead of the request through `POST /v2/media`
 *   or the direct-upload flow (#282) and referenced by file id: the preview
 *   only holds those rows (deactivates and claims them), so no TypeScript code
 *   parses or hashes media bytes on Workers.
 */
import { z } from 'zod';
import {
  ALLOWED_CSV_MIME_TYPES,
  AudienceMappingSchema,
  DuplicateStrategySchema,
  HeaderMappingsSchema,
  IMPORT_ALLOWED_FIELDS,
  IMPORT_HEADER_ALIASES,
  LEGACY_IMPORT_HEADER_ALIASES,
  LEGACY_SHARED_IMPORT_HEADERS,
  ImportListDelimiterSchema,
  IMPORT_REQUIRED_FIELDS,
  IMPORT_STAGED_MEDIA_FIELD,
  ImportKindSchema,
  ImportManifestDetailResponseSchema,
  ImportManifestListResponseSchema,
  ListImportsQuerySchema,
  MAX_IMPORT_CSV_BYTES,
  MAX_IMPORT_EXTERNAL_LINKS_PER_ROW,
  MAX_IMPORT_MEDIA_FILES,
  MAX_IMPORT_MEDIA_REFS_PER_ROW,
  MAX_IMPORT_PREVIEW_DESCRIPTION_CHARS,
  MAX_IMPORT_PREVIEW_SAMPLE_ROWS,
  MAX_IMPORT_REQUEST_BYTES,
  MAX_IMPORT_ROW_ERRORS,
  MAX_IMPORT_STORY_EDGES_PER_ROW,
  MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY,
  ImportStagedMediaIdsSchema,
  type AudienceMapping,
  type DuplicateStrategy,
  type ImportManifestDetail,
  type ImportManifestSummary,
  type ImportPreviewAttachment,
  type ImportPreviewRelatedRef,
  type ImportPreviewRow,
  type ImportRowError,
  type ImportStoredMappings,
  type NormalizedPlaceRow,
  type NormalizedSpeakerRow,
  type NormalizedStoryRow,
  type RelatedPlaceToCreate,
  type RelatedSpeakerToCreate,
  type MediaObjectBinding,
  type StoredNormalizedImportData,
  countNormalizedMediaRefs,
  summarizeNormalizedRelatedRecords,
} from '../shared/schemas/imports.js';
import type { ImportManifestKind } from '../db/schema/import_manifests.js';
import type { FoundationUser } from '../repositories/hono-foundation.repository.js';
import type { FoundationStorage } from './hono-foundation.service.js';
import type { MediaCleanupCoordinator } from './media-cleanup.service.js';
import {
  ImportsRepository,
  type CommunityImportContext,
  type CreatePreviewOutcome,
  type ImportManifestRowRecord,
  type StagedFileInsertInput,
  type StagedFileVerificationRecord,
} from '../repositories/imports.repository.js';
import { MediaWritesRepository } from '../repositories/media-writes.repository.js';
import { storedCulturalRestrictionsPresent } from '../repositories/public-visibility.js';
import { authorizeCommunityWriteCaller } from './community-writes.service.js';
import {
  FORBIDDEN_BODY,
  INTERNAL_ERROR_BODY,
  NOT_FOUND_BODY,
} from './public-communities.service.js';
import {
  isValidCalendarDate,
  makeValidationErrorBody,
  zodErrorToValidationFields,
  type V2ValidationErrorResponse,
  type V2ValidationFieldError,
} from '../shared/schemas/community-writes.js';
import {
  NullableStoryDateInterviewedSchema,
  StoryLanguageSchema,
} from '../shared/schemas/story-writes.js';
import { isSafeExternalMediaUrl } from '../shared/schemas/public-content.js';
import { storySlugBase } from '../shared/utils/story-slug.js';
import type { V2ErrorResponse } from '../shared/schemas/public-communities.js';
import {
  ATTACHMENT_ROLE_ALLOWED_CATEGORIES,
  MAGIC_SNIFF_BYTES,
  MEDIA_MIME_RULES,
  normalizeMediaMimeType,
  sanitizeUploadOriginalName,
  validateMediaHeaderBytes,
  type MediaCategory,
} from '../shared/schemas/media-v2.js';
import {
  MultipartStreamError,
  parseMultipartImportStream,
} from '../shared/utils/multipart-stream.js';
import { StreamingSha256 } from '../shared/utils/sha256-stream.js';
import {
  CsvParseError,
  decodeUtf8CsvStrict,
  hasCsvFormulaPrefix,
  parseCsvText,
  type ParsedCsvResult,
} from '../shared/utils/csv-parser.js';
import {
  D1_BUDGET_ALTERNATIVES_MESSAGE,
  D1_MAX_COMMITTED_IMPORTS_PER_UTC_DAY,
  planImportCommit,
  utcDayWindowMs,
  type D1BudgetViolation,
} from '../shared/utils/import-commit-plan.js';
import type { WorkersPlan } from '../config/v2-runtime.js';
import {
  deriveDescriptionForWrite,
  deriveTopicColumns,
} from '../shared/utils/derived-columns.js';
import { InvalidDescriptionError } from '../shared/utils/safe-description.js';
import { normalizeSearchText } from '../shared/utils/search-normalize.js';
import { isDatabaseIdString } from '../shared/types/public.js';
import type { AttachmentRole } from '../db/schema/attachments.js';

const ALLOWED_IMPORT_FORM_FIELDS = new Set([
  'kind',
  'mappings',
  'audienceMapping',
  'duplicateStrategy',
  'listDelimiter',
  IMPORT_STAGED_MEDIA_FIELD,
]);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Workers Free allows about 10 ms CPU per invocation, which multipart parsing
 * and TypeScript hashing of media cannot fit (#282). On Workers a preview
 * carries its media as staged file ids instead of multipart media parts.
 */
const IMPORT_MEDIA_MUST_BE_STAGED_BODY: V2ErrorResponse = Object.freeze({
  error:
    'Import preview does not accept multipart media on this deployment; stage each media file with POST /v2/media and list its id in mediaFileIds',
  code: 'import_media_must_be_staged',
});

/**
 * A media cell names an existing file by UUID that was there when the preview
 * resolved it and is gone when the preview persists its rows (#326): the
 * scheduled reclaim of unreferenced uploads may take an unattached one in
 * between. The preview is refused rather than opened on a reference nothing
 * can resolve; the client uploads the file again and starts a new preview.
 */
const NAMED_FILE_UNAVAILABLE_BODY: V2ErrorResponse = Object.freeze({
  error:
    'A media file referenced in the CSV is no longer available. Upload it again and start a new preview.',
  code: 'import_referenced_media_unavailable',
});

/**
 * A CSV media column names a staged file by a filename that more than one
 * listed file has (#282). The filename itself stays out of the message:
 * filenames are never leaked in error envelopes.
 */
const AMBIGUOUS_STAGED_MEDIA_FILENAME_MESSAGE =
  'Ambiguous staged media filename: a CSV media column names a filename that more than one listed file has; reference these files by file id';

/**
 * More than one multipart media part of a request resolves to one filename
 * (#282). A client is never told a part's file id, so no CSV media column can
 * say which of the parts it means: the files have to be staged ahead of the
 * request to be referenced by id. The filename stays out of the message for
 * the same reason as above.
 */
const DUPLICATE_MULTIPART_MEDIA_FILENAME_MESSAGE =
  'Duplicate staged media filename: more than one multipart media part has this filename, so a CSV media column cannot tell them apart; stage each media file with POST /v2/media and reference these files by file id';

const TOO_MANY_OPEN_PREVIEWS_BODY: V2ErrorResponse = {
  error: `Too many open import previews (maximum ${MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY} per community). Commit or discard an existing preview before starting another.`,
  code: 'too_many_open_previews',
};

/** A storage call failed: nothing was judged and nothing changed. */
const STORAGE_UNAVAILABLE_BODY: V2ErrorResponse = Object.freeze({
  error: 'Media storage is unavailable; nothing was changed. Try again.',
  code: 'import_storage_unavailable',
});

const D1_DAILY_IMPORT_LIMIT_BODY: V2ErrorResponse = {
  error: `Daily D1 database import limit of 1 committed import per UTC day reached. ${D1_BUDGET_ALTERNATIVES_MESSAGE}`,
  code: 'd1_daily_import_limit',
};

/**
 * Workers Free D1 allows 100,000 rows written/day, so V2 caps committed imports
 * at 1 per UTC day across the D1 database (SPEC-V2 §4, §5). Although Workers
 * Paid replaces the daily D1 write quota with a 50M/month included allowance
 * (docs/WORKERS-PAID-PROFILE.md §2), SPEC-V2 §4 requires one import per hosted
 * database per UTC day, §5 defines Free as the hosted launch profile, §7 leaves
 * Paid backup retention open, and open-preview / per-batch limits alone would
 * not throttle repeated commits. Keep the 1/UTC-day precheck and atomic commit
 * guard on Paid until SPEC-V2 §4, §5, and §7 are amended with a Paid import
 * throttle policy.
 */
export const WORKER_FREE_DAILY_IMPORT_LIMIT =
  D1_MAX_COMMITTED_IMPORTS_PER_UTC_DAY;
export const WORKER_PAID_DAILY_IMPORT_LIMIT =
  D1_MAX_COMMITTED_IMPORTS_PER_UTC_DAY;

export function workerDailyImportLimit(plan: WorkersPlan = 'free'): number {
  return plan === 'paid'
    ? WORKER_PAID_DAILY_IMPORT_LIMIT
    : WORKER_FREE_DAILY_IMPORT_LIMIT;
}

export type ImportServiceResult<T> =
  | { status: 200 | 201; body: T }
  | {
      status: 400 | 403 | 404 | 409 | 413 | 415 | 422 | 429 | 500 | 503;
      body:
        | V2ErrorResponse
        | V2ValidationErrorResponse
        | {
            error: string;
            code: 'd1_budget_exceeded';
            details: {
              commitPlan: ImportManifestDetail['commitPlan'];
              violations: D1BudgetViolation[];
              alternatives: string;
            };
          };
    };

class EarlyImportRejectionError extends Error {
  constructor(
    public readonly status: 400 | 403 | 413 | 415 | 422,
    public readonly body: V2ErrorResponse | V2ValidationErrorResponse
  ) {
    super('Import rejected');
    this.name = 'EarlyImportRejectionError';
  }
}

class MediaCategoryLimitError extends Error {
  constructor() {
    super('Media file exceeds maximum allowed size for media type');
    this.name = 'MediaCategoryLimitError';
  }
}

interface StagedMediaUpload {
  fileId: string;
  storageKey: string;
  rawFilename: string;
  originalName: string;
  mimeType: string;
  category: MediaCategory;
  byteSize: number;
  /** Empty for a held upload without one; `etag` then binds its object. */
  checksum: string;
  etag?: string;
}

interface ParsedCsvUpload {
  originalName: string;
  mimeType: string;
  byteSize: number;
  checksum: string;
  bytes: Uint8Array;
  parsed: ParsedCsvResult;
}

function streamFromBytes(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function concatChunks(chunks: Uint8Array[], totalLength: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function buildUniqueStorySlug(title: string): string {
  const base = storySlugBase(title);
  const suffix = globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  return base.length > 0 ? `${base}-${suffix}` : `story-${suffix}`;
}

const PIPE_LIST_TOKEN_PATTERN = /[^|;\n]+/;
const ID_LIST_TOKEN_PATTERN = /[^,|;\n]+/;
/** Legacy Rails lists, opted into with `listDelimiter=,`. */
const COMMA_LIST_TOKEN_PATTERN = /[^,\n]+/;

function splitBoundedTokens(
  raw: string,
  tokenPattern: RegExp,
  maxTokens: number
): { tokens: string[]; exceeded: boolean } {
  const tokens: string[] = [];
  const pattern = new RegExp(tokenPattern.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    const trimmed = match[0].trim();
    if (trimmed.length === 0) continue;
    tokens.push(trimmed);
    if (tokens.length > maxTokens) {
      return { tokens: [], exceeded: true };
    }
  }
  return { tokens, exceeded: false };
}

/**
 * Every list token of `raw`, however many there are. Unlike
 * `splitBoundedTokens` this never stops early or keeps the tokens, so a
 * caller can match one cell against a small set of keys at the cost of the
 * cell's own length.
 */
function* iterateListTokens(
  raw: string,
  tokenPattern: RegExp
): Generator<string> {
  const pattern = new RegExp(tokenPattern.source, 'g');
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    const trimmed = match[0].trim();
    if (trimmed.length > 0) yield trimmed;
  }
}

/**
 * The filename a CSV media cell uses for a staged upload (#282). `POST /v2/media`
 * stores `originalName` already sanitized (`café.png` is stored as
 * `caf-.png`), so a cell that spells the name as the uploader did only equals
 * the stored name after the same cleaning. Both sides of the comparison go
 * through it: a stored name is cleaned again rather than trusted, and one
 * stored before the sanitizer existed is still found. A file id is never
 * cleaned; it is matched exactly as written.
 *
 * Cleaning is not idempotent at the sanitizer's 180-character limit (see
 * `stagedMediaFilenames`), so the name an upload resolves to can differ from
 * the name it is stored under.
 */
function csvMediaName(name: string): string {
  return sanitizeUploadOriginalName(name);
}

/**
 * The names a staged upload is sent and stored under: every filename is
 * derived from these two.
 */
type StagedMediaNames = Pick<StagedMediaUpload, 'rawFilename' | 'originalName'>;

/**
 * Every filename a CSV media cell can name a staged upload by (#282): the
 * name it was sent with and the name it is stored under, each spelled as
 * `csvMediaName` spells it. The stored name is cleaned again on purpose: the
 * sanitizer is not idempotent at its 180-character limit. It truncates after
 * it trims, so it can return a name that ends in a space. A 179-character
 * name ending in `.png`, with ` extra.png` appended, is stored as those 179
 * characters plus a space; a second pass removes the space, so the stored
 * name resolves to the shorter one and a CSV cell naming the shorter file
 * matches both uploads.
 *
 * This is the one set of names an upload answers to. The resolver and every
 * duplicate-name check read it, so two uploads a CSV media cell cannot tell
 * apart are refused however the request orders them.
 */
function stagedMediaFilenames(upload: StagedMediaNames): ReadonlySet<string> {
  return new Set([
    csvMediaName(upload.rawFilename),
    csvMediaName(upload.originalName),
  ]);
}

/**
 * The staged uploads of one preview, resolved one way by reference validation
 * and by row mapping (#282), so a CSV media cell that validation accepts
 * attaches in its row exactly the file it was accepted for.
 */
interface StagedMediaIndex {
  /** Listed uploads by file id. */
  byId: ReadonlyMap<string, StagedMediaUpload>;
  /** Uploads by filename as `csvMediaName` spells it. */
  byName: ReadonlyMap<string, readonly StagedMediaUpload[]>;
  /**
   * Every filename (`stagedMediaFilenames`) of the request's multipart media
   * parts. A client is never told their file ids, so only a CSV media cell's
   * filename can name them.
   */
  multipartNames: ReadonlySet<string>;
}

function indexStagedMedia(input: {
  /** Multipart media parts, in part order. */
  multipart: ReadonlyArray<StagedMediaUpload>;
  /** Uploads listed in `mediaFileIds`, in list order. */
  declared: ReadonlyArray<StagedMediaUpload>;
}): StagedMediaIndex {
  const byId = new Map<string, StagedMediaUpload>();
  const byName = new Map<string, readonly StagedMediaUpload[]>();
  const add = (upload: StagedMediaUpload) => {
    for (const filename of stagedMediaFilenames(upload)) {
      byName.set(filename, [...(byName.get(filename) ?? []), upload]);
    }
  };
  const multipartNames = new Set<string>();
  for (const upload of input.multipart) {
    add(upload);
    for (const filename of stagedMediaFilenames(upload)) {
      multipartNames.add(filename);
    }
  }
  for (const upload of input.declared) {
    byId.set(upload.fileId, upload);
    add(upload);
  }
  return { byId, byName, multipartNames };
}

/**
 * Every staged upload a CSV media cell names with `token`: the listed upload
 * with that file id, matched exactly as written, or every upload with that
 * filename. One upload is the file the cell means; several mean the cell
 * cannot say which one it means; none mean it is not a staged upload of this
 * preview. Reference validation and row mapping both resolve through here.
 */
function stagedMediaNamedBy(
  index: StagedMediaIndex,
  token: string
): readonly StagedMediaUpload[] {
  const byId = index.byId.get(token);
  if (byId) return [byId];
  return index.byName.get(csvMediaName(token)) ?? [];
}

function parseFiniteCoordinate(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
    return null;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  return Object.is(num, -0) ? 0 : num;
}

function parseStoryDateInterviewed(raw: string): string | null {
  const trimmed = raw.trim();
  if (isValidCalendarDate(trimmed)) {
    return `${trimmed}T00:00:00.000Z`;
  }
  const isoParsed = NullableStoryDateInterviewedSchema.safeParse(trimmed);
  if (isoParsed.success && isoParsed.data !== null) {
    return new Date(isoParsed.data).toISOString();
  }
  return parseRailsDateInterviewed(trimmed);
}

const LEGACY_DATETIME_PATTERN =
  /^(\d{4}-\d{2}-\d{2})[ T]((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?)(?: ?(Z|UTC|[+-]\d{2}:?\d{2}))?$/;

/**
 * The calendar date of a birthDate cell. `birthDate` is date-only (SPEC-V2 §4),
 * so a Rails datetime keeps its date as written and drops the time.
 */
function parseBirthDate(raw: string): string | null {
  const date = LEGACY_DATETIME_PATTERN.exec(raw)?.[1] ?? raw;
  return isValidCalendarDate(date) ? date : null;
}

/**
 * Rails datetimes that `dateInterviewed` does not already accept, such as
 * `2023-09-25 10:00:00` or `... -0300`. Rails stores and exports UTC, so a
 * zoneless one is UTC.
 */
function parseRailsDateInterviewed(raw: string): string | null {
  const match = LEGACY_DATETIME_PATTERN.exec(raw);
  if (!match) return null;
  const [, date, time, zone = 'Z'] = match;
  if (!isValidCalendarDate(date!)) return null;
  const offset =
    zone === 'UTC' ? 'Z' : zone.replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
  const instant = new Date(`${date}T${time}${offset}`);
  return Number.isNaN(instant.getTime()) ? null : instant.toISOString();
}

function computeManifestPlan(
  manifest: ImportManifestRowRecord,
  d1Enforced = false
) {
  const normalizedData = manifest.normalizedRows;
  const manifestPayloadBytes = new TextEncoder().encode(
    JSON.stringify({
      mappings: manifest.mappings,
      normalizedRows: normalizedData,
      rowErrors: manifest.rowErrors,
      stagedFileIds: manifest.stagedFileIds,
    })
  ).byteLength;
  const sourceFilePayloadBytes =
    400 +
    new TextEncoder().encode(manifest.sourceFileName ?? 'import.csv')
      .byteLength;
  const plan = planImportCommit({
    normalizedData,
    stagedFileIds: manifest.stagedFileIds,
    sourceFileName: manifest.sourceFileName,
    manifestPayloadBytes,
    sourceFilePayloadBytes,
  });
  const totalErrorCount =
    normalizedData.totalErrorCount ?? manifest.rowErrors.length;
  const validRowCount =
    normalizedData.validRowCount ?? normalizedData.rows.length;
  const canCommit =
    manifest.status === 'previewed' &&
    totalErrorCount === 0 &&
    manifest.rowErrors.length === 0 &&
    validRowCount > 0 &&
    (!d1Enforced || plan.summary.withinD1Budget);

  return { normalizedData, plan, canCommit, totalErrorCount, validRowCount };
}

export function serializeImportManifestSummary(
  manifest: ImportManifestRowRecord,
  d1Enforced = false
): ImportManifestSummary {
  const { canCommit, totalErrorCount, validRowCount } = computeManifestPlan(
    manifest,
    d1Enforced
  );

  return {
    id: manifest.id,
    kind: manifest.kind,
    status: manifest.status,
    createdBy: manifest.createdBy,
    sourceFileName: manifest.sourceFileName,
    rowCount: manifest.rowCount,
    validRowCount,
    errorCount: totalErrorCount,
    stagedMediaCount: manifest.stagedFileIds.length,
    canCommit,
    resultSummary: manifest.resultSummary,
    committedAt:
      manifest.committedAt === null
        ? null
        : new Date(manifest.committedAt).toISOString(),
    createdAt: new Date(manifest.createdAt).toISOString(),
  };
}

function projectDescriptionExcerpt(
  descriptionPlain: string | null
): string | null {
  if (descriptionPlain === null) return null;
  if (descriptionPlain.length <= MAX_IMPORT_PREVIEW_DESCRIPTION_CHARS) {
    return descriptionPlain;
  }
  let end = MAX_IMPORT_PREVIEW_DESCRIPTION_CHARS;
  const code = descriptionPlain.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return `${descriptionPlain.slice(0, end)}…`;
}

function projectRelatedRef(
  ref:
    | { kind: 'existing'; id: number }
    | { kind: 'create'; name: string; normalizedName: string }
): ImportPreviewRelatedRef {
  if (ref.kind === 'existing') {
    return { resolution: 'existing', id: ref.id };
  }
  return { resolution: 'create', name: ref.name };
}

function projectPreviewAttachment(att: {
  role: AttachmentRole;
  ordinal: number;
  stagedByManifest: boolean;
}): ImportPreviewAttachment {
  return {
    role: att.role,
    ordinal: att.ordinal,
    source: att.stagedByManifest ? 'staged' : 'existing',
  };
}

function projectPreviewRows(normalizedData: StoredNormalizedImportData): {
  previewRows: ImportPreviewRow[];
  previewRowsTruncated: boolean;
} {
  const previewRowsTruncated =
    normalizedData.rows.length > MAX_IMPORT_PREVIEW_SAMPLE_ROWS;
  if (normalizedData.kind === 'places') {
    return {
      previewRows: normalizedData.rows
        .slice(0, MAX_IMPORT_PREVIEW_SAMPLE_ROWS)
        .map((row) => ({
          kind: 'places',
          rowNumber: row.rowNumber,
          name: row.name,
          descriptionExcerpt: projectDescriptionExcerpt(row.descriptionPlain),
          typeOfPlace: row.typeOfPlace,
          region: row.region,
          latitude: row.latitude,
          longitude: row.longitude,
          attachments: row.attachments.map(projectPreviewAttachment),
        })),
      previewRowsTruncated,
    };
  }
  if (normalizedData.kind === 'speakers') {
    return {
      previewRows: normalizedData.rows
        .slice(0, MAX_IMPORT_PREVIEW_SAMPLE_ROWS)
        .map((row) => ({
          kind: 'speakers',
          rowNumber: row.rowNumber,
          name: row.name,
          birthDate: row.birthDate,
          birthplace: row.birthplaceRef
            ? projectRelatedRef(row.birthplaceRef)
            : null,
          affiliation: row.affiliation,
          attachments: row.attachments.map(projectPreviewAttachment),
        })),
      previewRowsTruncated,
    };
  }
  return {
    previewRows: normalizedData.rows
      .slice(0, MAX_IMPORT_PREVIEW_SAMPLE_ROWS)
      .map((row) => ({
        kind: 'stories',
        rowNumber: row.rowNumber,
        title: row.title,
        visibility: row.visibility,
        descriptionExcerpt: projectDescriptionExcerpt(row.descriptionPlain),
        topic: row.topic,
        language: row.language,
        dateInterviewed: row.dateInterviewed,
        interviewLocation: row.interviewLocationRef
          ? projectRelatedRef(row.interviewLocationRef)
          : null,
        interviewer: row.interviewerRef
          ? projectRelatedRef(row.interviewerRef)
          : null,
        places: row.placeRefs.map(projectRelatedRef),
        speakers: row.speakerRefs.map(projectRelatedRef),
        attachments: row.attachments.map(projectPreviewAttachment),
        externalMediaLinks: [...row.externalMediaLinks],
      })),
    previewRowsTruncated,
  };
}

export function serializeImportManifestDetail(
  manifest: ImportManifestRowRecord,
  d1Enforced = false
): ImportManifestDetail {
  const { normalizedData, plan, totalErrorCount } = computeManifestPlan(
    manifest,
    d1Enforced
  );
  const mediaCounts = countNormalizedMediaRefs(normalizedData);
  const { previewRows, previewRowsTruncated } =
    projectPreviewRows(normalizedData);
  const boundedRowErrors = manifest.rowErrors.slice(0, MAX_IMPORT_ROW_ERRORS);
  const rowErrorsTruncated =
    Boolean(normalizedData.rowErrorsTruncated) ||
    totalErrorCount > boundedRowErrors.length ||
    manifest.rowErrors.length > MAX_IMPORT_ROW_ERRORS;

  return {
    ...serializeImportManifestSummary(manifest, d1Enforced),
    mappings: manifest.mappings.headerMappings,
    unmappedHeaders: manifest.mappings.unmappedHeaders,
    audienceMapping:
      normalizedData.kind === 'stories'
        ? (manifest.mappings.audienceMapping ?? {})
        : null,
    duplicateStrategy: manifest.mappings.duplicateStrategy,
    skippedDuplicateCount: normalizedData.skippedDuplicates,
    rowErrors: boundedRowErrors,
    rowErrorsTruncated,
    mediaSummary: {
      stagedCount: manifest.stagedFileIds.length,
      existingReferencedCount: mediaCounts.existingCount,
      totalAttachmentRefs: mediaCounts.totalRefs,
    },
    audienceSummary:
      normalizedData.kind === 'stories' ? normalizedData.audienceCounts : null,
    relatedRecords: summarizeNormalizedRelatedRecords(normalizedData),
    previewRows,
    previewRowsTruncated,
    commitPlan: plan.summary,
  };
}

export interface ImportsServiceOptions {
  now?: () => Date;
  enforceD1Budget?: boolean;
  workersPlan?: WorkersPlan;
  /**
   * Cloudflare Workers runtime (#282): multipart media parts are rejected
   * before any byte is read, because the Free CPU budget cannot cover
   * TypeScript multipart parsing and hashing. Node keeps the legacy path.
   */
  isWorkers?: boolean;
}

export class ImportsService {
  private readonly mediaRepository: MediaWritesRepository;
  private readonly now: () => Date;
  private readonly enforceD1Budget: boolean;
  private readonly workersPlan: WorkersPlan;
  private readonly isWorkers: boolean;

  constructor(
    private readonly repository: ImportsRepository,
    private readonly storage: FoundationStorage,
    private readonly cleanup: MediaCleanupCoordinator,
    options: ImportsServiceOptions = {}
  ) {
    this.mediaRepository = new MediaWritesRepository(repository.connection);
    this.now = options.now ?? (() => new Date());
    this.enforceD1Budget = options.enforceD1Budget ?? false;
    this.workersPlan = options.workersPlan ?? 'free';
    this.isWorkers = options.isWorkers ?? false;
  }

  private isD1Enforced(): boolean {
    return this.repository.hasD1Batch() || this.enforceD1Budget;
  }

  private dailyLimitWindow(
    now: Date
  ): { startMs: number; endMs: number } | null {
    if (!this.isD1Enforced()) return null;
    return workerDailyImportLimit(this.workersPlan) > 0
      ? utcDayWindowMs(now)
      : null;
  }

  private async cleanupUploadedStorageKeys(
    keys: ReadonlyArray<string>,
    reason: 'upload_rollback' | 'import_failed',
    activeUploadedKeys?: Set<string>
  ): Promise<void> {
    for (const key of keys) {
      await this.cleanup.deleteStorageBestEffort(key, reason);
      activeUploadedKeys?.delete(key);
    }
  }

  private resolveHeaderMappings(
    kind: ImportManifestKind,
    csvHeaders: string[],
    explicitMappings: Record<string, string> | undefined
  ):
    | {
        ok: true;
        headerMappings: Record<string, string>;
        unmappedHeaders: string[];
      }
    | { ok: false; fields: V2ValidationFieldError[] } {
    const allowedSet = new Set(IMPORT_ALLOWED_FIELDS[kind]);
    const requiredList = IMPORT_REQUIRED_FIELDS[kind];
    const csvHeaderSet = new Set(csvHeaders);
    const headerMappings: Record<string, string> = {};
    const usedHeaders = new Set<string>();
    const errors: V2ValidationFieldError[] = [];

    if (explicitMappings !== undefined) {
      for (const [canonicalField, rawHeader] of Object.entries(
        explicitMappings
      )) {
        if (!allowedSet.has(canonicalField)) {
          errors.push({
            path: `mappings.${canonicalField}`,
            message: 'Field is not allowed for this import kind',
          });
          continue;
        }
        const header = rawHeader.trim();
        if (!csvHeaderSet.has(header)) {
          errors.push({
            path: `mappings.${canonicalField}`,
            message: 'Mapped CSV column header was not found in uploaded file',
          });
          continue;
        }
        if (usedHeaders.has(header)) {
          errors.push({
            path: `mappings.${canonicalField}`,
            message: 'CSV column header cannot map to multiple fields',
          });
          continue;
        }
        usedHeaders.add(header);
        headerMappings[canonicalField] = header;
      }
    } else {
      const aliases = IMPORT_HEADER_ALIASES[kind];
      for (const header of csvHeaders) {
        const canonicalField = aliases[header];
        if (!canonicalField || !allowedSet.has(canonicalField)) {
          continue;
        }
        if (headerMappings[canonicalField] !== undefined) {
          errors.push({
            path: 'mappings',
            message: `Multiple CSV headers map to field "${canonicalField}"`,
          });
          continue;
        }
        usedHeaders.add(header);
        headerMappings[canonicalField] = header;
      }
      const writtenForV2 = csvHeaders.some(
        (header) =>
          Object.hasOwn(aliases, header) &&
          !LEGACY_SHARED_IMPORT_HEADERS[kind].has(header)
      );
      const legacyAliases = writtenForV2
        ? {}
        : LEGACY_IMPORT_HEADER_ALIASES[kind];
      for (const header of csvHeaders) {
        if (!Object.hasOwn(legacyAliases, header)) continue;
        const canonicalField = legacyAliases[header]!;
        if (headerMappings[canonicalField] !== undefined) continue;
        usedHeaders.add(header);
        headerMappings[canonicalField] = header;
      }
    }

    for (const reqField of requiredList) {
      if (!headerMappings[reqField]) {
        errors.push({
          path: `mappings.${reqField}`,
          message: `Required field "${reqField}" must be mapped to a CSV column`,
        });
      }
    }

    if (errors.length > 0) {
      return { ok: false, fields: errors };
    }

    const unmappedHeaders = csvHeaders.filter((h) => !usedHeaders.has(h));
    return { ok: true, headerMappings, unmappedHeaders };
  }

  private async resolveAttachableExistingFiles(
    communityId: number,
    actor: FoundationUser,
    candidateIds: ReadonlyArray<string>
  ): Promise<
    Map<string, { id: string; mimeType: string; category: MediaCategory }>
  > {
    const validCandidates = Array.from(new Set(candidateIds)).filter((id) =>
      UUID_REGEX.test(id)
    );
    const dbFiles = await this.repository.findCommunityFilesByIds(
      communityId,
      validCandidates
    );
    const authorized = new Map<
      string,
      { id: string; mimeType: string; category: MediaCategory }
    >();

    for (const file of dbFiles.values()) {
      const rule = MEDIA_MIME_RULES[file.mimeType];
      if (!rule) continue;
      const reuse = await this.mediaRepository.authorizeAttachReuse({
        actor,
        communityId,
        file: { id: file.id, uploadedBy: file.uploadedBy },
      });
      if (reuse.ok) {
        authorized.set(file.id, {
          id: file.id,
          mimeType: file.mimeType,
          category: rule.category,
        });
      }
    }
    return authorized;
  }

  /**
   * Resolve the preview's `mediaFileIds` (#282) to the uploads it may hold.
   * Every id must be an active, unattached upload of the caller's
   * community, with a checksum or else a stored object to bind, that the caller may attach (its uploader, or a same-community
   * admin, SPEC-V2 §6.7) and that no other preview holds. Anything else is one
   * uniform not-found, so the answer never reveals whether an id exists in
   * another community, is attached, or is held by someone else's preview. Each
   * declared file must also be referenced by a CSV media column. A media cell
   * that lists more files than its column allows makes its row an error, but
   * it still references the files it names: each one is checked against that
   * cell on its own, so one over-limit cell never vouches for the other
   * declared files.
   *
   * Every id is judged available first, for the whole list, so the not-found
   * answer never depends on where the id sits: a filename or reference error
   * is only ever about a list of available uploads.
   *
   * A file id is referenced exactly as declared. A filename is referenced
   * through the upload sanitizer on both sides (`csvMediaName`), because a
   * staged upload's stored name is already sanitized (`café.png` is stored as
   * `caf-.png`): a CSV that spells the name as the uploader did only matches
   * after the same cleaning.
   *
   * One filename can therefore belong to two listed files: an upload stored
   * as `caf-.png`, and one stored as `café.png` before the sanitizer existed.
   * A CSV media column cannot say which of them it means, so any cell that
   * uses that filename is refused, with the same answer whichever file is
   * listed first. By file id the two never conflict, so both stay usable. A
   * multipart media part has no id a client could name it by, so a listed
   * file may not share its filename at all.
   *
   * The answer to an ambiguous filename names every upload that has it: a
   * listed file by position, a multipart part as the `media` field. Two
   * multipart parts never both reach this check under one filename (the
   * second is refused as it arrives, before it is stored), but should they,
   * the answer is still a field and never an empty list.
   *
   * The returned index is the one the rows are resolved with, so a cell is
   * mapped exactly as it is checked here.
   */
  private async resolveDeclaredStagedMedia(input: {
    communityId: number;
    actorId: number;
    ids: string[];
    mediaTokens: ReadonlySet<string>;
    /** Raw cells that list more references than their column allows. */
    overLimitCells: ReadonlyArray<string>;
    listPattern: RegExp;
    /** The request's multipart media parts, in part order. */
    multipartUploads: ReadonlyArray<StagedMediaUpload>;
  }): Promise<
    | { ok: true; files: StagedMediaUpload[]; index: StagedMediaIndex }
    | {
        ok: false;
        status: 400 | 404 | 503;
        body: V2ErrorResponse | V2ValidationErrorResponse;
      }
  > {
    const files: StagedMediaUpload[] = [];
    if (input.ids.length > 0) {
      const adoptable = await this.repository.findAdoptableStagedFiles(
        {
          communityId: input.communityId,
          actorId: input.actorId,
          unchecksummed: this.storage.objectVersion ? 'any' : undefined,
        },
        input.ids
      );
      // Availability comes first and covers the whole list: an id that is
      // missing, foreign, attached or held is the same 404 wherever it sits.
      for (const id of input.ids) {
        const file = adoptable.get(id);
        const rule = file ? MEDIA_MIME_RULES[file.mimeType] : undefined;
        if (!file || !rule) {
          return { ok: false, status: 404, body: NOT_FOUND_BODY };
        }
        // A completed upload without a checksum (direct upload on Workers) is
        // usable only while its stored object is there at the recorded size.
        let etag: string | undefined;
        if (!file.checksum) {
          let object;
          try {
            object = await this.storage.objectVersion?.(file.storageKey);
          } catch {
            return { ok: false, status: 503, body: STORAGE_UNAVAILABLE_BODY };
          }
          if (!object || object.size !== file.byteSize) {
            return { ok: false, status: 404, body: NOT_FOUND_BODY };
          }
          etag = object.etag;
        }
        files.push({
          ...(etag !== undefined ? { etag } : {}),
          fileId: file.id,
          storageKey: file.storageKey,
          rawFilename: file.originalName,
          originalName: file.originalName,
          mimeType: file.mimeType,
          category: rule.category,
          byteSize: file.byteSize,
          checksum: file.checksum,
        });
      }
    }
    const staged = indexStagedMedia({
      multipart: input.multipartUploads,
      declared: files,
    });
    const listedFileError = (position: number, message: string) =>
      makeValidationErrorBody([
        { path: `${IMPORT_STAGED_MEDIA_FIELD}[${position}]`, message },
      ]);

    const sharesWithMultipart = files.findIndex((file) =>
      [...stagedMediaFilenames(file)].some((filename) =>
        staged.multipartNames.has(filename)
      )
    );
    if (sharesWithMultipart !== -1) {
      return {
        ok: false,
        status: 400,
        body: listedFileError(
          sharesWithMultipart,
          'Duplicate staged media filename'
        ),
      };
    }

    const referencedIds = new Set<string>();
    /** Filenames a CSV media column shares between staged uploads. */
    const ambiguousFilenames = new Set<string>();
    const addReference = (token: string) => {
      const named = stagedMediaNamedBy(staged, token);
      if (named.length === 1) referencedIds.add(named[0]!.fileId);
      else if (named.length > 1) {
        ambiguousFilenames.add(csvMediaName(token));
      }
    };
    for (const token of input.mediaTokens) addReference(token);
    // Each over-limit cell is scanned once.
    for (const cell of input.overLimitCells) {
      for (const token of iterateListTokens(cell, input.listPattern)) {
        addReference(token);
      }
    }
    if (ambiguousFilenames.size > 0) {
      // One field per upload that has such a filename, so the answer is the
      // same whichever of the uploads the request holds or lists first.
      // Listed files are named by position; a multipart part has no id or
      // position a client could name it by, so the parts share the `media`
      // field. A filename is ambiguous only between uploads, so at least one
      // field is always named.
      const hasAmbiguousFilename = (upload: StagedMediaNames) =>
        [...stagedMediaFilenames(upload)].some((filename) =>
          ambiguousFilenames.has(filename)
        );
      const multipartIsAmbiguous =
        input.multipartUploads.some(hasAmbiguousFilename);
      return {
        ok: false,
        status: 400,
        body: makeValidationErrorBody([
          ...files.flatMap((file, position) =>
            hasAmbiguousFilename(file)
              ? [
                  {
                    path: `${IMPORT_STAGED_MEDIA_FIELD}[${position}]`,
                    message: AMBIGUOUS_STAGED_MEDIA_FILENAME_MESSAGE,
                  },
                ]
              : []
          ),
          ...(multipartIsAmbiguous
            ? [
                {
                  path: 'media',
                  message: DUPLICATE_MULTIPART_MEDIA_FILENAME_MESSAGE,
                },
              ]
            : []),
        ]),
      };
    }

    const unreferenced = files.findIndex(
      (file) => !referencedIds.has(file.fileId)
    );
    if (unreferenced !== -1) {
      return {
        ok: false,
        status: 400,
        body: listedFileError(
          unreferenced,
          'Staged media file is not referenced by any CSV media column'
        ),
      };
    }
    return { ok: true, files, index: staged };
  }

  async previewImport(input: {
    actor: FoundationUser;
    contentTypeHeader: string | undefined;
    contentLengthHeader: string | undefined;
    body: ReadableStream<Uint8Array> | null;
  }): Promise<
    ImportServiceResult<z.infer<typeof ImportManifestDetailResponseSchema>>
  > {
    const caller = await authorizeCommunityWriteCaller(
      this.repository,
      input.actor,
      ['editor', 'admin']
    );
    if (!caller) {
      return { status: 403, body: FORBIDDEN_BODY };
    }

    if (!this.storage.put) {
      return { status: 500, body: INTERNAL_ERROR_BODY };
    }

    if (input.contentLengthHeader !== undefined) {
      const contentLength = Number(input.contentLengthHeader);
      if (
        Number.isFinite(contentLength) &&
        contentLength > MAX_IMPORT_REQUEST_BYTES
      ) {
        return { status: 413, body: { error: 'Request too large' } };
      }
    }

    const d1Enforced = this.isD1Enforced();
    const requestNow = this.now();
    const dailyWindow = this.dailyLimitWindow(requestNow);
    if (dailyWindow) {
      const hitDaily = await this.repository.hasCommittedImportInWindow(
        dailyWindow.startMs,
        dailyWindow.endMs
      );
      if (hitDaily) {
        return {
          status: 429,
          body: D1_DAILY_IMPORT_LIMIT_BODY,
        };
      }
    }

    const openPreviews = await this.repository.countOpenPreviews(
      caller.communityId
    );
    if (openPreviews >= MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY) {
      return { status: 429, body: TOO_MANY_OPEN_PREVIEWS_BODY };
    }

    const activeUploadedKeys = new Set<string>();
    const stagedMediaUploads: StagedMediaUpload[] = [];
    // Every filename (`stagedMediaFilenames`) of the multipart media parts
    // read so far: the resolver's own names, seen one part at a time.
    const seenMediaNames = new Set<string>();

    try {
      const parsedMultipart = await parseMultipartImportStream<
        ParsedCsvUpload,
        StagedMediaUpload
      >(input.body, input.contentTypeHeader, {
        maxRequestBytes: MAX_IMPORT_REQUEST_BYTES,
        maxMediaFiles: MAX_IMPORT_MEDIA_FILES,
        onCsvPart: async (part) => {
          for (const key of part.fieldsSoFar.keys()) {
            if (!ALLOWED_IMPORT_FORM_FIELDS.has(key)) {
              throw new EarlyImportRejectionError(
                400,
                makeValidationErrorBody([
                  { path: key, message: 'Unrecognized form field' },
                ])
              );
            }
          }

          if (!part.filename || part.filename.trim() === '') {
            throw new EarlyImportRejectionError(
              400,
              makeValidationErrorBody([
                { path: 'file', message: 'CSV filename is required' },
              ])
            );
          }

          const cleanName = sanitizeUploadOriginalName(part.filename);
          if (!cleanName.toLowerCase().endsWith('.csv')) {
            throw new EarlyImportRejectionError(
              400,
              makeValidationErrorBody([
                {
                  path: 'file',
                  message: 'Uploaded file must have a .csv extension',
                },
              ])
            );
          }

          const declaredMime = normalizeMediaMimeType(part.contentType);
          if (
            declaredMime !== '' &&
            !ALLOWED_CSV_MIME_TYPES.has(declaredMime)
          ) {
            throw new EarlyImportRejectionError(
              400,
              makeValidationErrorBody([
                { path: 'file', message: 'Unsupported CSV Content-Type' },
              ])
            );
          }

          const reader = part.stream.getReader();
          const chunks: Uint8Array[] = [];
          let byteSize = 0;
          const hasher = new StreamingSha256();
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                byteSize += value.byteLength;
                if (byteSize > MAX_IMPORT_CSV_BYTES) {
                  await part.stream.cancel().catch(() => {});
                  throw new EarlyImportRejectionError(413, {
                    error: 'CSV file exceeds maximum allowed size',
                  });
                }
                hasher.update(value);
                chunks.push(value);
              }
            }
          } finally {
            reader.releaseLock();
          }

          if (byteSize === 0) {
            throw new EarlyImportRejectionError(
              400,
              makeValidationErrorBody([
                {
                  path: 'file',
                  message: 'Uploaded CSV file must not be empty',
                },
              ])
            );
          }

          const bytes = concatChunks(chunks, byteSize);
          let csvText: string;
          let parsed: ParsedCsvResult;
          try {
            csvText = decodeUtf8CsvStrict(bytes);
            parsed = parseCsvText(csvText);
          } catch (err) {
            if (err instanceof CsvParseError) {
              throw new EarlyImportRejectionError(
                400,
                makeValidationErrorBody([
                  { path: 'file', message: err.message },
                ])
              );
            }
            throw err;
          }

          part.finish({
            originalName: cleanName,
            mimeType: declaredMime === '' ? 'text/csv' : declaredMime,
            byteSize,
            checksum: hasher.digestHex(),
            bytes,
            parsed,
          });
        },
        onMediaPart: async (part) => {
          if (this.isWorkers) {
            // #282: stop before the first media byte is read. The parser's
            // own error path then cancels the request body.
            throw new EarlyImportRejectionError(
              422,
              IMPORT_MEDIA_MUST_BE_STAGED_BODY
            );
          }
          for (const key of part.fieldsSoFar.keys()) {
            if (!ALLOWED_IMPORT_FORM_FIELDS.has(key)) {
              throw new EarlyImportRejectionError(
                400,
                makeValidationErrorBody([
                  { path: key, message: 'Unrecognized form field' },
                ])
              );
            }
          }

          if (!part.filename || part.filename.trim() === '') {
            throw new EarlyImportRejectionError(
              400,
              makeValidationErrorBody([
                { path: 'media', message: 'Media filename is required' },
              ])
            );
          }

          const rawBasename = part.filename.split(/[/\\]/).pop()?.trim() ?? '';
          const storedName = sanitizeUploadOriginalName(part.filename);
          if (rawBasename === '' || storedName === '') {
            throw new EarlyImportRejectionError(
              400,
              makeValidationErrorBody([
                { path: 'media', message: 'Media filename is required' },
              ])
            );
          }
          // The names the part is stored and resolved under. This check reads
          // the same filenames as the resolver does (`stagedMediaFilenames`),
          // so two parts that a CSV media cell could not tell apart are
          // refused here, before the second one is stored, whichever of them
          // was sent first.
          const partNames: StagedMediaNames = {
            rawFilename: rawBasename,
            originalName: storedName,
          };
          const partFilenames = stagedMediaFilenames(partNames);
          if ([...partFilenames].some((name) => seenMediaNames.has(name))) {
            throw new EarlyImportRejectionError(
              400,
              makeValidationErrorBody([
                {
                  path: 'media',
                  message: DUPLICATE_MULTIPART_MEDIA_FILENAME_MESSAGE,
                },
              ])
            );
          }
          for (const name of partFilenames) seenMediaNames.add(name);

          const streamReader = part.stream.getReader();
          const initialChunks: Uint8Array[] = [];
          let initialLen = 0;

          try {
            while (initialLen < MAGIC_SNIFF_BYTES) {
              const { done, value } = await streamReader.read();
              if (done) break;
              if (value && value.byteLength > 0) {
                initialChunks.push(value);
                initialLen += value.byteLength;
              }
            }
          } catch (err) {
            streamReader.releaseLock();
            throw err;
          }

          if (initialLen === 0) {
            streamReader.releaseLock();
            throw new EarlyImportRejectionError(
              400,
              makeValidationErrorBody([
                {
                  path: 'media',
                  message: 'Uploaded media file must not be empty',
                },
              ])
            );
          }

          const headerBytes = new Uint8Array(
            Math.min(initialLen, MAGIC_SNIFF_BYTES)
          );
          let copyPos = 0;
          for (const chunk of initialChunks) {
            if (copyPos >= headerBytes.byteLength) break;
            const take = Math.min(
              chunk.byteLength,
              headerBytes.byteLength - copyPos
            );
            headerBytes.set(chunk.subarray(0, take), copyPos);
            copyPos += take;
          }

          const headerCheck = await validateMediaHeaderBytes({
            headerBytes,
            declaredMime: part.contentType,
            filename: part.filename,
          });
          if (!headerCheck.ok) {
            streamReader.releaseLock();
            await part.stream.cancel().catch(() => {});
            throw new EarlyImportRejectionError(
              400,
              makeValidationErrorBody([
                { path: 'media', message: headerCheck.message },
              ])
            );
          }

          if (initialLen > headerCheck.rule.maxBytes) {
            streamReader.releaseLock();
            await part.stream.cancel().catch(() => {});
            throw new EarlyImportRejectionError(413, {
              error: 'Media file exceeds maximum allowed size for media type',
            });
          }

          const fileId = crypto.randomUUID();
          const storageKey = `communities/${caller.communityId}/media/${fileId}`;
          activeUploadedKeys.add(storageKey);

          const hasher = new StreamingSha256();
          let byteSize = initialLen;
          for (const chunk of initialChunks) hasher.update(chunk);
          let initialIdx = 0;

          const hashedStream = new ReadableStream<Uint8Array>({
            async pull(controller) {
              if (initialIdx < initialChunks.length) {
                controller.enqueue(initialChunks[initialIdx]!);
                initialChunks[initialIdx] = new Uint8Array(0);
                initialIdx += 1;
                return;
              }
              try {
                const { done, value } = await streamReader.read();
                if (done) {
                  controller.close();
                  return;
                }
                if (value && value.byteLength > 0) {
                  byteSize += value.byteLength;
                  if (byteSize > headerCheck.rule.maxBytes) {
                    controller.error(new MediaCategoryLimitError());
                    return;
                  }
                  hasher.update(value);
                  controller.enqueue(value);
                }
              } catch (err) {
                controller.error(err);
              }
            },
            async cancel() {
              await streamReader.cancel().catch(() => {});
            },
          });

          try {
            await this.storage.put!(storageKey, hashedStream, {
              contentType: headerCheck.mimeType,
            });
          } finally {
            streamReader.releaseLock();
          }

          const uploaded: StagedMediaUpload = {
            fileId,
            storageKey,
            // The names the duplicate check already judged this part by.
            ...partNames,
            mimeType: headerCheck.mimeType,
            category: headerCheck.rule.category,
            byteSize,
            checksum: hasher.digestHex(),
          };
          stagedMediaUploads.push(uploaded);
          part.finish(uploaded);
        },
      });

      // Validate remaining form fields now that all multipart parts are read.
      const fieldErrors: V2ValidationFieldError[] = [];
      for (const key of parsedMultipart.fields.keys()) {
        if (!ALLOWED_IMPORT_FORM_FIELDS.has(key)) {
          fieldErrors.push({ path: key, message: 'Unrecognized form field' });
        }
      }

      const kindRaw = parsedMultipart.fields.get('kind');
      const parsedKind = ImportKindSchema.safeParse(kindRaw);
      if (!parsedKind.success) {
        fieldErrors.push({
          path: 'kind',
          message: 'kind must be one of places, speakers, or stories',
        });
      }

      const dupRaw = parsedMultipart.fields.get('duplicateStrategy');
      let duplicateStrategy: DuplicateStrategy = 'error';
      if (dupRaw !== undefined && dupRaw.trim() !== '') {
        const parsedDup = DuplicateStrategySchema.safeParse(dupRaw.trim());
        if (!parsedDup.success) {
          fieldErrors.push({
            path: 'duplicateStrategy',
            message: 'duplicateStrategy must be error or skip',
          });
        } else {
          duplicateStrategy = parsedDup.data;
        }
      }

      let explicitMappings: Record<string, string> | undefined;
      const mappingsRaw = parsedMultipart.fields.get('mappings');
      if (mappingsRaw !== undefined && mappingsRaw.trim() !== '') {
        try {
          const json: unknown = JSON.parse(mappingsRaw);
          const validated = HeaderMappingsSchema.safeParse(json);
          if (!validated.success) {
            fieldErrors.push({
              path: 'mappings',
              message:
                'mappings must be a JSON object of field-to-column pairs',
            });
          } else {
            explicitMappings = validated.data;
          }
        } catch {
          fieldErrors.push({
            path: 'mappings',
            message: 'mappings must be valid JSON',
          });
        }
      }

      let listPattern = PIPE_LIST_TOKEN_PATTERN;
      const delimiterRaw = parsedMultipart.fields.get('listDelimiter');
      if (delimiterRaw !== undefined && delimiterRaw.trim() !== '') {
        if (ImportListDelimiterSchema.safeParse(delimiterRaw.trim()).success) {
          listPattern = COMMA_LIST_TOKEN_PATTERN;
        } else {
          fieldErrors.push({
            path: 'listDelimiter',
            message: 'listDelimiter must be "," when provided',
          });
        }
      }

      let audienceMapping: AudienceMapping | undefined;
      const audienceRaw = parsedMultipart.fields.get('audienceMapping');
      if (audienceRaw !== undefined && audienceRaw.trim() !== '') {
        if (parsedKind.success && parsedKind.data !== 'stories') {
          fieldErrors.push({
            path: 'audienceMapping',
            message: 'audienceMapping is only valid for stories imports',
          });
        } else {
          try {
            const json: unknown = JSON.parse(audienceRaw);
            const validated = AudienceMappingSchema.safeParse(json);
            if (!validated.success) {
              fieldErrors.push({
                path: 'audienceMapping',
                message:
                  'audienceMapping must map raw values to public, community, or editors',
              });
            } else {
              audienceMapping = validated.data;
            }
          } catch {
            fieldErrors.push({
              path: 'audienceMapping',
              message: 'audienceMapping must be valid JSON',
            });
          }
        }
      }

      // #282: media staged ahead of the request, referenced by file id.
      let declaredStagedMediaIds: string[] = [];
      const stagedMediaIdsRaw = parsedMultipart.fields.get(
        IMPORT_STAGED_MEDIA_FIELD
      );
      if (stagedMediaIdsRaw !== undefined && stagedMediaIdsRaw.trim() !== '') {
        let parsedIds: unknown;
        try {
          parsedIds = JSON.parse(stagedMediaIdsRaw);
        } catch {
          fieldErrors.push({
            path: IMPORT_STAGED_MEDIA_FIELD,
            message: `${IMPORT_STAGED_MEDIA_FIELD} must be valid JSON`,
          });
        }
        if (parsedIds !== undefined) {
          const validatedIds = ImportStagedMediaIdsSchema.safeParse(parsedIds);
          if (!validatedIds.success) {
            fieldErrors.push({
              path: IMPORT_STAGED_MEDIA_FIELD,
              message: `${IMPORT_STAGED_MEDIA_FIELD} must be a JSON array of at most ${MAX_IMPORT_MEDIA_FILES} unique media file ids`,
            });
          } else {
            declaredStagedMediaIds = validatedIds.data;
          }
        }
      }

      // Multipart media parts and declared ids share one limit (#282): each
      // list is capped on its own, so a request that splits its files between
      // the two must not keep more than `MAX_IMPORT_MEDIA_FILES` in a preview.
      if (
        stagedMediaUploads.length + declaredStagedMediaIds.length >
        MAX_IMPORT_MEDIA_FILES
      ) {
        fieldErrors.push({
          path: IMPORT_STAGED_MEDIA_FIELD,
          message: `Multipart media files and ${IMPORT_STAGED_MEDIA_FIELD} must total at most ${MAX_IMPORT_MEDIA_FILES} files`,
        });
      }

      if (fieldErrors.length > 0 || !parsedKind.success) {
        await this.cleanupUploadedStorageKeys(
          [...activeUploadedKeys],
          'upload_rollback',
          activeUploadedKeys
        );
        return { status: 400, body: makeValidationErrorBody(fieldErrors) };
      }

      const kind = parsedKind.data;
      const csvUpload = parsedMultipart.csvResult;
      const mappingResult = this.resolveHeaderMappings(
        kind,
        csvUpload.parsed.headers,
        explicitMappings
      );
      if (!mappingResult.ok) {
        await this.cleanupUploadedStorageKeys(
          [...activeUploadedKeys],
          'upload_rollback',
          activeUploadedKeys
        );
        return {
          status: 400,
          body: makeValidationErrorBody(mappingResult.fields),
        };
      }

      const context = await this.repository.loadCommunityImportContext(
        caller.communityId
      );

      const headerIndex = new Map<string, number>();
      csvUpload.parsed.headers.forEach((h, i) => headerIndex.set(h, i));
      const readCell = (
        cells: string[],
        canonicalField: string
      ): string | undefined => {
        const header = mappingResult.headerMappings[canonicalField];
        if (!header) return undefined;
        const idx = headerIndex.get(header);
        return idx === undefined ? undefined : cells[idx];
      };

      // Media tokens across every row, valid or not: a declared staged file
      // must be referenced here, by file id or by its original filename.
      const declaredStagedIdSet = new Set(declaredStagedMediaIds);
      const mediaTokens = new Set<string>();
      // Cells that list more references than their column allows: their rows
      // are errors, but they still reference the files they name.
      const overLimitMediaCells: string[] = [];
      const candidateUuids: string[] = [];
      for (const row of csvUpload.parsed.rows) {
        for (const [field, cap] of [
          ['photo', kind === 'places' ? MAX_IMPORT_MEDIA_REFS_PER_ROW : 1],
          ['nameAudio', 1],
          ['media', MAX_IMPORT_MEDIA_REFS_PER_ROW],
        ] as const) {
          const val = readCell(row.cells, field);
          if (!val) continue;
          const refs = splitBoundedTokens(val, listPattern, cap);
          if (refs.exceeded) {
            overLimitMediaCells.push(val);
            continue;
          }
          for (const ref of refs.tokens) {
            mediaTokens.add(ref);
            if (UUID_REGEX.test(ref) && !declaredStagedIdSet.has(ref)) {
              candidateUuids.push(ref);
            }
          }
        }
      }

      const stagedMedia = await this.resolveDeclaredStagedMedia({
        communityId: caller.communityId,
        actorId: caller.actorId,
        ids: declaredStagedMediaIds,
        mediaTokens,
        overLimitCells: overLimitMediaCells,
        listPattern,
        multipartUploads: stagedMediaUploads,
      });
      if (!stagedMedia.ok) {
        await this.cleanupUploadedStorageKeys(
          [...activeUploadedKeys],
          'upload_rollback',
          activeUploadedKeys
        );
        return { status: stagedMedia.status, body: stagedMedia.body };
      }

      const authorizedExistingFiles = await this.resolveAttachableExistingFiles(
        caller.communityId,
        input.actor,
        candidateUuids
      );

      const { normalizedData, rowErrors, referencedStagedIds } =
        this.validateAndNormalizeRows({
          kind,
          rows: csvUpload.parsed.rows,
          readCell,
          duplicateStrategy,
          audienceMapping,
          listPattern,
          context,
          // The rows resolve every media cell through the same index that
          // validated its references.
          stagedMedia: stagedMedia.index,
          authorizedExistingFiles,
        });

      // Existing files the accepted rows name by UUID. The preview keeps them
      // through its normalized rows alone, so the write that persists those
      // rows must find every one of them still in place (#326): the
      // unreferenced-file sweep may take an unattached one in between, while
      // no manifest names it yet.
      const namedExistingFileIds = Array.from(
        new Set(
          normalizedData.rows.flatMap((row) =>
            row.attachments
              .filter((att) => !att.stagedByManifest)
              .map((att) => att.fileId)
          )
        )
      ).sort();

      // Immediately clean up any uploaded media part not referenced by accepted rows.
      const keptMediaFiles: StagedFileInsertInput[] = [];
      const keptStagedIds: string[] = [];
      // Legacy multipart media: their rows are inserted with the manifest.
      const insertedStagedIds: string[] = [];
      // Pre-staged uploads (#282): their existing rows are held, never inserted.
      const heldStagedMediaIds: string[] = [];
      const unusedMediaKeys: string[] = [];
      for (const upload of stagedMediaUploads) {
        if (referencedStagedIds.has(upload.fileId)) {
          keptStagedIds.push(upload.fileId);
          insertedStagedIds.push(upload.fileId);
          keptMediaFiles.push({
            id: upload.fileId,
            storageKey: upload.storageKey,
            originalName: upload.originalName,
            mimeType: upload.mimeType,
            byteSize: upload.byteSize,
            checksum: upload.checksum,
          });
        } else {
          unusedMediaKeys.push(upload.storageKey);
        }
      }
      for (const staged of stagedMedia.files) {
        if (referencedStagedIds.has(staged.fileId)) {
          keptStagedIds.push(staged.fileId);
          heldStagedMediaIds.push(staged.fileId);
        }
      }
      if (unusedMediaKeys.length > 0) {
        await this.cleanupUploadedStorageKeys(
          unusedMediaKeys,
          'upload_rollback',
          activeUploadedKeys
        );
      }

      const mediaObjectBindings = stagedMedia.files.flatMap((staged) =>
        staged.etag !== undefined && referencedStagedIds.has(staged.fileId)
          ? [
              {
                fileId: staged.fileId,
                storageKey: staged.storageKey,
                size: staged.byteSize,
                etag: staged.etag,
              },
            ]
          : []
      );
      if (mediaObjectBindings.length > 0) {
        normalizedData.mediaObjectBindings = mediaObjectBindings;
      }

      const storedMappings: ImportStoredMappings = {
        headerMappings: mappingResult.headerMappings,
        unmappedHeaders: mappingResult.unmappedHeaders,
        ...(audienceMapping ? { audienceMapping } : {}),
        duplicateStrategy,
      };
      const manifestPayloadBytes = new TextEncoder().encode(
        JSON.stringify({
          mappings: storedMappings,
          normalizedRows: normalizedData,
          rowErrors,
          stagedFileIds: keptStagedIds,
        })
      ).byteLength;
      const sourceFilePayloadBytes =
        400 + new TextEncoder().encode(csvUpload.originalName).byteLength;

      const plan = planImportCommit({
        normalizedData,
        stagedFileIds: keptStagedIds,
        sourceFileName: csvUpload.originalName,
        manifestPayloadBytes,
        sourceFilePayloadBytes,
      });

      if (d1Enforced && !plan.summary.withinD1Budget) {
        await this.cleanupUploadedStorageKeys(
          [...activeUploadedKeys],
          'upload_rollback',
          activeUploadedKeys
        );
        return {
          status: 422,
          body: {
            error: plan.violations[0]!.message,
            code: 'd1_budget_exceeded',
            details: {
              commitPlan: plan.summary,
              violations: plan.violations,
              alternatives: D1_BUDGET_ALTERNATIVES_MESSAGE,
            },
          },
        };
      }

      const sourceFileId = crypto.randomUUID();
      const sourceStorageKey = `communities/${caller.communityId}/imports/${sourceFileId}`;
      activeUploadedKeys.add(sourceStorageKey);
      await this.storage.put(
        sourceStorageKey,
        streamFromBytes(csvUpload.bytes),
        {
          contentType: csvUpload.mimeType,
        }
      );

      let outcome: CreatePreviewOutcome;
      try {
        outcome = await this.repository.createPreviewManifest({
          communityId: caller.communityId,
          actorId: caller.actorId,
          kind,
          sourceFileName: csvUpload.originalName,
          sourceFile: {
            id: sourceFileId,
            storageKey: sourceStorageKey,
            originalName: csvUpload.originalName,
            mimeType: csvUpload.mimeType,
            byteSize: csvUpload.byteSize,
            checksum: csvUpload.checksum,
          },
          stagedMediaFiles: keptMediaFiles,
          adoptedMediaFileIds: heldStagedMediaIds,
          boundMediaFileIds: mediaObjectBindings.map((b) => b.fileId),
          namedExistingFileIds,
          mappings: storedMappings,
          normalizedRows: normalizedData,
          rowCount: csvUpload.parsed.rows.length,
          rowErrors,
          stagedFileIds: keptStagedIds,
          now: requestNow,
          dailyLimitWindow: dailyWindow,
          maxOpenPreviews: MAX_OPEN_IMPORT_PREVIEWS_PER_COMMUNITY,
        });
      } catch {
        // Guard against lost D1/DB acks where the preview actually committed
        // before throwing: recover the persisted manifest rather than deleting
        // live storage bytes, and only delete bytes when absence is verified.
        let persistedManifest: ImportManifestRowRecord | null;
        try {
          persistedManifest = await this.repository.getManifestBySourceFileId(
            caller.communityId,
            sourceFileId
          );
        } catch {
          activeUploadedKeys.clear();
          return { status: 500, body: INTERNAL_ERROR_BODY };
        }

        if (persistedManifest) {
          activeUploadedKeys.clear();
          outcome = { status: 'created', manifest: persistedManifest };
        } else {
          // Only rows this request inserts are in doubt here; held pre-staged
          // uploads keep their own rows whether or not the manifest landed.
          let existingFiles: Map<string, StagedFileVerificationRecord>;
          try {
            existingFiles = await this.repository.findStagedFilesByIds(
              caller.communityId,
              [sourceFileId, ...insertedStagedIds]
            );
          } catch {
            activeUploadedKeys.clear();
            return { status: 500, body: INTERNAL_ERROR_BODY };
          }

          if (existingFiles.size === 0) {
            await this.cleanupUploadedStorageKeys(
              [...activeUploadedKeys],
              'import_failed',
              activeUploadedKeys
            );
          } else {
            const persistedKeys = new Set(
              [...existingFiles.values()].map((row) => row.storageKey)
            );
            const unpersistedKeys = [...activeUploadedKeys].filter(
              (key) => !persistedKeys.has(key)
            );
            if (unpersistedKeys.length > 0) {
              await this.cleanupUploadedStorageKeys(
                unpersistedKeys,
                'import_failed',
                activeUploadedKeys
              );
            }
            activeUploadedKeys.clear();
          }
          return { status: 500, body: INTERNAL_ERROR_BODY };
        }
      }

      if (outcome.status === 'forbidden') {
        await this.cleanupUploadedStorageKeys(
          [...activeUploadedKeys],
          'import_failed',
          activeUploadedKeys
        );
        return { status: 403, body: FORBIDDEN_BODY };
      }
      if (outcome.status === 'daily_limit') {
        await this.cleanupUploadedStorageKeys(
          [...activeUploadedKeys],
          'import_failed',
          activeUploadedKeys
        );
        return {
          status: 429,
          body: D1_DAILY_IMPORT_LIMIT_BODY,
        };
      }
      if (outcome.status === 'too_many_open_previews') {
        await this.cleanupUploadedStorageKeys(
          [...activeUploadedKeys],
          'upload_rollback',
          activeUploadedKeys
        );
        return { status: 429, body: TOO_MANY_OPEN_PREVIEWS_BODY };
      }
      if (outcome.status === 'staged_media_unavailable') {
        // A declared upload was claimed, attached or removed after it was
        // resolved; nothing was persisted, and the answer stays not-found.
        await this.cleanupUploadedStorageKeys(
          [...activeUploadedKeys],
          'upload_rollback',
          activeUploadedKeys
        );
        return { status: 404, body: NOT_FOUND_BODY };
      }
      if (outcome.status === 'named_file_unavailable') {
        // A file the rows name by UUID was removed after the preview resolved
        // it; nothing was persisted, and the file has to be uploaded again.
        await this.cleanupUploadedStorageKeys(
          [...activeUploadedKeys],
          'upload_rollback',
          activeUploadedKeys
        );
        return { status: 409, body: NAMED_FILE_UNAVAILABLE_BODY };
      }

      activeUploadedKeys.clear();
      const detail = serializeImportManifestDetail(
        outcome.manifest,
        d1Enforced
      );
      const checked = ImportManifestDetailResponseSchema.safeParse({
        data: detail,
      });
      if (!checked.success) {
        return { status: 500, body: INTERNAL_ERROR_BODY };
      }
      return { status: 201, body: checked.data };
    } catch (error) {
      await this.cleanupUploadedStorageKeys(
        [...activeUploadedKeys],
        'upload_rollback',
        activeUploadedKeys
      );

      if (error instanceof EarlyImportRejectionError) {
        return { status: error.status, body: error.body };
      }
      if (error instanceof MediaCategoryLimitError) {
        return { status: 413, body: { error: 'Request too large' } };
      }
      if (error instanceof MultipartStreamError) {
        if (error.code === 'invalid_content_type') {
          return {
            status: 415,
            body: { error: 'Expected multipart/form-data' },
          };
        }
        if (error.code === 'payload_too_large') {
          return { status: 413, body: { error: 'Request too large' } };
        }
        return {
          status: 400,
          body: makeValidationErrorBody([
            { path: 'file', message: error.message },
          ]),
        };
      }
      return { status: 500, body: INTERNAL_ERROR_BODY };
    }
  }

  async listImports(
    actor: FoundationUser,
    rawQueries: Record<string, string[] | undefined>
  ): Promise<
    ImportServiceResult<z.infer<typeof ImportManifestListResponseSchema>>
  > {
    const caller = await authorizeCommunityWriteCaller(this.repository, actor, [
      'editor',
      'admin',
    ]);
    if (!caller) {
      return { status: 403, body: FORBIDDEN_BODY };
    }

    const flatQuery: Record<string, string> = {};
    const duplicateErrors: V2ValidationFieldError[] = [];
    for (const [key, values] of Object.entries(rawQueries)) {
      if (!values || values.length === 0) continue;
      if (values.length > 1) {
        duplicateErrors.push({
          path: key,
          message: 'Duplicate query parameter',
        });
        continue;
      }
      flatQuery[key] = values[0]!;
    }
    if (duplicateErrors.length > 0) {
      return { status: 400, body: makeValidationErrorBody(duplicateErrors) };
    }

    const parsed = ListImportsQuerySchema.safeParse(flatQuery);
    if (!parsed.success) {
      return {
        status: 400,
        body: makeValidationErrorBody(zodErrorToValidationFields(parsed.error)),
      };
    }

    const d1Enforced = this.isD1Enforced();
    const { rows, total } = await this.repository.listManifests(
      caller.communityId,
      parsed.data
    );
    const checked = ImportManifestListResponseSchema.safeParse({
      data: rows.map((row) => serializeImportManifestSummary(row, d1Enforced)),
      meta: {
        total,
        limit: parsed.data.limit,
        offset: parsed.data.offset,
        hasNextPage: parsed.data.offset + rows.length < total,
      },
    });
    if (!checked.success) {
      return { status: 500, body: INTERNAL_ERROR_BODY };
    }
    return { status: 200, body: checked.data };
  }

  async getImport(
    actor: FoundationUser,
    rawId: string
  ): Promise<
    ImportServiceResult<z.infer<typeof ImportManifestDetailResponseSchema>>
  > {
    const caller = await authorizeCommunityWriteCaller(this.repository, actor, [
      'editor',
      'admin',
    ]);
    if (!caller) {
      return { status: 403, body: FORBIDDEN_BODY };
    }

    if (!isDatabaseIdString(rawId)) {
      return {
        status: 400,
        body: makeValidationErrorBody([
          {
            path: 'id',
            message: 'Import manifest ID must be a positive integer',
          },
        ]),
      };
    }

    const manifest = await this.repository.getManifestById(
      caller.communityId,
      Number(rawId)
    );
    if (!manifest) {
      return { status: 404, body: NOT_FOUND_BODY };
    }

    const checked = ImportManifestDetailResponseSchema.safeParse({
      data: serializeImportManifestDetail(manifest, this.isD1Enforced()),
    });
    if (!checked.success) {
      return { status: 500, body: INTERNAL_ERROR_BODY };
    }
    return { status: 200, body: checked.data };
  }

  async discardImport(
    actor: FoundationUser,
    rawId: string
  ): Promise<
    ImportServiceResult<z.infer<typeof ImportManifestDetailResponseSchema>>
  > {
    const caller = await authorizeCommunityWriteCaller(this.repository, actor, [
      'editor',
      'admin',
    ]);
    if (!caller) {
      return { status: 403, body: FORBIDDEN_BODY };
    }

    if (!isDatabaseIdString(rawId)) {
      return {
        status: 400,
        body: makeValidationErrorBody([
          {
            path: 'id',
            message: 'Import manifest ID must be a positive integer',
          },
        ]),
      };
    }

    const outcome = await this.repository.discardManifest({
      communityId: caller.communityId,
      actorId: caller.actorId,
      actorRole: caller.role as 'editor' | 'admin',
      manifestId: Number(rawId),
      now: this.now(),
    });

    if (outcome.status === 'not_found') {
      return { status: 404, body: NOT_FOUND_BODY };
    }
    if (outcome.status === 'forbidden') {
      return { status: 403, body: FORBIDDEN_BODY };
    }
    if (outcome.status === 'conflict') {
      return {
        status: 409,
        body: { error: 'Only previewed import manifests can be discarded' },
      };
    }

    await this.cleanup.deleteFilesBestEffort(
      outcome.removedFiles,
      'import_discarded'
    );
    const checked = ImportManifestDetailResponseSchema.safeParse({
      data: serializeImportManifestDetail(
        outcome.manifest,
        this.isD1Enforced()
      ),
    });
    if (!checked.success) {
      return { status: 500, body: INTERNAL_ERROR_BODY };
    }
    return { status: 200, body: checked.data };
  }

  /**
   * False for a missing object or other bytes. Throws when storage cannot
   * read, which says nothing about the object.
   */
  private async verifyStagedMediaChecksum(
    storageKey: string,
    expectedByteSize: number,
    expectedChecksum: string
  ): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/i.test(expectedChecksum)) {
      return false;
    }
    // Where the provider vouches for the stored digest, compare that instead
    // of hashing the body here: Workers Free has no CPU budget for it. An
    // overwritten object carries its own digest or none, never the old one.
    const held = await this.storage.digest?.(storageKey).catch(() => null);
    if (held) {
      return (
        held.size === expectedByteSize &&
        held.sha256.toLowerCase() === expectedChecksum.toLowerCase()
      );
    }
    const stored = await this.storage.read(storageKey);
    if (!stored) return false;

    const hasher = new StreamingSha256();
    let totalBytes = 0;

    if (stored.body instanceof Uint8Array) {
      totalBytes = stored.body.byteLength;
      hasher.update(stored.body);
    } else {
      const reader = stored.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            totalBytes += value.byteLength;
            hasher.update(value);
          }
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    }

    return (
      totalBytes === expectedByteSize &&
      hasher.digestHex().toLowerCase() === expectedChecksum.toLowerCase()
    );
  }

  /**
   * True while the stored object is the one the preview bound. Throws when
   * storage cannot answer, which says nothing about the object.
   */
  private async verifyStagedMediaBinding(
    row: { storageKey: string; byteSize: number },
    binding: MediaObjectBinding | undefined
  ): Promise<boolean> {
    if (
      !binding ||
      binding.storageKey !== row.storageKey ||
      binding.size !== row.byteSize
    ) {
      return false;
    }
    const object = await this.storage.objectVersion?.(row.storageKey);
    return object?.size === binding.size && object.etag === binding.etag;
  }

  async commitImport(
    actor: FoundationUser,
    rawId: string
  ): Promise<
    ImportServiceResult<z.infer<typeof ImportManifestDetailResponseSchema>>
  > {
    const caller = await authorizeCommunityWriteCaller(this.repository, actor, [
      'editor',
      'admin',
    ]);
    if (!caller) {
      return { status: 403, body: FORBIDDEN_BODY };
    }

    if (!isDatabaseIdString(rawId)) {
      return {
        status: 400,
        body: makeValidationErrorBody([
          {
            path: 'id',
            message: 'Import manifest ID must be a positive integer',
          },
        ]),
      };
    }

    const manifestId = Number(rawId);
    const d1Enforced = this.isD1Enforced();
    const serializeManifest = (
      manifest: ImportManifestRowRecord
    ): ImportServiceResult<
      z.infer<typeof ImportManifestDetailResponseSchema>
    > => {
      const checked = ImportManifestDetailResponseSchema.safeParse({
        data: serializeImportManifestDetail(manifest, d1Enforced),
      });
      if (!checked.success) {
        return { status: 500, body: INTERNAL_ERROR_BODY };
      }
      return { status: 200, body: checked.data };
    };

    const manifest = await this.repository.getManifestById(
      caller.communityId,
      manifestId
    );
    if (!manifest) {
      return { status: 404, body: NOT_FOUND_BODY };
    }

    if (manifest.status === 'committed') {
      return serializeManifest(manifest);
    }
    if (manifest.status === 'discarded') {
      return {
        status: 409,
        body: { error: 'Discarded import manifest cannot be committed' },
      };
    }
    if (manifest.status === 'failed') {
      return {
        status: 409,
        body: {
          error:
            'Failed import manifest cannot be committed; start a new preview',
        },
      };
    }

    const totalErrorCount =
      manifest.normalizedRows.totalErrorCount ?? manifest.rowErrors.length;
    if (totalErrorCount > 0 || manifest.rowErrors.length > 0) {
      return {
        status: 422,
        body: {
          error:
            'Import manifest has validation errors and cannot be committed',
          code: 'import_not_committable',
        },
      };
    }
    if (manifest.normalizedRows.rows.length === 0) {
      return {
        status: 422,
        body: {
          error: 'Import manifest contains no rows to commit',
          code: 'import_not_committable',
        },
      };
    }

    const { plan } = computeManifestPlan(manifest, d1Enforced);
    if (d1Enforced && !plan.summary.withinD1Budget) {
      return {
        status: 422,
        body: {
          error: plan.violations[0]!.message,
          code: 'd1_budget_exceeded',
          details: {
            commitPlan: plan.summary,
            violations: plan.violations,
            alternatives: D1_BUDGET_ALTERNATIVES_MESSAGE,
          },
        },
      };
    }

    const requestNow = this.now();
    const dailyWindow = this.dailyLimitWindow(requestNow);
    if (dailyWindow) {
      const hitDaily = await this.repository.hasCommittedImportInWindow(
        dailyWindow.startMs,
        dailyWindow.endMs
      );
      if (hitDaily) {
        const latest = await this.repository.getManifestById(
          caller.communityId,
          manifestId
        );
        if (latest?.status === 'committed') {
          return serializeManifest(latest);
        }
        return {
          status: 429,
          body: D1_DAILY_IMPORT_LIMIT_BODY,
        };
      }
    }

    const failAndCleanup = async (
      failureStatus: 409 | 500 = 409
    ): Promise<
      ImportServiceResult<z.infer<typeof ImportManifestDetailResponseSchema>>
    > => {
      let failOutcome;
      try {
        failOutcome = await this.repository.failManifest({
          communityId: caller.communityId,
          actorId: caller.actorId,
          manifestId,
          now: requestNow,
        });
      } catch {
        return { status: 500, body: INTERNAL_ERROR_BODY };
      }
      if (failOutcome.status === 'already_committed') {
        return serializeManifest(failOutcome.manifest);
      }
      if (failOutcome.status === 'not_found') {
        return { status: 404, body: NOT_FOUND_BODY };
      }
      if (failOutcome.status === 'forbidden') {
        return { status: 403, body: FORBIDDEN_BODY };
      }
      if (failOutcome.status === 'failed') {
        await this.cleanup.deleteFilesBestEffort(
          failOutcome.removedFiles,
          'import_failed'
        );
        return {
          status: failureStatus,
          body: {
            error: 'Import commit failed; no records were applied',
            code: 'import_commit_failed',
          },
        };
      }
      return {
        status: 409,
        body: {
          error:
            failOutcome.manifest.status === 'discarded'
              ? 'Discarded import manifest cannot be committed'
              : 'Failed import manifest cannot be committed; start a new preview',
        },
      };
    };

    // A preview matches withdrawn speakers by name, so it never plans a second,
    // active record for one. A speaker withdrawn (or renamed) after the preview
    // could still be recreated as active: refuse, a new preview then matches it.
    const speakersToCreate = [
      ...manifest.normalizedRows.relatedSpeakersToCreate,
      ...(manifest.normalizedRows.kind === 'speakers'
        ? manifest.normalizedRows.rows
        : []),
    ];
    if (speakersToCreate.length > 0) {
      const withdrawn = new Set(
        (await this.repository.withdrawnSpeakerNames(caller.communityId)).map(
          (name) => normalizeSearchText(name)
        )
      );
      if (speakersToCreate.some((sp) => withdrawn.has(sp.normalizedName))) {
        const latest = await this.repository.getManifestById(
          caller.communityId,
          manifestId
        );
        if (latest?.status === 'committed') return serializeManifest(latest);
        return failAndCleanup();
      }
    }

    // Re-verify existing referenced media files before commit.
    const existingFileIds = Array.from(
      new Set(
        manifest.normalizedRows.rows.flatMap((row) =>
          row.attachments
            .filter((att) => !att.stagedByManifest)
            .map((att) => att.fileId)
        )
      )
    );
    if (existingFileIds.length > 0) {
      const foundExisting = await this.repository.findCommunityFilesByIds(
        caller.communityId,
        existingFileIds
      );
      for (const fileId of existingFileIds) {
        const dbFile = foundExisting.get(fileId);
        if (!dbFile) {
          const latest = await this.repository.getManifestById(
            caller.communityId,
            manifestId
          );
          if (latest?.status === 'committed') return serializeManifest(latest);
          if (latest?.status === 'discarded') {
            return {
              status: 409,
              body: { error: 'Discarded import manifest cannot be committed' },
            };
          }
          return failAndCleanup();
        }
        const reuse = await this.mediaRepository.authorizeAttachReuse({
          actor,
          communityId: caller.communityId,
          file: { id: dbFile.id, uploadedBy: dbFile.uploadedBy },
        });
        if (!reuse.ok) {
          if (
            caller.role !== 'admin' &&
            manifest.createdBy !== caller.actorId
          ) {
            return { status: 403, body: FORBIDDEN_BODY };
          }
          return failAndCleanup();
        }
      }
    }

    // Verify staged media rows and checksums against stored bytes before commit.
    const stagedMediaIds = Array.from(new Set(manifest.stagedFileIds))
      .filter((id) => id !== manifest.sourceFileId)
      .sort();
    if (stagedMediaIds.length > 0) {
      const stagedRows = await this.repository.findStagedFilesByIds(
        caller.communityId,
        stagedMediaIds
      );
      let stagedInvalid = false;
      for (const fileId of stagedMediaIds) {
        const row = stagedRows.get(fileId);
        if (
          !row ||
          row.isActive ||
          // SQL-level presence when the repository supplied it: a stored
          // JSON null decodes to JS null, like SQL NULL.
          storedCulturalRestrictionsPresent(
            row.hasStoredCulturalRestrictions,
            row.culturalRestrictions
          )
        ) {
          stagedInvalid = true;
          break;
        }
        let bytesOk: boolean;
        try {
          bytesOk =
            row.checksum === null
              ? await this.verifyStagedMediaBinding(
                  row,
                  manifest.normalizedRows.mediaObjectBindings?.find(
                    (binding) => binding.fileId === fileId
                  )
                )
              : await this.verifyStagedMediaChecksum(
                  row.storageKey,
                  row.byteSize,
                  row.checksum
                );
        } catch {
          return { status: 503, body: STORAGE_UNAVAILABLE_BODY };
        }
        if (!bytesOk) {
          stagedInvalid = true;
          break;
        }
      }
      if (stagedInvalid) {
        const latest = await this.repository.getManifestById(
          caller.communityId,
          manifestId
        );
        if (latest?.status === 'committed') {
          return serializeManifest(latest);
        }
        if (latest?.status === 'discarded') {
          return {
            status: 409,
            body: { error: 'Discarded import manifest cannot be committed' },
          };
        }
        if (latest?.status === 'failed') {
          return {
            status: 409,
            body: {
              error:
                'Failed import manifest cannot be committed; start a new preview',
            },
          };
        }
        return failAndCleanup();
      }
    }

    let commitOutcome;
    try {
      commitOutcome = await this.repository.commitManifest({
        communityId: caller.communityId,
        actorId: caller.actorId,
        actor,
        manifest,
        now: requestNow,
        dailyLimitWindow: dailyWindow,
      });
    } catch {
      commitOutcome = { status: 'uncertain' } as const;
    }

    if (
      commitOutcome.status === 'committed' ||
      commitOutcome.status === 'already_committed'
    ) {
      return serializeManifest(commitOutcome.manifest);
    }
    if (commitOutcome.status === 'not_found') {
      return { status: 404, body: NOT_FOUND_BODY };
    }
    if (commitOutcome.status === 'forbidden') {
      return { status: 403, body: FORBIDDEN_BODY };
    }
    if (commitOutcome.status === 'daily_limit') {
      return {
        status: 429,
        body: D1_DAILY_IMPORT_LIMIT_BODY,
      };
    }
    if (commitOutcome.status === 'conflict') {
      return {
        status: 409,
        body: {
          error:
            commitOutcome.manifest.status === 'discarded'
              ? 'Discarded import manifest cannot be committed'
              : 'Failed import manifest cannot be committed; start a new preview',
        },
      };
    }
    if (commitOutcome.status === 'failed_rolled_back') {
      return failAndCleanup(500);
    }
    if (commitOutcome.status === 'uncertain') {
      let latest: ImportManifestRowRecord | null;
      try {
        latest = await this.repository.getManifestById(
          caller.communityId,
          manifestId
        );
      } catch {
        return { status: 500, body: INTERNAL_ERROR_BODY };
      }
      if (!latest) {
        return { status: 404, body: NOT_FOUND_BODY };
      }
      if (latest.status === 'committed') {
        return serializeManifest(latest);
      }
      if (latest.status === 'discarded') {
        return {
          status: 409,
          body: { error: 'Discarded import manifest cannot be committed' },
        };
      }
      if (latest.status === 'failed') {
        return {
          status: 409,
          body: {
            error:
              'Failed import manifest cannot be committed; start a new preview',
          },
        };
      }
      return failAndCleanup(500);
    }

    return failAndCleanup(409);
  }

  private validateAndNormalizeRows(input: {
    kind: ImportManifestKind;
    rows: ParsedCsvResult['rows'];
    readCell: (cells: string[], canonicalField: string) => string | undefined;
    duplicateStrategy: DuplicateStrategy;
    audienceMapping: AudienceMapping | undefined;
    listPattern: RegExp;
    context: CommunityImportContext;
    /** Every staged upload of this preview, by file id and by filename. */
    stagedMedia: StagedMediaIndex;
    authorizedExistingFiles: ReadonlyMap<
      string,
      { id: string; mimeType: string; category: MediaCategory }
    >;
  }): {
    normalizedData: StoredNormalizedImportData;
    rowErrors: ImportRowError[];
    referencedStagedIds: Set<string>;
  } {
    const placesById = new Map<number, { id: number; name: string }>();
    const placesByNormName = new Map<
      string,
      Array<{ id: number; name: string }>
    >();
    for (const p of input.context.places) {
      placesById.set(p.id, p);
      const norm = normalizeSearchText(p.name);
      const bucket = placesByNormName.get(norm) ?? [];
      bucket.push(p);
      placesByNormName.set(norm, bucket);
    }

    const speakersById = new Map<number, { id: number; name: string }>();
    const speakersByNormName = new Map<
      string,
      Array<{ id: number; name: string }>
    >();
    for (const s of input.context.speakers) {
      speakersById.set(s.id, s);
      const norm = normalizeSearchText(s.name);
      const bucket = speakersByNormName.get(norm) ?? [];
      bucket.push(s);
      speakersByNormName.set(norm, bucket);
    }

    const existingStoryTitles = new Set(
      input.context.stories.map((st) => normalizeSearchText(st.title))
    );

    const seenPlaceNames = new Set(placesByNormName.keys());
    const seenSpeakerNames = new Set(speakersByNormName.keys());
    const seenStoryTitles = new Set(existingStoryTitles);

    const relatedPlacesMap = new Map<string, RelatedPlaceToCreate>();
    const relatedSpeakersMap = new Map<string, RelatedSpeakerToCreate>();
    const rowErrors: ImportRowError[] = [];
    let totalErrorCount = 0;
    let rowErrorsTruncated = false;
    const recordRowErrors = (errs: ReadonlyArray<ImportRowError>) => {
      if (errs.length === 0) return;
      totalErrorCount += errs.length;
      if (rowErrors.length >= MAX_IMPORT_ROW_ERRORS) {
        rowErrorsTruncated = true;
        return;
      }
      const remaining = MAX_IMPORT_ROW_ERRORS - rowErrors.length;
      if (errs.length > remaining) {
        rowErrors.push(...errs.slice(0, remaining));
        rowErrorsTruncated = true;
        return;
      }
      rowErrors.push(...errs);
    };
    const referencedStagedIds = new Set<string>();
    let skippedDuplicates = 0;

    const resolveMediaToken = (
      rowNumber: number,
      field: string,
      token: string,
      role: AttachmentRole,
      ordinal: number,
      errorsForRow: ImportRowError[]
    ): {
      fileId: string;
      role: AttachmentRole;
      ordinal: number;
      stagedByManifest: boolean;
    } | null => {
      const allowedCategories = ATTACHMENT_ROLE_ALLOWED_CATEGORIES[role];
      // A media cell is resolved by file id, exactly as written, or by
      // filename through the upload sanitizer (`csvMediaName`): a staged
      // upload's stored name is already sanitized (#282), so `café.png` in a
      // cell only finds the upload stored as `caf-.png` after the cleaning.
      // Reference validation resolved this same cell through the same index,
      // so a filename that more than one upload has was refused before any
      // row was mapped; several uploads are treated as none, never guessed.
      const [staged, ...alsoNamed] = stagedMediaNamedBy(
        input.stagedMedia,
        token
      );
      if (staged && alsoNamed.length === 0) {
        if (!allowedCategories.includes(staged.category)) {
          errorsForRow.push({
            row: rowNumber,
            field,
            code: 'media_type_mismatch',
            message: 'Staged media file type does not match field role',
          });
          return null;
        }
        return {
          fileId: staged.fileId,
          role,
          ordinal,
          stagedByManifest: true,
        };
      }
      if (UUID_REGEX.test(token)) {
        const existing = input.authorizedExistingFiles.get(token);
        if (!existing) {
          errorsForRow.push({
            row: rowNumber,
            field,
            code: 'missing_media',
            message: 'Referenced media file was not found',
          });
          return null;
        }
        if (!allowedCategories.includes(existing.category)) {
          errorsForRow.push({
            row: rowNumber,
            field,
            code: 'media_type_mismatch',
            message: 'Referenced media file type does not match field role',
          });
          return null;
        }
        return {
          fileId: existing.id,
          role,
          ordinal,
          stagedByManifest: false,
        };
      }
      errorsForRow.push({
        row: rowNumber,
        field,
        code: 'missing_media',
        message: 'Referenced media file was not staged or found',
      });
      return null;
    };

    const resolvePlaceById = (
      rowNumber: number,
      field: string,
      rawId: string,
      errorsForRow: ImportRowError[]
    ): { kind: 'existing'; id: number } | null => {
      if (!isDatabaseIdString(rawId) || !placesById.has(Number(rawId))) {
        errorsForRow.push({
          row: rowNumber,
          field,
          code: 'missing_place',
          message: 'Referenced place was not found in this community',
        });
        return null;
      }
      return { kind: 'existing', id: Number(rawId) };
    };

    const resolvePlaceByName = (
      rowNumber: number,
      field: string,
      rawName: string,
      errorsForRow: ImportRowError[]
    ):
      | { kind: 'existing'; id: number }
      | { kind: 'create'; name: string; normalizedName: string }
      | null => {
      const name = rawName.trim();
      if (name.length === 0 || name.length > 200) {
        errorsForRow.push({
          row: rowNumber,
          field,
          code: 'invalid_length',
          message: 'Place name must be between 1 and 200 characters',
        });
        return null;
      }
      if (hasCsvFormulaPrefix(name)) {
        errorsForRow.push({
          row: rowNumber,
          field,
          code: 'formula_injection',
          message: 'Field cannot begin with a spreadsheet formula prefix',
        });
        return null;
      }
      const norm = normalizeSearchText(name);
      const matches = placesByNormName.get(norm);
      if (matches && matches.length > 1) {
        errorsForRow.push({
          row: rowNumber,
          field,
          code: 'ambiguous_reference',
          message: 'Place name matches multiple existing community places',
        });
        return null;
      }
      if (matches && matches.length === 1) {
        return { kind: 'existing', id: matches[0]!.id };
      }
      return { kind: 'create', name, normalizedName: norm };
    };

    const resolveSpeakerById = (
      rowNumber: number,
      field: string,
      rawId: string,
      errorsForRow: ImportRowError[]
    ): { kind: 'existing'; id: number } | null => {
      if (!isDatabaseIdString(rawId) || !speakersById.has(Number(rawId))) {
        errorsForRow.push({
          row: rowNumber,
          field,
          code: 'missing_speaker',
          message: 'Referenced speaker was not found in this community',
        });
        return null;
      }
      return { kind: 'existing', id: Number(rawId) };
    };

    const resolveSpeakerByName = (
      rowNumber: number,
      field: string,
      rawName: string,
      errorsForRow: ImportRowError[]
    ):
      | { kind: 'existing'; id: number }
      | { kind: 'create'; name: string; normalizedName: string }
      | null => {
      const name = rawName.trim();
      if (name.length === 0 || name.length > 200) {
        errorsForRow.push({
          row: rowNumber,
          field,
          code: 'invalid_length',
          message: 'Speaker name must be between 1 and 200 characters',
        });
        return null;
      }
      if (hasCsvFormulaPrefix(name)) {
        errorsForRow.push({
          row: rowNumber,
          field,
          code: 'formula_injection',
          message: 'Field cannot begin with a spreadsheet formula prefix',
        });
        return null;
      }
      const norm = normalizeSearchText(name);
      const matches = speakersByNormName.get(norm);
      if (matches && matches.length > 1) {
        errorsForRow.push({
          row: rowNumber,
          field,
          code: 'ambiguous_reference',
          message: 'Speaker name matches multiple existing community speakers',
        });
        return null;
      }
      if (matches && matches.length === 1) {
        return { kind: 'existing', id: matches[0]!.id };
      }
      return { kind: 'create', name, normalizedName: norm };
    };

    if (input.kind === 'places') {
      const placeRows: NormalizedPlaceRow[] = [];
      for (const row of input.rows) {
        const errs: ImportRowError[] = [];
        const rawName = (input.readCell(row.cells, 'name') ?? '').trim();
        if (rawName.length === 0) {
          errs.push({
            row: row.rowNumber,
            field: 'name',
            code: 'missing_required',
            message: 'Place name is required',
          });
        } else if (rawName.length > 200) {
          errs.push({
            row: row.rowNumber,
            field: 'name',
            code: 'invalid_length',
            message: 'Place name must be at most 200 characters',
          });
        } else if (hasCsvFormulaPrefix(rawName)) {
          errs.push({
            row: row.rowNumber,
            field: 'name',
            code: 'formula_injection',
            message: 'Field cannot begin with a spreadsheet formula prefix',
          });
        }

        const normName = normalizeSearchText(rawName);
        if (errs.length === 0 && seenPlaceNames.has(normName)) {
          if (input.duplicateStrategy === 'skip') {
            skippedDuplicates += 1;
            continue;
          }
          errs.push({
            row: row.rowNumber,
            field: 'name',
            code: 'duplicate_record',
            message: 'Duplicate place name',
          });
        }

        const rawDesc = input.readCell(row.cells, 'description') ?? '';
        let description: string | null = null;
        let descriptionPlain: string | null = null;
        if (rawDesc.trim().length > 0) {
          if (hasCsvFormulaPrefix(rawDesc)) {
            errs.push({
              row: row.rowNumber,
              field: 'description',
              code: 'formula_injection',
              message: 'Field cannot begin with a spreadsheet formula prefix',
            });
          } else {
            try {
              const derived = deriveDescriptionForWrite(rawDesc);
              description = derived.description;
              descriptionPlain = derived.descriptionPlain;
            } catch (err) {
              if (err instanceof InvalidDescriptionError) {
                errs.push({
                  row: row.rowNumber,
                  field: 'description',
                  code: 'invalid_description',
                  message: err.message,
                });
              } else {
                throw err;
              }
            }
          }
        }

        const rawType = (input.readCell(row.cells, 'typeOfPlace') ?? '').trim();
        let typeOfPlace: string | null = null;
        if (rawType.length > 0) {
          if (rawType.length > 120) {
            errs.push({
              row: row.rowNumber,
              field: 'typeOfPlace',
              code: 'invalid_length',
              message: 'typeOfPlace must be at most 120 characters',
            });
          } else if (hasCsvFormulaPrefix(rawType)) {
            errs.push({
              row: row.rowNumber,
              field: 'typeOfPlace',
              code: 'formula_injection',
              message: 'Field cannot begin with a spreadsheet formula prefix',
            });
          } else {
            typeOfPlace = rawType;
          }
        }

        const rawRegion = (input.readCell(row.cells, 'region') ?? '').trim();
        let region: string | null = null;
        if (rawRegion.length > 0) {
          if (rawRegion.length > 120) {
            errs.push({
              row: row.rowNumber,
              field: 'region',
              code: 'invalid_length',
              message: 'region must be at most 120 characters',
            });
          } else if (hasCsvFormulaPrefix(rawRegion)) {
            errs.push({
              row: row.rowNumber,
              field: 'region',
              code: 'formula_injection',
              message: 'Field cannot begin with a spreadsheet formula prefix',
            });
          } else {
            region = rawRegion;
          }
        }

        const rawLat = (input.readCell(row.cells, 'latitude') ?? '').trim();
        const rawLng = (input.readCell(row.cells, 'longitude') ?? '').trim();
        let latitude: number | null = null;
        let longitude: number | null = null;
        if (rawLat.length > 0 !== rawLng.length > 0) {
          errs.push({
            row: row.rowNumber,
            field: rawLat.length > 0 ? 'longitude' : 'latitude',
            code: 'invalid_coordinates',
            message:
              'Latitude and longitude must both be provided or both omitted',
          });
        } else if (rawLat.length > 0 && rawLng.length > 0) {
          const lat = parseFiniteCoordinate(rawLat);
          const lng = parseFiniteCoordinate(rawLng);
          if (lat === null || lat < -90 || lat > 90) {
            errs.push({
              row: row.rowNumber,
              field: 'latitude',
              code: 'invalid_coordinates',
              message: 'Latitude must be a finite number between -90 and 90',
            });
          }
          if (lng === null || lng < -180 || lng > 180) {
            errs.push({
              row: row.rowNumber,
              field: 'longitude',
              code: 'invalid_coordinates',
              message: 'Longitude must be a finite number between -180 and 180',
            });
          }
          latitude = lat;
          longitude = lng;
        }

        const attachments: NormalizedPlaceRow['attachments'] = [];
        const rawPhotos = (input.readCell(row.cells, 'photo') ?? '').trim();
        if (rawPhotos.length > 0) {
          const photoSplit = splitBoundedTokens(
            rawPhotos,
            input.listPattern,
            MAX_IMPORT_MEDIA_REFS_PER_ROW
          );
          if (photoSplit.exceeded) {
            errs.push({
              row: row.rowNumber,
              field: 'photo',
              code: 'too_many_refs',
              message: `At most ${MAX_IMPORT_MEDIA_REFS_PER_ROW} media references allowed per row`,
            });
          } else {
            photoSplit.tokens.forEach((ref, ordinal) => {
              const resolved = resolveMediaToken(
                row.rowNumber,
                'photo',
                ref,
                'place_photo',
                ordinal,
                errs
              );
              if (resolved) {
                attachments.push({
                  fileId: resolved.fileId,
                  role: 'place_photo',
                  ordinal: resolved.ordinal,
                  stagedByManifest: resolved.stagedByManifest,
                });
              }
            });
          }
        }

        const rawAudio = (input.readCell(row.cells, 'nameAudio') ?? '').trim();
        if (rawAudio.length > 0) {
          const audioSplit = splitBoundedTokens(rawAudio, input.listPattern, 1);
          if (audioSplit.exceeded) {
            errs.push({
              row: row.rowNumber,
              field: 'nameAudio',
              code: 'too_many_refs',
              message: 'At most 1 place name audio reference allowed per row',
            });
          } else if (audioSplit.tokens[0]) {
            const resolved = resolveMediaToken(
              row.rowNumber,
              'nameAudio',
              audioSplit.tokens[0],
              'place_name_audio',
              0,
              errs
            );
            if (resolved) {
              attachments.push({
                fileId: resolved.fileId,
                role: 'place_name_audio',
                ordinal: 0,
                stagedByManifest: resolved.stagedByManifest,
              });
            }
          }
        }

        if (errs.length > 0) {
          recordRowErrors(errs);
          continue;
        }

        seenPlaceNames.add(normName);
        for (const att of attachments) {
          if (att.stagedByManifest) referencedStagedIds.add(att.fileId);
        }
        placeRows.push({
          rowNumber: row.rowNumber,
          name: rawName,
          normalizedName: normName,
          description,
          descriptionPlain,
          typeOfPlace,
          region,
          latitude,
          longitude,
          attachments,
        });
      }

      return {
        normalizedData: {
          kind: 'places',
          rows: placeRows,
          relatedPlacesToCreate: [],
          relatedSpeakersToCreate: [],
          skippedDuplicates,
          audienceCounts: null,
          validRowCount: placeRows.length,
          totalErrorCount,
          rowErrorsTruncated,
        },
        rowErrors,
        referencedStagedIds,
      };
    }

    if (input.kind === 'speakers') {
      const speakerRows: NormalizedSpeakerRow[] = [];
      for (const row of input.rows) {
        const errs: ImportRowError[] = [];
        const rawName = (input.readCell(row.cells, 'name') ?? '').trim();
        if (rawName.length === 0) {
          errs.push({
            row: row.rowNumber,
            field: 'name',
            code: 'missing_required',
            message: 'Speaker name is required',
          });
        } else if (rawName.length > 200) {
          errs.push({
            row: row.rowNumber,
            field: 'name',
            code: 'invalid_length',
            message: 'Speaker name must be at most 200 characters',
          });
        } else if (hasCsvFormulaPrefix(rawName)) {
          errs.push({
            row: row.rowNumber,
            field: 'name',
            code: 'formula_injection',
            message: 'Field cannot begin with a spreadsheet formula prefix',
          });
        }

        const normName = normalizeSearchText(rawName);
        if (errs.length === 0 && seenSpeakerNames.has(normName)) {
          if (input.duplicateStrategy === 'skip') {
            skippedDuplicates += 1;
            continue;
          }
          errs.push({
            row: row.rowNumber,
            field: 'name',
            code: 'duplicate_record',
            message: 'Duplicate speaker name',
          });
        }

        const rawBirthDate = (
          input.readCell(row.cells, 'birthDate') ?? ''
        ).trim();
        let birthDate: string | null = null;
        if (rawBirthDate.length > 0) {
          birthDate = parseBirthDate(rawBirthDate);
          if (birthDate === null) {
            errs.push({
              row: row.rowNumber,
              field: 'birthDate',
              code: 'invalid_date',
              message:
                'birthDate must be a valid YYYY-MM-DD calendar date, optionally followed by a time of day',
            });
          }
        }

        const rawBirthplaceId = (
          input.readCell(row.cells, 'birthplaceId') ?? ''
        ).trim();
        const rawBirthplaceName = (
          input.readCell(row.cells, 'birthplaceName') ?? ''
        ).trim();
        let birthplaceRef: NormalizedSpeakerRow['birthplaceRef'] = null;
        if (rawBirthplaceId.length > 0 && rawBirthplaceName.length > 0) {
          errs.push({
            row: row.rowNumber,
            field: 'birthplaceName',
            code: 'conflicting_reference',
            message:
              'Provide either birthplaceId or birthplaceName per row, not both',
          });
        } else if (rawBirthplaceId.length > 0) {
          birthplaceRef = resolvePlaceById(
            row.rowNumber,
            'birthplaceId',
            rawBirthplaceId,
            errs
          );
        } else if (rawBirthplaceName.length > 0) {
          birthplaceRef = resolvePlaceByName(
            row.rowNumber,
            'birthplaceName',
            rawBirthplaceName,
            errs
          );
        }

        const rawAffiliation = (
          input.readCell(row.cells, 'affiliation') ?? ''
        ).trim();
        let affiliation: string | null = null;
        if (rawAffiliation.length > 0) {
          if (rawAffiliation.length > 200) {
            errs.push({
              row: row.rowNumber,
              field: 'affiliation',
              code: 'invalid_length',
              message: 'affiliation must be at most 200 characters',
            });
          } else if (hasCsvFormulaPrefix(rawAffiliation)) {
            errs.push({
              row: row.rowNumber,
              field: 'affiliation',
              code: 'formula_injection',
              message: 'Field cannot begin with a spreadsheet formula prefix',
            });
          } else {
            affiliation = rawAffiliation;
          }
        }

        const attachments: NormalizedSpeakerRow['attachments'] = [];
        const rawPhoto = (input.readCell(row.cells, 'photo') ?? '').trim();
        if (rawPhoto.length > 0) {
          const photoSplit = splitBoundedTokens(rawPhoto, input.listPattern, 1);
          if (photoSplit.exceeded) {
            errs.push({
              row: row.rowNumber,
              field: 'photo',
              code: 'too_many_refs',
              message: 'At most 1 speaker photo reference allowed per row',
            });
          } else if (photoSplit.tokens[0]) {
            const resolved = resolveMediaToken(
              row.rowNumber,
              'photo',
              photoSplit.tokens[0],
              'speaker_photo',
              0,
              errs
            );
            if (resolved) {
              attachments.push({
                fileId: resolved.fileId,
                role: 'speaker_photo',
                ordinal: 0,
                stagedByManifest: resolved.stagedByManifest,
              });
            }
          }
        }

        if (errs.length > 0) {
          recordRowErrors(errs);
          continue;
        }

        seenSpeakerNames.add(normName);
        if (birthplaceRef?.kind === 'create') {
          relatedPlacesMap.set(birthplaceRef.normalizedName, {
            name: birthplaceRef.name,
            normalizedName: birthplaceRef.normalizedName,
          });
        }
        for (const att of attachments) {
          if (att.stagedByManifest) referencedStagedIds.add(att.fileId);
        }
        speakerRows.push({
          rowNumber: row.rowNumber,
          name: rawName,
          normalizedName: normName,
          birthDate,
          birthplaceRef,
          affiliation,
          attachments,
        });
      }

      return {
        normalizedData: {
          kind: 'speakers',
          rows: speakerRows,
          relatedPlacesToCreate: [...relatedPlacesMap.values()],
          relatedSpeakersToCreate: [],
          skippedDuplicates,
          audienceCounts: null,
          validRowCount: speakerRows.length,
          totalErrorCount,
          rowErrorsTruncated,
        },
        rowErrors,
        referencedStagedIds,
      };
    }

    // Stories import
    const storyRows: NormalizedStoryRow[] = [];
    const seenSlugs = new Set<string>();
    const allocateUniqueStorySlug = (title: string): string => {
      for (;;) {
        const candidate = buildUniqueStorySlug(title);
        if (!seenSlugs.has(candidate)) {
          seenSlugs.add(candidate);
          return candidate;
        }
      }
    };
    const audienceCounts = { public: 0, community: 0, editors: 0 };

    for (const row of input.rows) {
      const errs: ImportRowError[] = [];
      const rawTitle = (input.readCell(row.cells, 'title') ?? '').trim();
      if (rawTitle.length === 0) {
        errs.push({
          row: row.rowNumber,
          field: 'title',
          code: 'missing_required',
          message: 'Story title is required',
        });
      } else if (rawTitle.length > 255) {
        errs.push({
          row: row.rowNumber,
          field: 'title',
          code: 'invalid_length',
          message: 'Story title must be at most 255 characters',
        });
      } else if (hasCsvFormulaPrefix(rawTitle)) {
        errs.push({
          row: row.rowNumber,
          field: 'title',
          code: 'formula_injection',
          message: 'Field cannot begin with a spreadsheet formula prefix',
        });
      }

      const normTitle = normalizeSearchText(rawTitle);
      if (errs.length === 0 && seenStoryTitles.has(normTitle)) {
        if (input.duplicateStrategy === 'skip') {
          skippedDuplicates += 1;
          continue;
        }
        errs.push({
          row: row.rowNumber,
          field: 'title',
          code: 'duplicate_record',
          message: 'Duplicate story title',
        });
      }

      const rawVisibility = (
        input.readCell(row.cells, 'visibility') ?? ''
      ).trim();
      let visibility: 'public' | 'community' | 'editors' | null = null;
      if (rawVisibility.length === 0) {
        errs.push({
          row: row.rowNumber,
          field: 'visibility',
          code: 'missing_required',
          message:
            'Audience/visibility is required and never defaults to public',
        });
      } else {
        const mapped = input.audienceMapping?.[rawVisibility];
        const candidate = mapped ?? rawVisibility;
        if (
          candidate === 'public' ||
          candidate === 'community' ||
          candidate === 'editors'
        ) {
          visibility = candidate;
        } else {
          errs.push({
            row: row.rowNumber,
            field: 'visibility',
            code: 'unknown_audience',
            message:
              'Unknown story audience value; provide an explicit audienceMapping',
          });
        }
      }

      const rawDesc = input.readCell(row.cells, 'description') ?? '';
      let description: string | null = null;
      let descriptionPlain: string | null = null;
      if (rawDesc.trim().length > 0) {
        if (hasCsvFormulaPrefix(rawDesc)) {
          errs.push({
            row: row.rowNumber,
            field: 'description',
            code: 'formula_injection',
            message: 'Field cannot begin with a spreadsheet formula prefix',
          });
        } else {
          try {
            const derived = deriveDescriptionForWrite(rawDesc);
            description = derived.description;
            descriptionPlain = derived.descriptionPlain;
          } catch (err) {
            if (err instanceof InvalidDescriptionError) {
              errs.push({
                row: row.rowNumber,
                field: 'description',
                code: 'invalid_description',
                message: err.message,
              });
            } else {
              throw err;
            }
          }
        }
      }

      const rawTopic = (input.readCell(row.cells, 'topic') ?? '').trim();
      let topic: string | null = null;
      let topicNormalized: string | null = null;
      if (rawTopic.length > 0) {
        if (rawTopic.length > 200) {
          errs.push({
            row: row.rowNumber,
            field: 'topic',
            code: 'invalid_length',
            message: 'topic must be at most 200 characters',
          });
        } else if (hasCsvFormulaPrefix(rawTopic)) {
          errs.push({
            row: row.rowNumber,
            field: 'topic',
            code: 'formula_injection',
            message: 'Field cannot begin with a spreadsheet formula prefix',
          });
        } else {
          const derived = deriveTopicColumns(rawTopic);
          topic = derived.topic;
          topicNormalized = derived.topicNormalized;
        }
      }

      const rawLang = (input.readCell(row.cells, 'language') ?? '').trim();
      let language = 'en';
      if (rawLang.length > 0) {
        if (hasCsvFormulaPrefix(rawLang)) {
          errs.push({
            row: row.rowNumber,
            field: 'language',
            code: 'formula_injection',
            message: 'Field cannot begin with a spreadsheet formula prefix',
          });
        } else {
          const parsedLang = StoryLanguageSchema.safeParse(rawLang);
          if (!parsedLang.success) {
            errs.push({
              row: row.rowNumber,
              field: 'language',
              code: 'invalid_language',
              message: 'Invalid story language code',
            });
          } else {
            language = parsedLang.data;
          }
        }
      }

      const rawDate = (
        input.readCell(row.cells, 'dateInterviewed') ?? ''
      ).trim();
      let dateInterviewed: string | null = null;
      if (rawDate.length > 0) {
        const parsedDate = parseStoryDateInterviewed(rawDate);
        if (!parsedDate) {
          errs.push({
            row: row.rowNumber,
            field: 'dateInterviewed',
            code: 'invalid_date',
            message:
              'dateInterviewed must be YYYY-MM-DD, YYYY-MM-DD HH:MM:SS (UTC unless it has an offset), or an ISO-8601 datetime with timezone',
          });
        } else {
          dateInterviewed = parsedDate;
        }
      }

      const rawLocId = (
        input.readCell(row.cells, 'interviewLocationId') ?? ''
      ).trim();
      const rawLocName = (
        input.readCell(row.cells, 'interviewLocationName') ?? ''
      ).trim();
      let interviewLocationRef: NormalizedStoryRow['interviewLocationRef'] =
        null;
      if (rawLocId.length > 0 && rawLocName.length > 0) {
        errs.push({
          row: row.rowNumber,
          field: 'interviewLocationName',
          code: 'conflicting_reference',
          message:
            'Provide either interviewLocationId or interviewLocationName, not both',
        });
      } else if (rawLocId.length > 0) {
        interviewLocationRef = resolvePlaceById(
          row.rowNumber,
          'interviewLocationId',
          rawLocId,
          errs
        );
      } else if (rawLocName.length > 0) {
        interviewLocationRef = resolvePlaceByName(
          row.rowNumber,
          'interviewLocationName',
          rawLocName,
          errs
        );
      }

      const rawInterviewerId = (
        input.readCell(row.cells, 'interviewerId') ?? ''
      ).trim();
      const rawInterviewerName = (
        input.readCell(row.cells, 'interviewerName') ?? ''
      ).trim();
      let interviewerRef: NormalizedStoryRow['interviewerRef'] = null;
      if (rawInterviewerId.length > 0 && rawInterviewerName.length > 0) {
        errs.push({
          row: row.rowNumber,
          field: 'interviewerName',
          code: 'conflicting_reference',
          message: 'Provide either interviewerId or interviewerName, not both',
        });
      } else if (rawInterviewerId.length > 0) {
        interviewerRef = resolveSpeakerById(
          row.rowNumber,
          'interviewerId',
          rawInterviewerId,
          errs
        );
      } else if (rawInterviewerName.length > 0) {
        interviewerRef = resolveSpeakerByName(
          row.rowNumber,
          'interviewerName',
          rawInterviewerName,
          errs
        );
      }

      const placeRefs: NormalizedStoryRow['placeRefs'] = [];
      const rawPlaceIds = (input.readCell(row.cells, 'placeIds') ?? '').trim();
      const rawPlaceNames = (
        input.readCell(row.cells, 'placeNames') ?? ''
      ).trim();
      const placeIdSplit = splitBoundedTokens(
        rawPlaceIds,
        ID_LIST_TOKEN_PATTERN,
        MAX_IMPORT_STORY_EDGES_PER_ROW
      );
      const placeNameSplit = splitBoundedTokens(
        rawPlaceNames,
        input.listPattern,
        MAX_IMPORT_STORY_EDGES_PER_ROW
      );
      if (placeIdSplit.exceeded) {
        errs.push({
          row: row.rowNumber,
          field: 'placeIds',
          code: 'too_many_refs',
          message: `At most ${MAX_IMPORT_STORY_EDGES_PER_ROW} place associations allowed per story`,
        });
      }
      if (placeNameSplit.exceeded) {
        errs.push({
          row: row.rowNumber,
          field: 'placeNames',
          code: 'too_many_refs',
          message: `At most ${MAX_IMPORT_STORY_EDGES_PER_ROW} place associations allowed per story`,
        });
      }
      if (!placeIdSplit.exceeded && !placeNameSplit.exceeded) {
        if (
          placeIdSplit.tokens.length + placeNameSplit.tokens.length >
          MAX_IMPORT_STORY_EDGES_PER_ROW
        ) {
          errs.push({
            row: row.rowNumber,
            field: placeIdSplit.tokens.length > 0 ? 'placeIds' : 'placeNames',
            code: 'too_many_refs',
            message: `At most ${MAX_IMPORT_STORY_EDGES_PER_ROW} place associations allowed per story`,
          });
        } else {
          for (const idToken of placeIdSplit.tokens) {
            const ref = resolvePlaceById(
              row.rowNumber,
              'placeIds',
              idToken,
              errs
            );
            if (ref) placeRefs.push(ref);
          }
          for (const nameToken of placeNameSplit.tokens) {
            const ref = resolvePlaceByName(
              row.rowNumber,
              'placeNames',
              nameToken,
              errs
            );
            if (ref) placeRefs.push(ref);
          }
        }
      }

      const speakerRefs: NormalizedStoryRow['speakerRefs'] = [];
      const rawSpeakerIds = (
        input.readCell(row.cells, 'speakerIds') ?? ''
      ).trim();
      const rawSpeakerNames = (
        input.readCell(row.cells, 'speakerNames') ?? ''
      ).trim();
      const speakerIdSplit = splitBoundedTokens(
        rawSpeakerIds,
        ID_LIST_TOKEN_PATTERN,
        MAX_IMPORT_STORY_EDGES_PER_ROW
      );
      const speakerNameSplit = splitBoundedTokens(
        rawSpeakerNames,
        input.listPattern,
        MAX_IMPORT_STORY_EDGES_PER_ROW
      );
      if (speakerIdSplit.exceeded) {
        errs.push({
          row: row.rowNumber,
          field: 'speakerIds',
          code: 'too_many_refs',
          message: `At most ${MAX_IMPORT_STORY_EDGES_PER_ROW} speaker associations allowed per story`,
        });
      }
      if (speakerNameSplit.exceeded) {
        errs.push({
          row: row.rowNumber,
          field: 'speakerNames',
          code: 'too_many_refs',
          message: `At most ${MAX_IMPORT_STORY_EDGES_PER_ROW} speaker associations allowed per story`,
        });
      }
      if (!speakerIdSplit.exceeded && !speakerNameSplit.exceeded) {
        if (
          speakerIdSplit.tokens.length + speakerNameSplit.tokens.length >
          MAX_IMPORT_STORY_EDGES_PER_ROW
        ) {
          errs.push({
            row: row.rowNumber,
            field:
              speakerIdSplit.tokens.length > 0 ? 'speakerIds' : 'speakerNames',
            code: 'too_many_refs',
            message: `At most ${MAX_IMPORT_STORY_EDGES_PER_ROW} speaker associations allowed per story`,
          });
        } else {
          for (const idToken of speakerIdSplit.tokens) {
            const ref = resolveSpeakerById(
              row.rowNumber,
              'speakerIds',
              idToken,
              errs
            );
            if (ref) speakerRefs.push(ref);
          }
          for (const nameToken of speakerNameSplit.tokens) {
            const ref = resolveSpeakerByName(
              row.rowNumber,
              'speakerNames',
              nameToken,
              errs
            );
            if (ref) speakerRefs.push(ref);
          }
        }
      }

      const attachments: NormalizedStoryRow['attachments'] = [];
      const rawMedia = (input.readCell(row.cells, 'media') ?? '').trim();
      if (rawMedia.length > 0) {
        const mediaSplit = splitBoundedTokens(
          rawMedia,
          input.listPattern,
          MAX_IMPORT_MEDIA_REFS_PER_ROW
        );
        if (mediaSplit.exceeded) {
          errs.push({
            row: row.rowNumber,
            field: 'media',
            code: 'too_many_refs',
            message: `At most ${MAX_IMPORT_MEDIA_REFS_PER_ROW} media references allowed per story`,
          });
        } else {
          mediaSplit.tokens.forEach((ref, ordinal) => {
            const resolved = resolveMediaToken(
              row.rowNumber,
              'media',
              ref,
              'story_media',
              ordinal,
              errs
            );
            if (resolved) {
              attachments.push({
                fileId: resolved.fileId,
                role: 'story_media',
                ordinal: resolved.ordinal,
                stagedByManifest: resolved.stagedByManifest,
              });
            }
          });
        }
      }

      const externalMediaLinks: string[] = [];
      const rawLinks = (
        input.readCell(row.cells, 'externalMediaLinks') ?? ''
      ).trim();
      if (rawLinks.length > 0) {
        const linksSplit = splitBoundedTokens(
          rawLinks,
          PIPE_LIST_TOKEN_PATTERN,
          MAX_IMPORT_EXTERNAL_LINKS_PER_ROW
        );
        if (linksSplit.exceeded) {
          errs.push({
            row: row.rowNumber,
            field: 'externalMediaLinks',
            code: 'too_many_refs',
            message: `At most ${MAX_IMPORT_EXTERNAL_LINKS_PER_ROW} external media links allowed per story`,
          });
        } else {
          for (const link of linksSplit.tokens) {
            if (hasCsvFormulaPrefix(link)) {
              errs.push({
                row: row.rowNumber,
                field: 'externalMediaLinks',
                code: 'formula_injection',
                message: 'Field cannot begin with a spreadsheet formula prefix',
              });
            } else if (link.length > 2048 || !isSafeExternalMediaUrl(link)) {
              errs.push({
                row: row.rowNumber,
                field: 'externalMediaLinks',
                code: 'invalid_url',
                message:
                  'External media link must be an absolute http: or https: URL',
              });
            } else {
              externalMediaLinks.push(link);
            }
          }
        }
      }

      if (errs.length > 0 || visibility === null) {
        recordRowErrors(errs);
        continue;
      }

      seenStoryTitles.add(normTitle);
      audienceCounts[visibility] += 1;

      if (interviewLocationRef?.kind === 'create') {
        relatedPlacesMap.set(interviewLocationRef.normalizedName, {
          name: interviewLocationRef.name,
          normalizedName: interviewLocationRef.normalizedName,
        });
      }
      if (interviewerRef?.kind === 'create') {
        relatedSpeakersMap.set(interviewerRef.normalizedName, {
          name: interviewerRef.name,
          normalizedName: interviewerRef.normalizedName,
        });
      }
      for (const ref of placeRefs) {
        if (ref.kind === 'create') {
          relatedPlacesMap.set(ref.normalizedName, {
            name: ref.name,
            normalizedName: ref.normalizedName,
          });
        }
      }
      for (const ref of speakerRefs) {
        if (ref.kind === 'create') {
          relatedSpeakersMap.set(ref.normalizedName, {
            name: ref.name,
            normalizedName: ref.normalizedName,
          });
        }
      }
      for (const att of attachments) {
        if (att.stagedByManifest) referencedStagedIds.add(att.fileId);
      }

      storyRows.push({
        rowNumber: row.rowNumber,
        title: rawTitle,
        slug: allocateUniqueStorySlug(rawTitle),
        description,
        descriptionPlain,
        visibility,
        topic,
        topicNormalized,
        language,
        dateInterviewed,
        interviewLocationRef,
        interviewerRef,
        placeRefs,
        speakerRefs,
        attachments,
        externalMediaLinks,
      });
    }

    return {
      normalizedData: {
        kind: 'stories',
        rows: storyRows,
        relatedPlacesToCreate: [...relatedPlacesMap.values()],
        relatedSpeakersToCreate: [...relatedSpeakersMap.values()],
        skippedDuplicates,
        audienceCounts,
        validRowCount: storyRows.length,
        totalErrorCount,
        rowErrorsTruncated,
      },
      rowErrors,
      referencedStagedIds,
    };
  }
}
